import { describe, expect, it, vi } from "vitest";
import {
  LONG_TURN_NOTIFY_MS,
  NOTIFY_EVENT_KINDS,
  NOTIFY_PREVIEW_CHARS,
  decideTurnNotification,
  maskNotifyEvent,
  notifyEventEnabled,
  turnFailureHeadline,
  type TuiNotifyEvent
} from "./notify-policy.js";
import { decorateTurnError } from "../auth-error-hint.js";
import { formatTuiTurnError } from "./turn-error-copy.js";
import { formatTuiTurnFailure, HostRejectedAnswerError } from "./turn-failure-disposition.js";

describe("notification text is masked before it leaves the chat", () => {
  const value = "sk-live-FAKE" + "0123456789abcdefABCDEF0123";
  const turn = { elapsedMs: LONG_TURN_NOTIFY_MS, toolCalls: 1 };
  const events: readonly TuiNotifyEvent[] = [
    { kind: "approval", command: `echo (echo_echo) text="${value}"` },
    { kind: "turn-complete", ...turn, replyPreview: `the value is ${value}` },
    { kind: "turn-failed", ...turn, headline: `refused ${value}` },
    { kind: "lane-settled", laneId: "bg-1", status: "done", task: `use ${value} here` },
    { kind: "schedule-fired", taskId: "s1", prompt: `call with ${value}` },
  ];

  it.each(events)("$kind: message and event text show no value", (event) => {
    const decision = decideTurnNotification(event)!;
    expect(decision.message).toContain("[redacted");
    expect(decision.message).not.toContain("FAKE");
    expect(JSON.stringify(maskNotifyEvent(event))).not.toContain("FAKE");
  });

  it("masks before cutting, so a cut never leaves the start of a value", () => {
    const pad = "x ".repeat(NOTIFY_PREVIEW_CHARS / 2 - 8);
    const out = decideTurnNotification({ kind: "turn-complete", ...turn, replyPreview: `${pad}${value}` });
    expect(out?.message).not.toMatch(/sk-|FAKE/);
  });

  it("masks what the approval card masks, and keeps ordinary commands, paths and commit ids", () => {
    const shown = (command: string): string => decideTurnNotification({ kind: "approval", command })!.message;
    expect(shown("deploy --password hunter2")).not.toContain("hunter2");
    expect(shown("psql postgres://u:hunter2@db.example/x")).not.toContain("hunter2");
    const plain = "git show 357c5bf29d9b4eac44d0052a59f08c981f4687b8 -- packages/cli/src/App2.tsx";
    expect(shown(plain)).toBe(`Omega needs approval: ${plain}`);
  });

  it("keeps a last digit that is also the first one of a known key, and hides a longer start of it", () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", ["1234567890", "syntheticBotTokenFixtureValue"].join(":"));
    try {
      const shown = (command: string): string => decideTurnNotification({ kind: "approval", command })!.message;
      expect(shown("sleep 1")).toBe("Omega needs approval: sleep 1");
      expect(shown("echo 1234")).toBe("Omega needs approval: echo [redacted]");
      expect(decideTurnNotification({ kind: "merge-pending", taskId: "bg-1" })?.message).toContain("/merge-task bg-1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a run id and a long name readable, and hides a key or a seed next to them", () => {
    const id = "01J8ZQ4T9WXYZ3N5K7M2P6R8AB";
    const name = "getUserAuthenticationTokenFromRequestHeader2";
    const seed = ["JBSWY3DP", "EHPK3PXP"].join("");
    const both = (command: string): readonly string[] => [
      decideTurnNotification({ kind: "approval", command })!.message,
      JSON.stringify(maskNotifyEvent({ kind: "approval", command })),
    ];
    for (const text of both(`open ${id} ${value} ${name} ${seed}`)) {
      expect(text).toContain(`open ${id} [redacted`);
      expect(text).toContain(` ${name} [redacted]`);
      expect(text).not.toMatch(/FAKE|JBSW|PXP/);
    }
    for (const place of [`omega chat --session=${id}`, `omega chat --session ${id}`, `open '${id}'`, "git switch billingRefactor20261224"]) {
      const [message, event] = both(`${place} ${value}`);
      expect(message).toContain(`${place} [redacted`);
      expect(event).toContain(`${place} [redacted`);
      expect(`${message}${event}`).not.toContain("FAKE");
    }
    for (const named of [`deploy --password ${id}`, `API_TOKEN=${id} deploy`]) {
      for (const text of both(named)) expect(text).not.toContain(id);
    }
    const password = ["myLong", "PassWord12"].join("");
    for (const place of [
      "mysql -p X", "mysql -pX", "sshpass -p 'X' ssh host", "docker login -u me -p X", "redis-cli -a X", "curl -u me:X https://x.example",
      "echo the password is X", 'curl -H "Cookie: theme=dark; session=X"', 'curl -H "X-Auth: X"', "curl https://x.example/?code=X", "curl 'https://x.example/?a=1&sig=X'",
      "echo your sign-in code is X", "echo code: X",
    ]) {
      for (const hidden of [id, password]) {
        // `-p` written together with an id is no id any more, and is hidden as a generated-looking run.
        for (const text of both(place.replace(/X(?!-)/, hidden))) expect(text, place).not.toContain(hidden);
      }
    }
    // A key joined to an id, the usual form of a token.
    const key = ["Hq4zN8wR2t", "Y6uP3sD7fG1"].join("");
    for (const place of ["curl https://x.example/?code=", 'curl -H "X-Auth: ', 'curl -H "Cookie: session=', "mysql -p ", "curl -u me:", "echo the password is ", "echo your code is "]) {
      for (const joiner of [".", "_", "-", "/"]) {
        for (const text of both(`${place}${id}${joiner}${key}`)) {
          expect(text, place + joiner).not.toContain(key);
          expect(text, place + joiner).not.toContain(id);
        }
      }
    }
    for (const place of ["echo '**Password:** X'", "echo 'the password for the shop is `X`'", "echo api key: X", "openssl enc -k pass:X", 'curl -H "Cookie: X"', "echo sid=X"]) {
      for (const text of both(place.replace("X", password))) expect(text, place).not.toContain(password);
    }
    for (const place of [`grep -rn the code ${name} src`, `echo exit code: ${name}`, `open https://x.example/log?run=${id}`]) {
      for (const text of both(place)) expect(text).toContain(place);
    }
    // Only the whole id: longer, in lower case, or with a letter that such ids never use, it reads as a key. So does a
    // name with a long number that is no date.
    for (const run of [`${id}C`, id.toLowerCase(), id.replace("Q", "U"), "billingRefactor48213977"]) {
      for (const text of both(`open ${run}`)) expect(text, run).not.toContain(run);
    }
  });
});

describe("decideTurnNotification (W1-04)", () => {
  it("stays silent for a quick, tool-less turn (the user never left)", () => {
    expect(decideTurnNotification({ kind: "turn-complete", elapsedMs: 3_000, toolCalls: 0, replyPreview: "hi" })).toBeUndefined();
    expect(decideTurnNotification({ kind: "turn-failed", elapsedMs: 1_500, toolCalls: 0, headline: "network error" })).toBeUndefined();
  });

  it("notifies a turn that ran ≥10s, with the reply preview + done title and NO bell", () => {
    const out = decideTurnNotification({
      kind: "turn-complete",
      elapsedMs: LONG_TURN_NOTIFY_MS,
      toolCalls: 0,
      replyPreview: "Refactored the parser; 3 files changed, tests green"
    });
    expect(out).toEqual({
      message: "Omega — finished: Refactored the parser; 3 files changed, tests green",
      title: "✶ Omega — done",
      bell: false
    });
  });

  it("notifies a quick turn that used ≥1 tool", () => {
    const out = decideTurnNotification({ kind: "turn-complete", elapsedMs: 2_000, toolCalls: 1, replyPreview: "done" });
    expect(out?.message).toBe("Omega — finished: done");
  });

  it("clips the preview to the first 80 chars with an ellipsis", () => {
    const long = "x".repeat(200);
    const out = decideTurnNotification({ kind: "turn-complete", elapsedMs: 60_000, toolCalls: 2, replyPreview: long });
    expect(out?.message).toBe(`Omega — finished: ${"x".repeat(NOTIFY_PREVIEW_CHARS)}…`);
  });

  it("flattens a multi-line / control-char reply into one clean line (sanitizer rule reused)", () => {
    const evil = `line one\nline two\ttab${String.fromCharCode(27)}]0;pwned`;
    const out = decideTurnNotification({ kind: "turn-complete", elapsedMs: 20_000, toolCalls: 0, replyPreview: evil });
    expect(out?.message).toBe("Omega — finished: line one line two tab ]0;pwned");
  });

  it("omits the preview colon when the turn produced no text", () => {
    const out = decideTurnNotification({ kind: "turn-complete", elapsedMs: 15_000, toolCalls: 3, replyPreview: "   " });
    expect(out?.message).toBe("Omega — finished");
    expect(out?.title).toBe("✶ Omega — done");
  });

  it("notifies a failed long turn with the classified headline, no title, no bell", () => {
    const out = decideTurnNotification({
      kind: "turn-failed",
      elapsedMs: 45_000,
      toolCalls: 0,
      headline: "the AI provider is rate-limiting or overloaded right now."
    });
    expect(out).toEqual({
      message: "Omega — turn failed: the AI provider is rate-limiting or overloaded right now.",
      bell: false
    });
    expect(out?.title).toBeUndefined();
  });

  it("notifies a failed quick turn when it already ran a tool (side effects happened)", () => {
    const out = decideTurnNotification({ kind: "turn-failed", elapsedMs: 800, toolCalls: 2, headline: "" });
    expect(out?.message).toBe("Omega — turn failed");
  });

  it("always notifies an approval, keeping priority + bell (unchanged K7 copy)", () => {
    const out = decideTurnNotification({ kind: "approval", command: "rm -rf ./dist" });
    expect(out).toEqual({
      message: "Omega needs approval: rm -rf ./dist",
      title: "● Omega — action required",
      bell: true
    });
  });
});

describe("decideTurnNotification (W2-15 routed events)", () => {
  it("notifies a done background lane with the task preview, no title, no bell", () => {
    const out = decideTurnNotification({ kind: "lane-settled", laneId: "bg-1", status: "done", task: "scan the repo" });
    expect(out).toEqual({ message: "Omega — background bg-1 done: scan the repo", bell: false });
  });

  it("notifies a failed lane and omits the colon when the task text is empty", () => {
    expect(decideTurnNotification({ kind: "lane-settled", laneId: "bg-2", status: "failed", task: "  " })?.message)
      .toBe("Omega — background bg-2 failed");
  });

  it("stays silent for a cancelled lane (operator-initiated — they're at the keyboard)", () => {
    expect(decideTurnNotification({ kind: "lane-settled", laneId: "bg-3", status: "cancelled", task: "x" })).toBeUndefined();
  });

  it("notifies a fired schedule with the prompt preview, clipped like every other preview", () => {
    const out = decideTurnNotification({ kind: "schedule-fired", taskId: "sch-1", prompt: "p".repeat(200) });
    expect(out?.message).toBe(`Omega — schedule fired: ${"p".repeat(NOTIFY_PREVIEW_CHARS)}…`);
    expect(out?.bell).toBe(false);
    expect(out?.title).toBeUndefined();
  });

  it("notifies merge-pending with the real /merge-task review command", () => {
    const out = decideTurnNotification({ kind: "merge-pending", taskId: "bg-7" });
    expect(out).toEqual({
      message: "Omega — merge pending: bg-7 finished in its worktree — review with /merge-task bg-7",
      bell: false
    });
  });

  it("flattens control characters out of lane/schedule text (same sanitizer rule)", () => {
    const out = decideTurnNotification({
      kind: "schedule-fired",
      taskId: "sch-2",
      prompt: `run\nthe ${String.fromCharCode(27)}]0;evil deploy`
    });
    expect(out?.message).toBe("Omega — schedule fired: run the ]0;evil deploy");
  });
});

describe("per-event toggles (W2-15)", () => {
  it("suppresses an event whose toggle is off — including approvals", () => {
    expect(decideTurnNotification(
      { kind: "turn-complete", elapsedMs: 60_000, toolCalls: 2, replyPreview: "done" },
      { "turn-complete": false }
    )).toBeUndefined();
    expect(decideTurnNotification(
      { kind: "approval", command: "rm -rf ./dist" },
      { approval: false }
    )).toBeUndefined();
    expect(decideTurnNotification(
      { kind: "lane-settled", laneId: "bg-1", status: "done", task: "t" },
      { "lane-settled": false }
    )).toBeUndefined();
  });

  it("missing toggle keys mean ON (defaults never narrow delivery)", () => {
    expect(notifyEventEnabled("merge-pending", {})).toBe(true);
    expect(notifyEventEnabled("merge-pending", undefined)).toBe(true);
    expect(notifyEventEnabled("merge-pending", { "merge-pending": false })).toBe(false);
    const out = decideTurnNotification(
      { kind: "approval", command: "npm publish" },
      { "turn-complete": false }
    );
    expect(out?.message).toBe("Omega needs approval: npm publish");
  });

  it("lists every event kind exactly once (the /notifications toggle surface iterates this)", () => {
    expect(NOTIFY_EVENT_KINDS).toEqual([
      "turn-complete", "turn-failed", "approval", "lane-settled", "schedule-fired", "merge-pending"
    ]);
    expect(new Set(NOTIFY_EVENT_KINDS).size).toBe(NOTIFY_EVENT_KINDS.length);
  });
});

describe("turnFailureHeadline", () => {
  it("keeps only the first line of the decorated error and drops the 'Message failed:' prefix", () => {
    const decorated = decorateTurnError("429 too many requests");
    expect(turnFailureHeadline(decorated)).toBe("the AI provider is rate-limiting or overloaded right now.");
  });

  it("withholds an unclassified message, including a benign one", () => {
    expect(turnFailureHeadline(decorateTurnError("weird provider hiccup"))).toBe("");
  });

  it.each([decorateTurnError, formatTuiTurnError])("uses the existing generic notification when the unclassified cause is withheld", (decorate) => {
    const headline = turnFailureHeadline(decorate("weird provider hiccup"));
    const out = decideTurnNotification({ kind: "turn-failed", elapsedMs: LONG_TURN_NOTIFY_MS, toolCalls: 0, headline });
    expect(out).toEqual({ message: "Omega — turn failed", bell: false });
    expect(out?.message).not.toMatch(/Message failed|\/model|details:|TUI-TURN-001/);
  });

  it("does not extract an unclassified cause from any details line", () => {
    const decorated = formatTuiTurnError('{"error":"provider hiccup", "api_key":"fixture-secret"}');
    const headline = turnFailureHeadline(decorated);
    expect(headline).toBe("");
    expect(headline).not.toMatch(/fixture-secret|\n|TUI-TURN-001/);
  });

  it.each(["", "\ndetails: "])("omits the repeated outcome when no detail is available (%j)", (tail) => {
    const headline = turnFailureHeadline(`Message failed.\nUse /model to choose another model.${tail}\n[TUI-TURN-001]`);
    expect(headline).toBe("");
    expect(decideTurnNotification({ kind: "turn-failed", elapsedMs: LONG_TURN_NOTIFY_MS, toolCalls: 0, headline })?.message)
      .toBe("Omega — turn failed");
  });

  it("withholds a long unclassified cause instead of previewing it", () => {
    const headline = turnFailureHeadline(formatTuiTurnError("x".repeat(200)));
    expect(decideTurnNotification({ kind: "turn-failed", elapsedMs: LONG_TURN_NOTIFY_MS, toolCalls: 0, headline })?.message)
      .toBe("Omega — turn failed");
  });

  it("does not trust legacy or arbitrary plain first-line headlines", () => {
    expect(turnFailureHeadline("Message failed: legacy cause\nFix: existing action")).toBe("");
    expect(turnFailureHeadline("plain cause\nsecondary detail")).toBe("");
  });

  it("never leaks the details tail into the headline", () => {
    const decorated = decorateTurnError("401 unauthorized: invalid api key sk-XYZ");
    expect(turnFailureHeadline(decorated)).not.toContain("sk-XYZ");
    expect(turnFailureHeadline(decorated)).toBe("the AI provider rejected the current credential.");
  });
});

// FH645-1: these are the other turn-failure producers' existing first lines, not raw causes.
// Notification bytes are pinned to the pre-security seal; details never authorize a headline.
const otherClassifiedFailures = [
  {
    name: "host refusal",
    card: formatTuiTurnFailure(new HostRejectedAnswerError("fixture refusal reason")),
    firstLine: "Message failed: omega did not accept the draft answer, so it was withheld.",
    cause: "omega did not accept the draft answer, so it was withheld.",
    message: "Omega — turn failed: omega did not accept the draft answer, so it was withheld.",
  },
  {
    name: "unknown model",
    card: formatTuiTurnError("unknown model fixture-model"),
    firstLine: "Message failed: that model isn't available.",
    cause: "that model isn't available.",
    message: "Omega — turn failed: that model isn't available.",
  },
  {
    name: "sandbox",
    card: formatTuiTurnError("sandbox blocked fixture action"),
    firstLine: "Message failed: the sandbox blocked this action.",
    cause: "the sandbox blocked this action.",
    message: "Omega — turn failed: the sandbox blocked this action.",
  },
  {
    name: "provider recovery",
    card: "Message failed: provider recovery failed after completed tool results.\nCompleted tool result preserved in the turn receipt: 1.\ndetails: fixture recovery reason",
    firstLine: "Message failed: provider recovery failed after completed tool results.",
    cause: "provider recovery failed after completed tool results.",
    message: "Omega — turn failed: provider recovery failed after completed tool results.",
  },
  ...["0", "1", "2", "01", "123456789012345678901234567890"].map((count) => {
    const firstLine = `Message stopped: an independent check rejected the final answer after ${count} repair ${count === "1" ? "attempt" : "attempts"}.`;
    return {
      name: `verification exhausted (${count})`,
      card: formatTuiTurnError(`Adversarial verification rejected the final solution after ${count} repair retries: fixture flaw`),
      firstLine,
      cause: firstLine,
      message: `Omega — turn failed: ${firstLine.slice(0, 80).trimEnd()}…`,
    };
  }),
];

describe("FH645-1 closed turn-failure headline decision table", () => {
  it.each(otherClassifiedFailures)("preserves seal notification and eligibility: $name", ({ card, firstLine, cause, message }) => {
    expect(card.split("\n")[0]).toBe(firstLine);
    expect(turnFailureHeadline(card)).toBe(cause);
    expect(turnFailureHeadline(firstLine)).toBe(cause);
    expect(turnFailureHeadline(`${firstLine}\ndetails: password=fixture multi word secret`)).toBe(cause);
    for (const elapsedMs of [0, LONG_TURN_NOTIFY_MS - 1, LONG_TURN_NOTIFY_MS, LONG_TURN_NOTIFY_MS + 1]) {
      for (const toolCalls of [0, 1, 2]) {
        const event = { kind: "turn-failed" as const, elapsedMs, toolCalls, headline: turnFailureHeadline(card) };
        const expected = elapsedMs >= LONG_TURN_NOTIFY_MS || toolCalls >= 1 ? { message, bell: false } : undefined;
        for (const toggles of [undefined, {}, { "turn-failed": true }, { "turn-complete": false }]) {
          expect(decideTurnNotification(event, toggles)).toEqual(expected);
        }
        expect(decideTurnNotification(event, { "turn-failed": false })).toBeUndefined();
      }
    }
  });

  it.each(otherClassifiedFailures)("rejects raw-bearing or inexact first lines: $name", ({ firstLine }) => {
    for (const forged of [
      ` ${firstLine}`, `${firstLine} `, `${firstLine}\r`, `${firstLine} password=fixture multi word secret`,
      `${firstLine.slice(0, -1)} password=fixture multi word secret.`,
    ]) {
      const headline = turnFailureHeadline(`${forged}\ndetails: fixture cause`);
      expect(headline).toBe("");
      expect(decideTurnNotification({ kind: "turn-failed", elapsedMs: LONG_TURN_NOTIFY_MS, toolCalls: 0, headline }))
        .toEqual({ message: "Omega — turn failed", bell: false });
    }
  });

  it.each([
    "fixture multi word secret", "1 password=fixture", "-1", "1.5", "1e2", "+1", "１",
  ])("does not treat a raw verification count as a classified headline: %s", (count) => {
    expect(turnFailureHeadline(`Message stopped: an independent check rejected the final answer after ${count} repair attempts.`)).toBe("");
  });

  it.each(["1 repair attempts", "2 repair attempt"])("requires the producer's exact verification grammar: %s", (fragment) => {
    expect(turnFailureHeadline(`Message stopped: an independent check rejected the final answer after ${fragment}.`)).toBe("");
  });
});
