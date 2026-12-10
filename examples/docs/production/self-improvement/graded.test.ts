// runGradedSelfImprove: accepted only when the grader passes it and it does not score below the
// baseline; receipts chain, and an edit anywhere breaks the chain; one object cannot be both ports.
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertGraderIsIndependent, runGradedSelfImprove, verifySelfImproveReceiptChain } from "@omega/core";
import { main } from "./graded.ts";

test("a win is accepted and a regression refused, each with a chained receipt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, second } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "attempt 1: pass (0.8 -> 0.9)",
    "attempt 2: fail (0.8 -> 0.7)",
    "receipt chain: ok true, 2 receipts"
  ]);
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false);
  assert.equal(first.receipt.gradedAt, "2026-09-25T06:00:00.000Z");
  const edited = { ...second.receipt, verdict: "pass" as const };
  assert.deepEqual(verifySelfImproveReceiptChain([first.receipt, edited]), {
    ok: false, checked: 1, brokenAtIndex: 1, reason: "content_hash_mismatch"
  });
});

test("a grader that is the proposer is refused; no proposal means no receipt", async () => {
  const both = { propose: async () => undefined, grade: async () => ({ pass: true, baselineFitness: 0, candidateFitness: 1, evidence: "" }) };
  assert.throws(() => assertGraderIsIndependent(both, both), /NOT independent of the proposer/);
  const outcome = await runGradedSelfImprove({
    owner: "a", repo: "r", goal: "g", repoRoot: "/tmp", base: "main",
    proposer: { propose: async () => undefined },
    grader: { grade: async () => ({ pass: true, baselineFitness: 0, candidateFitness: 1, evidence: "" }) }
  });
  assert.deepEqual(outcome, { kind: "proposal_failed" });
});
