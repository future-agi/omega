// Configuration errors throw from createSwarmRouter, with each primitive's own error type.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./configuration.ts";

test("configuration errors throw before any run", async () => {
  assert.deepEqual(await main(), {
    noAggregator: "TypeError: Swarm router mixture requires aggregator.",
    repeatedType: "TypeError: Swarm router fallback must list distinct known types other than type.",
    unknownAgent: "Error: Unknown agent: writer",
    tooManyLayers: "RangeError: Mixture layers must be an integer from 1 through 5.",
    tooManyLoops: "HierarchicalSwarmError: Hierarchical swarm: INVALID_CONFIG.",
    directorAsWorker: "HierarchicalSwarmError: Hierarchical swarm: INVALID_CONFIG.",
    tooManyMessages: "TypeError: Group chat maxMessages must be an integer in [1, 200].",
    badFlow: "OmegaAgentFlowError: Invalid agent flow: unknown_agent at step 2.",
    unusedOption: "created"
  });
});
