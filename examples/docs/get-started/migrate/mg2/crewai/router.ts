// Migrate from CrewAI: a Flow with `@start`, `@router` and `@listen`. The router is an agent step, and
// branch edges on its answer choose which step runs next.
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

const escalate = tool({
  name: "escalate",
  description: "Page the on-call engineer.",
  inputSchema: { ticket: "string" },
  execute: ({ ticket }: { ticket: string }) => ({ paged: "on-call", ticket })
});
const file = tool({
  name: "file_ticket",
  description: "File the ticket in the normal queue.",
  inputSchema: { ticket: "string" },
  execute: ({ ticket }: { ticket: string }) => ({ queued: "normal", ticket })
});

export const supportFlow = defineWorkflow({
  name: "Support flow",
  outputNodeId: "final",
  steps: [
    inputStep(), // (1)
    agentStep("triage", {
      id: "triage",
      name: "Triage",
      instructions: "Reply with exactly one word: urgent or normal.",
      model: "openai:gpt-4o-mini",
      tools: []
    }, { input: "{{input.ticket}}" }),
    toolStep("urgent", escalate, { arguments: { ticket: "{{input.ticket}}" } }),
    toolStep("normal", file, { arguments: { ticket: "{{input.ticket}}" } }),
    outputStep("final", {
      input: { urgent: "{{nodes.urgent.content}}", normal: "{{nodes.normal.content}}" }
    })
  ],
  edges: [
    workflowEdge("input", "triage"),
    workflowEdge("triage", "urgent", {
      kind: "branch",
      condition: { path: "output.content", equals: "urgent" } // (2)
    }),
    workflowEdge("triage", "normal", { kind: "fallback" }), // (3)
    workflowEdge("urgent", "final"),
    workflowEdge("normal", "final")
  ]
});

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const runs = [];
  for (const ticket of ["Checkout is down for every customer.", "Typo on the pricing page."]) {
    const run = await app.runWorkflow(supportFlow, { ticket });
    const ran = run.steps.filter((step) => step.kind === "tool").map((step) => step.nodeId);
    console.log(`${ticket} -> ${ran.join(", ")}`);
    runs.push(run);
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
