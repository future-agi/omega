// Agents by id, a fresh runtime per run, the superstep cap and the event hook.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./graph-config.ts";
import { main as output } from "./graph-config-output.ts";

test("the workflow runs its two agents; a cap of 2 supersteps fails the run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { open, capped } = await output();
  assert.equal(open.invocation.status, "succeeded");
  assert.equal(capped.invocation.status, "failed");
  assert.equal(open.events[0]!.kind, "workflow.started");
  assert.equal(typeof main, "function");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "succeeded: Echo: Echo: faster sync",
    "events: 19, from workflow.started to workflow.finished",
    "manifest metadata: nodes 4, owner docs-team",
    'failed: {"error":"Workflow exceeded max supersteps: 2"}',
    "events: 10, from workflow.started to workflow.failed",
    "manifest metadata: nodes 4, owner docs-team"
  ]);
});
