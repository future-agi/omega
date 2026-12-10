// The "Smallest working example" of the Tools page: one tool, one agent, one run.
import { runAgent, tool } from "@omega/core";

const STOCK: Record<string, number> = { "SKU-1": 12, "SKU-2": 0 };

export const checkStock = tool({
  name: "check_stock", // (1)
  description: "How many units of a product are in stock.",
  inputSchema: { sku: "string" }, // (2)
  annotations: { readOnly: true }, // (3)
  execute: ({ sku }: { sku: string }) => ({ sku, units: STOCK[sku] ?? 0 }) // (4)
});

export async function main() {
  const result = await runAgent(
    {
      name: "Stock clerk",
      instructions: "Call check_stock, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [checkStock]
    },
    "Is SKU-1 in stock?"
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
