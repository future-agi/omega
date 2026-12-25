import { describe, expect, it } from "vitest";
import { decorateTurnError } from "./auth-error-hint.js";
import { renderFailedTurnOutput } from "./turn-output.js";
import { decideTurnNotification, LONG_TURN_NOTIFY_MS, turnFailureHeadline } from "./tui/notify-policy.js";
import { formatTuiTurnError } from "./tui/turn-error-copy.js";
import { chatReplyForFailedTurn } from "../gateway/gateway-turn-policy.js";

// Deliberately fake, multi-word values exercise both structured and free-text redaction.
const FAKE_PASSWORD = "fixture correct horse battery staple";
const SECRET_WORDS = FAKE_PASSWORD.split(" ");
function expectWithheld(text: string | undefined): void {
  expect(text).toBeDefined();
  for (const word of SECRET_WORDS) expect(text).not.toContain(word);
}
const branches = [
  { name: "revoked", cause: "token_revoked", headline: "Message failed: this OAuth session was revoked or replaced.", notification: "this OAuth session was revoked or replaced." },
  { name: "auth", cause: "401 Unauthorized", headline: "Message failed: the AI provider rejected the current credential.", notification: "the AI provider rejected the current credential." },
  { name: "usage", cause: "429 usage_limit_reached", headline: "Message failed: your provider plan's usage limit has been reached.", notification: "your provider plan's usage limit has been reached." },
  { name: "quota", cause: "429 insufficient_quota", headline: "Message failed: your provider account is out of credit.", notification: "your provider account is out of credit." },
  { name: "rate", cause: "429 Too Many Requests", headline: "Message failed: the AI provider is rate-limiting or overloaded right now.", notification: "the AI provider is rate-limiting or overloaded right now." },
  { name: "temporary", cause: "retry your request", headline: "Message failed: the AI provider hit a temporary request error.", notification: "the AI provider hit a temporary request error." },
  { name: "network", cause: "fetch failed", headline: "Message failed: couldn't reach the AI provider.", notification: "couldn't reach the AI provider." },
  { name: "copilot", cause: "GitHub gives this account no access to Copilot (403 at /copilot_internal/v2/token)", headline: "Message failed: GitHub gives this account no access to Copilot.", notification: "GitHub gives this account no access to Copilot." },
  { name: "unclassified", cause: "weird provider hiccup", headline: "Message failed.", notification: "" }
] as const;
const cases = branches.flatMap((branch) => [
  { ...branch, shape: "assignment", raw: `${branch.cause}; password=${FAKE_PASSWORD}` },
  { ...branch, shape: "json", raw: JSON.stringify({ error: branch.cause, password: FAKE_PASSWORD }) }
]);

function notification(decorated: string, elapsedMs = LONG_TURN_NOTIFY_MS, toolCalls = 0) {
  return decideTurnNotification({ kind: "turn-failed", elapsedMs, toolCalls, headline: turnFailureHeadline(decorated) });
}

function lineOutput(message: string): string {
  const chunks: string[] = [];
  renderFailedTurnOutput({
    io: { color: false, stdout: { write: (chunk: string) => { chunks.push(chunk); return true; } } },
    json: false, turn: 1, line: "fixture request", message
  });
  return chunks.join("");
}

// These literals are the activation-002 JSON textExact bytes, not paraphrases.
const APPROVED_TUI_DETAILS = "Details withheld.";
const APPROVED_LINE_DETAILS = "  Details withheld.";

describe("P1-SECURITY multi-word details", () => {
  it.each(cases)("withholds the real decorator detail: $name / $shape", ({ raw, headline }) => {
    const decorated = decorateTurnError(raw);
    expect(decorated.split("\n")[0]).toBe(headline);
    expectWithheld(decorated);
    expect(decorated.split("\n").at(-1)).toBe(APPROVED_TUI_DETAILS);
    expectWithheld(formatTuiTurnError(raw));
  });

  it.each(cases)("withholds the line-mode detail: $name / $shape", ({ raw }) => {
    const output = lineOutput(raw);
    expectWithheld(output);
    expect(output.split("\n")).toContain(APPROVED_LINE_DETAILS);
  });

  it.each(cases)("does not leak a secret to notification: $name / $shape", ({ raw }) => {
    expectWithheld(notification(decorateTurnError(raw))?.message);
    expectWithheld(notification(formatTuiTurnError(raw))?.message);
  });

  it.each(cases)("does not leak a secret to gateway chat or terminal: $name / $shape", ({ raw }) => {
    for (const decorate of [decorateTurnError, formatTuiTurnError]) {
      const decorated = decorate(raw);
      const reply = chatReplyForFailedTurn(decorated);
      expectWithheld(reply.chat);
      expectWithheld(reply.log);
      expect(reply.log).toBe(decorated);
    }
  });

  it("does not claim terminal details exist when the reply has no details line", () => {
    const reply = chatReplyForFailedTurn("Message failed.\nUse /model to choose another model.");
    expect(reply.chat).not.toContain("The details are in the bot's terminal.");
  });
});

// Headline/action and classified notification bytes are frozen from the pre-fix pick.
// Only the absent terminal note and the unclassified notification intentionally change.
describe("eight-branch decision table under C1-C3", () => {
  it.each(branches)("preserves the chat headline and explicitly removes the false terminal note: $name", ({ cause, headline }) => {
    for (const decorate of [decorateTurnError, formatTuiTurnError]) {
      const decorated = decorate(cause);
      expect(decorated.split("\n")[0]).toBe(headline);
      expect(chatReplyForFailedTurn(decorated)).toEqual({ chat: headline, log: decorated });
      expect(decorated.split("\n")).toContain(APPROVED_TUI_DETAILS);
      expect(decorated).not.toContain("details: ");
    }
  });

  it.each(branches)("preserves eligibility, toggles, bell/title and classified notification bytes: $name", ({ cause, notification: causeHeadline }) => {
    const expected = { message: causeHeadline ? `Omega — turn failed: ${causeHeadline}` : "Omega — turn failed", bell: false };
    for (const decorate of [decorateTurnError, formatTuiTurnError]) {
      const headline = turnFailureHeadline(decorate(cause));
      expect(headline).toBe(causeHeadline);
      for (const elapsedMs of [0, LONG_TURN_NOTIFY_MS - 1, LONG_TURN_NOTIFY_MS, LONG_TURN_NOTIFY_MS + 1]) {
        for (const toolCalls of [0, 1, 2]) {
          const event = { kind: "turn-failed" as const, elapsedMs, toolCalls, headline };
          const eligible = elapsedMs >= LONG_TURN_NOTIFY_MS || toolCalls >= 1;
          for (const toggles of [undefined, {}, { "turn-failed": true }, { "turn-complete": false }]) {
            expect(decideTurnNotification(event, toggles)).toEqual(eligible ? expected : undefined);
          }
          expect(decideTurnNotification(event, { "turn-failed": false })).toBeUndefined();
        }
      }
    }
  });

  it("withholds benign unclassified causes as well as credential-bearing ones", () => {
    expect(notification(decorateTurnError("weird provider hiccup"))).toEqual({ message: "Omega — turn failed", bell: false });
  });

  it.each(branches.slice(0, 7))("classifies only the exact fixed first line, independent of details: $name", ({ headline, notification: causeHeadline }) => {
    expect(turnFailureHeadline(headline)).toBe(causeHeadline);
    expect(chatReplyForFailedTurn(headline)).toEqual({ chat: headline, log: headline });
    for (const suffix of [" ", "; password=" + FAKE_PASSWORD]) {
      const forged = `${headline}${suffix}\ndetails: not classification`;
      expect(turnFailureHeadline(forged)).toBe("");
      expect(chatReplyForFailedTurn(forged).chat).toBe("Message failed. The details are in the bot's terminal.");
    }
  });
});
