// Each DualProcessPolicy field changes which path answers, and a failed `verify` escalates a fast
// answer to the slow path. No request reaches the vendor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { installReplayFetch } from "@omega/core/testing";
import { main } from "./dual-process-policy.ts";

test("each policy field and verify decide the path", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const replay = installReplayFetch({ exchanges: [] });
  try {
    await main();
    assert.equal(replay.requests.length, 0);
  } finally {
    replay.restore();
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "default thresholds           fast (routine_low_risk)",
    "noveltyThreshold 0.4         slow (high_novelty)",
    "confidenceThreshold 0.8      slow (low_confidence)",
    "escalateOnUnknownConfidence  slow (unknown_confidence_escalate)",
    "escalateOnHighRisk false     fast (routine_low_risk)",
    "verify fails                 slow (routine_low_risk, escalated)"
  ]);
});
