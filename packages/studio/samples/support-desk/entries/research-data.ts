// The Research team sample's sources (one concern: what its two researchers can read). Acme and every number,
// policy and ticket here are fictional sample data; nothing describes a real company, product or vendor.

import { tool } from "@omega/core";

/** Acme's weekly numbers (fictional), by metric name. */
export const ACME_NUMBERS: Readonly<Record<string, { readonly value: number; readonly unit: string; readonly note: string }>> = {
  orders_per_week: { value: 4_180, unit: "orders", note: "average over the last 8 weeks" },
  average_order_value: { value: 46.2, unit: "USD", note: "last 8 weeks" },
  return_rate: { value: 0.081, unit: "share of orders", note: "returns started within 30 days" },
  return_shipping_cost: { value: 7.4, unit: "USD per return", note: "label paid by the customer today" },
  repeat_purchase_rate: { value: 0.27, unit: "share of customers", note: "a second order within 90 days" },
  cart_abandonment_after_shipping_page: { value: 0.19, unit: "share of carts", note: "left on the page that shows return terms" },
  support_tickets_this_week: { value: 312, unit: "tickets", note: "week of 2026-10-12" },
  tickets_about_returns: { value: 118, unit: "tickets", note: "week of 2026-10-12" },
  tickets_about_late_delivery: { value: 96, unit: "tickets", note: "week of 2026-10-12" },
  tickets_about_damaged_items: { value: 41, unit: "tickets", note: "week of 2026-10-12" },
  median_first_reply: { value: 3.6, unit: "hours", note: "week of 2026-10-12" }
};

/** Acme's policy pages and ticket summaries (fictional), by topic. */
export const ACME_DOCS: Readonly<Record<string, string>> = {
  returns: "Returns policy (v4, 2026-03): items may be returned within 30 days in their original condition. The customer pays " +
    "the return label unless the item arrived damaged or wrong. Refunds go to the original payment method within 5 business days.",
  shipping: "Shipping policy (v2): standard delivery 3-5 business days with Parcelway or QuickShip; a parcel without a scan for " +
    "5 days is reported to the carrier as lost, and the customer may choose a replacement or a refund.",
  damaged: "Damaged items: the customer sends a photo; support may refund or replace without a return.",
  tickets: "Ticket summary, week of 2026-10-12: the largest group asked how to return an item and who pays the label (many " +
    "said the label cost put them off). Late deliveries rose after a Parcelway hub delay on 2026-10-09. Damaged items were " +
    "mostly ceramics.",
  pricing: "Pricing notes: Acme's margin on an average order is about 31%; free shipping applies to orders over 60 USD."
};

/** The strings in a list the model sent (anything else in it is ignored). */
const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

export const acmeNumbers = tool({
  name: "acme_numbers",
  description: "Read Acme's weekly numbers (fictional sample data). Pass the metric names you need; an empty list returns all of them.",
  inputSchema: {
    type: "object",
    properties: { metrics: { type: "array", title: "Metrics", items: { type: "string" } } },
    required: ["metrics"]
  },
  annotations: { readOnly: true, idempotent: true },
  execute: async (args) => {
    const asked = names(args.metrics);
    const wanted = asked.length === 0 ? Object.keys(ACME_NUMBERS) : asked;
    const found = Object.fromEntries(wanted.filter((name) => name in ACME_NUMBERS).map((name) => [name, ACME_NUMBERS[name]!]));
    const missing = wanted.filter((name) => !(name in ACME_NUMBERS));
    return { found, ...(missing.length === 0 ? {} : { missing, available: Object.keys(ACME_NUMBERS) }) };
  }
});

export const acmeDocs = tool({
  name: "acme_docs",
  description: `Read Acme's policy pages and ticket summaries (fictional sample data). Topics: ${Object.keys(ACME_DOCS).join(", ")}.`,
  inputSchema: {
    type: "object",
    properties: { topics: { type: "array", title: "Topics", items: { type: "string" } } },
    required: ["topics"]
  },
  annotations: { readOnly: true, idempotent: true },
  execute: async (args) => {
    const topics = names(args.topics);
    const pages = Object.fromEntries(topics.filter((topic) => topic in ACME_DOCS).map((topic) => [topic, ACME_DOCS[topic]!]));
    const missing = topics.filter((topic) => !(topic in ACME_DOCS));
    return { pages, ...(missing.length === 0 ? {} : { missing, available: Object.keys(ACME_DOCS) }) };
  }
});
