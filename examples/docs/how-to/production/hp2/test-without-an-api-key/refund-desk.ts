// The code under test on "Test without an API key": a refund desk with two tools. It names a vendor
// model and holds no test code; its test swaps the model for a scripted one.
import { agent, runAgent, tool, type RunAgentOptions } from "@omega/core";

const DELIVERED_DAYS_AGO: Record<string, number> = { "A-100": 12, "B-200": 45 };

export function createRefundDesk() {
  const refunds: string[] = [];
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order: how many days ago it was delivered.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => {
      const days = DELIVERED_DAYS_AGO[orderId];
      if (days === undefined) throw new Error(`No order ${orderId}`);
      return { orderId, deliveredDaysAgo: days };
    }
  });
  const issueRefund = tool({
    name: "issue_refund",
    description: "Refund an order in full.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      refunds.push(orderId); // (1)
      return { orderId, refunded: true };
    }
  });
  const desk = agent({
    name: "Refund desk",
    instructions: "Look the order up. Refund it only if it was delivered 30 days ago or less.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder, issueRefund]
  });
  return { desk, refunds };
}

export async function main(input: string, options: RunAgentOptions = {}) {
  const { desk, refunds } = createRefundDesk();
  const result = await runAgent(desk, input, options); // (2)
  return { result, refunds };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "Refund order A-100.");
