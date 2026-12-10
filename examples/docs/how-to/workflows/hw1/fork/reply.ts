// How-to: fork a workflow run from one of its checkpoints. A finished run is kept in a run store;
// its checkpoint from before the draft step is resumed with a changed input, which gives a second
// run that reuses the order lookup and writes a new draft. The original run is not changed.
import {
  AgentWorkflowRunner,
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowRunCheckpoint,
  workflowRunEvidence,
  type WorkflowRunRecord,
  type WorkflowRunStore
} from "@omega/core";
import { orders } from "./services.ts";

// Step 1: the workflow: look the order up, then draft a reply in the tone the input asks for.
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's status.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => orders.status(orderId)
});

export const writer = agent({
  name: "Reply writer",
  instructions: "Write a one-sentence reply to the customer, in the tone you are given.",
  model: "openai:gpt-4o-mini",
  tools: []
});

export const reply = defineWorkflow({
  name: "Ticket reply",
  steps: [
    inputStep(),
    toolStep("lookup", lookupOrder, { arguments: { orderId: "{{input.orderId}}" } }),
    agentStep("draft", writer, {
      input: "Tone: {{input.tone}}. Order {{input.orderId}} is {{nodes.lookup.content.status}}."
    }),
    outputStep("final", { inputFrom: "nodes.draft.content" })
  ]
});

export type Ticket = { orderId: string; tone: string };

// Step 2: run it, and keep the run in a store.
export function replyRunner() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    tools: [lookupOrder]
  });
  return new AgentWorkflowRunner({ runtime: app.runtime, agents: [writer.spec] });
}

export async function answer(ticket: Ticket, store: WorkflowRunStore) {
  const run = await replyRunner().run(reply.workflow, { input: ticket });
  return store.save({ workflow: reply.workflow, input: { input: ticket }, run });
}

// Step 3: find the checkpoint taken just before a step.
export function checkpointBefore(record: WorkflowRunRecord, stepId: string) {
  const { checkpoints } = workflowRunEvidence(record); // (1)
  const before = checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes(stepId));
  if (before === undefined) throw new Error(`No checkpoint of ${record.id} runs ${stepId} next`);
  return workflowRunCheckpoint(record, before.id); // (2)
}

// Step 4: resume that checkpoint with a changed input, and keep the fork as its own run.
export async function fork(record: WorkflowRunRecord, stepId: string, change: Partial<Ticket>,
  store: WorkflowRunStore) {
  const checkpoint = checkpointBefore(record, stepId);
  const input = { input: { ...(record.input.input as Ticket), ...change } }; // (1)
  const run = await replyRunner().resume(record.workflow, input, { checkpoint }); // (2)
  const metadata = { forkOf: record.id, forkedAt: checkpoint.id }; // (3)
  return store.save({ workflow: record.workflow, input, run, metadata });
}

export async function main(store: WorkflowRunStore) {
  const original = await answer({ orderId: "A-1042", tone: "formal" }, store);
  const friendly = await fork(original, "draft", { tone: "friendly" }, store);
  console.log(`${original.run.output}\n${friendly.run.output}`);
  return { original, friendly };
}

if (process.argv[1] === import.meta.filename) {
  const { FileWorkflowRunStore } = await import("@omega/core");
  await main(new FileWorkflowRunStore(".omega/workflow-runs.json"));
}
