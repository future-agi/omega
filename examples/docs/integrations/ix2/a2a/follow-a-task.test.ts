// Streaming collects every event; tasks/get honours historyLength; a running task can be cancelled
// and a finished one cannot; resubscribe reports the task's current state.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./follow-a-task.ts";
import { main as output } from "./follow-a-task-output.ts";

test("stream, get, cancel and resubscribe", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "stream: status-update, artifact-update, status-update",
    "get task-1: completed, 1 history message",
    "cancel task-2: canceled",
    "cancel task-1: A2A JSON-RPC error -32002: Task cannot be canceled",
    "resubscribe task-2: canceled"
  ]);
  assert.deepEqual(peer.rpc().map((request) => request.rpcMethod), [
    "message/stream", "tasks/get", "message/send", "tasks/cancel", "tasks/cancel", "tasks/resubscribe"
  ]);
  const stream = peer.requests.find((request) => request.rpcMethod === "message/stream")!;
  assert.equal(stream.headers.accept, "text/event-stream");
  assert.equal(typeof main, "function");
});
