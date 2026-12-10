import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an order in full.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ refunded: orderId })
  });
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    tools: [issueRefund],
    agents: [
      agent({
        id: "refunds",
        name: "Refunds",
        instructions: "Refund with issue_refund.",
        model,
        tools: "all"
      }),
      agent({ id: "faq", name: "FAQ", instructions: "Answer questions.", model, tools: [] })
    ]
  });

  return app.run("refunds", "Refund order A-1."); // expects issue_refund to be offered
}

if (process.argv[1] === import.meta.filename) console.log((await main()).content);
