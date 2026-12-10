// Protocol evolution from a real multi-team run, keyless: the failed checks become learning actions,
// governance gates and rehearsal cases; the materialized policy is saved, promoted with a reviewer,
// and the same run scored against it fails with the fixes it needs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { planWorkflowCommunicationProtocolEvolution } from "@omega/core";
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "../lessons/lessons-replies.ts";
import { main as output } from "./protocol-output.ts";
import { main } from "./protocol.ts";

export const EXPECTED = [
  "run scored 0.67: communication_topology, society_resolution",
  "  adapt: reshape_communication_topology",
  "  govern: require_society_resolution_receipt",
  "  promote: materialize_policy_candidate",
  "gates: tax-migration-comms.observe, tax-migration-comms.rehearse, tax-migration-comms.review, " +
    "tax-migration-comms.dissent, tax-migration-comms.rollback",
  "rehearsal cases: 2",
  "policy tax-migration-comms v1: accepted -> promoted",
  "same run under the promoted policy: score 0, receipt failed",
  "  fix:workflow.agent.communication_topology:Agent communication topology scored 0.00 across 6 peer",
  "  fix:workflow.agent.society_resolution:Agent society resolution ready for 3/3 receipt(s)."
];

test("evolve, keep and promote a communication protocol", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  const profile = result.promoted.profile;
  assert.equal(profile.maxTopologyEventsPerRoute, 3, "the evolved profile bounds events per route");
  assert.equal(profile.requireSocietyResolutionReady, true);
  assert.equal(result.promoted.reviewerId, "platform-lead");
  assert.equal(result.promoted.releaseId, "2.4");
  assert.deepEqual(await result.store.list({ status: "promoted" }), [result.promoted]);
  const unreviewed = planWorkflowCommunicationProtocolEvolution({
    evalResults: [result.scored.workflowEvalResult]
  });
  assert.equal(unreviewed.ready, false);
  assert.ok(unreviewed.reasons.includes("governance reviewer is required before protocol promotion"));
});

test("no eval results is not ready", () => {
  const none = planWorkflowCommunicationProtocolEvolution({ evalResults: [] });
  assert.equal(none.ready, false);
  assert.match(none.reasons[0] ?? "", /workflow eval results are required/);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
