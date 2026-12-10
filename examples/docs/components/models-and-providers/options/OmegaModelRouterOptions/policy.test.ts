// Pins the route order for each policy. Scores: priorityWeight x priority - costWeight x cost
// - latencyWeight x latencyMs + qualityWeight x quality + capabilityWeight x modalities; ties keep
// list order. "ordered" keeps list order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, ranking } from "./policy.ts";

test("route order under each policy", async () => {
  assert.deepEqual(await main(), [
    "(default: ordered)                                               large > medium > small",
    '"balanced"                                                       small > medium > large',
    '"prefer-low-cost"                                                small > medium > large',
    '"prefer-low-latency"                                             small > medium > large',
    '"prefer-high-quality"                                            large > medium > small',
    '"prefer-capable"                                                 small > large > medium',
    '{"id":"quality-per-dollar","qualityWeight":1,"costWeight":0.5}   medium > small > large'
  ]);
});

test("the first ranked route answers, and a custom policy's id is recorded", async () => {
  const route = (await ranking({ id: "quality-per-dollar", qualityWeight: 1, costWeight: 0.5 })) as Record<string, unknown>;
  assert.equal(route.providerId, "medium");
  assert.equal(route.policyId, "quality-per-dollar");
  assert.deepEqual(route.candidateProviderIds, ["large", "medium", "small"]);
});
