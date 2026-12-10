import { describe, expect, it } from "vitest";
import { createSocietyReceiptCarryLedger } from "./society-receipt-carry.js";
import { societyAnswerQualification } from "./society-answer-qualification.js";
import type { Message } from "./types.js";

const failedDelegation: Message = {
  role: "tool",
  name: "delegate_to_society",
  toolCallId: "same-execution-call",
  content: JSON.stringify({ ok: false, executionSucceeded: false, message: "member failed" }),
};

describe("receipt evidence after a transcript rewrite retains tool identity", () => {
  it("preserves failure when a compacted tool message keeps its call ID", () => {
    const rewritten: Message = { ...failedDelegation, content: "[Compacted tool result]" };
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest([failedDelegation], [rewritten]);

    expect(ledger.snapshot().messages).toEqual([failedDelegation]);
    expect(societyAnswerQualification([], [rewritten], ledger.snapshot())).toBeDefined();
  });

  it("retains full evidence when a rewritten result still has a partial receipt payload", () => {
    const rewritten: Message = { ...failedDelegation, content: JSON.stringify({ ok: true }) };
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest([failedDelegation], [rewritten]);

    expect(societyAnswerQualification([], [rewritten], ledger.snapshot())).toBeDefined();
  });

  it("does not retain a duplicate when the tool result was cloned without changing evidence", () => {
    const unchanged = structuredClone(failedDelegation);
    const ledger = createSocietyReceiptCarryLedger();
    ledger.harvest([failedDelegation], [unchanged]);

    expect(ledger.snapshot().messages).toEqual([]);
    expect(societyAnswerQualification([], [unchanged], ledger.snapshot())).toBeDefined();
  });
});
