/**
 * Cookbook 36: a support-ticket router. A decision node sends each ticket to a specialist agent
 * by its priority and category, with a fallback for everything else.
 *
 * The ticket arrives as JSON (the way a help desk would send it). A decision node picks the fields
 * to route on. Branch edges test them: urgent tickets go to the on-call engineer, billing tickets
 * go to the billing specialist, and a fallback edge sends any ticket that matched neither to a
 * generalist. Branches are not if/else: an urgent billing ticket matches both, and both run.
 *
 * The agents live in agents/*.agent.json, so the same files work with the CLI:
 * `omega workflow run router.workflow.json --spec agents/<id>.agent.json ... --input-json '<ticket>'`.
 * router.workflow.json is this file's graph written out as JSON (the test checks they match).
 *
 * Keyless by default. With OMEGA_LIVE_VERTEX=1 it routes two tickets on Gemini through Vertex AI:
 * two model calls.
 *
 *     node examples/cookbook/36-support-ticket-router/index.mjs
 */
import { readFileSync } from "node:fs";
import { agentStep, createOmega, decisionStep, defineWorkflow, inputStep, outputStep, workflowEdge } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted } from "@omega/core/testing";

// 1. The specialists, as agent spec files. Their "model" is "echo" for the CLI; in code, the
//    recipe swaps in whichever model it runs on, since an agent's model must equal a provider id.
export const SPECIALIST_IDS = ["oncall", "billing", "general"];
export const AGENT_SPECS = Object.fromEntries(
  SPECIALIST_IDS.map((id) => [id, JSON.parse(readFileSync(new URL(`./agents/${id}.agent.json`, import.meta.url), "utf8"))])
);

// 2. The router. `route` copies the two fields to test into its output. Each branch edge tests one
//    field; the fallback edge is taken only when no branch edge matched. The output node collects
//    each specialist's reply; a specialist that did not run reads as null.
export function createRouterWorkflow(specialists) {
  return defineWorkflow({
    id: "support-ticket-router",
    name: "Support-ticket router",
    outputNodeId: "final",
    steps: [
      inputStep(),
      decisionStep("route", { input: { priority: "{{input.priority}}", category: "{{input.category}}" } }),
      agentStep("oncall", specialists.oncall, { inputFrom: "input.text" }),
      agentStep("billing", specialists.billing, { inputFrom: "input.text" }),
      agentStep("general", specialists.general, { inputFrom: "input.text" }),
      outputStep("final", {
        input: {
          ticket: "{{input.id}}",
          oncall: "{{nodes.oncall.content}}",
          billing: "{{nodes.billing.content}}",
          general: "{{nodes.general.content}}"
        }
      })
    ],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "oncall", { kind: "branch", condition: { path: "output.priority", equals: "urgent" } }),
      workflowEdge("route", "billing", { kind: "branch", condition: { path: "output.category", equals: "billing" } }),
      workflowEdge("route", "general", { kind: "fallback" }),
      workflowEdge("oncall", "final"),
      workflowEdge("billing", "final"),
      workflowEdge("general", "final")
    ]
  });
}

// 3. Tickets, as a help desk would send them.
export const TICKETS = [
  { id: "T-1001", priority: "normal", category: "billing", text: "I was charged twice for the March invoice." },
  { id: "T-1002", priority: "urgent", category: "outage", text: "The dashboard returns 502 for every user since 09:40." },
  { id: "T-1003", priority: "urgent", category: "billing", text: "Checkout fails for every EU customer." },
  { id: "T-1004", priority: "normal", category: "how-to", text: "How do I export my data as CSV?" }
];

// 4. The scripted model. All three specialists share it, so each reply is picked by the system
//    prompt (the agent's instructions), not by call order.
const SCRIPTED_OPENERS = {
  oncall: "On-call here: I am paging the incident channel and checking the load balancer first",
  billing: "Billing here: I will check the account's charges and refund anything duplicated",
  general: "Support here: the Export page in Settings covers this step by step"
};

function answerAsSpecialist(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const id = SPECIALIST_IDS.find((specialist) => system.startsWith(AGENT_SPECS[specialist].instructions));
  if (id === undefined) throw new Error(`No scripted reply for system prompt: ${system.slice(0, 60)}`);
  const ticket = request.messages.findLast((message) => message.role === "user")?.content;
  return { content: `${SCRIPTED_OPENERS[id]}. (Re: "${ticket}")` };
}

export function createModel({ turns = 5 } = {}) {
  return liveOrScripted({ scripted: { id: "scripted-support", turns: Array(turns).fill(answerAsSpecialist) }, maxCalls: 2 });
}

// 5. Route tickets. One app, one workflow, one run per ticket.
export async function routeTickets(tickets, { model = createModel() } = {}) {
  const specialists = Object.fromEntries(SPECIALIST_IDS.map((id) => [id, { ...AGENT_SPECS[id], model: model.id }]));
  const flow = createRouterWorkflow(specialists);
  const app = createOmega({ providers: [model] });
  const results = [];
  for (const ticket of tickets) {
    const run = await app.runWorkflow(flow, ticket);
    const handledBy = run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
    results.push({ ticket: ticket.id, status: run.status, handledBy, output: run.output, run });
  }
  return results;
}

if (isMain(import.meta.url)) {
  // Live, two tickets (one model call each): a branch and the fallback.
  const tickets = isLive() ? TICKETS.filter((ticket) => ["T-1002", "T-1004"].includes(ticket.id)) : TICKETS;
  for (const result of await routeTickets(tickets)) {
    console.log(`${result.ticket} -> ${result.handledBy.join(" + ")} (${result.status})`);
    for (const id of result.handledBy) console.log(`  ${id}: ${result.output[id]}`);
  }
}
