import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./promotion-queue.ts";

test("proposals merge, only a named person decides, and every decision is a chained receipt", async (t) => {
  t.mock.method(console, "log", () => {});
  const { candidate, refused, againRefused, noTenant, approved, receipts } = await main();
  assert.equal(candidate?.occurrences, 30);
  assert.deepEqual(refused, {
    "agent approves": "memory_review_requires_human",
    "person with no id": "memory_review_identity_missing"
  });
  assert.equal(againRefused, "memory_promotion_invalid_state", "an approved candidate must be reopened first");
  assert.equal(noTenant, "memory_promotion_tenant_missing", "an org-scoped record needs an orgId");
  assert.equal(approved.candidate.status, "approved");
  assert.equal("status" in approved, false, "decide returns { candidate, receipt }");
  assert.equal(approved.candidate.approvedContent, "Vendor invoices above 50,000 USD need a second approver from finance.");
  assert.deepEqual(receipts.map((receipt) => [receipt.verdict, receipt.decidedBy.role]), [
    ["request_changes", "controller"], ["approve", "controller"]
  ]);
  assert.equal(receipts[1]?.prevHash, receipts[0]?.entryHash);
});
