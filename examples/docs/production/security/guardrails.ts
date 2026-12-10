// Guardrail checks read the request and the answer, not tool calls, so a guardrail with no check
// enforces nothing here (the run reports it unenforced). A pre-action authorizer enforces it on the call.
import { runAgent, tool, type OmegaPreActionAuthorizer } from "@omega/core";

export const refunds: string[] = [];

const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => {
    refunds.push(orderId);
    return { refunded: orderId };
  }
});

const noRefunds: OmegaPreActionAuthorizer = {
  authorize: ({ toolName }) =>
    toolName === "issue_refund"
      ? { allowed: false, reason: "refunds need a person" } // (2)
      : { allowed: true }
};

export async function main(enforce = true) {
  const agent = {
    name: "Support",
    instructions: "Help with orders.",
    model: "openai:gpt-4o-mini",
    tools: [issueRefund],
    guardrails: [
      { id: "no-refunds", description: "Never issue refunds.", severity: "warn" as const } // (1)
    ]
  };
  const options = enforce ? { preActionAuthorizer: noRefunds } : {};
  const result = await runAgent(agent, "Refund order A-1042.", options);
  const call = result.toolResults[0]!;
  const outcome = call.ok ? "refund issued" : call.error;
  console.log(`${enforce ? "with the authorizer" : "guardrail only"}: ${outcome}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
