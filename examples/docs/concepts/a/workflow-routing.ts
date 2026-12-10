// The routing pattern as a workflow: a decision node reads each ticket, and conditioned branch
// edges send it on. Every branch whose condition matches is taken, so one ticket can go two ways;
// the fallback edge is taken only when no branch matched.
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  decisionStep,
  defineWorkflow,
  inputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

export async function main() {
  const queue = (team: string) =>
    tool({
      name: `queue_for_${team}`,
      description: `Put a ticket in the ${team} queue.`,
      inputSchema: { text: "string" },
      execute: ({ text }: { text: string }) => ({ team, text })
    });
  const router = defineWorkflow({
    name: "Ticket router",
    steps: [
      inputStep("ticket"),
      decisionStep("route"),
      toolStep("oncall", queue("oncall"), { arguments: { text: "{{input.text}}" } }),
      toolStep("billing", queue("billing"), { arguments: { text: "{{input.text}}" } }),
      toolStep("general", queue("general"), { arguments: { text: "{{input.text}}" } })
    ],
    edges: [
      workflowEdge("ticket", "route"),
      workflowEdge("route", "oncall", {
        kind: "branch",
        condition: { path: "output.urgent", equals: true }
      }),
      workflowEdge("route", "billing", {
        kind: "branch",
        condition: { path: "output.category", equals: "billing" }
      }),
      workflowEdge("route", "general", { kind: "fallback" }) // (1)
    ]
  });
  const runtime = new OmegaRuntime();
  for (const definition of router.tools) runtime.tools.register(definition);
  const runner = new AgentWorkflowRunner({ runtime });

  const tickets = [
    { text: "Checkout is down", category: "outage", urgent: true },
    { text: "Refund my order", category: "billing", urgent: false },
    { text: "Charged twice today", category: "billing", urgent: true }, // (2)
    { text: "How do I export data?", category: "question", urgent: false }
  ];
  const routes: string[][] = [];
  for (const ticket of tickets) {
    const run = await runner.run(router.workflow, { input: ticket });
    const handled = run.steps.filter((step) => step.kind === "tool").map((step) => step.nodeId);
    routes.push(handled);
    console.log(`${ticket.text.padEnd(22)} -> ${handled.join(", ")}`);
  }
  return routes;
}

if (process.argv[1] === import.meta.filename) await main();
