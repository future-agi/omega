// The sink, the journal and onEvent see the same four events in order; diagnostics and lifecycle
// hooks bracket the node and each member task; a failing journal rejects the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./events.ts";

test("every tree event surface", async () => {
  const result = await main();
  const kinds = ["agent.task.delegated", "agent.task.completed", "agent.task.delegated", "agent.task.completed"];
  assert.deepEqual(result.sink, kinds);
  assert.deepEqual(result.journal, [0, 1, 2, 3]);
  assert.deepEqual(result.live, kinds.map((kind, index) => `${index} ${kind}`));
  assert.deepEqual(result.diagnostics, ["db-choice members-settled", "db-choice terminal succeeded"]);
  assert.deepEqual(result.hooks, [
    "node db-choice depth 0",
    "task db-choice:member-task:1 ana",
    "task db-choice:member-task:1 completed",
    "task db-choice:member-task:2 cy",
    "task db-choice:member-task:2 completed",
    "node db-choice succeeded"
  ]);
  assert.equal(result.refused, "journal disk full");
});
