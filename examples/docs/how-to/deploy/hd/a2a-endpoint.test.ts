import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";

type Example = Awaited<ReturnType<typeof import("./a2a-endpoint.ts")["main"]>>;
let execution: Promise<{ result: Example; requests: readonly unknown[] }> | undefined;
async function example() {
  assert.ok(existsSync(new URL("./a2a-endpoint.ts", import.meta.url)),
    "the runnable A2A endpoint example must exist");
  execution ??= import("./a2a-endpoint.ts").then(({ main }) => withReplay({ exchanges: [] }, main));
  return execution;
}
const active = ["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"];
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
// A2A 1.0 Task results (SendMessage, GetTask, CancelTask) carry no `kind` and a UTC status.timestamp (App. A.2.1, §4.1.2).
function v1Task(task: unknown) {
  const { status, ...rest } = task as { status: { timestamp?: unknown } & Record<string, unknown> } & Record<string, unknown>;
  const { timestamp, ...state } = status;
  assert.ok(timestamp === undefined || (typeof timestamp === "string" && utc.test(timestamp)), "v1 status.timestamp is UTC");
  assert.equal("kind" in rest, false, "v1 Task results carry no kind");
  return { ...rest, status: state };
}
// A2A 1.0 stream frames (the task snapshot and every statusUpdate) always carry the run's UTC status.timestamp (§4.1.2).
// Check it, then drop it so the frame compares by shape and order; the frame keeps exactly one member.
function v1Frame(result: unknown) {
  const keys = Object.keys(result as object);
  assert.equal(keys.length, 1, "a v1 stream frame has exactly one member");
  const key = keys[0]!;
  const { status, ...rest } = (result as Record<string, unknown>)[key] as { status: { timestamp?: unknown } & Record<string, unknown> } & Record<string, unknown>;
  const { timestamp, ...state } = status;
  assert.ok(typeof timestamp === "string" && utc.test(timestamp), "v1 stream status.timestamp is UTC");
  return { [key]: { ...rest, status: state } };
}
function envelope(value: object, id: string | number) {
  assert.deepEqual(Object.keys(value).sort(), ["id", "jsonrpc", "result"]);
  assert.equal((value as { jsonrpc: string }).jsonrpc, "2.0");
  assert.equal((value as { id: unknown }).id, id);
}

test("A2A SendMessage blocks by default and GetTask reads the completed task", { timeout: 100_000 }, async () => {
  const { result, requests } = await example();
  assert.equal(requests.length, 0, "the local function model makes no replayed or external API calls");
  assert.equal(result.sent.status, 200);
  envelope(result.sent.body, 0);
  assert.deepEqual(Object.keys(result.sent.body.result), ["task"]);
  const task = result.sent.body.result.task;
  assert.ok(task.id.length > 0);
  assert.ok(task.contextId.length > 0);
  assert.deepEqual(v1Task(task), {
    id: task.id, contextId: task.contextId,
    status: { state: "TASK_STATE_COMPLETED" },
    artifacts: [{ artifactId: `${task.id}:output`, parts: [{ text: "Hello, Ada" }] }]
  });
  assert.equal(result.read.status, 200);
  envelope(result.read.body, "read");
  assert.deepEqual(v1Task(result.read.body.result), v1Task(task), "GetTask returns the task directly, not result.task");
});

test("A2A SendStreamingMessage emits a task, final artifact and terminal status in order", { timeout: 100_000 }, async () => {
  const { result } = await example();
  assert.equal(result.stream.status, 200);
  assert.match(result.stream.contentType ?? "", /^text\/event-stream(?:;|$)/);
  assert.equal(result.stream.cacheControl, "no-store");
  const frames = result.stream.frames;
  assert.ok(frames.length >= 3, "the gated local model cannot finish before the first task frame");
  for (const frame of frames) envelope(frame, "stream");
  const task = frames[0]!.result.task;
  assert.ok(task);
  assert.deepEqual(Object.keys(frames[0]!.result), ["task"]);
  assert.deepEqual(Object.keys(task).sort(), ["contextId", "id", "status"]);
  assert.ok(active.includes(task.status.state));
  assert.deepEqual(v1Frame(frames[0]!.result), { task: {
    id: task.id, contextId: task.contextId, status: { state: task.status.state }
  } }, "the opening task snapshot carries a UTC status.timestamp");
  assert.notEqual(task.id, result.sent.body.result.task.id, "streaming creates its own task");
  // A queued first snapshot may be followed by working before the final output; neither is terminal.
  for (const frame of frames.slice(1, -2)) {
    assert.deepEqual(v1Frame(frame.result), { statusUpdate: {
      taskId: task.id, contextId: task.contextId, status: { state: "TASK_STATE_WORKING" }
    } });
  }
  assert.ok(frames.length <= 4, "unchanged statuses do not generate extra frames");
  assert.deepEqual(frames.slice(-2).map((frame) => Object.keys(frame.result)),
    [["artifactUpdate"], ["statusUpdate"]]);
  assert.deepEqual(frames.at(-2)!.result, { artifactUpdate: {
    taskId: task.id, contextId: task.contextId,
    artifact: { artifactId: `${task.id}:output`, parts: [{ text: "Hello, stream" }] },
    append: false, lastChunk: true
  } });
  assert.deepEqual(v1Frame(frames.at(-1)!.result), { statusUpdate: {
    taskId: task.id, contextId: task.contextId, status: { state: "TASK_STATE_COMPLETED" }
  } }, "v1 streaming has no legacy kind or final fields");
});

test("A2A CancelTask cancels a returnImmediately task and GetTask retains the canceled state", { timeout: 100_000 }, async () => {
  const { result } = await example();
  assert.equal(result.started.status, 200);
  envelope(result.started.body, "start-cancel");
  assert.deepEqual(Object.keys(result.started.body.result), ["task"]);
  const task = result.started.body.result.task;
  assert.ok(active.includes(task.status.state), "the held model cannot complete before CancelTask");
  assert.equal(task.artifacts, undefined);
  assert.notEqual(task.id, result.sent.body.result.task.id);
  assert.notEqual(task.id, result.stream.frames[0]!.result.task!.id);
  assert.equal(result.canceled.status, 200);
  envelope(result.canceled.body, "cancel");
  assert.deepEqual(v1Task(result.canceled.body.result), {
    id: task.id, contextId: task.contextId, status: { state: "TASK_STATE_CANCELED" }
  }, "CancelTask returns the task directly and never a success artifact");
  assert.equal(result.canceledRead.status, 200);
  envelope(result.canceledRead.body, "read-cancel");
  assert.deepEqual(v1Task(result.canceledRead.body.result), v1Task(result.canceled.body.result));
});

test("A2A SubscribeToTask reconnects to a running task and emits its final artifact and terminal status", { timeout: 100_000 }, async () => {
  const { result, requests } = await example();
  assert.ok(result.subscription, "the example must demonstrate SubscribeToTask reconnecting to an existing running task");
  assert.equal(requests.length, 0, "reconnection uses only the gated local function model");
  const { started, running, status, contentType, cacheControl, frames } = result.subscription;
  assert.equal(started.status, 200);
  envelope(started.body, "start-subscribe");
  assert.deepEqual(Object.keys(started.body.result), ["task"]);
  const task = started.body.result.task;
  assert.ok(task.id.length > 0);
  assert.ok(task.contextId.length > 0);
  assert.ok(active.includes(task.status.state));
  assert.equal(task.artifacts, undefined);
  assert.notEqual(task.id, result.sent.body.result.task.id);
  assert.notEqual(task.id, result.stream.frames[0]!.result.task!.id);
  assert.notEqual(task.id, result.started.body.result.task.id);
  assert.equal(running.status, 200);
  envelope(running.body, "read-subscribe");
  assert.deepEqual(v1Task(running.body.result), {
    id: task.id, contextId: task.contextId, status: { state: "TASK_STATE_WORKING" }
  });
  assert.equal(status, 200);
  assert.match(contentType ?? "", /^text\/event-stream(?:;|$)/);
  assert.equal(cacheControl, "no-store");
  assert.equal(frames.length, 3, "the held task is already working, so only task, artifact and terminal status are emitted");
  for (const frame of frames) envelope(frame, "subscribe");
  assert.deepEqual(frames.map((frame) => Object.keys(frame.result)),
    [["task"], ["artifactUpdate"], ["statusUpdate"]]);
  assert.deepEqual(v1Frame(frames[0]!.result), { task: {
    id: task.id, contextId: task.contextId, status: { state: "TASK_STATE_WORKING" }
  } }, "SubscribeToTask reattaches to the same task, without creating a new one");
  assert.deepEqual(frames[1]!.result, { artifactUpdate: {
    taskId: task.id, contextId: task.contextId,
    artifact: { artifactId: `${task.id}:output`, parts: [{ text: "Hello, subscribe" }] },
    append: false, lastChunk: true
  } });
  assert.deepEqual(v1Frame(frames[2]!.result), { statusUpdate: {
    taskId: task.id, contextId: task.contextId, status: { state: "TASK_STATE_COMPLETED" }
  } }, "v1 ends with the terminal status, not a legacy final field or EOF alone");
});
