// addConditionalEdges with a routing function, as a workflow. The routing function becomes a tool
// step that returns the route; branch edges test that one value, and the fallback edge is the default.
import {
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

const route = tool({
  name: "route_ticket",
  description: "Pick the team for a ticket.",
  inputSchema: { text: "string" },
  execute: ({ text }: { text: string }) => { // (1)
    if (/refund|invoice|charge/i.test(text)) return { route: "billing" };
    if (/error|crash/i.test(text)) return { route: "tech" };
    return { route: "other" };
  }
});
const team = (name: string) =>
  tool({
    name: `${name}_team`,
    description: `Hand the ticket to the ${name} team.`,
    inputSchema: { ticket: "string" },
    execute: ({ ticket }: { ticket: string }) => ({ team: name, ticket })
  });
const ticket = { arguments: { ticket: "{{input.text}}" } };

export const router = defineWorkflow({
  name: "Ticket router",
  outputNodeId: "final",
  steps: [
    inputStep(),
    toolStep("route", route, { arguments: { text: "{{input.text}}" } }),
    toolStep("billing", team("billing"), ticket),
    toolStep("tech", team("tech"), ticket),
    toolStep("general", team("general"), ticket),
    outputStep("final")
  ],
  edges: [
    workflowEdge("input", "route"),
    workflowEdge("route", "billing", {
      kind: "branch", condition: { path: "output.content.route", equals: "billing" } // (2)
    }),
    workflowEdge("route", "tech", {
      kind: "branch", condition: { path: "output.content.route", equals: "tech" }
    }),
    workflowEdge("route", "general", { kind: "fallback" }), // (3)
    workflowEdge("billing", "final"),
    workflowEdge("tech", "final"),
    workflowEdge("general", "final")
  ]
});

export async function main() {
  const app = createOmega();
  const ran: string[] = [];
  for (const text of ["I was charged twice.", "The app shows an error.", "Do you ship to Oslo?"]) {
    const run = await app.runWorkflow(router, { text });
    ran.push(`${text} -> ${run.steps.map((step) => step.nodeId).slice(2, -1).join(", ")}`);
  }
  for (const line of ran) console.log(line);
  return ran;
}

if (process.argv[1] === import.meta.filename) await main();
