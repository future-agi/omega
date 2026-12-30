// Challenge 2 of "Build a support desk": a shipping specialist with its own read-only tool, and a
// triage agent that can hand off to it.
import { agent, createOmega, createProviderFromModel, tool, type ModelProvider } from "@future-agi/omega-core";
import { ORDERS } from "../01-look-up-orders.ts";
import { billingAgent, refundPolicy } from "../02-gate-refunds.ts";
import { securityAgent } from "../03-triage.ts";

export const trackOrder = tool({
  name: "track_order",
  description: "Where an order is now: its delivery status.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }) => ({
    orderId,
    status: ORDERS[orderId]?.status ?? "unknown"
  })
});

export function shippingAgent(model: string) {
  return agent({
    id: "shipping",
    name: "Shipping",
    instructions: "You answer delivery questions. Track the order with track_order first.",
    model,
    tools: [trackOrder]
  });
}

export function triageAgent(model: string) {
  return agent({
    id: "triage",
    name: "Triage",
    instructions:
      "You are the front desk of an online shop. Never solve the problem yourself. Hand billing " +
      "questions to billing, delivery questions to shipping and hacked accounts to security " +
      "with omega_handoff.",
    model,
    tools: [],
    handoffs: ["billing", "shipping", "security"], // (1)
    handoffPolicies: [{ toAgentId: "security", requireApproval: true }]
  });
}

export function createDesk(provider: ModelProvider) {
  return createOmega({
    providers: [provider],
    agents: [
      triageAgent(provider.id),
      billingAgent(provider.id),
      shippingAgent(provider.id), // (2)
      securityAgent(provider.id)
    ],
    approveTool: refundPolicy
  });
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const desk = createDesk(provider);
  const result = await desk.run("triage", "Where is my order A-1043?", { maxHandoffs: 1 });
  const chain = result.metadata?.handoffChain as string[] | undefined;
  console.log(`route: ${chain?.join(" -> ") ?? result.agentId}`);
  console.log(`${result.agentId}: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
