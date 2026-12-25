// AgentSpec fields that agent() does not take, here `temperature` and `reliabilityPolicy`. Write
// them on a spec object and run it through runAgent as `{ spec, tools }`.
import { agent, runAgent, tool, type AgentSpec } from "@omega/core";

export async function main() {
  const chargeCard = tool({
    name: "charge_card",
    description: "Charge the customer's card.",
    inputSchema: { amountUsd: "number" },
    execute: () => {
      throw new Error("card declined");
    }
  });
  const base = agent({
    name: "Checkout",
    instructions: "Charge the card, then confirm.",
    model: "anthropic:claude-sonnet-4-6",
    tools: [chargeCard]
  });

  const spec: AgentSpec = {
    ...base.spec,
    temperature: 0.2, // (1)
    reliabilityPolicy: { default: "forgiving", perTool: { charge_card: "fail_fast" } } // (2)
  };
  const strict = await runAgent({ spec, tools: base.tools }, "Charge 20 dollars.");
  const forgiving = await runAgent(base, "Charge 20 dollars.");
  return { strict, forgiving };
}

if (process.argv[1] === import.meta.filename) await main();
