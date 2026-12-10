import { describe, expect, it } from "vitest";

import {
  SUBMITTED_TURN_POST_ANSWER_AUDIT_BUDGET_PROTOCOL,
  SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS,
  SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS,
  SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS_ENV,
  SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_TOTAL_CONTEXT_CHARS,
  createSubmittedTurnPostAnswerAuditBudget,
  resolveSubmittedTurnPostAnswerAuditMaxModelCalls,
  submittedTurnPostAnswerAuditBudgetExhaustedReceipt,
} from "./automatic-continuation-budget.js";

function contextWithSerializedChars(chars: number): { readonly input: string } {
  const emptyEnvelopeChars = JSON.stringify({ input: "" }).length;
  if (chars < emptyEnvelopeChars) throw new Error("fixture context is smaller than its JSON envelope");
  return { input: "x".repeat(chars - emptyEnvelopeChars) };
}

describe("submitted-turn post-answer audit budget", () => {
  it("admits two bounded audit model calls and rejects every later gate in that submitted turn", () => {
    const budget = createSubmittedTurnPostAnswerAuditBudget();
    const first = budget.admit({ input: "a".repeat(26_800), history: [] });
    const second = budget.admit({ input: "b".repeat(26_800), history: [] });
    const third = budget.admit({ input: "third", history: [] });

    expect(first.admitted).toBe(true);
    expect(second.admitted).toBe(true);
    expect(third).toMatchObject({ admitted: false, reason: "model-call-limit" });
    expect(third.snapshot).toMatchObject({
      protocol: SUBMITTED_TURN_POST_ANSWER_AUDIT_BUDGET_PROTOCOL,
      modelCalls: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS,
      maxModelCalls: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS,
      maxContextChars: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS,
      maxTotalContextChars: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_TOTAL_CONTEXT_CHARS,
      denied: 1,
    });
    expect(third.snapshot.contextChars).toBeLessThan(
      SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS,
    );
  });

  it("counts admission before dispatch, so a failed provider call cannot release its slot", () => {
    const budget = createSubmittedTurnPostAnswerAuditBudget();
    expect(budget.admit({ input: "first attempt" }).admitted).toBe(true);
    // The caller's provider fails here. There is intentionally no rollback API.
    expect(budget.admit({ input: "second attempt" }).admitted).toBe(true);
    expect(budget.admit({ input: "third attempt" })).toMatchObject({
      admitted: false,
      reason: "model-call-limit",
    });
  });

  it("fails closed before dispatch when cumulative serialized context exceeds the bound", () => {
    const budget = createSubmittedTurnPostAnswerAuditBudget({ maxContextChars: 20 });
    const admission = budget.admit({ input: "this envelope is too large" });
    expect(admission).toMatchObject({ admitted: false, reason: "context-char-limit" });
    expect(admission.snapshot.modelCalls).toBe(0);
    expect(createSubmittedTurnPostAnswerAuditBudget({ maxContextChars: 999_999 }).snapshot().maxContextChars)
      .toBe(SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS);
  });

  it("rejects a large non-final audit when its reserved finalizer would exceed the cumulative ceiling", () => {
    const budget = createSubmittedTurnPostAnswerAuditBudget();
    expect(budget.admit(contextWithSerializedChars(1_100)).admitted).toBe(true);

    const admission = budget.admit(
      contextWithSerializedChars(53_000),
      { reserveContextChars: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS },
    );

    expect(admission).toMatchObject({ admitted: false, reason: "context-char-limit" });
    expect(admission.snapshot).toMatchObject({
      modelCalls: 1,
      contextChars: 1_100,
      maxTotalContextChars: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_TOTAL_CONTEXT_CHARS,
      denied: 1,
    });
  });

  it("admits a bounded non-final reservation and then a near-ceiling final audit", () => {
    const budget = createSubmittedTurnPostAnswerAuditBudget();
    const nonFinal = budget.admit(
      contextWithSerializedChars(26_000),
      { reserveContextChars: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS },
    );
    const final = budget.admit(contextWithSerializedChars(53_000));

    expect(nonFinal).toMatchObject({ admitted: true, contextChars: 26_000 });
    expect(final).toMatchObject({ admitted: true, contextChars: 53_000 });
    expect(final.snapshot).toMatchObject({
      modelCalls: 2,
      contextChars: 79_000,
      maxContextChars: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS,
      maxTotalContextChars: SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_TOTAL_CONTEXT_CHARS,
      denied: 0,
    });
  });

  it("enforces the per-call hard ceiling independently of cumulative capacity", () => {
    const budget = createSubmittedTurnPostAnswerAuditBudget();
    const admission = budget.admit(
      contextWithSerializedChars(SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS + 1),
    );

    expect(admission).toMatchObject({ admitted: false, reason: "context-char-limit" });
    expect(admission.snapshot).toMatchObject({ modelCalls: 0, contextChars: 0, denied: 1 });
  });

  it("allows operators to lower or disable the ceiling, never raise it", () => {
    expect(resolveSubmittedTurnPostAnswerAuditMaxModelCalls({})).toBe(2);
    expect(resolveSubmittedTurnPostAnswerAuditMaxModelCalls({
      [SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS_ENV]: "0",
    })).toBe(0);
    expect(resolveSubmittedTurnPostAnswerAuditMaxModelCalls({
      [SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS_ENV]: "99",
    })).toBe(2);
    expect(resolveSubmittedTurnPostAnswerAuditMaxModelCalls({
      [SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS_ENV]: "invalid",
    })).toBe(2);
  });

  it("renders an aggregate payload-free exhaustion receipt", () => {
    const budget = createSubmittedTurnPostAnswerAuditBudget({ maxModelCalls: 0 });
    const admission = budget.admit({ task: "sensitive prompt", answer: "sensitive answer" });
    const receipt = submittedTurnPostAnswerAuditBudgetExhaustedReceipt(admission.snapshot);
    expect(receipt).toContain("Post-answer audit budget exhausted for this submitted turn");
    expect(receipt).toContain("current draft were preserved");
    expect(receipt).not.toContain("sensitive prompt");
    expect(receipt).not.toContain("sensitive answer");
  });
});
