// How-to "Plan, solve and verify": a planner turns a purchase question into a plan, a solver prices
// it with a tool, and a verifier re-checks the total with a tool of its own. defineTeam runs them in
// that order. Step 1 is the tools, step 2 the agents, step 3 the team, step 4 reading the verdict.
import { agent, createOmega, createProviderFromModel, defineTeam, tool } from "@omega/core";

type Line = { item: "widget" | "gadget"; quantity: number };
const CATALOG_USD = { widget: 10, gadget: 25 };
const lines = {
  type: "array",
  minItems: 1,
  items: {
    type: "object",
    properties: {
      item: { type: "string", enum: ["widget", "gadget"] },
      quantity: { type: "integer", minimum: 1 }
    },
    required: ["item", "quantity"],
    additionalProperties: false
  }
};
function totalUsd(order: Line[], taxPercent: number): number {
  const subtotal = order.reduce((sum, { item, quantity }) => sum + CATALOG_USD[item] * quantity, 0);
  return Math.round(subtotal * (100 + taxPercent)) / 100;
}

export const priceOrder = tool({
  name: "price_order",
  description: "Price order lines from the catalog, add sales tax, and return the total in USD.",
  inputSchema: { lines, taxPercent: "number" },
  execute: (input: { lines: Line[]; taxPercent: number }) => ({
    totalUsd: totalUsd(input.lines, input.taxPercent)
  })
});
export const checkQuote = tool({
  name: "check_quote",
  description: "Recompute an order's total from the catalog and compare it with a claimed total.",
  inputSchema: { lines, taxPercent: "number", claimedUsd: "number" },
  execute: (input: { lines: Line[]; taxPercent: number; claimedUsd: number }) => {
    const expectedUsd = totalUsd(input.lines, input.taxPercent); // (1)
    const ok = Math.abs(expectedUsd - input.claimedUsd) < 0.005;
    return { ok, expectedUsd, claimedUsd: input.claimedUsd };
  }
});

// Step 2: the three agents. Each one is shown only the previous agent's answer.
export const planner = agent({
  id: "planner",
  name: "Planner",
  instructions: "Turn the question into a plan. Restate every item, its quantity and the tax rate.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});
export const solver = agent({
  id: "solver",
  name: "Solver",
  instructions: "Price the plan with price_order. End with: QUOTE: <lines> | tax <n>% | total $<n>",
  model: "openai:gpt-4o-mini",
  tools: [priceOrder]
});
export const verifier = agent({
  id: "verifier",
  name: "Verifier",
  instructions: "Check the quote with check_quote. Reply VERIFIED or REJECTED, with the totals.",
  model: "openai:gpt-4o-mini",
  tools: [checkQuote]
});

// Step 3: the team, run as a workflow.
export async function main(question = "What do a widget and two gadgets cost with 8% sales tax?") {
  const team = defineTeam({ name: "Purchasing team", agents: [planner, solver, verifier], handoff: "previous" }); // (1)
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [planner, solver, verifier] // (2)
  });
  const run = await app.runWorkflow(team, question);

  // Step 4: accept the quote only on a verified verdict.
  const verdict = typeof run.output === "string" ? run.output : "";
  const accepted = run.status === "succeeded" && verdict.startsWith("VERIFIED"); // (1)
  console.log(`status: ${run.status}`);
  console.log(`verdict: ${verdict}`);
  console.log(`accepted: ${accepted}`);
  return { run, accepted };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
