// The one-step workflow upper-cases the message; a message of the wrong type fails the step.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega } from "@omega/core";
import { main, testWorkflow } from "./workflow.ts";

test("the step's output reaches the workflow's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await main();
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, { output: "HELLO" });
  assert.deepEqual(run.steps.map((step) => step.nodeId), ["input", "step-1", "final"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [['succeeded: {"output":"HELLO"}']]);
});

test("input that does not match the tool's schema fails the run", async () => {
  const run = await createOmega().runWorkflow(testWorkflow, { message: 42 });
  assert.equal(run.status, "failed");
  const step = run.steps.find((candidate) => candidate.nodeId === "step-1");
  assert.equal(step?.status, "failed");
  assert.match(step?.error ?? "", /Invalid input for format_message: input\.message must be a string/);
  assert.equal(run.steps.some((candidate) => candidate.nodeId === "final"), false);
});
