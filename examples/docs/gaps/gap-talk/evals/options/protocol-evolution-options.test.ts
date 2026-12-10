// The options of planWorkflowCommunicationProtocolEvolution, each by its effect: strictness moves the
// evolved profile's bounds, minEvidenceCount and a missing reviewer make the plan not ready,
// baseProfile is the starting point (its id is replaced), and workflowId, releaseId, policyStatus,
// requireGovernanceReview and metadata reach the planned policy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./protocol-evolution-options.ts";

export const EXPECTED = [
  "failed: workflow.agent.communication_topology",
  "conservative export-comms.evolution: events per route <= 3, fan-out <= 2, density <= 0.5",
  "balanced     export-comms.evolution: events per route <= 3, fan-out <= 2, density <= 0.45",
  "aggressive   export-comms.evolution: events per route <= 2, fan-out <= 1, density <= 0.4",
  "minEvidenceCount 5: ready false; at least 5 failed communication evidence items required",
  "no reviewer: ready false; governance reviewer is required before protocol promotion",
  "review not required: ready true, protocol nightly-export, status promoted, release 2.5, " +
    "team data-platform"
];

test("strictness, minEvidenceCount, baseProfile and the policy fields", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { profiles, needsFive, selfServe } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);

  const by = Object.fromEntries(profiles.map(({ strictness, plan }) => [strictness, plan]));
  const balanced = by["balanced"]!.adaptation!.profile;
  const aggressive = by["aggressive"]!.adaptation!.profile;
  const conservative = by["conservative"]!.adaptation!.profile;
  assert.equal(by["balanced"]!.strictness, "balanced");
  assert.equal(aggressive.maxTopologyEventsPerRoute, balanced.maxTopologyEventsPerRoute! - 1,
    "aggressive lowers a cap by one");
  assert.equal(aggressive.maxTopologyFanout, Math.max(1, balanced.maxTopologyFanout! - 1));
  assert.equal(aggressive.minTopologyPeers, balanced.minTopologyPeers! + 1, "and raises a minimum by one");
  assert.equal(conservative.maxTopologyDensity, 0.5, "conservative keeps a ratio at its baseline");
  assert.equal(balanced.maxTopologyDensity, 0.45, "balanced moves it by 0.05");
  assert.equal(aggressive.maxTopologyDensity, 0.4, "aggressive by 0.1");
  for (const { plan } of profiles) assert.equal(plan.ready, true);

  assert.equal(balanced.id, "export-comms.evolution", "the base profile's id is replaced");
  assert.equal(balanced.maxFanout, 3, "the base profile's own fields are kept");
  assert.equal(by["balanced"]!.protocolId, "export-comms", "protocolId falls back to baseProfile.id");
  assert.equal(by["balanced"]!.materialization?.createInput?.status, "accepted", "policyStatus defaults to accepted");

  assert.equal(needsFive.adaptation?.evidenceCount, 1, "one failed judge is one evidence item");
  assert.equal(needsFive.ready, false);

  assert.equal(selfServe.protocolId, "nightly-export", "then to workflowId");
  const review = selfServe.governanceGates.find((gate) => gate["id"] === "nightly-export.review");
  assert.equal(review?.["required"], false, "requireGovernanceReview: false makes the review gate optional");
  const input = selfServe.materialization?.createInput;
  assert.equal(input?.workflowId, "nightly-export");
  assert.ok(input?.tags?.includes("release-bound"), "a release id tags the policy release-bound");
  assert.equal(input?.metadata?.["team"], "data-platform", "your metadata is kept beside the plan's own");
});
