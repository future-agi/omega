// How-to "Route tickets to specialist agents": a decision step picks the ticket fields to route on,
// branch edges send the ticket to every specialist whose condition holds, and a fallback edge sends
// a ticket that matched no branch to a generalist.
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge
} from "@omega/core";

// Step 1: the specialists.
const specialist = (id: string, instructions: string) => ({
  id,
  name: id,
  instructions,
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});

export const specialists = {
  oncall: specialist("oncall", "You are the on-call engineer. Say what you check first."),
  billing: specialist("billing", "You are the billing specialist. Say how you fix the charge."),
  general: specialist("general", "You are a support generalist. Answer in one sentence.")
};

// Step 2: the router.
export const router = defineWorkflow({
  id: "ticket-router",
  name: "Ticket router",
  outputNodeId: "final",
  steps: [
    inputStep(),
    decisionStep("route", {
      input: { priority: "{{input.priority}}", category: "{{input.category}}" } // (1)
    }),
    agentStep("oncall", specialists.oncall, { inputFrom: "input.text" }),
    agentStep("billing", specialists.billing, { inputFrom: "input.text" }),
    agentStep("general", specialists.general, { inputFrom: "input.text" }),
    outputStep("final", {
      input: {
        ticket: "{{input.id}}",
        oncall: "{{nodes.oncall.content}}", // (2)
        billing: "{{nodes.billing.content}}",
        general: "{{nodes.general.content}}"
      }
    })
  ],
  edges: [
    workflowEdge("input", "route"),
    workflowEdge("route", "oncall", {
      kind: "branch",
      condition: { path: "output.priority", equals: "urgent" }
    }),
    workflowEdge("route", "billing", {
      kind: "branch",
      condition: { path: "output.category", equals: "billing" }
    }),
    workflowEdge("route", "general", { kind: "fallback" }), // (3)
    workflowEdge("oncall", "final"),
    workflowEdge("billing", "final"),
    workflowEdge("general", "final")
  ]
});

// Step 3: route the tickets.
export const TICKETS = [
  { id: "T-1001", priority: "normal", category: "billing", text: "I was charged twice in March." },
  { id: "T-1002", priority: "urgent", category: "outage", text: "The dashboard returns 502." },
  { id: "T-1003", priority: "urgent", category: "billing", text: "Checkout fails for EU cards." },
  { id: "T-1004", priority: "normal", category: "how-to", text: "How do I export to CSV?" }
];

export async function main(tickets = TICKETS) {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const runs = [];
  for (const ticket of tickets) {
    const run = await app.runWorkflow(router, ticket);
    const handledBy = run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
    console.log(`${ticket.id} -> ${handledBy.join(" + ")} (${run.status})`);
    runs.push(run);
  }
  return runs;
}

// Variation: a model reads the ticket and names the category; the decision step routes on it.
export const classifier = specialist(
  "classifier",
  "Label the support ticket as billing, outage or other. Answer with the label only."
);
const when = (category: string) =>
  ({ kind: "branch", condition: { path: "output.category", equals: category } }) as const;

export const modelRouter = defineWorkflow({
  id: "ticket-model-router",
  name: "Ticket router (model)",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("classify", classifier, { inputFrom: "input.text" }),
    decisionStep("route", { input: { category: "{{nodes.classify.content}}" } }), // (1)
    agentStep("oncall", specialists.oncall, { inputFrom: "input.text" }),
    agentStep("billing", specialists.billing, { inputFrom: "input.text" }),
    agentStep("general", specialists.general, { inputFrom: "input.text" }),
    outputStep("final")
  ],
  edges: [
    workflowEdge("input", "classify"),
    workflowEdge("classify", "route"),
    workflowEdge("route", "oncall", when("outage")),
    workflowEdge("route", "billing", when("billing")),
    workflowEdge("route", "general", { kind: "fallback" }), // (2)
    workflowEdge("oncall", "final"),
    workflowEdge("billing", "final"),
    workflowEdge("general", "final")
  ]
});

export async function routeByModel(tickets = TICKETS) {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const runs = [];
  for (const ticket of tickets) {
    const run = await app.runWorkflow(modelRouter, ticket);
    const handledBy = run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
    console.log(`${ticket.id} -> ${handledBy.join(" + ")} (${run.status})`);
    runs.push(run);
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
