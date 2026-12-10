import { runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const getOrder = tool({
  name: "get_order",
  description: "The status of an order.",
  inputSchema: { orderId: "string" }, // (1)
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order.",
  inputSchema: { orderId: "string" },
  annotations: { destructive: true }, // (1)
  execute: ({ orderId }: { orderId: string }) => ({ orderId, refunded: true })
});

export const orderDesk = {
  name: "Order desk",
  instructions: "Look orders up with get_order, and refund with refund_order.",
  model: "openai:gpt-4o-mini",
  tools: [getOrder, refundOrder]
};

export const approveTool: ToolApprovalHandler = (request) => {
  const orderId = String(request.arguments.orderId);
  return orderId.startsWith("A-") // (2)
    ? { approved: true, reviewerId: "support-desk" }
    : { approved: false, reason: `Refunds for order ${orderId} need a manager.` };
};

export async function main(input = "Check order 42, then refund order A-1.") {
  const result = await runAgent(orderDesk, input, { approveTool }); // (3)
  for (const call of result.toolResults) {
    console.log(`${call.name} ok=${call.ok}${call.ok ? "" : ` error=${call.error}`}`); // (4)
  }
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
