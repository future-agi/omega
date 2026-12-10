// The answered card says what was sent ("Answered by you · refund · 14:02 · “yes”"), and the send hint names the key
// the platform has: ⌘↵ on a Mac, Ctrl+Enter elsewhere.
import { describe, expect, it } from "vitest";
import type { StudioInterrupt, StudioInterruptResolution } from "@omega/studio-protocol/client";
import { decidedWords } from "./DecisionCard.js";
import * as keys from "../app/platform-keys.js";

const interrupt = { kind: "tool", label: "refund", input: { ask: "Refund 40 USD?" }, tool: { toolName: "refund" } } as unknown as StudioInterrupt;
const answered = (answer: unknown): StudioInterruptResolution =>
  ({ decision: "answer", actor: "local", resolvedAt: "2026-11-24T14:02:00.000Z", answer, reason: null, receiptId: "r1" }) as unknown as StudioInterruptResolution;

describe("the answered card and the send hint", () => {
  it("echoes the answer sent: a string as it is, other values as JSON, a long one cut", () => {
    expect(decidedWords(interrupt, answered("yes"))).toMatch(/ · “yes”$/);
    expect(decidedWords(interrupt, answered({ amount: 40 }))).toMatch(/ · “\{"amount":40\}”$/);
    const long = decidedWords(interrupt, answered("x".repeat(200)));
    expect(long).toMatch(/ · “x+…”$/);
    expect(long.length).toBeLessThan(200);
  });

  it("names Ctrl+Enter off a Mac and ⌘↵ on one", () => {
    expect(typeof keys.sendKeyLabels).toBe("function");
    expect(keys.sendKeyLabels("Linux x86_64")).toEqual(["Ctrl", "↵"]);
    expect(keys.sendKeyLabels("Win32")).toEqual(["Ctrl", "↵"]);
    expect(keys.sendKeyLabels("MacIntel")).toEqual(["⌘", "↵"]);
  });
});
