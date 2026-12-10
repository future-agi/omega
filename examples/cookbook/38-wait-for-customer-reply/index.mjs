/**
 * Cookbook 38: wait for a customer's reply. A support workflow asks the customer a question, parks
 * on a wait node, and resumes in another process when the reply arrives.
 *
 * Process 1 runs the workflow until the wait node, saves the waiting run to a file store and hands
 * back the question to send. Process 2, standing in for the webhook that receives the customer's
 * email, loads the run, resumes it with the reply under `metadata.workflowResumes`, and saves the
 * continuation over the same record. A second delivery of a reply is refused: resuming a finished
 * run would not fail on its own, it would re-run the run's last step and ignore the new reply.
 *
 * This recipe resumes from the SDK; `omega workflow resume <runId> --value-json` answers a wait too.
 *
 * Keyless by default. With OMEGA_LIVE_VERTEX=1 both agents run on Gemini through Vertex AI: one
 * model call in each process, two in total.
 *
 *     node examples/cookbook/38-wait-for-customer-reply/index.mjs                        # both steps, reply in a child process
 *     node examples/cookbook/38-wait-for-customer-reply/index.mjs start <dir>            # step 1: prints the run id and the question
 *     node examples/cookbook/38-wait-for-customer-reply/index.mjs reply <dir> <runId> "<customer's reply>"
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  agentStep,
  continueWorkflowRunRecord,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  summarizeWorkflowRunLineage,
  waitStep,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. Two agents: one asks the customer for what is missing, one resolves once the answer is in.
export const ASK_INSTRUCTIONS =
  "You are a support agent. The ticket is missing information you need. Write one short question to the customer asking for it.";
export const RESOLVE_INSTRUCTIONS =
  "You are a support agent. Using the ticket, your question and the customer's reply, tell the customer what happens next. Two sentences.";

function agentSpecs(model) {
  return [
    { id: "asker", name: "Asker", instructions: ASK_INSTRUCTIONS, model: model.id, tools: [] },
    { id: "resolver", name: "Resolver", instructions: RESOLVE_INSTRUCTIONS, model: model.id, tools: [] }
  ];
}

// 2. The workflow. The wait node parks the run until a value arrives under its resumeKey. Its input
//    (the question) is what the waiting run reports, so the app knows what to send. After the
//    resume, `nodes.reply.value` holds whatever the reply handler passed in.
export function createSupportWorkflow([asker, resolver]) {
  return defineWorkflow({
    id: "support-wait-for-reply",
    name: "Support ticket that waits for the customer",
    outputNodeId: "final",
    steps: [
      inputStep(),
      agentStep("ask", asker, { inputFrom: "input.text" }),
      waitStep("reply", { resumeKey: "customer-reply", reason: "Waiting for the customer to answer.", inputFrom: "nodes.ask.content" }),
      agentStep("resolve", resolver, {
        input: "Ticket: {{input.text}}\nWe asked: {{nodes.ask.content}}\nCustomer replied: {{nodes.reply.value.text}}"
      }),
      outputStep("final", {
        input: { ticket: "{{input.id}}", question: "{{nodes.ask.content}}", reply: "{{nodes.reply.value.text}}", resolution: "{{nodes.resolve.content}}" }
      })
    ]
  });
}

// 3. The scripted model: one reply per process. Each turn reads the system prompt to know which
//    agent is asking, and the resolver reads the order number out of the customer's reply.
function answerAsSupport(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const user = request.messages.findLast((message) => message.role === "user")?.content ?? "";
  if (system.startsWith(ASK_INSTRUCTIONS)) return { content: "Could you send me your order number so I can trace the parcel?" };
  if (system.startsWith(RESOLVE_INSTRUCTIONS)) {
    const order = /order (\d+)/i.exec(user)?.[1] ?? "unknown";
    return { content: `Thanks, I have opened a trace with the carrier for order ${order}. You will get an update within one business day.` };
  }
  throw new Error(`No scripted reply for system prompt: ${system.slice(0, 60)}`);
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-support", turns: [answerAsSupport] }, maxCalls: 1 });
}

export const TICKET = { id: "T-3001", customer: "ana@example.com", text: "My order has not arrived and the tracking page shows nothing." };
export const storePath = (dir) => join(dir, ".omega", "workflow-runs.json");

// 4. Process 1: run until the wait node, then save the waiting run. `run.output.waiting` says which
//    node is waiting, under which resume key, and carries the node's input: the question to send.
export async function startConversation({ dir, ticket = TICKET, model = createModel() }) {
  const agents = agentSpecs(model);
  const flow = createSupportWorkflow(agents);
  const run = await createOmega({ providers: [model] }).runWorkflow(flow, ticket);
  const record = await new FileWorkflowRunStore(storePath(dir)).save({ workflow: flow.workflow, input: { input: ticket }, run });
  return { record, question: run.output?.waiting?.input ?? null };
}

// 5. Process 2: the reply handler. It loads the run, refuses one that is not waiting (a duplicate
//    delivery), resumes from the waiting checkpoint with the reply under the wait node's resume key,
//    and saves the continuation over the same record, with a lineage entry for this resume.
export async function deliverCustomerReply({ dir, runId, reply, model = createModel() }) {
  const store = new FileWorkflowRunStore(storePath(dir));
  const record = await store.get(runId);
  if (record === undefined) throw new Error(`No workflow run ${runId} in ${storePath(dir)}`);
  if (record.status !== "waiting") throw new Error(`Run ${runId} is ${record.status}, not waiting for a reply; nothing to resume.`);

  const checkpoint = workflowRunCheckpoint(record, "latest");
  const input = { ...record.input, metadata: { ...record.input.metadata, workflowResumes: { "customer-reply": reply } } };
  const runner = new AgentWorkflowRunner({ runtime: createOmega({ providers: [model] }).runtime, agents: agentSpecs(model) });
  const run = await runner.resume(record.workflow, input, {
    checkpoint,
    previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
    previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
  });
  return store.save(continueWorkflowRunRecord({ record, workflow: record.workflow, input, run, checkpointId: checkpoint.id, source: "customer-reply" }));
}

export const CUSTOMER_REPLY = "Sure, it is order 7731, shipped to Lisbon.";

if (isMain(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if ((command === "start" && args.length !== 1) || (command === "reply" && args.length !== 3)) {
    console.error('Usage: index.mjs start <dir> | index.mjs reply <dir> <runId> "<reply text>"');
    process.exit(2);
  }
  if (command === "start") {
    const { record, question } = await startConversation({ dir: args[0] });
    console.log(`run: ${record.id}`);
    console.log(`status: ${record.status}`);
    console.log(`ask the customer: ${question}`);
  } else if (command === "reply") {
    const [dir, runId, text] = args;
    const record = await deliverCustomerReply({ dir, runId, reply: { text, receivedAt: new Date().toISOString() } });
    console.log(`status: ${record.status}`);
    console.log(`resolution: ${record.run.output.resolution}`);
  } else {
    // The whole story in one command: start here, then deliver the reply from a separate process.
    const dir = tempDir("omega-cookbook-38-");
    const { record, question } = await startConversation({ dir });
    console.log(`[process 1] run ${record.id} is ${record.status}`);
    console.log(`[process 1] ask the customer: ${question}`);
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "reply", dir, record.id, CUSTOMER_REPLY], { encoding: "utf8" });
    if (child.status !== 0) throw new Error(`the reply process failed:\n${child.stderr}`);
    for (const line of child.stdout.trimEnd().split("\n")) console.log(`[process 2] ${line}`);
    const lineage = summarizeWorkflowRunLineage(await new FileWorkflowRunStore(storePath(dir)).get(record.id));
    console.log(`[store] ${lineage.runId} is ${lineage.status} after ${lineage.continuationCount} continuation(s)`);
  }
}
