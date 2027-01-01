// Tutorial "Extract structured data from a pile of documents", step 2: runJson repairs a reply that
// breaks the contract, and a Zod schema adds a rule that a JSON Schema cannot state.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createProviderFromModel,
  OmegaStructuredOutputError,
  structuredOutput,
  type ContentPart,
  type JsonValue,
  type ModelProvider,
  type RunOutput
} from "@future-agi/omega-core";
import { z } from "zod/v4";
import { createExtractor, DOCUMENTS, invoiceOutput } from "./01-one-invoice.ts";

/** What one document is sent as: its text, or content parts such as an image (step 4). */
export type DocumentInput = string | ContentPart[];

export type Extractor = ReturnType<typeof createExtractor>;

/** No line may cost more than the whole invoice: a rule across fields, which a JSON Schema cannot state. */
const noLineAboveTheTotal = z
  .looseObject({
    lineItems: z.array(z.looseObject({ quantity: z.number(), unitPrice: z.number() })),
    total: z.number()
  })
  .superRefine(({ lineItems, total }, context) => {
    if (total <= 0) context.addIssue({ code: "custom", path: ["total"], message: "the document shows no total, so it is not an invoice" });
    lineItems.forEach(({ quantity, unitPrice }, index) => {
      const amount = quantity * unitPrice;
      if (amount > total) {
        context.addIssue({
          code: "custom",
          path: ["lineItems", index], // (1)
          message: `costs ${amount}, more than the invoice total ${total}`
        });
      }
    });
  })
  .transform((json) => invoiceOutput.parse!(json as JsonValue)); // (2)

export const checkedInvoiceOutput = structuredOutput(noLineAboveTheTotal, {
  jsonSchema: invoiceOutput.schema!, // (3)
  description: invoiceOutput.description!
});

/** Extract one document. A refused reply gets up to `maxRepairs` repair turns; then runJson throws. */
export async function extractWithRepair(app: Extractor, input: DocumentInput, maxRepairs = 1) {
  const result = await app.runJson(input, { output: checkedInvoiceOutput, maxRepairs }); // (1)
  return { invoice: result.value, repairs: result.repairs, run: result.run }; // (2)
}

/** The user turns a run's repairs added: the document is the first user message, every later one a repair. */
export function repairTurns(run: RunOutput): string[] {
  return run.messages.filter((message) => message.role === "user").slice(1).map((message) => String(message.content));
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(DOCUMENTS, "northwind-inv-0193.txt")
) {
  const app = createExtractor(provider);
  try {
    const { invoice, repairs, run } = await extractWithRepair(app, await readFile(file, "utf8"));
    for (const turn of repairTurns(run)) {
      console.log("reply refused; the model was sent:");
      for (const line of turn.split("\n")) console.log(`  ${line}`);
    }
    console.log(`reply ${repairs + 1} accepted: ${invoice.invoiceNumber}, ` +
      `${invoice.lineItems.length} lines, ${invoice.total} ${invoice.currency}`);
    return { invoice, repairs };
  } catch (error) {
    if (!(error instanceof OmegaStructuredOutputError)) throw error; // (1)
    console.log(`reply ${error.repairs + 1} refused, no repair left: ${error.errors.join("; ")}`);
    return { errors: error.errors, repairs: error.repairs };
  }
}

if (process.argv[1] === import.meta.filename) {
  const { pathFromCommandLine, providerFromCommandLine } = await import("./model.ts");
  await main(providerFromCommandLine(), pathFromCommandLine()); // run it on a real model
}
