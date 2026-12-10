// How each decision form reads: booleans as given, the string "approved" (or "true") as approved
// and any other string as rejected with the string as the reason, and an object's `approved` (or
// `status: "approved"`) with its reason and metadata. With no edge routing on the decision, a
// rejection fails the run, and the run's output is the rejection error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./decision.ts";

test("approvalId, reason and the accepted decision forms", async () => {
  const { waiting, outputs } = await main();
  const pending = (waiting.output as { waiting: { approvalId: string; reason: string } }).waiting;
  assert.deepEqual([pending.approvalId, pending.reason], ["refund-over-limit", "Refunds over 500 USD."]);
  const read = outputs.map((output) => {
    if (typeof (output as { error?: unknown }).error === "string") return { error: (output as { error: string }).error };
    const { approved, reason, metadata } = output as { approved: boolean; reason?: string; metadata?: object };
    return { approved, ...(reason !== undefined ? { reason } : {}), ...(metadata !== undefined ? { metadata } : {}) };
  });
  assert.deepEqual(read, [
    { approved: true },
    { error: "Approval refund-over-limit was rejected." },
    { approved: true, reason: "approved" },
    { error: "Approval refund-over-limit was rejected: not this time" },
    { approved: true, reason: "Under the monthly cap.", metadata: { reviewer: "maria" } },
    { error: "Approval refund-over-limit was rejected: Duplicate refund." },
    { approved: true }
  ]);
});
