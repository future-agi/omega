// With no options the events keep the interaction trace's id and use its task id as the run id;
// traceId and runId replace them; with no sink the events are only returned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./record-trace.ts";
import { main as output } from "./record-trace-output.ts";

test("recordInteractionTraceToTraceSink options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { interactionTrace, audit } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "defaults: trace is the interaction trace's id true, run task-1",
    "options: trace audit-2026-09, run nightly-fx-check",
    "no sink: 5 events returned; audit sink holds 10"
  ]);
  assert.equal(interactionTrace.taskId, "task-1", "the default run id is the A2A task id");
  const runs = new Set((await audit.list()).map((event) => event.runId));
  assert.deepEqual([...runs].sort(), ["nightly-fx-check", "task-1"]);
  assert.equal(typeof main, "function");
});
