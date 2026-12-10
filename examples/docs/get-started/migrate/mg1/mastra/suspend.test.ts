// The wait step parks the run before anything is sent; the resume value { approved: true } takes the
// branch to send, once. A value without approval sends nothing, and a resume on an app without the
// workflow's tools fails the send step.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AgentWorkflowRunner, createOmega } from "@omega/core";
import { main, sendEmail, testWorkflow } from "./suspend.ts";

/** Records every address the send_email tool's body runs for. */
function watchSends(t: TestContext): string[] {
  const sent: string[] = [];
  const original = sendEmail.execute;
  t.mock.method(sendEmail, "execute", (input: { userEmail: string }, context: never) => {
    sent.push(input.userEmail);
    return original(input, context);
  });
  return sent;
}

test("parked, then resumed with approval: the email is sent once", async (t) => {
  t.mock.method(console, "log", () => {});
  const sent = watchSends(t);
  const { parked, result } = await main();
  assert.equal(parked.status, "waiting");
  assert.equal(parked.checkpoints.at(-1)!.phase, "waiting");
  assert.equal(parked.steps.some((step) => step.nodeId === "send"), false);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.output, { output: "Email sent to alex@example.com" });
  assert.deepEqual(sent, ["alex@example.com"]);
});

test("resumed without approval: nothing is sent", async (t) => {
  const sent = watchSends(t);
  const app = createOmega({ tools: [sendEmail] });
  const input = { userEmail: "alex@example.com" };
  const parked = await app.runWorkflow(testWorkflow, input);
  const result = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(
    testWorkflow.workflow,
    { input, metadata: { workflowResumes: { "step-1": { approved: false } } } },
    { checkpoint: parked.checkpoints.at(-1)! }
  );
  assert.deepEqual(sent, []);
  assert.equal(result.steps.some((step) => step.nodeId === "send"), false);
});

test("resumed on an app that never registered the tools: the send step fails", async (t) => {
  const sent = watchSends(t);
  const input = { userEmail: "alex@example.com" };
  const parked = await createOmega({ tools: [] }).runWorkflow(testWorkflow, input);
  const result = await new AgentWorkflowRunner({ runtime: createOmega().runtime }).resume(
    testWorkflow.workflow,
    { input, metadata: { workflowResumes: { "step-1": { approved: true } } } },
    { checkpoint: parked.checkpoints.at(-1)! }
  );
  assert.equal(result.status, "failed");
  const send = result.steps.find((step) => step.nodeId === "send");
  assert.equal(send?.status, "failed");
  assert.match(send?.error ?? "", /Unknown tool: send_email/);
  assert.deepEqual(sent, []);
});
