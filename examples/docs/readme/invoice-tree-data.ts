// The data and helpers behind the README's invoice example: three invoices, the tool that reads
// one, and the arithmetic the check uses. The check trusts the invoice's printed "Total due", never
// the agent's answer: it adds up the `- item: $amount` lines the agent wrote and compares.
import { tool } from "@omega/core";
import { MODEL_IDS } from "../_shared/models.ts";

export const INVOICES: Record<string, string> = {
  "INV-1": [
    "Invoice INV-1 from Acme Hosting",
    "Server rental, March      $900.00",
    "Backup storage            $280.00",
    "Support plan               $90.00",
    "Total due               $1,270.00"
  ].join("\n"),
  "INV-2": [
    "Invoice INV-2 from Globex Office Supply",
    "Desk chairs x4          $1,000.00",
    "Monitor arms x4           $180.00",
    "Subtotal                $1,180.00",
    "Delivery                   $50.00",
    "Total due               $1,230.00"
  ].join("\n"),
  "INV-3": [
    "Invoice INV-3 from Initech Software",
    "Licenses x10            $1,500.00",
    "Onboarding                $410.00",
    "Total due               $1,910.00"
  ].join("\n")
};
export const IDS = Object.keys(INVOICES);

export const readInvoice = tool({
  name: "read_invoice",
  description: "The text of one invoice, by its id, such as INV-1.",
  inputSchema: { id: "string" },
  annotations: { readOnly: true },
  execute: ({ id }: { id: string }) => INVOICES[id] ?? `No invoice ${id}.`
});

const cents = (amount: string) => Math.round(Number(amount.replace(/,/g, "")) * 100);

/** The invoice ids a goal or a prompt names, in order: "INV-1, INV-2 and INV-3" -> 3 ids. */
export const idsIn = (text: string) => [...new Set(text.match(/INV-\d+/g) ?? [])];

/** The sum, in cents, of every `- item: $amount` line in an answer. Other lines do not count. */
export function sumOfLines(answer: string): number {
  const amounts = [...answer.matchAll(/^- .+: \$([\d,]+\.\d{2})\s*$/gm)].map((match) => cents(match[1]!));
  return amounts.reduce((sum, amount) => sum + amount, 0);
}

/** The sum, in cents, of the "Total due" printed on every invoice the goal names. */
export function invoiceTotal(goal: string): number {
  return idsIn(goal).reduce((sum, id) => {
    const printed = /^Total due\s+\$([\d,]+\.\d{2})$/m.exec(INVOICES[id] ?? "")?.[1];
    if (printed === undefined) throw new Error(`no printed total for ${id}`);
    return sum + cents(printed);
  }, 0);
}

/** 123000 -> "$1,230.00". */
export function usd(amountInCents: number): string {
  const [whole, fraction] = (amountInCents / 100).toFixed(2).split(".");
  return `$${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
}

// The spend ledger refuses a paid model it cannot price, even under a token-only budget, so every
// model id the docs use gets a price. These are placeholder rates: the example reports tokens.
const PLACEHOLDER_RATES = { inputPerMillionUsd: 1, outputPerMillionUsd: 4 };
export const PRICES = Object.fromEntries(MODEL_IDS.map((id) => [id, PLACEHOLDER_RATES]));
