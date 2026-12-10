// Known issues, "Workflows": each test asserts what the code does today. Its name says what a user
// should expect instead, then what happens today.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  agent,
  agentStep,
  InMemoryWorkflowRunStore,
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  saveClaimedWorkflowRun,
  subworkflowStep,
  tool,
  toolStep,
  waitStep,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  workflowRunContinuations,
  workflowRunsPastExpiry,
  type ModelProvider,
  type OmegaApp
} from "@omega/core";

// Fixed (formerly "Two replies to one waiting run both resume it"): kept as a regression pin until the
// integrator removes the known-issues entry.
test("a waiting run accepts one reply: a handler that claims the run refuses the second before any step runs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-known-issues-wait-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new FileWorkflowRunStore(join(dir, "workflow-runs.json"));

  const refunds: string[] = [];
  const refund = tool({
    name: "refund",
    description: "Refund an order.",
    inputSchema: { order: "string" },
    execute: ({ order }: { order: string }) => {
      refunds.push(order);
      return { refunded: order };
    }
  });
  const support = defineWorkflow({
    name: "Refund after the customer names the order",
    steps: [
      inputStep(),
      waitStep("reply", { resumeKey: "customer-reply" }),
      toolStep("refund", refund, { arguments: { order: "{{nodes.reply.value}}" } }),
      outputStep("final", { input: { order: "{{nodes.reply.value}}" } })
    ]
  });
  const app = createOmega();
  const parked = await app.runWorkflow(support, { ticket: "T-3001" });
  const saved = await store.save({ workflow: support.workflow, input: { input: { ticket: "T-3001" } }, run: parked });

  // The reply handler of the how-to: claim the waiting run, resume it, save it under the claim.
  async function deliverReply(omega: OmegaApp, reply: string) {
    const { claimId, record } = await claimWaitingWorkflowRun(store, saved.id, { source: "email" });
    const checkpoint = workflowRunCheckpoint(record, "latest");
    const input = { ...record.input, metadata: { workflowResumes: { "customer-reply": reply } } };
    const run = await new AgentWorkflowRunner({ runtime: omega.runtime }).resume(record.workflow, input, {
      checkpoint,
      previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
    });
    return saveClaimedWorkflowRun(store, continueWorkflowRunRecord({
      record, workflow: record.workflow, input, run, checkpointId: checkpoint.id, source: "email"
    }), claimId);
  }

  const outcomes = await Promise.allSettled([deliverReply(app, "A-1042"), deliverReply(app, "A-2077")]);
  const delivered = outcomes.filter((outcome) => outcome.status === "fulfilled");
  const refused = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  assert.equal(delivered.length, 1, "one delivery resumes the run");
  assert.equal(refused.length, 1, "the other is refused");
  assert.match(String(refused[0]!.reason), /is already being resumed by another caller/);
  assert.equal(refunds.length, 1, "the refund ran once");
  const stored = await store.list();
  assert.equal(stored.length, 1, "one record");
  assert.equal((stored[0]!.run.output as { order: string }).order, refunds[0]);
  assert.equal(workflowRunContinuations(stored[0]!).length, 1);
});

// Gone from the page: "A wait or approval expires only when the run is resumed".
test("an expired wait resolves when the app sweeps the store, and the run keeps its id", async () => {
  const store = new InMemoryWorkflowRunStore();
  const ask = defineWorkflow({
    name: "Ask, or move on",
    steps: [
      inputStep(),
      waitStep("reply", { expiresAfterMs: 10, onExpire: { value: "no reply" } }),
      outputStep("final", { inputFrom: "nodes.reply.value" })
    ]
  });
  const app = createOmega();
  // Parked on a clock an hour behind, so the 10 ms deadline has passed without waiting on real time.
  const parked = await app.runWorkflow(ask, "T-1", { now: () => Date.now() - 3_600_000 });
  const saved = await store.save({ workflow: ask.workflow, input: { input: "T-1" }, run: parked });

  const result = await app.expireDueWorkflowRuns(store);
  assert.deepEqual(result.resumed.map((item) => ({ id: item.id, status: item.status })), [{ id: saved.id, status: "succeeded" }]);
  assert.deepEqual(result.skipped, []);
  const [record] = await store.list();
  assert.equal(record!.status, "succeeded");
  assert.equal(record!.run.output, "no reply");
});

// "No process wakes an expired wait or approval on its own".
test("a store with no sweep still lists an expired wait as waiting, though its deadline passed", async () => {
  const store = new InMemoryWorkflowRunStore();
  const ask = defineWorkflow({
    name: "Ask, or move on",
    steps: [
      inputStep(),
      waitStep("reply", { expiresAfterMs: 10, onExpire: { value: "no reply" } }),
      outputStep("final", { inputFrom: "nodes.reply.value" })
    ]
  });
  const app = createOmega();
  // Parked on a clock an hour behind, so the 10 ms deadline has passed without waiting on real time.
  const parked = await app.runWorkflow(ask, "T-1", { now: () => Date.now() - 3_600_000 });
  await store.save({ workflow: ask.workflow, input: { input: "T-1" }, run: parked });

  const [record] = await store.list();
  assert.equal(record!.status, "waiting", "the deadline passed, and no sweep ran");
  assert.deepEqual(workflowRunsPastExpiry([record!]).map((item) => item.id), [record!.id]);
  const checkpoint = workflowRunCheckpoint(record!, "latest");
  const resumed = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(record!.workflow, record!.input, { checkpoint });
  assert.equal(resumed.status, "succeeded");
  assert.equal(resumed.output, "no reply");
});

// Fixed, and gone from the page: "A child workflow starts over after a timeout, a cancel or a crash".
test("a child workflow cut off by its step's timeout resumes where it stopped, and its finished steps do not run again", async () => {
  const calls = { fetch: 0, slow: 0 };
  // The slow step holds until released, so the step's timeout always fires while it runs, after `fetch`
  // has finished, however loaded the machine is.
  let hold = true;
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchOrder = tool({
    name: "fetch_order",
    description: "Fetch the order.",
    inputSchema: {},
    execute: () => {
      calls.fetch += 1;
      return { order: "A-1" };
    }
  });
  const checkStock = tool({
    name: "check_stock",
    description: "Check the stock, slowly.",
    inputSchema: {},
    execute: async () => {
      calls.slow += 1;
      if (hold) await released;
      return { inStock: true };
    }
  });
  const lookup = defineWorkflow({
    name: "Look up the order",
    steps: [inputStep(), toolStep("fetch", fetchOrder, { arguments: {} }), toolStep("stock", checkStock, { arguments: {} }), outputStep("out", { inputFrom: "nodes.stock.content" })]
  });
  const checkout = defineWorkflow({
    name: "Checkout",
    steps: [inputStep(), subworkflowStep("lookup", lookup, { config: { timeoutMs: 500 } }), outputStep("final", { inputFrom: "nodes.lookup" })]
  });
  const app = createOmega();

  const failed = await app.runWorkflow(checkout, "A-1");
  assert.equal(failed.status, "failed");
  assert.match(failed.steps.find((step) => step.nodeId === "lookup")!.error ?? "", /timed out after 500 ms/);
  assert.ok(failed.steps.find((step) => step.nodeId === "lookup")!.childRuns?.[0]?.checkpoint, "the child's last checkpoint was recorded");
  assert.equal(calls.fetch, 1);
  hold = false;
  release(); // the cut-off child finishes its slow call
  await new Promise((resolve) => setTimeout(resolve, 20));

  const resumed = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(checkout.workflow, { input: "A-1" }, { checkpoint: failed.checkpoints.at(-1)! });
  assert.equal(resumed.status, "succeeded");
  assert.equal(calls.fetch, 1, "the child's finished fetch step did not run again");
});

// A timeout on the child's own step fails the child, which keeps its checkpoint.
test("a timeout on the child's own step keeps the child's checkpoint, so a resume runs only that step again", async () => {
  const calls = { fetch: 0 };
  let slowMs = 150;
  const fetchOrder = tool({
    name: "fetch_order",
    description: "Fetch the order.",
    inputSchema: {},
    execute: () => {
      calls.fetch += 1;
      return { order: "A-2" };
    }
  });
  const checkStock = tool({
    name: "check_stock",
    description: "Check the stock, slowly.",
    inputSchema: {},
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, slowMs));
      return { inStock: true };
    }
  });
  const lookup = defineWorkflow({
    name: "Look up the order",
    steps: [
      inputStep(),
      toolStep("fetch", fetchOrder, { arguments: {} }),
      toolStep("stock", checkStock, { arguments: {}, config: { timeoutMs: 40 } }),
      outputStep("out", { inputFrom: "nodes.stock.content" })
    ]
  });
  const checkout = defineWorkflow({
    name: "Checkout",
    steps: [inputStep(), subworkflowStep("lookup", lookup), outputStep("final", { inputFrom: "nodes.lookup" })]
  });
  const app = createOmega();

  const failed = await app.runWorkflow(checkout, "A-2");
  assert.equal(failed.status, "failed");
  assert.match(failed.steps.find((step) => step.nodeId === "lookup")!.error ?? "", /failed in child workflow .*timed out after 40 ms/);
  assert.equal(failed.steps.find((step) => step.nodeId === "lookup")!.childRuns?.[0]?.status, "failed");
  await new Promise((resolve) => setTimeout(resolve, 200));

  slowMs = 0;
  const resumed = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(checkout.workflow, { input: "A-2" }, { checkpoint: failed.checkpoints.at(-1)! });
  assert.equal(resumed.status, "succeeded");
  assert.deepEqual(resumed.output, { inStock: true });
  assert.equal(calls.fetch, 1, "the child's finished fetch step did not run again");
});

// Fixed (formerly "A workflow step's retry runs a child again after a call limit"): kept as a regression
// pin; the known-issues entry is removed.
test("a workflow step with retry does not run a child again after the child reached a call limit", async () => {
  let requests = 0;
  const model: ModelProvider = {
    id: "keeps-looking",
    supports: ["text"],
    async generate() {
      requests += 1;
      return { content: "", toolCalls: [{ id: `c${requests}`, name: "lookup", arguments: { id: "A-1" } }] };
    }
  };
  const lookup = tool({
    name: "lookup",
    description: "Look up one order.",
    inputSchema: { id: "string" },
    execute: ({ id }: { id: string }) => ({ id, status: "shipped" })
  });
  const support = agent({ name: "Support", instructions: "Find the order.", model: model.id, tools: [lookup] });
  const ask = defineWorkflow({ name: "Ask support", steps: [inputStep(), agentStep("ask", support), outputStep("out", { inputFrom: "nodes.ask.content" })] });
  const checkout = defineWorkflow({
    name: "Checkout",
    steps: [inputStep(), subworkflowStep("support", ask, { retry: { maxAttempts: 3, backoffMs: 0 } }), outputStep("final", { inputFrom: "nodes.support" })]
  });

  const run = await createOmega({ providers: [model], agents: [support], maxModelCalls: 1 }).runWorkflow(checkout, "Where is A-1?");
  const step = run.steps.find((item) => item.nodeId === "support")!;
  assert.equal(run.status, "failed");
  assert.match(step.error ?? "", /maxModelCalls/);
  assert.equal(step.attempts, 1, "the parent step ran the child once");
  assert.equal(step.metadata?.failure, "run_limit_exceeded");
  assert.equal(requests, 1, "one request: the child was not run again");
});
