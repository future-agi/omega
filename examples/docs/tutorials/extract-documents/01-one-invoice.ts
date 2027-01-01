// Tutorial "Extract structured data from a pile of documents", step 1: one invoice to checked JSON.
// Each step is a complete program that imports what the steps before it built.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  agent,
  createOmega,
  createProviderFromModel,
  jsonObjectOutput,
  jsonObjectSchema,
  type ModelProvider,
  type OmegaJsonSchemaShorthand
} from "@future-agi/omega-core";

export interface Invoice {
  readonly vendor: string;
  readonly invoiceNumber: string;
  readonly issueDate: string;
  readonly currency: "USD" | "EUR" | "GBP" | "OTHER";
  readonly lineItems: readonly { description: string; quantity: number; unitPrice: number }[];
  readonly total: number;
}

/** What `runJson` returns: the invoice, plus a check that the schema cannot make. */
export interface CheckedInvoice extends Invoice {
  readonly lineItemsTotal: number;
  readonly totalMatches: boolean;
}

const cents = (amount: number) => Math.round(amount * 100) / 100;

export const INVOICE_FIELDS: Record<string, OmegaJsonSchemaShorthand> = {
  vendor: { type: "string", minLength: 1 },
  invoiceNumber: "string",
  issueDate: { type: "string", description: "ISO date, YYYY-MM-DD" },
  currency: { type: "string", enum: ["USD", "EUR", "GBP", "OTHER"] },
  lineItems: {
    type: "array",
    minItems: 1, // (1)
    items: jsonObjectSchema({
      description: "string",
      quantity: { type: "integer", minimum: 1 },
      unitPrice: { type: "number", minimum: 0 }
    })
  },
  total: { type: "number", minimum: 0 }
};

export const invoiceOutput = jsonObjectOutput<CheckedInvoice>(INVOICE_FIELDS, {
  description: "One invoice, as printed. Amounts are numbers in the invoice currency.",
  parse: (json) => { // (2)
    const invoice = json as unknown as Invoice;
    const sum = cents(invoice.lineItems.reduce((n, item) => n + item.quantity * item.unitPrice, 0));
    return { ...invoice, lineItemsTotal: sum, totalMatches: sum === cents(invoice.total) };
  }
});

export const INSTRUCTIONS =
  "Extract the invoice in the document. Copy names and numbers as printed, write dates as YYYY-MM-DD, " +
  "and use OTHER for a currency not listed. Do not guess a value the document does not show: a document with no prices is not an invoice, so give every price and the total as 0.";

export function createExtractor(provider: ModelProvider, instructions = INSTRUCTIONS) {
  return createOmega({
    providers: [provider],
    agents: [
      agent({
        id: "invoice-extractor",
        name: "Invoice extractor",
        instructions,
        model: provider.id,
        output: invoiceOutput // (1)
      })
    ]
  });
}

/** The sample documents next to this file. */
export const DOCUMENTS = join(import.meta.dirname, "documents");

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(DOCUMENTS, "acme-inv-2041.txt")
) {
  const app = createExtractor(provider);
  const result = await app.runJson<CheckedInvoice>(await readFile(file, "utf8")); // (1)
  console.log(JSON.stringify(result.value, null, 2)); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { pathFromCommandLine, providerFromCommandLine } = await import("./model.ts");
  await main(providerFromCommandLine(), pathFromCommandLine()); // run it on a real model
}
