// ToolAnnotations.dataClasses, risk, auth and evidence.required: declarations an agent contract policy
// checks before the first model call. The tool loop itself does not act on them, nor on title,
// openWorld and provenance.
import { runAgent, tool, type AgentContractPolicy } from "@omega/core";

export const chargeCard = tool({
  name: "charge_card",
  description: "Charge the customer's saved card.",
  inputSchema: { amountUsd: "number" },
  annotations: {
    risk: "high",
    approval: { mode: "always" },
    dataClasses: ["payment-card"], // (1)
    auth: [{ type: "apiKey", location: "header", name: "X-Payments-Key" }], // (2)
    evidence: { required: true, kinds: ["argument_keys"] }, // (3)
    title: "Charge card", // (4)
    openWorld: true,
    provenance: { kind: "local", source: "billing-service", version: "3.2" } // (5)
  },
  execute: ({ amountUsd }: { amountUsd: number }) => ({ charged: amountUsd })
});

export async function main(contractPolicy: AgentContractPolicy) {
  return runAgent(
    {
      name: "Billing agent",
      instructions: "Charge the card when asked.",
      model: "openai:gpt-4o-mini",
      tools: [chargeCard]
    },
    "Charge $20.",
    { contractPolicy, approveTool: () => ({ approved: true }) } // (6)
  );
}

if (process.argv[1] === import.meta.filename) await main({ deniedDataClasses: ["payment-card"] });
