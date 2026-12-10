// at and metadata: stamped on the result and its gate record; the decision and fingerprints do not
// depend on the time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAgentSpecModification } from "@omega/core";
import { main } from "./record.ts";

test("at stamps the gate, metadata is copied, and the fingerprint ignores both timestamps", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { applied } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'gate at 2026-09-25T06:05:00.000Z, metadata {"approvedIn":"weekly review"}',
    "same fingerprint a day later: true"
  ]);
  assert.equal(applied.decision, "promote");
  const other = applyAgentSpecModification(applied.rollback.priorSpec, applied.proposal, {
    baseline: { q1: { passed: false } },
    candidate: { q1: { passed: true } },
    metadata: { approvedIn: "another review" }
  });
  assert.equal(other.fingerprint, applied.fingerprint, "metadata does not change the fingerprint");
  assert.equal(applied.proposal.proposedAt, "2026-09-25T06:00:00.000Z");
});
