// The Studio module exports the workflow and the app that has its tool, and its run pauses on the question.
import assert from "node:assert/strict";
import { test } from "node:test";
import { app, main, workflow } from "./tool-interrupt-studio.ts";

test("the module exports a workflow and an app, and a run waits on the refund question", async () => {
  assert.equal(workflow.workflow.name, "Refund with a check");
  assert.equal(typeof app.runWorkflow, "function");
  const result = await main();
  assert.equal(result.status, "waiting");
  assert.equal(result.waiting.resumeKey, "refund:interrupt:0");
  assert.deepEqual(result.waiting.input, { question: "Refund 40 USD for A-1042?", order: "A-1042" });
});
