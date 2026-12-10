// How-to "Define a validated tool": a tool whose arguments the runtime checks against its schema
// before `execute` runs. A call that does not match goes back to the model with the reason, and the
// model calls again. Each `### Step` on the page includes one range of this file, in order.
import { ToolRegistry, agent, runAgent, tool, type ToolExecutionContext } from "@omega/core";

const UNIT_PRICE_USD: Record<string, number> = { widget: 12.5, gadget: 7.25 };

// Step 1: describe the arguments.
export const quoteOrder = tool({
  name: "quote_order",
  description: "Price an order of one catalog item, in USD.",
  inputSchema: {
    sku: { type: "string", enum: ["widget", "gadget"] }, // (1)
    quantity: { type: "integer", minimum: 1, maximum: 100 } // (2)
  },
  execute: ({ sku, quantity }: { sku: string; quantity: number }) => ({ // (3)
    sku,
    quantity,
    totalUsd: UNIT_PRICE_USD[sku]! * quantity
  })
});

// Step 2: give the tool to an agent.
export const quoteDesk = agent({
  name: "Quote desk",
  instructions: "Price orders with quote_order, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [quoteOrder]
});

// Step 3: run it, and read what the runtime refused.
export async function main() {
  const result = await runAgent(quoteDesk, "What do 3 Widgets cost?");
  for (const call of result.toolResults) {
    const shown = call.ok ? JSON.stringify(call.content) : call.error;
    console.log(`${call.name} ok=${call.ok} -> ${shown}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

// Variation: a registry you build yourself validates only when you ask it to.
export async function registryCall(context: ToolExecutionContext) {
  const registry = new ToolRegistry({ validateInput: true }).register(quoteOrder);
  return registry.execute("quote_order", { sku: "widget", quantity: 0 }, context);
}

if (process.argv[1] === import.meta.filename) await main();
