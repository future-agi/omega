// The order tools the options examples share. A tool is plain data plus a function, so examples
// build it once and pass it to each agent.
import { tool } from "@omega/core";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: { destructive: true }, // needs approval before it runs
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({
    orderId,
    refundedUsd: amountUsd
  })
});

export async function main() {
  return { lookupOrder, refundOrder };
}

if (process.argv[1] === import.meta.filename) await main();
