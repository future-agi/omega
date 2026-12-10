// callTool runs one delegation outside an agent run; lanes reads what each member did.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelegateSocietyTool, createMockDecompositionProvider } from "@omega/core";
import { callTool, lanes } from "./delegate-call.ts";

test("one delegate_to_society call, read back", async () => {
  const plan = [{ id: "prices", objective: "List prices", role: "explore", dependsOn: [], successCriterion: "p" },
    { id: "limits", objective: "List limits", role: "explore", dependsOn: [], successCriterion: "l" }];
  const tool = createDelegateSocietyTool({
    workerProvider: { id: "m", supports: ["text"], billing: "free", generate: async () => ({ content: "ok" }) },
    decompositionProvider: createMockDecompositionProvider(plan),
    maxPeerRounds: 0,
    workerExecutor: async ({ subtaskId }) => `listed ${subtaskId}`
  });
  const result = await callTool(tool, { task: "Compare the plan tiers" });
  assert.equal(result.executionSucceeded, true);
  assert.deepEqual(lanes(result).map((lane) => lane.split(":")[0]), ["prices", "limits"]);
  const empty = await callTool(tool, { task: "  " });
  assert.equal(empty.ok, false, "an empty task never runs a society");
});
