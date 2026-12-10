// owner, repo, goal, proposalId and now are sealed into the receipt; repoRoot and base reach only
// the proposer and the grader; the chain link defaults to the genesis anchor; no proposal, no receipt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH, computeSelfImproveReceiptHash } from "@omega/core";
import { main } from "./receipt.ts";

test("the receipt seals the identity fields and the injected clock", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { graded, idle } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'proposer saw: "fewer failed order lookups" in /path/to/support-bot, against main',
    "grader saw: improve/retry against main",
    'receipt: acme/support-bot, "fewer failed order lookups", proposal-42, 2026-09-25T06:00:00.000Z',
    "receipt fields: protocol, owner, repo, goal, proposalId, proposalHash, verdict, grade, gradedAt, " +
      "prevReceiptHash, receiptHash",
    "a proposer that returns nothing: proposal_failed"
  ]);
  assert.equal(graded.kind, "graded");
  if (graded.kind !== "graded") return;
  assert.equal(graded.receipt.proposalHash, "sha256:9f2c1e");
  assert.equal(graded.receipt.prevReceiptHash, OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH);
  assert.equal(computeSelfImproveReceiptHash(graded.receipt), graded.receipt.receiptHash);
  assert.ok(!JSON.stringify(graded.receipt).includes("/path/to/support-bot"));
  assert.deepEqual(idle, { kind: "proposal_failed" });
});
