// optimizeSociety and planElasticScaling: a move needs enough samples and enough gain, a chronic
// underperformer is marked, nothing is applied, and the org grows a layer only past the span.
import assert from "node:assert/strict";
import { test } from "node:test";
import { optimizeSociety, planElasticScaling } from "@omega/core";
import { main } from "./optimize-and-scale.ts";

test("proposals and plans", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { proposal, plan } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "move triage: ana -> raj (+0.32)",
    "underperformer raj on refunds: retire",
    "applied: false, rollback: restore-allocation://c8db00...",
    "org: mgr-root[team-1(5) team-2(5) team-3(5) team-4(5) team-5(3)]",
    "depth 2, 5 teams, 29 agents, 0 deferred",
    "layers for 4, 23, 140 items: 1, 2, 4"
  ]);
  assert.equal(proposal.reassignments.some((m) => m.toAgentId === "lee"), false, "2 samples are too few");
  assert.equal(plan.root?.kind, "manager");
});

test("the defaults: three samples, and a cap that defers work instead of dropping it", () => {
  const thin = optimizeSociety(
    [{ agentId: "b", taskType: "t", successRate: 1, sampleSize: 2 }, { agentId: "a", taskType: "t", successRate: 0, sampleSize: 5 }],
    { assignments: [{ taskType: "t", agentId: "a" }] }
  );
  assert.deepEqual(thin.reassignments, [], "minSampleSize defaults to 3");
  const capped = planElasticScaling(Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, goal: "g" })), { maxAgents: 6 });
  assert.equal(capped.deferred.length, 7, "work that does not fit is returned in deferred");
  assert.equal(planElasticScaling([]).root, null);
});
