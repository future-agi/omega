// Challenge 1 of "Extract structured data from a pile of documents": some invoices print a due date
// and some do not. Add a `dueDate` field the model may leave out, rather than one it must invent.
import { createProviderFromModel, jsonObjectOutput, type ModelProvider } from "@future-agi/omega-core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createExtractor,
  DOCUMENTS,
  INVOICE_FIELDS,
  invoiceOutput,
  type CheckedInvoice
} from "../01-one-invoice.ts";

export const dueDateOutput = jsonObjectOutput<CheckedInvoice & { readonly dueDate?: string }>(
  { ...INVOICE_FIELDS, dueDate: { type: "string", description: "ISO date, YYYY-MM-DD" } },
  {
    required: Object.keys(INVOICE_FIELDS), // (1)
    description: "One invoice, as printed. Leave dueDate out when the invoice shows none.",
    parse: invoiceOutput.parse! // (2)
  }
);

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(DOCUMENTS, "acme-inv-2041.txt")
) {
  const app = createExtractor(provider);
  const text = await readFile(file, "utf8");
  const result = await app.runJson(text, { output: dueDateOutput }); // (3)
  console.log(`${result.value.invoiceNumber} due ${result.value.dueDate ?? "(not printed)"}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
