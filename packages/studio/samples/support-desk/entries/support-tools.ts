// The Support sample's tools and its pretend shop (one concern: what the tools can see and do). Everything here is
// sample data for a fictional shop, Acme; no real customer, order or payment is involved.
//
//   lookup_order   read-only: finds the order id in the customer's message (else in the conversation's earlier
//                  messages, newest first, so "Can you refund it instead?" finds the order asked about before) and
//                  returns that order.
//   write_file     writes one note into the sample's outbox; destructive, so Studio asks you first.
//   issue_refund   records a refund in the sample's outbox (no money moves); destructive, so Studio asks you first.
//
// Argument schemas use only the JSON Schema keywords Vertex Gemini's function declarations accept (no pattern or
// exclusiveMinimum); execute() checks the rest itself. The outbox is `.omega/outbox/` inside this project
// (SUPPORT_DESK_OUTBOX overrides it). It lives under `.omega/` because omega dev does not reload the project for files
// there, so a tool's write never restarts a running turn.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tool } from "@omega/core";

export const OUTBOX_ENV = "SUPPORT_DESK_OUTBOX";
export const REFUNDS_LOG = "refunds.log";
/** The longest note write_file takes; the person approving an edit is held to it too (the schema's maxLength). */
export const NOTE_MAX = 2_000;

export interface SampleOrder {
  readonly orderId: string;
  readonly item: string;
  readonly amount: number;
  readonly currency: "USD";
  readonly placed: string;
  readonly status: string;
  readonly carrier: string;
  readonly note: string;
  /** Whether the shop's policy allows a refund for this order today. */
  readonly refundable: boolean;
}

/** Acme's orders (fictional). */
export const ORDERS: readonly SampleOrder[] = [
  {
    orderId: "A-1001", item: "Trail running shoes", amount: 89, currency: "USD", placed: "2026-10-01", status: "lost in transit",
    carrier: "Parcelway", note: "The carrier marked the parcel lost on 2026-10-09 after six days without a scan.", refundable: true
  },
  {
    orderId: "A-1002", item: "Ceramic mug set", amount: 34.5, currency: "USD", placed: "2026-09-28", status: "delivered damaged",
    carrier: "Parcelway", note: "Delivered 2026-10-03; the customer sent a photo of two broken mugs.", refundable: true
  },
  {
    orderId: "A-1003", item: "Wool scarf", amount: 25, currency: "USD", placed: "2026-10-12", status: "in transit",
    carrier: "QuickShip", note: "Last scan 2026-10-15 at the regional hub; expected delivery 2026-10-18.", refundable: false
  }
];

const ORDER_ID = /\b([A-Z])-?(\d{4})\b/i;

/** The order a message names, by its id ("A-1001", "a1001"), or what the message lacks. */
export function findOrder(message: string): { readonly found: true; readonly order: SampleOrder } | { readonly found: false; readonly reason: string } {
  const match = ORDER_ID.exec(message);
  if (match === null) return { found: false, reason: "The message names no order id (they look like A-1001)." };
  const orderId = `${match[1]!.toUpperCase()}-${match[2]}`;
  const order = ORDERS.find((item) => item.orderId === orderId);
  return order === undefined ? { found: false, reason: `There is no order ${orderId}.` } : { found: true, order };
}

/** One earlier message of the conversation, as Studio sends a turn's history (`messages`: oldest first). */
export interface EarlierMessage {
  readonly role: string;
  readonly content: string;
}

/**
 * The order a turn is about: the one its message names; when it names none, the newest order id an earlier message of
 * the conversation names (the customer's or the reply's). What the message lacks otherwise, as findOrder says it.
 */
export function findOrderInConversation(message: string, earlier: readonly EarlierMessage[] | null | undefined)
  : ReturnType<typeof findOrder> {
  const own = findOrder(message);
  if (own.found || ORDER_ID.test(message)) return own;
  for (const item of [...(earlier ?? [])].reverse()) {
    if (typeof item?.content !== "string" || !ORDER_ID.test(item.content)) continue;
    return findOrder(item.content);
  }
  return own;
}

/** Where the tools write: the sample's outbox. */
export function outboxDir(): string {
  const own = process.env[OUTBOX_ENV]?.trim();
  if (own) return own;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".omega", "outbox");
}

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up the Acme order a customer's message names, else the newest one the conversation named before (sample data). Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      message: { type: "string", title: "Customer message" },
      earlier: {
        type: ["array", "null"], title: "Earlier messages",
        items: { type: "object", properties: { role: { type: "string" }, content: { type: "string" } } }
      }
    },
    required: ["message"],
    additionalProperties: false
  },
  annotations: { readOnly: true, idempotent: true },
  execute: async (args: { message: string; earlier?: { role: string; content: string }[] | null }) => {
    const found = findOrderInConversation(args.message, args.earlier);
    return found.found ? { found: true, ...found.order } : { found: false, reason: found.reason };
  }
});

export const writeFile = tool({
  name: "write_file",
  description: "Write a short text note (a .txt file) into the support desk's outbox for the refunds team.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", title: "File name", description: "A .txt file name, such as refund-note.txt", minLength: 5, maxLength: 64 },
      content: { type: "string", title: "Note", minLength: 1, maxLength: NOTE_MAX }
    },
    required: ["path", "content"],
    additionalProperties: false
  },
  annotations: { destructive: true, readOnly: false },
  execute: async (args: { path: string; content: string }) => {
    const name = path.basename(args.path);
    if (!/^[A-Za-z0-9._-]{1,64}\.txt$/.test(name)) throw new Error(`write_file writes .txt files only; ${JSON.stringify(args.path)} is not one.`);
    const dir = outboxDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, name), args.content.endsWith("\n") ? args.content : `${args.content}\n`);
    return { wrote: name, bytes: Buffer.byteLength(args.content) };
  }
});

export const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an Acme order to the customer (sample: records the refund in the outbox; no money moves). " +
    "Refuses an order the policy does not allow, or more than the order's amount.",
  inputSchema: {
    type: "object",
    properties: {
      orderId: { type: "string", title: "Order", description: "The order id, such as A-1001", minLength: 6, maxLength: 6 },
      amount: { type: "number", title: "Amount (USD)", minimum: 0.01 },
      // Titled apart from the decision card's own "Reason (required to reject)", which sits under these fields.
      reason: { type: "string", title: "Refund reason", minLength: 1, maxLength: 200 }
    },
    required: ["orderId", "amount", "reason"],
    additionalProperties: false
  },
  annotations: { destructive: true, readOnly: false },
  execute: async (args: { orderId: string; amount: number; reason: string }) => {
    const order = ORDERS.find((item) => item.orderId === args.orderId);
    if (order === undefined) throw new Error(`There is no order ${args.orderId}.`);
    if (!order.refundable) throw new Error(`Order ${order.orderId} is ${order.status}; the policy allows no refund for it yet.`);
    if (args.amount > order.amount) throw new Error(`Order ${order.orderId} was ${order.amount} USD; a refund of ${args.amount} USD is more than that.`);
    const dir = outboxDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, REFUNDS_LOG), `${JSON.stringify({ orderId: order.orderId, amount: args.amount, reason: args.reason })}\n`);
    return { refunded: args.amount, currency: order.currency, orderId: order.orderId };
  }
});
