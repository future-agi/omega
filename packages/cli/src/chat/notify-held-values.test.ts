import { afterEach, describe, expect, it, vi } from "vitest";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { createNotifyRouter } from "./notify-sinks.js";
import { safeTuiText } from "./tui/error-safety.js";
import type { TuiNotifyDecision, TuiNotifyEvent } from "./tui/notify-policy.js";

const VALUE = "Fixture7Value9Without3Prefix5Here"; // made up

/** What the terminal and a notification hook get for `event`. */
function notified(event: TuiNotifyEvent): { readonly terminal: string; readonly hook: string } {
  const decisions: TuiNotifyDecision[] = [];
  const hooks: string[] = [];
  createNotifyRouter({
    loadSettings: () => ({
      events: { "schedule-fired": true, "lane-settled": true },
      notifyCommand: ["true"],
    }),
    writeTerminal: (decision) => decisions.push(decision),
    runHook: (_argv, payload) => hooks.push(payload),
  })(event);
  return {
    terminal: decisions.map((decision) => `${decision.title ?? ""} ${decision.message}`).join("\n"),
    hook: hooks.join("\n"),
  };
}

const events = (text: string): TuiNotifyEvent[] => [
  { kind: "turn-complete", elapsedMs: 60_000, toolCalls: 1, replyPreview: text },
  { kind: "turn-failed", elapsedMs: 60_000, toolCalls: 1, headline: text },
  { kind: "approval", command: text },
  { kind: "lane-settled", laneId: "bg-1", status: "done", task: text },
  { kind: "schedule-fired", taskId: "s-1", prompt: text },
];

afterEach(() => vi.unstubAllEnvs());
describe("a notification hides the keys that the answer on the screen hides", () => {
  it.each(["", "\u200b"])("a key this chat knows, with %j inside", (hidden) => {
    registerHeldSecretValues([VALUE]);
    for (const event of events(`My key is ${VALUE.slice(0, 9)}${hidden}${VALUE.slice(9)} ok`)) {
      const { terminal, hook } = notified(event);
      expect(terminal, event.kind).toContain("My key is [redacted-key]");
      expect(hook, event.kind).toContain("My key is [redacted-key]");
      for (const text of [terminal, hook])
        expect(text, event.kind).not.toContain(VALUE.slice(9, 20));
    }
    expect(safeTuiText(`My key is ${VALUE} ok`)).toBe("My key is [redacted-key] ok");
  });

  it("a key that the end of the preview would cut", () => {
    registerHeldSecretValues([VALUE]);
    const text = `${"word ".repeat(13)}${VALUE} and more`;
    expect(notified(events(text)[0]!).terminal).not.toContain(VALUE.slice(0, 6));
  });

  it("a longer value from the environment that holds such a key goes as a whole", () => {
    registerHeldSecretValues([VALUE]);
    vi.stubEnv("SERVICE_API_KEY", `Outer8Part2Of4It:${VALUE}@Rest6Of1It9Too`);
    for (const event of events(`It is Outer8Part2Of4It:${VALUE}@Rest6Of1It9Too ok`)) {
      const { terminal, hook } = notified(event);
      for (const text of [terminal, hook])
        expect(text, event.kind).not.toMatch(/Outer8|Fixture7|Rest6/u);
      expect(hook, event.kind).toContain("[redacted");
    }
  });
  it.each(["Authorization: Bearer ", ["sk", "ant", "api03", ""].join("-")])(
    "a longer value that is known by its form (%s) goes as a whole",
    (start) => {
      registerHeldSecretValues([VALUE]);
      for (const event of events(`${start}${VALUE}Rest6Of1It9Too`)) {
        const { terminal, hook } = notified(event);
        for (const text of [terminal, hook])
          expect(text, event.kind).not.toMatch(/Fixture7|Rest6/u);
      }
    },
  );
  it("ordinary text and paths stay", () => {
    registerHeldSecretValues([VALUE]);
    const text = "Fixed the Fixture in /home/dev/app/src/a.ts";
    expect(notified(events(text)[0]!).terminal).toContain(`finished: ${text}`);
  });
});
