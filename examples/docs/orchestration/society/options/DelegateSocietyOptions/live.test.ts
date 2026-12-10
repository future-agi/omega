// The live stream and the lifecycle hooks see the same run; runId and idGen pin its identity;
// includeReplayEvents adds the events to the result; an aborted signal returns ok: false.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./live.ts";

test("events, hooks, replay and identity", async () => {
  const result = await main();
  assert.equal(result.runId, "plans-run-1");
  assert.deepEqual(result.live, [
    "0 agent.task.delegated node-1",
    "1 agent.task.completed node-1",
    "2 agent.task.delegated node-1",
    "3 agent.task.completed node-1"
  ]);
  assert.deepEqual(result.persisted, [
    "node node-1 start",
    "task node-1:member-task:1 start",
    "task node-1:member-task:1 completed",
    "task node-1:member-task:2 start",
    "task node-1:member-task:2 completed",
    "node node-1 succeeded"
  ]);
  assert.equal(result.replayEvents, 4);
  assert.equal(result.eventCount, 4);
  assert.deepEqual(result.mesh, { delivered: 0, blocked: 0, crossNode: 0, read: 0, unread: 0 });
  assert.equal(result.quietHasEvents, false);
  assert.equal(result.quietEventCount, 4);
  assert.deepEqual(result.cancelled, { ok: false, message: "delegate_to_society failed: This operation was aborted" });
});
