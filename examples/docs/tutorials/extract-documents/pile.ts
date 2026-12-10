// Test plumbing: the files the Checkpoints extract. Checkpoint 3's pile is fifty files: the three
// sample documents, a delivery note that is not an invoice, and 46 invoices written here from their
// fields, one of them with a printed total its lines do not add up to. Checkpoint 4 adds a scan.
import { copyFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "../../how-to/models/hm1/send-images-and-files/check.ts";
import { DOCUMENTS, type Invoice } from "./01-one-invoice.ts";

const VENDORS = ["Cobalt Tools Inc", "Delta Office Supply", "Smith, Jones & Co", "Granite Labs"];
const GOODS: readonly (readonly [string, number])[] = [
  ["Paper ream", 5.5],
  ["Toner cartridge", 64],
  ["Stapler", 12.25],
  ["USB-C cable", 9.99],
  ["Notebook", 3.2]
];
const CURRENCIES = ["USD", "EUR", "GBP"] as const;
const cents = (amount: number) => Math.round(amount * 100) / 100;

/** The generated invoice whose printed total is 10.00 more than its lines. */
export const MISMATCHED = "inv-1017.txt";

/** Invoice `n` of the generated 46: its file name, its text, and what it says. */
export function generatedInvoice(n: number): { file: string; text: string; invoice: Invoice } {
  const number = `PL-${1000 + n}`;
  const currency = CURRENCIES[n % CURRENCIES.length]!;
  const lineItems = [0, 1, 2].slice(0, 1 + (n % 3)).map((offset) => {
    const [description, unitPrice] = GOODS[(n + offset) % GOODS.length]!;
    return { description, quantity: 1 + ((n + offset) % 4), unitPrice };
  });
  const sum = cents(lineItems.reduce((total, item) => total + item.quantity * item.unitPrice, 0));
  const total = `inv-${1000 + n}.txt` === MISMATCHED ? cents(sum + 10) : sum;
  const invoice: Invoice = {
    vendor: VENDORS[n % VENDORS.length]!,
    invoiceNumber: number,
    issueDate: `2026-03-${String(1 + (n % 28)).padStart(2, "0")}`,
    currency,
    lineItems,
    total
  };
  const text = [
    invoice.vendor,
    `Invoice ${number}`,
    `Date: ${invoice.issueDate}`,
    "",
    ...lineItems.map((item) => `${item.quantity} x ${item.description} @ ${item.unitPrice.toFixed(2)}`),
    "",
    `Total: ${total.toFixed(2)} ${currency}`
  ].join("\n");
  return { file: `inv-${1000 + n}.txt`, text, invoice };
}

export const GENERATED = Array.from({ length: 46 }, (_, index) => generatedInvoice(index + 1));

export const DELIVERY_NOTE = {
  file: "delivery-note-5581.txt",
  text: [
    "Harbor Freight Lines",
    "Delivery note DN-5581",
    "Date: 2026-03-20",
    "",
    "Delivered: 12 cartons of printer paper, 1 pallet",
    "Received by: M. Ortiz"
  ].join("\n")
};

/** Copy the three sample documents into `dir`. */
export function copyDocuments(dir: string): string[] {
  const files = readdirSync(DOCUMENTS).filter((file) => file.endsWith(".txt"));
  for (const file of files) copyFileSync(join(DOCUMENTS, file), join(dir, file));
  return files;
}

/** Write checkpoint 3's fifty files into `dir`. */
export function writePile(dir: string): void {
  copyDocuments(dir);
  writeFileSync(join(dir, DELIVERY_NOTE.file), DELIVERY_NOTE.text);
  for (const { file, text } of GENERATED) writeFileSync(join(dir, file), text);
}

/** The scanned invoice checkpoint 4 adds: a placeholder PNG of a few bytes. */
export const SCAN = "scan-inv-3310.png";

export function writeScan(dir: string): void {
  writeFileSync(join(dir, SCAN), Buffer.from(PNG, "base64"));
}
