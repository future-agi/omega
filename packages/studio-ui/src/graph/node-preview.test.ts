// What a card says a step did (STUDIO-10X §6.5 "Line 2 after the node ran", calm rules 9, 12 and 15), read from the
// records core writes (`packages/core/src/workflow.ts`, executeWaitNode, executeApprovalNode, waitingState): a wait or
// approval that still waits says what it asks, never the record it waits with; an answered wait reads as its answer
// and a decided approval as the decision, on its own card and on any card its record reaches (an output node); and
// no line ever carries a runtime id or a raw JSON record.
import { describe, expect, it } from "vitest";
import { errorLine, previewLine, resultLine, shorten, valueLine, plainWords } from "./node-preview.js";
import { gedge, gnode, graphDoc, PAIR, step } from "./map-test-runs.js";

const WAIT = graphDoc([gnode("input", "input"), gnode("plan", "wait", { label: "Plan" }), gnode("final", "output")],
  [gedge("input", "plan"), gedge("plan", "final")]);
const NONE: ReadonlySet<string> = new Set();
const QUESTION = "Which plan should the customer move to?";
const ID_OR_JSON = /[{}]|nodeId|resumeKey|approvalId|"kind"/;

/** A step that waits, as core records it: `status: "waiting"`, `waiting` and `output: { waiting }`. */
function waitingStep(nodeId: string, kind: "wait" | "approval" | "agent", waiting: Record<string, unknown>) {
  return step(nodeId, kind, 1, { waiting }, { status: "waiting", endedAt: null, waiting });
}

const approvalWaiting = (nodeId: string, reason: string) => ({
  kind: "approval", nodeId, label: nodeId, reason, approvalId: nodeId, input: { order: "A-9" }
});

describe("a step that still waits", () => {
  it("an approval says what it asks (its declared reason), never its runtime record", () => {
    const refund = waitingStep("refund", "approval", approvalWaiting("refund", "Refund over $100 needs a person."));
    const line = previewLine(refund as never, PAIR, NONE)!;
    expect(line.short).toBe("Refund over $100 needs a person.");
    expect(line.full).not.toMatch(ID_OR_JSON);
  });

  it("a wait says the question it asks; a long one is cut with its whole text kept for the title", () => {
    const plan = waitingStep("plan", "wait", { kind: "wait", nodeId: "plan", label: "Plan", reason: QUESTION, resumeKey: "plan-change", input: { q: 1 } });
    expect(previewLine(plan as never, WAIT, NONE)?.short).toBe(QUESTION);
    const long = "Which plan should the customer move to, given the seats they asked for in their last three messages?";
    const cut = previewLine(waitingStep("plan", "wait", { kind: "wait", nodeId: "plan", reason: long }) as never, WAIT, NONE)!;
    expect(cut.short.endsWith("…")).toBe(true);
    expect(cut.full).toBe(long);
  });

  it("with no reason, or on a step of another kind, the record says nothing and the card keeps saying what the node is", () => {
    expect(previewLine(waitingStep("plan", "wait", { kind: "wait", nodeId: "plan", resumeKey: "k" }) as never, WAIT, NONE)).toBeUndefined();
    // An agent step held by a handoff approval: its reason names agents and config keys, so the card says what it is.
    const handoff = waitingStep("reply", "agent", approvalWaiting("reply", "Handoff from triage to billing requires approval (handoffPolicies requireApproval)."));
    expect(previewLine(handoff as never, PAIR, NONE)).toBeUndefined();
    // A waiting record whose `waiting` sits only in its output reads the same.
    const only = step("refund", "approval", 1, { waiting: approvalWaiting("refund", "Needs a person.") }, { status: "waiting" });
    expect(previewLine(only as never, PAIR, NONE)?.short).toBe("Needs a person.");
  });
});

describe("a person's step once decided", () => {
  it("an answered wait reads as its answer; the output node that carries its record reads the same, never kind: \"wait\"", () => {
    const answered = { kind: "wait", nodeId: "plan", resumeKey: "plan-change", resumed: true, value: { plan: "pro", seats: 3 }, input: { q: 1 } };
    expect(previewLine(step("plan", "wait", 1, answered) as never, WAIT, NONE)?.short).toBe('plan: "pro" · seats: 3');
    const final = previewLine(step("final", "output", 2, answered) as never, WAIT, NONE)!;
    expect(final.short).toBe('plan: "pro" · seats: 3');
    expect(final.full).not.toMatch(ID_OR_JSON);
    expect(valueLine(JSON.stringify(answered))).toBe('plan: "pro" · seats: 3');
    expect(valueLine({ ...answered, value: "Move them to pro" })).toBe("Move them to pro");
  });

  it("an approval reads as the decision in words, with the person's reason; its record reads the same wherever it goes", () => {
    const approved = { kind: "approval", nodeId: "refund", approvalId: "refund", approved: true, input: { order: "A-9" } };
    expect(previewLine(step("refund", "approval", 1, approved) as never, PAIR, NONE)?.short).toBe("✓ Approved");
    const rejected = { ...approved, approved: false, reason: "Discount is too high" };
    expect(previewLine(step("discount", "approval", 1, rejected) as never, PAIR, NONE)?.short).toBe("✕ Rejected: Discount is too high");
    expect(previewLine(step("final", "output", 2, rejected) as never, PAIR, NONE)?.short).toBe("✕ Rejected: Discount is too high");
  });

  it("a record that merely has a kind field is the step's own data, read as written", () => {
    expect(valueLine({ kind: "refund", amount: 120 })).toBe('kind: "refund"');
  });
});

describe("runtime ids never preview a step", () => {
  it("skips id keys for the first plain field", () => {
    expect(valueLine({ nodeId: "n1", resumeKey: "k", approvalId: "a", runId: "r", total: 3 })).toBe("total: 3");
    expect(resultLine({ id: "c1", callId: "x", orderId: "A-1001", item: "Shoes" })).toBe("A-1001 · Shoes");
  });

  it("a failed step has no preview; its first error line is its own line", () => {
    const failed = step("settle", "tool", 2, null, { status: "failed", error: "\nSettle refused: discount rejected\n  at settle" });
    expect(previewLine(failed as never, PAIR, NONE)).toBeUndefined();
    expect(errorLine(failed as never)?.short).toBe("Settle refused: discount rejected");
  });

  it("shortens at a word break near the limit", () => {
    expect(shorten("short").short).toBe("short");
    const cut = shorten("The order shipped on the twelfth and is held at the depot near the customer");
    expect(cut.short.length).toBeLessThanOrEqual(48);
    expect(cut.short.endsWith("…")).toBe(true);
  });
});

describe("plainWords (a card's line 2 reads markdown as the words it shows)", () => {
  it("drops emphasis, code, heading and list marks and a link's address; leaves ids and plain text alone", () => {
    expect(plainWords("**Answer:** Yes, Acme should offer free returns.")).toBe("Answer: Yes, Acme should offer free returns.");
    expect(plainWords("## Plan\n- one\n2. two\n> quoted")).toBe("Plan\none\ntwo\nquoted");
    expect(plainWords("See [the policy](https://acme.example/returns) and `refund_limit`.")).toBe("See the policy and refund_limit.");
    expect(plainWords("_note_ on order_id A-1001 and 2 * 3")).toBe("note on order_id A-1001 and 2 * 3");
  });
  it("is what a card's preview shows", () => {
    expect(valueLine({ content: "**Answer:** Yes" })).toBe("Answer: Yes");
  });
});

