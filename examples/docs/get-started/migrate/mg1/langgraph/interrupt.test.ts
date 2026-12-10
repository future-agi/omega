// The approval step parks the run with a waiting checkpoint; the email is not sent until a resume
// from the stored checkpoint carries an approval. A rejection takes the fallback edge instead, and a
// resume on an app without the workflow's tools fails the tool step.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AgentWorkflowRunner, createOmega } from "@omega/core";
import { approvalFlow, checkpointer, main, resume, sendEmail, start } from "./interrupt.ts";

/** Records every address the send_email tool's body runs for. */
function watchSends(t: TestContext): string[] {
  const sent: string[] = [];
  const original = sendEmail.execute;
  t.mock.method(sendEmail, "execute", (input: { to: string }, context: never) => {
    sent.push(input.to);
    return original(input, context);
  });
  return sent;
}

test("waiting until approved, then the email is sent once", async (t) => {
  t.mock.method(console, "log", () => {});
  const sent = watchSends(t);
  const { waiting, done } = await main();
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.checkpoints.at(-1)!.phase, "waiting");
  assert.deepEqual((waiting.output as { waiting: { reason: string } }).waiting.reason, "Do you approve this action?");
  assert.equal(done.status, "succeeded");
  assert.deepEqual(sent, ["alex@example.com"]);
  assert.deepEqual(done.steps.map((step) => `${step.nodeId}:${step.status}`), [
    "input:succeeded", "approve:waiting", "approve:succeeded", "send:succeeded", "final:succeeded"
  ]);
});

test("nothing is sent before the approval", async (t) => {
  const sent = watchSends(t);
  const waiting = await start("thread-0", "ana@example.com");
  assert.equal(waiting.status, "waiting");
  assert.deepEqual(sent, []);
  assert.equal(waiting.steps.some((step) => step.nodeId === "send"), false);
});

test("a thread's checkpoints survive a JSON round trip, as a real store needs", async (t) => {
  const sent = watchSends(t);
  await start("thread-2", "sam@example.com");
  const stored = JSON.parse(JSON.stringify(checkpointer.get("thread-2")));
  checkpointer.set("thread-2", stored);
  const done = await resume("thread-2", "sam@example.com", true);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(sent, ["sam@example.com"]);
});

test("a rejection skips the send step", async (t) => {
  const sent = watchSends(t);
  await start("thread-3", "kim@example.com");
  const done = await resume("thread-3", "kim@example.com", false);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(sent, []);
  assert.equal(done.steps.some((step) => step.nodeId === "send"), false);
});

test("resuming on an app that never registered the tools fails the send step", async (t) => {
  const sent = watchSends(t);
  await start("thread-4", "lee@example.com");
  const runner = new AgentWorkflowRunner({ runtime: createOmega().runtime }); // no tools
  const done = await runner.resume(approvalFlow.workflow, {
    input: { to: "lee@example.com" },
    metadata: { workflowApprovals: { approve: true } }
  }, { checkpoint: checkpointer.get("thread-4")!.at(-1)! });
  assert.equal(done.status, "failed");
  const send = done.steps.find((step) => step.nodeId === "send");
  assert.equal(send?.status, "failed");
  assert.match(send?.error ?? "", /Unknown tool: send_email/);
  assert.deepEqual(sent, []);
});
