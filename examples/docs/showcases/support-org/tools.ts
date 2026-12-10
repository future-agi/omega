// The support org's tools: two that read your shop's data, one that moves money, and one that
// writes a case note to the memory every specialist shares.
import { tool } from "@omega/core";

interface Order {
  readonly customerId: string;
  readonly item: string;
  readonly charges: number[];
  readonly parcel: string;
}

/** Your order database: who ordered, every charge taken, and where the parcel is. */
export const ORDERS: Readonly<Record<string, Order>> = {
  "A-1042": { customerId: "ada", item: "Desk lamp", charges: [42, 42], parcel: "delivered" },
  "A-1043": { customerId: "ada", item: "Monitor arm", charges: [120], parcel: "delivered" },
  "A-1044": { customerId: "ada", item: "Office chair", charges: [310], parcel: "lost in transit" }
};

/** Refunds your payment provider has paid, as "<order> <amount>". */
export const refundsPaid: string[] = [];

/** The signed-in customer's order, or undefined: one customer never reads another's orders. */
export const orderFor = (orderId: string, customerId: string | undefined) =>
  ORDERS[orderId]?.customerId === customerId ? ORDERS[orderId] : undefined;

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up one of the customer's orders: the item, every charge taken, the parcel.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }, context) => {
    const order = orderFor(orderId, context.userId); // (1)
    if (order === undefined) return { orderId, error: "No such order for this customer." };
    return { orderId, ...order };
  }
});

export const trackParcel = tool({
  name: "track_parcel",
  description: "Where the parcel of one of the customer's orders is now.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }, context) => ({
    orderId,
    parcel: orderFor(orderId, context.userId)?.parcel ?? "unknown"
  })
});

export const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an amount to the card an order was paid with.",
  inputSchema: { orderId: "string", amount: "number" },
  annotations: {
    risk: "high",
    approval: { mode: "always", reason: "Refunds move money." }, // (1) waits for approval
    evidence: { required: true, kinds: ["argument_keys", "permission_decision"] },
    permissions: [
      {
        id: "refund.issue",
        label: "Refund a customer",
        surface: "network",
        grants: ["execute"],
        scope: "account",
        reason: "Sends money back to the customer's card.",
        risk: "high",
        duration: "session" // (2)
      }
    ]
  },
  execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
    refundsPaid.push(`${orderId} ${amount}`); // (3)
    return { orderId, refunded: amount };
  }
});

export const saveCaseNote = tool({
  name: "save_case_note",
  description: "Save a one-line note about this customer's case for the rest of the support team.",
  inputSchema: { note: "string" },
  annotations: { risk: "low" },
  execute: async ({ note }: { note: string }, context) => {
    if (context.userId === undefined) return { ok: false, error: "No signed-in customer." };
    const record = await context.remember({
      scope: "user",
      ownerId: context.userId, // (4)
      kind: "episodic",
      content: `${context.agent.name}: ${note}`,
      tags: ["case-note"],
      importance: 0.7
    });
    return { ok: true, noteId: record.id };
  }
});
