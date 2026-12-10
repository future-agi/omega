// "Wait for a reply": the run parks at the wait step with the question to send, the reply handler
// resumes it with the reply under the resume key, the asker is not called again, the store keeps
// one record with one continuation, and a second delivery is refused before any model call.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  createOmega,
  createProviderFromModel,
  workflowRunCheckpoint,
  workflowRunContinuations
} from "@omega/core";
import { withReplay } from "@omega/core/testing";
import {
  CUSTOMER_REPLY,
  QUESTION,
  RESOLUTION,
  TICKET,
  askExchange,
  resolveExchange
} from "./replies.ts";
import { deliverReply, main, startTicket, support } from "./wait-for-a-reply.ts";

function tempStore(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-wait-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "workflow-runs.json");
}

test("step 1: both agents travel inside the graph, and the wait step has its resume key", () => {
  const nodes = Object.fromEntries(support.workflow.nodes.map((node) => [node.id, node]));
  assert.equal(nodes.ask!.kind, "agent");
  assert.equal((nodes.ask!.config as { agent: { id: string } }).agent.id, "asker");
  assert.equal((nodes.resolve!.config as { agent: { id: string } }).agent.id, "resolver");
  assert.equal(nodes.reply!.kind, "wait");
  assert.equal((nodes.reply!.config as { resumeKey: string }).resumeKey, "customer-reply");
});

test("step 2: the run stops at the wait step and the store holds it, waiting", async (t) => {
  const storePath = tempStore(t);
  const { result, requests } = await withReplay({ exchanges: [askExchange] }, () =>
    startTicket(storePath, TICKET)
  );
  assert.deepEqual(
    { status: result.status, question: result.question },
    { status: "waiting", question: QUESTION }
  );
  assert.equal(requests.length, 1, "only the asker ran");
  const record = (await new FileWorkflowRunStore(storePath).get(result.runId))!;
  assert.equal(record.status, "waiting");
  const last = record.run.checkpoints.at(-1)!;
  assert.deepEqual([last.phase, last.nextNodeIds], ["waiting", ["reply"]]);
});

test("step 3: the reply resumes the run in place, and the asker is not called again", async (t) => {
  const storePath = tempStore(t);
  const { result: started } = await withReplay({ exchanges: [askExchange] }, () =>
    startTicket(storePath, TICKET)
  );
  const { result: finished, requests } = await withReplay({ exchanges: [resolveExchange] }, () =>
    deliverReply(storePath, started.runId, CUSTOMER_REPLY)
  );
  assert.equal(requests.length, 1, "only the resolver ran; the question was not asked twice");
  assert.equal(finished.id, started.runId, "the continuation keeps the stored run's id");
  assert.equal(finished.status, "succeeded");
  assert.deepEqual(finished.run.output, { question: QUESTION, resolution: RESOLUTION });
  const reply = finished.run.steps.find((s) => s.nodeId === "reply" && s.status === "succeeded")!;
  assert.equal((reply.output as { value: string }).value, CUSTOMER_REPLY);

  const store = new FileWorkflowRunStore(storePath);
  assert.equal((await store.list()).length, 1, "one record per conversation");
  const record = (await store.get(started.runId))!;
  assert.deepEqual(workflowRunContinuations(record).map((c) => c.source), ["customer-email"]);
  // previousCheckpoints keeps the checkpoints taken before the wait (input, ask, the wait), then
  // the resumed run's own (reply, resolve, final, finished).
  assert.deepEqual(record.run.checkpoints.map((c) => `${c.phase}:${c.superstep}`), [
    "after_superstep:0", "after_superstep:1", "waiting:2",
    "after_superstep:3", "after_superstep:4", "after_superstep:5", "finished:5"
  ]);

  // A second delivery is refused before any model call.
  await assert.rejects(deliverReply(storePath, started.runId, CUSTOMER_REPLY), {
    message: `Workflow run ${started.runId} is not waiting.`
  });
  // Without the status check, "latest" on a finished run throws on its own.
  assert.throws(() => workflowRunCheckpoint(record, "latest"), {
    message: `Workflow run ${started.runId} already succeeded; there is nothing to resume.`
  });
});

test("two deliveries at the same moment: the claim lets one resume and refuses the other before any model call", async (t) => {
  const storePath = tempStore(t);
  const { result: started } = await withReplay({ exchanges: [askExchange] }, () =>
    startTicket(storePath, TICKET)
  );
  const { result: outcomes, requests } = await withReplay({ exchanges: [resolveExchange] }, () =>
    Promise.allSettled([
      deliverReply(storePath, started.runId, CUSTOMER_REPLY),
      deliverReply(storePath, started.runId, CUSTOMER_REPLY)
    ])
  );
  assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ["fulfilled", "rejected"]);
  const refused = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected")!;
  assert.equal((refused.reason as Error).message, `Workflow run ${started.runId} is already being resumed by another caller.`);
  assert.equal(requests.length, 1, "the resolver ran once");
  const record = (await new FileWorkflowRunStore(storePath).get(started.runId))!;
  assert.equal(record.status, "succeeded");
  assert.equal(workflowRunContinuations(record).length, 1);
});

test("a reply under the wrong key parks the run again, still waiting", async (t) => {
  const storePath = tempStore(t);
  const { result: started } = await withReplay({ exchanges: [askExchange] }, () =>
    startTicket(storePath, TICKET)
  );
  const record = (await new FileWorkflowRunStore(storePath).get(started.runId))!;
  const { result: again, requests } = await withReplay({ exchanges: [] }, async () => {
    const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    return runner.resume(record.workflow, {
      ...record.input,
      metadata: { workflowResumes: { "customer-answer": CUSTOMER_REPLY } }
    }, { checkpoint: workflowRunCheckpoint(record, "latest") });
  });
  assert.equal(requests.length, 0);
  assert.equal(again.status, "waiting");
  assert.equal((again.output as { waiting: { resumeKey: string } }).waiting.resumeKey, "customer-reply");
});

test("main runs both halves and prints the question, then the resolution", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const storePath = tempStore(t);
  await withReplay({ exchanges: [askExchange, resolveExchange] }, () => main(storePath));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [`waiting: ask the customer "${QUESTION}"`],
    [`succeeded: ${RESOLUTION}`]
  ]);
});
