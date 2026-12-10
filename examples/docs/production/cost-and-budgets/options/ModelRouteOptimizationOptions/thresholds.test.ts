// ModelRouteOptimizationOptions: each option changes what the recommendation says, read from the
// same five traced calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelRouteOptimizationRecommendation } from "@omega/core";
import { withRouterReplies } from "../../router-replies.ts";
import { main as routerTrace } from "../../router-trace.ts";
import { main } from "./thresholds.ts";

test("minCalls, maxFallbackRate, routerId and learnedPolicyId each change the recommendation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withRouterReplies(main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "defaults                promote-stable-provider  first anthropic, policy learned-support-model-routing-policy",
    "minCalls: 10            collect-more-evidence    4 routed call(s) on support-model",
    "maxFallbackRate: 0.6    keep-policy              fallback rate 0.5",
    "routerId: billing-model collect-more-evidence    1 routed call(s) on billing-model",
    "learnedPolicyId         promote-stable-provider  first anthropic, policy support-routing"
  ]);
});

test("the recommendation ranks the route that recovered, reads no prices, and carries fixed weights", async () => {
  const { result: events } = await withRouterReplies(routerTrace);
  const r = createModelRouteOptimizationRecommendation(events);
  assert.deepEqual(r.routePriorities.map((p) => [p.providerId, p.priority]), [
    ["anthropic:claude-sonnet-4-6", 10],
    ["openai:gpt-4o-mini", 0]
  ]);
  // A fallback failure is counted under the route that failed, `openai:gpt-4o-mini`, not its vendor.
  const stats = Object.fromEntries(r.providerStats.map((s) => [s.providerId, s.fallbackFailures]));
  assert.deepEqual(stats, { "anthropic:claude-sonnet-4-6": 0, "openai:gpt-4o-mini": 2 });
  assert.equal(r.fallbackRate, 0.5);
  assert.deepEqual(r.recommendedPolicy, {
    id: "learned-support-model-routing-policy",
    priorityWeight: 1,
    costWeight: 0.1,
    latencyWeight: 0.01,
    qualityWeight: 0.5,
    capabilityWeight: 0.1
  });
});
