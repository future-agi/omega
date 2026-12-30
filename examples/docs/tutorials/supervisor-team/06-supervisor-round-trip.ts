// Tutorial "Build a supervisor with specialist agents", step 6: the supervisor shape of LangGraph's
// createSupervisor. The lead visits each specialist, each route brings the specialist's answer back,
// and the lead answers from what they found.
import { agent, createOmega, createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { leadTime, unitPrice } from "./01-route-to-a-specialist.ts";

export function supervisorTeam(model: string) {
  const lead = agent({
    id: "lead",
    name: "Purchasing lead",
    instructions:
      "You supervise a pricing and a shipping specialist. To choose a supplier, hand off to " +
      "pricing, then to shipping, then answer from what they found.",
    model,
    tools: [],
    handoffs: ["pricing", "shipping"],
    handoffPolicies: [
      { toAgentId: "pricing", returnToSource: true }, // (1)
      { toAgentId: "shipping", returnToSource: true }
    ]
  });
  const pricing = agent({
    id: "pricing",
    name: "Pricing",
    instructions: "Look up each supplier's price with unit_price, then answer with the prices.",
    model,
    tools: [unitPrice]
  });
  const shipping = agent({
    id: "shipping",
    name: "Shipping",
    instructions: "Look up each supplier's lead time with lead_time, then answer with the lead times.",
    model,
    tools: [leadTime]
  });
  return [lead, pricing, shipping];
}

export const QUESTION = "Which supplier, Acme or Bolt, can deliver 500 widgets within 14 days, and at what cost?";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  maxHandoffs = 4
) {
  const app = createOmega({ providers: [provider], agents: supervisorTeam(provider.id) });
  const result = await app.run("lead", QUESTION, { maxHandoffs }); // (2)
  const chain = (result.metadata?.handoffChain as string[] | undefined) ?? [result.agentId];
  console.log(chain.join(" -> "));
  console.log(`${result.agentId}: ${String(result.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
