// Challenge 1 of "Summarize a week of feedback": a 503 on one item should not fail the batch. The
// summarize step retries the item's model call before the map step gives up on it.
import {
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  toolStep,
  workflowEdge
} from "@future-agi/omega-core";
import { expectStatus, feedbackApp, readFeedback } from "../01-summarize-one.ts";
import { weeklyDigest } from "../03-reduce.ts";
import { escalation, escalationTools, pendingEscalations } from "../04-escalate.ts";

export const patientTriage = defineWorkflow({
  name: "Summarize and escalate one item, with retries",
  outputNodeId: "result",
  steps: [
    inputStep(),
    toolStep("summarize", "summarize_feedback", {
      arguments: { id: "{{input.id}}", text: "{{input.text}}" },
      retry: { maxAttempts: 3, backoffMs: 500 } // (1)
    }),
    subworkflowStep("escalate", escalation, { inputFrom: "nodes.summarize.content" }),
    outputStep("result", { inputFrom: "nodes.summarize.content" })
  ],
  edges: [
    workflowEdge("input", "summarize"),
    workflowEdge("summarize", "escalate", {
      kind: "branch",
      condition: { path: "output.content.urgent", equals: true }
    }),
    workflowEdge("summarize", "result", { kind: "fallback" }),
    workflowEdge("escalate", "result")
  ]
});

export async function main() {
  const items = await readFeedback();
  const app = feedbackApp(escalationTools([]));
  const run = await app.runWorkflow(weeklyDigest(patientTriage), { items });
  const pending = pendingEscalations(items, expectStatus(run, "waiting", "succeeded"));
  console.log(`${run.status}: ${pending.map((request) => request.approvalId).join(", ")}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
