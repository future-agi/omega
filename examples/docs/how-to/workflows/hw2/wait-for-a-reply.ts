// The code behind "Wait for a reply": a support workflow asks the customer a question, parks on a
// wait step, and resumes in another process when the reply arrives. Each `### Step` on the page
// includes one range of this file, in page order.
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  agentStep,
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  releaseWorkflowRunClaim,
  saveClaimedWorkflowRun,
  waitStep,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough
} from "@omega/core";

// Step 1: ask, wait for the reply, then resolve.
const asker = {
  id: "asker",
  name: "Asker",
  instructions: "Write one short question that asks the customer for the detail you need.",
  model: "openai:gpt-4o-mini",
  tools: []
};
const resolver = {
  id: "resolver",
  name: "Resolver",
  instructions: "Tell the customer what happens next, in two sentences.",
  model: "openai:gpt-4o-mini",
  tools: []
};

export const support = defineWorkflow({
  id: "support-reply",
  name: "Ask the customer, then resolve",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("ask", asker, { inputFrom: "input.text", inline: true }), // (1)
    waitStep("reply", {
      resumeKey: "customer-reply", // (2)
      reason: "Waiting for the customer to answer.",
      inputFrom: "nodes.ask.content"
    }),
    agentStep("resolve", resolver, {
      inline: true,
      input: "Ticket: {{input.text}}\nWe asked: {{nodes.ask.content}}\n" +
        "The customer replied: {{nodes.reply.value}}" // (3)
    }),
    outputStep("final", {
      input: { question: "{{nodes.ask.content}}", resolution: "{{nodes.resolve.content}}" }
    })
  ]
});

// Step 2: run until the wait step, then save the waiting run.
export async function startTicket(storePath: string, ticket: { id: string; text: string }) {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(support, ticket);
  const store = new FileWorkflowRunStore(storePath); // (1)
  const record = await store.save({ workflow: support.workflow, input: { input: ticket }, run });
  const { waiting } = run.output as { waiting: { input: string } }; // (2)
  return { runId: record.id, status: record.status, question: waiting.input };
}

// Step 3: when the reply arrives, claim the stored run, then resume it with the reply.
export async function deliverReply(storePath: string, runId: string, reply: string) {
  const store = new FileWorkflowRunStore(storePath);
  const { claimId, record } = await claimWaitingWorkflowRun(store, runId, { source: "customer-email" }); // (1)
  try {
    const checkpoint = workflowRunCheckpoint(record, "latest"); // (2)
    const input = {
      ...record.input,
      metadata: { ...record.input.metadata, workflowResumes: { "customer-reply": reply } }
    };
    const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const run = await runner.resume(record.workflow, input, {
      checkpoint,
      previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
    });
    const continued = continueWorkflowRunRecord({ // (3)
      record,
      workflow: record.workflow,
      input,
      run,
      checkpointId: checkpoint.id,
      source: "customer-email"
    });
    return await saveClaimedWorkflowRun(store, continued, claimId);
  } catch (error) {
    await releaseWorkflowRunClaim(store, runId, claimId); // (4)
    throw error;
  }
}

export async function main(storePath = ".omega/workflow-runs.json") {
  const ticket = { id: "T-3001", text: "My order has not arrived and tracking shows nothing." };
  const started = await startTicket(storePath, ticket);
  console.log(`${started.status}: ask the customer "${started.question}"`);
  const finished = await deliverReply(storePath, started.runId, "It is order 7731.");
  const output = finished.run.output as { resolution: string };
  console.log(`${finished.status}: ${output.resolution}`);
  return { started, finished };
}

if (process.argv[1] === import.meta.filename) await main();
