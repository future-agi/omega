// Two proposals that differ only in case and spacing are one candidate; an agent cannot decide;
// the human's edit is what is stored, at institutional importance, with the approver and the
// hash-chained receipt on the record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./promotion.ts";

test("propose, refuse an agent decision, approve, write", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { decision, record, receipts } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "mpq_0001: pending, proposed 2 times",
    "agent approval refused: memory_review_requires_human",
    "stored: Vendor invoices above 50,000 USD need a second approver from finance.",
    "  scope org/acme, importance 0.95",
    "  approved by dana@acme; decision log intact: true"
  ]);
  assert.equal(decision.candidate.status, "approved");
  assert.equal(receipts.length, 1, "the refused agent decision minted no receipt");
  const institutional = record.metadata?.institutional as Record<string, unknown>;
  assert.equal(institutional.decisionReceiptId, receipts[0]!.id);
  assert.equal(institutional.decisionHash, receipts[0]!.entryHash);
  assert.equal(institutional.occurrences, 2);
  assert.deepEqual(record.tags, ["institutional"]);
});
