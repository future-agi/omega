import { LocalOnlyError, OmegaFinalResponseRequiredError } from "@omega/core";
import { describe, expect, it } from "vitest";
import { decorateTurnError } from "./auth-error-hint.js";
import { formatCompactReceipt } from "./compact-surface.js";
import { compactSummaryFailure } from "./compact-summary-failure.js";
import { COMPACT_CHAT_TOO_LONG, isContextWindowFullError } from "./context-window-full.js";
import { buildOneShotTurnFailure } from "./one-shot-turn-failure.js";
import { formatTuiTurnError } from "./tui/turn-error-copy.js";
import { knownTurnFailureHeadline } from "./turn-failure-headlines.js";
import { renderFailedTurnOutput } from "./turn-output.js";

const OWN =
  "Model request to gpt-5.6-terra is too large: 446930 bytes, 111510 estimated tokens against a 100359-token window. The route refused it with HTTP 400 for its context length. The run's own tool results and turns were cut as far as they can be; the system prompt, the history, the input and the newest turn are kept.";
const FULL = [
  OWN,
  'Model provider x failed: 400 {"error":{"code":"context_length_exceeded","message":"Your input exceeds the context window of this model. Please adjust your input and try again."}}',
  "prompt is too long: 215402 tokens > 200000 maximum",
  "This model's maximum context length is 128000 tokens.",
  "The input (202767 tokens) is longer than the model's context length (202752 tokens).",
  "The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).",
  "input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000",
];
const OTHER = [
  "401 unauthorized",
  "429 Rate limit reached: request too large on tokens per min (TPM): Limit 30000, Requested 41000",
  "429 Too many requests: the input is too long for your tokens per minute",
  "model returned an empty response",
  '400 {"error":{"message":"invalid request shape"}}',
  "fetch failed",
];
const screen = (message: string): string => {
  let out = "";
  const io = {
    isTty: true,
    stdout: { write: (text: string) => ((out += text), true) },
    stderr: { write: () => true },
  };
  renderFailedTurnOutput({
    io: io as never,
    json: false,
    turn: 2,
    line: "hi",
    message,
    attempt: 1,
    maxAttempts: 4,
  });
  return out;
};

describe("a chat longer than the model can read", () => {
  it.each(FULL)("is told apart: %s", (message) => {
    expect(isContextWindowFullError(message)).toBe(true);
    const shown = decorateTurnError(message);
    expect(shown.split("\n")[0]).toBe(
      "Message failed: this chat is longer than the model can read at once.",
    );
    expect(knownTurnFailureHeadline(shown.split("\n")[0]!)).toBeDefined();
    expect(shown).toContain("/compact");
    expect(shown).toContain("/new");
  });

  it.each(OTHER)("is not claimed for another failure: %s", (message) => {
    expect(isContextWindowFullError(message)).toBe(false);
    expect(screen(message)).toContain("Turn failed.");
    expect(screen(message)).not.toContain("longer than the model can read");
  });

  it("says so in the plain chat, with what to do and without the provider's text", () => {
    const shown = screen(OWN);
    expect(shown).toContain("This chat is longer than the model can read at once.");
    expect(shown.replace(/\s+/gu, " ")).toContain(
      "Type /compact to shorten a long chat, /rewind to take back a message that is too long, or /new to start a fresh chat.",
    );
    expect(shown).not.toContain("Details withheld.");
    expect(shown).not.toContain("/retry");
    expect(shown).not.toContain("446930");
  });

  it("says so in the full-screen chat", () => {
    // The full-screen chat puts the error's own name in front of its message.
    const shown = formatTuiTurnError(new Error(OWN));
    expect(shown.split("\n")[0]).toBe(
      "Message failed: this chat is longer than the model can read at once.",
    );
    expect(shown).toContain(
      "Type /compact to shorten a long chat, /rewind to take back a message that is too long",
    );
  });

  it("gives a one-message launch a fix that works from the shell", () => {
    const failure = buildOneShotTurnFailure({
      message: OWN,
      model: "gpt-5.6-terra",
      sessionId: "chat-1",
    });
    expect(failure.fix).toContain(
      "Reopen the chat and type /compact, or /rewind until the long message is gone. Or send a shorter message in a new chat.",
    );
    expect(
      buildOneShotTurnFailure({ message: "model returned an empty response", model: "m" }).fix,
    ).toContain("Fix the cause above");
  });
});

describe("a /compact whose summary call fails", () => {
  it("reports why in fixed words and lets the chat go on", () => {
    expect(compactSummaryFailure(new Error(OWN), undefined).failed).toBe(
      "the chat is too long for the model to summarize in one request — /new starts a fresh chat",
    );
    expect(compactSummaryFailure(new Error("401 unauthorized: sk-XYZ"), undefined).failed).toBe(
      "the AI provider rejected the current credential — type /login to sign in again or choose an API key",
    );
    expect(compactSummaryFailure(new Error("fetch failed"), undefined).failed).toBe(
      "couldn't reach the AI provider — try /compact again or switch model with /model",
    );
    const revoked = "401 token_revoked: OAuth token has been revoked";
    expect(compactSummaryFailure(new Error(revoked), undefined).failed).toMatch(
      / — type \/login to sign in again, then type \/compact again$/u,
    );
    expect(compactSummaryFailure(new Error("weird sk-XYZ"), undefined).failed).toBe(
      "the model call for the summary failed — try /compact again or switch model with /model",
    );
  });

  it("names local-only mode, where trying again does not help", () => {
    const { failed } = compactSummaryFailure(new LocalOnlyError(), undefined);
    expect(failed).toContain("OMEGA_LOCAL_ONLY=1");
    expect(failed).not.toContain("try /compact again");
  });

  it("says when the summary was cut off", () => {
    const cut = new OmegaFinalResponseRequiredError("output_truncated", 1);
    expect(compactSummaryFailure(cut, undefined).failed).toBe(
      "the summary was cut off at the model's output limit — try /compact again or switch model with /model",
    );
  });

  it("does not send the person back to /compact when only a new chat helps", () => {
    const card = (reason: string) =>
      formatCompactReceipt({ status: "refused", reason, runtime: {}, request: {} } as never, false);
    expect(card(COMPACT_CHAT_TOO_LONG)).toContain("Next: /new starts a fresh chat");
    expect(card(COMPACT_CHAT_TOO_LONG)).not.toContain("/compact tries again");
    expect(card("the summary came back empty")).toContain("Next: /compact tries again");
  });

  it("throws a stop on", () => {
    const stopped = new AbortController();
    stopped.abort();
    const error = new Error("stopped");
    expect(() => compactSummaryFailure(error, stopped.signal)).toThrow(error);
    const aborted = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(() => compactSummaryFailure(aborted, undefined)).toThrow(aborted);
  });
});
