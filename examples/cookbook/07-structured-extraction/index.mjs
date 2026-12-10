/**
 * Cookbook 07: structured extraction. Invoice text in, a validated JSON object out.
 *
 * The agent declares an output schema. `app.runJson` shows the model that schema, parses its reply
 * (a ```json fence is fine), checks it against the schema and returns the value, or throws. Its own
 * repair turn is turned off here (maxRepairs: 0): this recipe writes the repair loop by hand.
 *
 * Keyless by default: a scripted model plays the LLM. Its first reply breaks the schema on purpose,
 * the second is correct. With OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) it runs on Gemini through
 * Vertex AI, capped at two model calls: one extraction and at most one repair.
 *
 *     node examples/cookbook/07-structured-extraction/index.mjs
 */
import { agent, createOmega, jsonObjectOutput, jsonObjectSchema } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

const cents = (amount) => Math.round(amount * 100) / 100;

// 1. The output contract. jsonObjectOutput builds a strict JSON Schema object (every property
//    required, no extra keys). Property values may be shorthand ("string") or full JSON Schema.
//    `parse` runs only after validation passes; what it returns becomes `result.value`.
export const invoiceOutput = jsonObjectOutput(
  {
    vendor: { type: "string", minLength: 1 },
    invoiceNumber: "string",
    issueDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "ISO date, YYYY-MM-DD" },
    currency: { type: "string", enum: ["USD", "EUR", "GBP"] },
    lineItems: {
      type: "array",
      minItems: 1,
      items: jsonObjectSchema({
        description: "string",
        quantity: { type: "integer", minimum: 1 },
        unitPrice: { type: "number", minimum: 0 }
      })
    },
    total: { type: "number", minimum: 0 }
  },
  {
    description: "One invoice, as printed. Amounts are numbers in the invoice currency.",
    parse: (invoice) => {
      const lineItemsTotal = cents(invoice.lineItems.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));
      return { ...invoice, lineItemsTotal, totalMatches: lineItemsTotal === cents(invoice.total) };
    }
  }
);

export const INVOICE_TEXT = `ACME Parts Ltd - Invoice INV-2041
Date: 12 March 2026
3 x Widget @ $12.50
2 x Gadget @ $7.25
Total due: $52.00 USD`;

// 2. The scripted model. Reply 1 writes "US$" and quantity "3": both break the schema. Reply 2 is
//    what a model sends once it has been told why: correct JSON, wrapped in a ```json fence.
const EXTRACTED = {
  vendor: "ACME Parts Ltd",
  invoiceNumber: "INV-2041",
  issueDate: "2026-03-12",
  currency: "USD",
  lineItems: [
    { description: "Widget", quantity: 3, unitPrice: 12.5 },
    { description: "Gadget", quantity: 2, unitPrice: 7.25 }
  ],
  total: 52
};

export const SCRIPTED_TURNS = [
  JSON.stringify({ ...EXTRACTED, currency: "US$", lineItems: [{ ...EXTRACTED.lineItems[0], quantity: "3" }, EXTRACTED.lineItems[1]] }),
  "```json\n" + JSON.stringify(EXTRACTED, null, 2) + "\n```"
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-invoices", turns: SCRIPTED_TURNS }, maxCalls: 2 });
}

// 3. The app. agent({ output }) appends the contract (schema included) to the instructions, and
//    runJson validates against that same schema.
export function createInvoiceApp(model = createModel()) {
  return createOmega({
    providers: [model],
    agents: [
      agent({
        id: "invoice-extractor",
        name: "Invoice extractor",
        instructions: "Extract the invoice the user pastes. Copy names and numbers exactly; do not guess missing values.",
        model: model.id,
        output: invoiceOutput
      })
    ]
  });
}

// 4. Extraction with one repair, by hand. With maxRepairs: 0, runJson throws "Structured output failed
//    validation: ..." (or "... expected JSON ...") after one run. We send the errors back once.
export async function extractInvoice(app, text = INVOICE_TEXT, { maxRepairs = 1 } = {}) {
  const attempts = [];
  let input = text;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await app.runJson(input, { maxRepairs: 0 });
      attempts.push({ attempt, ok: true });
      return { invoice: result.value, json: result.json, attempts };
    } catch (error) {
      const retryable = /^Structured output (failed validation|expected JSON)/.test(error.message);
      attempts.push({ attempt, ok: false, error: error.message });
      if (!retryable || attempt > maxRepairs) throw Object.assign(error, { attempts });
      input = `${text}\n\nYour previous reply was rejected: ${error.message}\nReply again with corrected JSON only.`;
    }
  }
}

// 5. One agent, another schema for one call. A call-level `output` replaces the agent's contract,
//    in the prompt and in validation.
export const documentKindOutput = jsonObjectOutput({
  kind: { type: "string", enum: ["invoice", "receipt", "quote", "other"] },
  confidence: { type: "number", minimum: 0, maximum: 1 }
});

export async function classifyDocument(app, text) {
  const result = await app.runJson(text, { output: documentKindOutput });
  return result.value;
}

if (isMain(import.meta.url)) {
  const app = createInvoiceApp();
  const { invoice, attempts } = await extractInvoice(app);
  for (const item of attempts) {
    console.log(`attempt ${item.attempt}: ${item.ok ? "valid" : `rejected: ${item.error}`}`);
  }
  console.log("invoice:", JSON.stringify(invoice));
}
