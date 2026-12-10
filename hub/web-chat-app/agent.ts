// The shop assistant: two tools and a model. `cancel_order` always needs approval, so the runtime
// holds the call until the page answers. With no key a scripted model plays the LLM.
import { agent, tool } from "@omega/core";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";
import type { ModelRequest } from "@omega/core";

export const ORDERS: Record<string, { item: string; status: string; totalUsd: number }> = {
  "A-1042": { item: "Desk lamp", status: "shipped", totalUsd: 42 },
  "A-1043": { item: "Office chair", status: "processing", totalUsd: 180 }
};
export const cancelled: string[] = [];

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look an order up by its id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }) => (ORDERS[orderId] ? { orderId, ...ORDERS[orderId] } : { orderId, error: "No such order." })
});

export const cancelOrder = tool({
  name: "cancel_order",
  description: "Cancel an order and refund it to the card or as store credit.",
  inputSchema: { orderId: "string", refundTo: { type: "string", enum: ["card", "store_credit"] } },
  annotations: { risk: "high", approval: { mode: "always", reason: "Cancelling cannot be undone." } },
  execute: ({ orderId, refundTo }: { orderId: string; refundTo: string }) => {
    const order = ORDERS[orderId];
    if (!order) return { orderId, error: "No such order." };
    cancelled.push(`${orderId} ${refundTo}`);
    return { orderId, cancelled: true, refundUsd: order.totalUsd, refundTo };
  }
});

export const shopAssistant = (model: string) =>
  agent({
    name: "Shop assistant",
    instructions: "You help the customers of an online shop. Look an order up before you answer about it, and cancel an order only when the customer asks. Answer in one or two sentences.",
    model,
    tools: [lookupOrder, cancelOrder]
  });

const lastUser = (request: ModelRequest) => {
  const last = request.messages.filter((message) => message.role === "user").at(-1);
  return typeof last?.content === "string" ? last.content : "";
};

/** One scripted step: call the tool the question asks for, or answer from the tool result just returned. */
function respond(request: ModelRequest) {
  const [result] = lastToolOutputs<Record<string, unknown>>(request);
  const order = /A-\d+/.exec(lastUser(request))?.[0] ?? "A-1042";
  if (result === undefined) {
    return /cancel/i.test(lastUser(request))
      ? { content: "", toolCalls: [{ id: "call_cancel", name: "cancel_order", arguments: { orderId: order, refundTo: "card" } }] }
      : { content: "", toolCalls: [{ id: "call_lookup", name: "lookup_order", arguments: { orderId: order } }] };
  }
  const output: any = result.output.result ?? result.output;
  if (result.output.approval === "rejected") return { content: `Order ${order} stays as it is.` };
  if (output.error) return { content: `${output.error} Please check the order id.` };
  if (output.cancelled) return { content: `Order ${output.orderId} is cancelled, and $${Number(output.refundUsd).toFixed(2)} is on its way as ${String(output.refundTo).replace("_", " ")}.` };
  return { content: `Order ${output.orderId}, a ${String(output.item).toLowerCase()}, is ${output.status}.` };
}

export function createModel() {
  return liveOrScripted({
    maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 8),
    stream: true, // keep the live model's stream() so the page streams
    scripted: { id: "scripted-shop", stream: true, turns: Array.from({ length: 40 }, () => respond) }
  });
}
