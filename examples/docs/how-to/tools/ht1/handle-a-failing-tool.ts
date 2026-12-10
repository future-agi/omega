// How-to "Handle a failing tool": a tool body that throws fails that one call, not the run. The
// model reads the error as the call's result and can call again; your code reads every failed call
// from the run's result. Each `### Step` on the page includes one range of this file, in order.
import { runAgent, tool } from "@omega/core";

const ORDERS: Record<string, { status: string }> = { "A-1001": { status: "shipped" } };

// Step 1: throw an error the model can act on.
export const getOrder = tool({
  name: "get_order",
  description: "The shipping status of one order.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    if (order === undefined) {
      throw new Error(`No order ${orderId}. Order ids look like A-1001.`); // (1)
    }
    return { orderId, status: order.status };
  }
});

// Step 2: run the agent. A throw inside a tool does not reject the run.
export async function main() {
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look orders up with get_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getOrder]
    },
    "Where is order 1001?"
  );
  // Then find the failed calls in the result.
  for (const call of result.toolResults.filter((c) => !c.ok)) {
    console.log(`failed: ${call.name} (${call.id}) -> ${call.error}`); // (1)
  }
  console.log(`answer: ${result.content}`);
  return result;
}

// Variation: an outcome the model should handle is a result, not an error.
export const findOrder = tool({
  name: "find_order",
  description: "The shipping status of one order, or found: false.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    return order === undefined ? { orderId, found: false } : { orderId, found: true, ...order };
  }
});

if (process.argv[1] === import.meta.filename) await main();
