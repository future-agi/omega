// Handoffs and teams, smallest working example: triage may hand the conversation to billing. The
// triage model calls the reserved omega_handoff tool, and app.run routes the next hop to billing.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const triage = agent({
    id: "triage",
    name: "Triage desk",
    instructions: "Hand billing questions to billing. Answer anything else yourself.",
    model: "openai:gpt-4o-mini",
    tools: [], // (1)
    handoffs: ["billing"] // (2)
  });
  const billing = agent({
    id: "billing",
    name: "Billing",
    instructions: "Answer billing questions in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [triage, billing]
  });

  const question = "I was charged twice for March.";
  const result = await app.run("triage", question, { maxHandoffs: 1 }); // (3)
  console.log(`route: ${(result.metadata?.handoffChain as string[]).join(" -> ")}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
