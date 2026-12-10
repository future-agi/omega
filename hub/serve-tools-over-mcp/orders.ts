// Two order tools. Annotations tell an MCP server which tool only reads and which one changes money.
import { tool } from "@omega/core";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order in full.",
  inputSchema: { orderId: "string" },
  annotations: { destructive: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, refunded: true })
});
