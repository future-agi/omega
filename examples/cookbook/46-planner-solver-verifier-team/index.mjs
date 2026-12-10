/**
 * Cookbook 46: a planner, solver and verifier team, run in a fixed order.
 *
 * defineTeam chains three agents: the planner turns a purchase question into a plan, the solver
 * prices it with tools, and the verifier re-checks the solver's quote with a tool of its own. Each
 * agent is shown only the previous agent's answer. The team is a workflow, so runWorkflow returns
 * every step: who ran, in which superstep, with what input, and which tools each agent called.
 *
 * Keyless only: one scripted model plays all three agents. A run makes six model calls, more than
 * the two a live cookbook run may spend, so OMEGA_LIVE_VERTEX is ignored here.
 *
 *     node examples/cookbook/46-planner-solver-verifier-team/index.mjs
 */
import { agent, createOmega, defineTeam, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { lastToolOutputs, scriptedModel } from "@omega/core/testing";

const CATALOG_USD = { widget: 10, gadget: 25 };
const ITEMS = Object.keys(CATALOG_USD);
const cents = (amount) => Math.round(amount * 100) / 100;
const lineSchema = {
  type: "object",
  properties: { item: { type: "string", enum: ITEMS }, quantity: { type: "integer", minimum: 1 } },
  required: ["item", "quantity"],
  additionalProperties: false
};

// 1. The solver's tools price the order. The verifier's tool recomputes the total from the catalog
//    on its own, so a wrong quote cannot pass by reusing the solver's numbers.
export const priceLines = tool({
  name: "price_lines",
  description: "Price each order line from the catalog and return the line totals and the subtotal in USD.",
  inputSchema: { lines: { type: "array", minItems: 1, items: lineSchema } },
  execute: ({ lines }) => {
    const priced = lines.map(({ item, quantity }) => ({ item, quantity, unitPriceUsd: CATALOG_USD[item], lineTotalUsd: cents(CATALOG_USD[item] * quantity) }));
    return { lines: priced, subtotalUsd: cents(priced.reduce((sum, line) => sum + line.lineTotalUsd, 0)) };
  }
});

export const applyTax = tool({
  name: "apply_tax",
  description: "Apply a sales-tax percentage to an amount in USD.",
  inputSchema: { amountUsd: { type: "number", minimum: 0 }, ratePercent: { type: "number", minimum: 0, maximum: 25 } },
  execute: ({ amountUsd, ratePercent }) => {
    const taxUsd = cents((amountUsd * ratePercent) / 100);
    return { amountUsd, ratePercent, taxUsd, totalUsd: cents(amountUsd + taxUsd) };
  }
});

export const checkQuote = tool({
  name: "check_quote",
  description: "Recompute an order total from the catalog and compare it with a claimed total.",
  inputSchema: {
    lines: { type: "array", minItems: 1, items: lineSchema },
    ratePercent: { type: "number", minimum: 0, maximum: 25 },
    claimedTotalUsd: { type: "number" }
  },
  execute: ({ lines, ratePercent, claimedTotalUsd }) => {
    const subtotal = lines.reduce((sum, { item, quantity }) => sum + CATALOG_USD[item] * quantity, 0);
    const expectedTotalUsd = cents(subtotal * (1 + ratePercent / 100));
    return { ok: Math.abs(expectedTotalUsd - claimedTotalUsd) < 0.005, expectedTotalUsd, claimedTotalUsd };
  }
});

// 2. The agents. Each one sees only the previous agent's answer, so the planner restates every
//    item, quantity and the tax rate, and the solver ends with a quote line the verifier can check.
export const PLANNER_INSTRUCTIONS =
  "Turn the purchase question into a short numbered plan. Restate every item with its quantity " +
  "(for example 'widget x1') and the tax rate: the solver sees only your plan, not the question.";
export const SOLVER_INSTRUCTIONS =
  "Follow the plan. Get every number from the tools: price_lines, then apply_tax on the subtotal. " +
  "End with one line: 'QUOTE: <item> x<qty> @ $<unit>, ... | subtotal $<n> | tax <rate>% $<n> | total $<n>'.";
export const VERIFIER_INSTRUCTIONS =
  "You see only the solver's quote. Call check_quote with its lines, tax rate and total. " +
  "Reply 'VERIFIED: total $<n> matches the catalog.' or 'REJECTED: claimed $<n>, expected $<n>.'";

export function createTeamAgents(model) {
  return {
    planner: agent({ id: "planner", name: "Planner", instructions: PLANNER_INSTRUCTIONS, model: model.id, tools: [] }),
    solver: agent({ id: "solver", name: "Solver", instructions: SOLVER_INSTRUCTIONS, model: model.id, tools: [priceLines, applyTax] }),
    verifier: agent({ id: "verifier", name: "Verifier", instructions: VERIFIER_INSTRUCTIONS, model: model.id, tools: [checkQuote] })
  };
}

// 3. The scripted model: one turn function per agent, picked by request.agent.id. The solver's
//    tool calls are parsed from the plan it was shown, and the verifier's from the quote it was shown.
const money = (amount) => `$${amount.toFixed(2)}`;
const lastUserText = (request) => request.messages.filter((message) => message.role === "user").at(-1).content;
const parseLines = (text) => [...text.matchAll(/\b([a-z]+) x(\d+)/g)].map(([, item, quantity]) => ({ item, quantity: Number(quantity) }));
const parseRate = (text) => Number(/(\d+(?:\.\d+)?)%/.exec(text)[1]);

export const ROLE_TURNS = {
  planner: () => ({ content: "Plan: 1) price the order lines widget x1, gadget x2; 2) apply 8% sales tax to the subtotal." }),
  solver: (request) => {
    const toolTurns = request.messages.filter((message) => message.role === "assistant" && message.toolCalls?.length).length;
    if (toolTurns === 0) return { content: "", toolCalls: [{ id: "s1", name: "price_lines", arguments: { lines: parseLines(lastUserText(request)) } }] };
    if (toolTurns === 1) {
      const [{ output }] = lastToolOutputs(request);
      const ratePercent = parseRate(request.messages.find((message) => message.role === "user").content);
      return { content: "", toolCalls: [{ id: "s2", name: "apply_tax", arguments: { amountUsd: output.subtotalUsd, ratePercent } }] };
    }
    const priced = request.messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
    const [{ lines, subtotalUsd }, { ratePercent, taxUsd, totalUsd }] = priced;
    const lineText = lines.map((line) => `${line.item} x${line.quantity} @ ${money(line.unitPriceUsd)}`).join(", ");
    return { content: `QUOTE: ${lineText} | subtotal ${money(subtotalUsd)} | tax ${ratePercent}% ${money(taxUsd)} | total ${money(totalUsd)}` };
  },
  verifier: (request) => {
    if (!request.messages.some((message) => message.role === "tool")) {
      const quote = lastUserText(request);
      const claimedTotalUsd = Number(/\btotal \$([\d.]+)/.exec(quote)[1]);
      return { content: "", toolCalls: [{ id: "v1", name: "check_quote", arguments: { lines: parseLines(quote), ratePercent: parseRate(quote), claimedTotalUsd } }] };
    }
    const [{ output }] = lastToolOutputs(request);
    return {
      content: output.ok
        ? `VERIFIED: total ${money(output.claimedTotalUsd)} matches the catalog.`
        : `REJECTED: claimed ${money(output.claimedTotalUsd)}, expected ${money(output.expectedTotalUsd)}.`
    };
  }
};

export function createModel(turns = ROLE_TURNS) {
  const byAgent = (request) => {
    const turn = turns[request.agent.id];
    if (turn === undefined) throw new Error(`No scripted turn for agent ${request.agent.id}`);
    return turn(request);
  };
  // planner 1 call + solver 3 calls + verifier 2 calls.
  return scriptedModel({ id: "scripted-team", turns: Array(6).fill(byAgent) });
}

// 4. The team and the run. defineTeam returns a workflow graph: input -> planner -> solver ->
//    verifier -> final. The app must have the agents registered so their tools are registered too.
export const QUESTION = "What do a widget and two gadgets cost with 8% sales tax?";

export async function runTeam({ model = createModel(), question = QUESTION } = {}) {
  const agents = createTeamAgents(model);
  const team = defineTeam({ name: "Purchasing team", agents: [agents.planner, agents.solver, agents.verifier], handoff: "previous" });
  const app = createOmega({ providers: [model], agents: [agents.planner, agents.solver, agents.verifier] });
  const run = await app.runWorkflow(team, question);
  return { run, team, model };
}

if (isMain(import.meta.url)) {
  const { run } = await runTeam();
  for (const step of run.steps.filter((item) => item.kind === "agent")) {
    console.log(`${step.output.agentId} (superstep ${step.superstep}): ${step.output.content}`);
    for (const call of step.output.toolResults) console.log(`  tool ${call.name} ok=${call.ok} ->`, JSON.stringify(call.content));
  }
  console.log(`status: ${run.status}`);
  console.log(`output: ${run.output}`);
}
