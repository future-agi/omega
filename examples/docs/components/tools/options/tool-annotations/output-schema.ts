// ToolAnnotations.outputSchema: the shape a result must have. Only a context-rot detector reads it.
import { createContextRotDetector, runAgent, tool } from "@omega/core";

export const getInvoice = tool({
  name: "get_invoice",
  description: "The total of an invoice.",
  inputSchema: { invoiceId: "string" },
  annotations: {
    readOnly: true,
    outputSchema: { // (1)
      type: "object",
      properties: { total: { type: "number" } },
      required: ["total"]
    }
  },
  execute: () => ({ total: "n/a" }) // (2)
});

export async function main() {
  return runAgent(
    {
      name: "Billing helper",
      instructions: "Report invoice totals.",
      model: "openai:gpt-4o-mini",
      tools: [getInvoice]
    },
    "What is the total of INV-7?",
    { rotDetector: createContextRotDetector() } // (3)
  );
}

if (process.argv[1] === import.meta.filename) await main();
