// Tutorial "Summarize a week of feedback", step 4: escalate inside the batch. An urgent item runs
// an escalation workflow as one of its steps; its approval step waits for the on-call engineer,
// while the other items finish. The decision, made from code, resumes the child where it stopped.
import {
  AgentWorkflowRunner,
  approvalStep,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  tool,
  toolStep,
  workflowApprovalQueue,
  workflowEdge,
  workflowRunRecord,
  type AgentWorkflowRunOutput,
  type JsonValue
} from "@future-agi/omega-core";
import {
  expectStatus,
  feedbackApp,
  readFeedback,
  type Feedback,
  type ItemSummary
} from "./01-summarize-one.ts";
import { tally, weeklyDigest, type Digest } from "./03-reduce.ts";

/** Stand-ins for your incident tracker and pager: each call is one line in `log`. */
export function escalationTools(log: string[]) {
  const record = (name: string, line: string) =>
    tool({
      name,
      description: `${name.replace("_", " ")} for one feedback item.`,
      inputSchema: { id: "string" },
      execute: ({ id }: { id: string }) => {
        log.push(`${line} ${id}`);
        return { [line]: id };
      }
    });
  return [record("open_incident", "incident"), record("page_on_call", "paged")];
}

const byId = { arguments: { id: "{{input.id}}" } };

export const escalation = defineWorkflow({
  name: "Escalate one item",
  outputNodeId: "result",
  steps: [
    inputStep(),
    toolStep("open", "open_incident", byId),
    approvalStep("on_call", {
      approvalId: "on-call", // (1)
      reason: "Page the on-call engineer now?",
      inputFrom: "input"
    }),
    toolStep("page", "page_on_call", byId),
    outputStep("result", { input: { paged: "{{nodes.on_call.approved}}" } })
  ],
  edges: [
    workflowEdge("input", "open"),
    workflowEdge("open", "on_call"),
    workflowEdge("on_call", "page", {
      kind: "branch",
      condition: { path: "output.approved", equals: true }
    }),
    workflowEdge("on_call", "result", { kind: "fallback" }),
    workflowEdge("page", "result")
  ]
});

export const triageOne = defineWorkflow({
  name: "Summarize and escalate one item",
  outputNodeId: "result",
  steps: [
    inputStep(),
    toolStep("summarize", "summarize_feedback", {
      arguments: { id: "{{input.id}}", text: "{{input.text}}" }
    }),
    subworkflowStep("escalate", escalation, { inputFrom: "nodes.summarize.content" }), // (1)
    outputStep("result", { inputFrom: "nodes.summarize.content" })
  ],
  edges: [
    workflowEdge("input", "summarize"),
    workflowEdge("summarize", "escalate", {
      kind: "branch",
      condition: { path: "output.content.urgent", equals: true } // (2)
    }),
    workflowEdge("summarize", "result", { kind: "fallback" }),
    workflowEdge("escalate", "result")
  ]
});

export const nightlyDigest = weeklyDigest(triageOne);

/** Each approval the run waits for: its id, and the item summary the on-call engineer reads. */
export function pendingEscalations(items: Feedback[], run: AgentWorkflowRunOutput) {
  const workflow = nightlyDigest.workflow;
  const record = workflowRunRecord({ workflow, input: { input: { items } }, run });
  return workflowApprovalQueue([record]); // (1)
}

/** The on-call engineer's decision, made in code here: page for lost data, not for billing. */
export const onCall = (item: ItemSummary) =>
  item.topics.includes("data loss")
    ? { approved: true, reason: "Data loss: page now." }
    : { approved: false, reason: "Billing fixes it in office hours." };

export async function main() {
  const log: string[] = [];
  const app = feedbackApp(escalationTools(log));
  const items = await readFeedback();
  const waiting = await app.runWorkflow(nightlyDigest, { items });
  expectStatus(waiting, "waiting", "succeeded"); // (2)
  const pending = pendingEscalations(items, waiting);
  const children = waiting.steps.find((step) => step.nodeId === "summaries")!.childRuns!;
  const done = children.filter((child) => child.status === "succeeded").length;
  console.log(`${waiting.status}: ${done} of ${items.length} items done, ${pending.length} wait`);

  const workflowApprovals: Record<string, JsonValue> = {};
  for (const request of pending) {
    const item = request.input as ItemSummary;
    console.log(`${request.approvalId}: ${item.id} ${item.summary}`);
    workflowApprovals[request.approvalId] = onCall(item); // (3)
  }
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const input = { input: { items }, metadata: { workflowApprovals } };
  const run = await runner.resume(nightlyDigest.workflow, input, {
    checkpoint: waiting.checkpoints.at(-1)! // (4)
  });
  const { summaries } = expectStatus(run, "succeeded").output as Digest;
  console.log(`${run.status}: ${log.join(", ")}`);
  console.log(tally(summaries));
  return { waiting, run, log };
}

if (process.argv[1] === import.meta.filename) await main();
