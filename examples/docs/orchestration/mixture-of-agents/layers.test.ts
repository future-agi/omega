// Each layer runs every proposer; layer 2 sees the task and layer 1's answers; the aggregator sees only
// the last layer's answers, labelled proposer-1, proposer-2 in configured order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./layers.ts";

test("two proposer layers, then one aggregator run", async () => {
  const result = await main();
  assert.equal(result.output, "Use plan B, with plan A's rollback step.");
  assert.deepEqual(result.layers, [
    [
      { agentId: "analyst", answer: "analyst round 1: prefer plan B." },
      { agentId: "critic", answer: "critic round 1: prefer plan A." }
    ],
    [
      { agentId: "analyst", answer: "analyst round 2: prefer plan B." },
      { agentId: "critic", answer: "critic round 2: prefer plan A." }
    ]
  ]);
  assert.deepEqual(result.failures, []);
  assert.equal(result.hasRunId, true);
  assert.deepEqual(result.calls.slice(4), ["editor"]);
  assert.deepEqual([...result.calls.slice(0, 4)].sort(), ["analyst", "analyst", "critic", "critic"]);
  assert.deepEqual(result.editorSaw, {
    task: "Compare the two migration plans.",
    answers: [
      { label: "proposer-1", agentId: "analyst", answer: "analyst round 2: prefer plan B." },
      { label: "proposer-2", agentId: "critic", answer: "critic round 2: prefer plan A." }
    ]
  });
});
