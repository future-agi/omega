// Route a ticket with a decision step and conditional edges. Branch edges are tested one by one and
// every edge that matches is taken; the fallback edge is taken only when none of them matched.
import {
  createOmega,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

const handler = (team: string) =>
  tool({
    name: `notify_${team}`,
    description: `Hand the ticket to the ${team} team.`,
    inputSchema: { id: "string" },
    execute: ({ id }: { id: string }) => ({ team, ticket: id })
  });

export function createRouter() {
  return defineWorkflow({
    name: "Ticket router",
    outputNodeId: "final",
    steps: [
      inputStep(),
      decisionStep("route", {
        input: { priority: "{{input.priority}}", category: "{{input.category}}" }
      }),
      toolStep("oncall", handler("oncall"), { arguments: { id: "{{input.id}}" } }),
      toolStep("billing", handler("billing"), { arguments: { id: "{{input.id}}" } }),
      toolStep("general", handler("general"), { arguments: { id: "{{input.id}}" } }),
      outputStep("final", {
        input: {
          oncall: "{{nodes.oncall.content.team}}",
          billing: "{{nodes.billing.content.team}}",
          general: "{{nodes.general.content.team}}"
        }
      })
    ],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "oncall", {
        kind: "branch",
        condition: { path: "output.priority", equals: "urgent" } // (1)
      }),
      workflowEdge("route", "billing", {
        kind: "branch",
        condition: { path: "output.category", equals: "billing" }
      }),
      workflowEdge("route", "general", { kind: "fallback" }), // (2)
      workflowEdge("oncall", "final"),
      workflowEdge("billing", "final"),
      workflowEdge("general", "final")
    ]
  });
}

export async function main() {
  const app = createOmega();
  const router = createRouter();
  const tickets = [
    { id: "T-1", priority: "normal", category: "billing" },
    { id: "T-2", priority: "urgent", category: "billing" },
    { id: "T-3", priority: "normal", category: "how-to" }
  ];
  const runs = [];
  for (const ticket of tickets) {
    const run = await app.runWorkflow(router, ticket);
    const ran = run.steps.filter((step) => step.kind === "tool").map((step) => step.nodeId);
    console.log(`${ticket.id} -> ${ran.join(" + ")}`);
    runs.push(run);
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
