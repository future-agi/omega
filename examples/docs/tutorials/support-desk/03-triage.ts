// Tutorial "Build a support desk", step 3: a triage agent in front of the specialists. It hands
// billing questions to billing. The security route needs a person, so the desk holds it.
import { agent, createOmega, createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { billingAgent, refundPolicy } from "./02-gate-refunds.ts";

export function securityAgent(model: string) {
  return agent({
    id: "security",
    name: "Security",
    instructions: "You handle hacked accounts. Lock the account and tell the customer so.",
    model,
    tools: [] // (1)
  });
}

export function triageAgent(model: string) {
  return agent({
    id: "triage",
    name: "Triage",
    instructions:
      "You are the front desk of an online shop. Never solve the problem yourself. Hand billing " +
      "questions to billing and hacked accounts to security with omega_handoff.",
    model,
    tools: [],
    handoffs: ["billing", "security"], // (2)
    handoffPolicies: [{ toAgentId: "security", requireApproval: true }] // (3)
  });
}

export function createDesk(provider: ModelProvider) {
  return createOmega({
    providers: [provider],
    agents: [
      triageAgent(provider.id),
      billingAgent(provider.id),
      securityAgent(provider.id)
    ], // (1)
    approveTool: refundPolicy // (2)
  });
}

export const QUESTIONS = [
  "I was charged twice for order A-1042. Please refund the extra charge.",
  "Someone logged in to my account from another country."
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const desk = createDesk(provider);
  const results = [];
  for (const question of QUESTIONS) {
    const result = await desk.run("triage", question, { maxHandoffs: 1 }); // (1)
    const chain = result.metadata?.handoffChain as string[] | undefined;
    const held = result.metadata?.handoffBlocked as { toAgentId: string } | undefined; // (2)
    console.log(`customer: ${question}`);
    console.log(`  route: ${chain?.join(" -> ") ?? result.agentId}`);
    if (held !== undefined) {
      console.log(`  held for a person: ${held.toAgentId} (${result.handoff?.reason})`);
    } else {
      console.log(`  ${result.agentId}: ${result.content}`);
    }
    results.push(result);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
