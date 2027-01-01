// Test plumbing: the stand-in model the Checkpoints run against, with no key and no network. Wide
// research sends several requests at once, so replies are picked by what each request shows the
// model, not by their order, and served in OpenAI's own wire format (routed-replay.ts).
//
// The stand-in reads each document as labelled (documents/labels.json, pile.ts), with three
// deliberate faults: its first reply for NW-0193 reads the decimal comma of "101,40" as a thousands
// separator, it answers a delivery note with no line items, and it reads the UK date on BL-7730 month
// first unless its instructions say "day first". A repair turn continues the conversation, so the
// stand-in finds the document in any user message of the request, not only the last.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MODELS } from "../../_shared/models.ts";
import type { ModelRequestView, ReplyOptions } from "@future-agi/omega-core/testing";
import { DOCUMENTS, type Invoice } from "./01-one-invoice.ts";
import { GENERATED } from "./pile.ts";

export const MODEL = MODELS.openai;

/** The fields a person checked for each sample document, by file name. */
export const LABELS: Readonly<Record<string, Invoice>> = JSON.parse(
  readFileSync(join(DOCUMENTS, "labels.json"), "utf8")
);

/** What the scanned invoice says. The placeholder PNG carries none of it: the stand-in plays the vision model. */
export const SCANNED: Invoice = {
  vendor: "Café Lumen SARL",
  invoiceNumber: "INV-3310",
  issueDate: "2026-03-22",
  currency: "EUR",
  lineItems: [
    { description: "Descaler", quantity: 2, unitPrice: 14.2 },
    { description: "Service visit", quantity: 1, unitPrice: 90 }
  ],
  total: 118.4
};

/** The delivery note has no prices, so there is nothing true to put in `lineItems`. */
export const DELIVERY_NOTE_REPLY = {
  vendor: "Harbor Freight Lines",
  invoiceNumber: "DN-5581",
  issueDate: "2026-03-20",
  currency: "USD",
  lineItems: [],
  total: 0
};

/** Every invoice the stand-in can read, by the number printed on it. */
export const BY_NUMBER: ReadonlyMap<string, Invoice> = new Map(
  [...Object.values(LABELS), ...GENERATED.map((each) => each.invoice)].map((invoice) => [invoice.invoiceNumber, invoice])
);

/** How the runtime's repair turn starts (`runJson`'s user turn after a refused reply). */
export const REPAIR_NOTE = "Your last reply was rejected:";
export const SCAN_PROMPT = "Extract the invoice in this image.";

/** Every user message of a request, in order: the document, then any repair turns. */
export function userTexts(view: ModelRequestView): string[] {
  return view.messages.filter((message) => message.role === "user").map((message) => message.text);
}

/** NW-0193's first reply: "101,40 €" read as 10140, a number the schema and the native format both allow. */
export function misreadNorthwind(invoice: Invoice) {
  const lineItems = invoice.lineItems.map((item) => (item.unitPrice === 101.4 ? { ...item, unitPrice: 10140 } : item));
  return { ...invoice, lineItems };
}

/** The stand-in model's reply to one request, from what that request shows the model. */
export function standIn(view: ModelRequestView): ReplyOptions {
  const [user = "", ...later] = userTexts(view);
  const repair = later.some((text) => text.startsWith(REPAIR_NOTE));
  if (user.startsWith(SCAN_PROMPT)) return { text: JSON.stringify(SCANNED) };
  if (user.includes("Delivery note DN-5581")) return { text: JSON.stringify(DELIVERY_NOTE_REPLY) };
  const invoice = [...BY_NUMBER.values()].find((each) => user.includes(each.invoiceNumber));
  if (invoice === undefined) throw new Error(`The stand-in model has no reply for: ${user.slice(0, 80)}`);
  if (invoice.invoiceNumber === "NW-0193") {
    return repair
      ? { text: "```json\n" + JSON.stringify(invoice, null, 2) + "\n```" }
      : { text: JSON.stringify(misreadNorthwind(invoice)) };
  }
  if (invoice.invoiceNumber === "BL-7730" && !view.system.includes("day first")) {
    return { text: JSON.stringify({ ...invoice, issueDate: "2026-03-04" }) };
  }
  return { text: JSON.stringify(invoice) };
}
