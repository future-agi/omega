// Tutorial "Build a supervisor with specialist agents", step 1: a lead that routes each question to
// one specialist. Pricing looks up a unit price, shipping a lead time, and the lead hands the
// conversation to the one that fits with omega_handoff.
import { agent, createOmega, createProviderFromModel, tool, type ModelProvider } from "@future-agi/omega-core";

/** What each supplier quoted: the price of one widget in USD, and the days it needs to deliver. */
export const QUOTES: Readonly<Record<string, { unitUsd: number; leadDays: number }>> = {
  Acme: { unitUsd: 12.5, leadDays: 9 },
  Bolt: { unitUsd: 11, leadDays: 21 }
};

export const unitPrice = tool({
  name: "unit_price",
  description: "The price of one widget in USD, as quoted by a supplier.",
  inputSchema: { supplier: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ supplier }: { supplier: string }) => ({
    supplier,
    unitUsd: QUOTES[supplier]?.unitUsd ?? null
  })
});

export const leadTime = tool({
  name: "lead_time",
  description: "How many days a supplier needs to deliver an order.",
  inputSchema: { supplier: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ supplier }: { supplier: string }) => ({
    supplier,
    leadDays: QUOTES[supplier]?.leadDays ?? null
  })
});

export function pricingAgent(model: string) {
  return agent({
    id: "pricing",
    name: "Pricing",
    instructions: "You answer price questions. Look the price up with unit_price, then answer.",
    model,
    tools: [unitPrice] // (1)
  });
}

export function shippingAgent(model: string) {
  return agent({
    id: "shipping",
    name: "Shipping",
    instructions: "You answer delivery questions. Look it up with lead_time, then answer.",
    model,
    tools: [leadTime]
  });
}

export function leadAgent(model: string) {
  return agent({
    id: "lead",
    name: "Purchasing lead",
    instructions:
      "You run a purchasing desk. Never answer yourself: hand price questions to pricing and " +
      "delivery questions to shipping with omega_handoff.",
    model,
    tools: [], // (2)
    handoffs: ["pricing", "shipping"] // (3)
  });
}

export const QUESTIONS = [
  "What does Acme charge for one widget?",
  "How many days does Bolt need to deliver?"
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const app = createOmega({
    providers: [provider],
    agents: [leadAgent(provider.id), pricingAgent(provider.id), shippingAgent(provider.id)]
  });
  const results = [];
  for (const question of QUESTIONS) {
    const result = await app.run("lead", question, { maxHandoffs: 1 }); // (1)
    const route = (result.metadata?.handoffChain as string[] | undefined) ?? [result.agentId];
    console.log(`${route.join(" -> ")}: ${String(result.content)}`); // (2)
    results.push(result);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
