// What each AgentReleasePolicy field in the example does to the record's gates and status, and how
// resolveAgentReleasePolicy fills a custom policy's missing fields.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_AGENT_RELEASE_POLICIES, resolveAgentReleasePolicy } from "@omega/core";
import { main } from "./policy.ts";

test("required gates, the ready/evidence pair, manual approval and allowWarnings", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { resolved, records } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["no evidence: review_required [deployment pending, eval pending, manual_approval pending]"],
    ["failing eval: blocked [eval failed]"],
    ["no sign-off: review_required [manual_approval pending]"],
    ["all evidence: ready"],
    ["degraded target: review_required [deployment warning]"],
    ["  with allowWarnings: ready [deployment warning]"],
    ["planned target: ready"],
    ["  with requireDeploymentReady: blocked [deployment failed]"]
  ]);

  // A gate the policy does not require still appears on the record, but never changes its status.
  const gate = (label: keyof typeof records, id: string) => records[label].gates.find((g) => g.id === id)!;
  assert.deepEqual([gate("all evidence", "prompt_version").required, gate("all evidence", "prompt_version").status], [false, "warning"]);
  assert.deepEqual([gate("all evidence", "simulation").required, gate("all evidence", "simulation").status], [false, "warning"]);
  // requireContract defaults to true in a custom policy: the attached contract is a required gate.
  assert.deepEqual([gate("all evidence", "contract").required, gate("all evidence", "contract").status], [true, "passed"]);
  // The record carries the resolved policy, under its own id.
  assert.equal((records["all evidence"].policy as { id: string }).id, "evals-and-sign-off");

  // A custom policy keeps what it sets; everything else is off, except requireContract and allowWarnings.
  assert.equal(resolved.id, "evals-and-sign-off");
  assert.equal(resolved.allowWarnings, false);
  assert.equal(resolved.requireContract, true);
  assert.equal(resolved.requireContractPolicy, false);
  assert.equal(resolved.requireSimulationPass, false);
  assert.equal(resolved.a2aTrustRecoveryMaxAgeMs, 86_400_000);
  assert.equal(resolved.a2aTrustRecoveryRehearsalMaxAgeMs, 21_600_000);
  const empty = resolveAgentReleasePolicy({});
  assert.deepEqual([empty.id, empty.requireContract, empty.allowWarnings], ["custom", true, true]);
});

test("built-in names, an unknown name and a bad smoke age", () => {
  assert.equal(resolveAgentReleasePolicy("release"), OMEGA_AGENT_RELEASE_POLICIES.release);
  assert.equal(OMEGA_AGENT_RELEASE_POLICIES.release.allowWarnings, false);
  assert.equal(OMEGA_AGENT_RELEASE_POLICIES.development.allowWarnings, true);
  assert.equal(OMEGA_AGENT_RELEASE_POLICIES.enterprise.requireManualApproval, true);
  assert.throws(
    () => resolveAgentReleasePolicy("staging" as "release"),
    /Unknown agent release policy 'staging'\. Use development, release, or enterprise\./
  );
  assert.throws(
    () => resolveAgentReleasePolicy({ modelProviderSmokeMaxAgeMs: -1 }),
    /modelProviderSmokeMaxAgeMs must be a non-negative integer\./
  );
});
