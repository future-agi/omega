// A person's wait answer or approval decision reads as a sentence, never as the runtime's record.
import { describe, expect, it } from "vitest";
import { answerShape, answerText } from "./answer-shape.js";

// The sentence is the text; its labelled fields follow it (answer-shape.ts), so the sentence is the first line.
const text = (output: unknown) => answerText(answerShape(output)).split("\n")[0];

describe("a decided step reads as a sentence", () => {
  it("an approval with a reason", () => {
    expect(text({ kind: "approval", nodeId: "review", label: "Review", approvalId: "review", approved: true, reason: "Looks right.", input: {} }))
      .toBe("You approved Review: “Looks right.”");
  });
  it("a rejection without a reason", () => {
    expect(text({ kind: "approval", nodeId: "refund-gate", approvalId: "x", approved: false })).toBe("You rejected Refund gate.");
  });
  it("a chosen list", () => {
    expect(text({ kind: "wait", nodeId: "pick", resumeKey: "k", resumed: true, value: ["refund", "discount"], input: null })).toBe("You chose refund and discount.");
  });
  it("an answered form", () => {
    expect(text({ kind: "wait", nodeId: "plan", resumeKey: "plan-change", resumed: true, value: { plan: "pro", seats: 3 }, input: {} }))
      .toBe("You answered: Plan — Pro. Seats — 3.");
  });
  it("names every field by the question's own labels when the record carries them", () => {
    const answerSchema = { properties: { plan: { title: "Plan", oneOf: [{ const: "pro", title: "Pro (monthly)" }] }, seats: { title: "Seats" }, ok: { title: "Confirmed" } } };
    expect(text({ kind: "wait", nodeId: "plan", value: { plan: "pro", seats: 5, ok: true }, answerSchema }))
      .toBe("You answered: Plan — Pro (monthly). Seats — 5. Confirmed — Yes.");
  });
  it("a key in words when no title is known", () => {
    expect(text({ kind: "wait", nodeId: "n", value: { seatCount: 5, billing_note: "annual, paid" } })).toBe("You answered: Seat count — 5. Billing note — annual, paid.");
  });
  it("shows no runtime id, no key and no empty input", () => {
    const shown = text({ kind: "wait", nodeId: "plan", resumeKey: "plan-change", resumed: true, value: "pro", input: {} });
    expect(shown).toBe("You answered Plan: “pro”");
    expect(shown).not.toMatch(/nodeId|approvalId|resumeKey|input|resumed/);
  });
});
