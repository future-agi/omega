// Run middleware applies to every call of a run. One middleware tidies the order id the model passes
// before the tool runs; the other removes a field the model must not read from the tool's result.
import { runAgent, tool, type JsonObject, type RuntimeMiddleware } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({
    orderId,
    status: "shipped",
    internalNote: "customer flagged for manual review"
  })
});

const normalizeOrderIds: RuntimeMiddleware = {
  name: "normalize-order-ids",
  beforeTool: (call) => { // (1)
    const orderId = call.arguments["orderId"];
    if (typeof orderId !== "string") return; // (2)
    return { arguments: { ...call.arguments, orderId: orderId.trim().toUpperCase() } };
  }
};

const hideInternalNotes: RuntimeMiddleware = {
  name: "hide-internal-notes",
  afterTool: (result) => { // (3)
    if (!result.ok) return;
    const { internalNote: _internal, ...visible } = result.content as JsonObject;
    return { ...result, content: visible };
  }
};

export async function main() {
  const result = await runAgent(
    {
      name: "Order support",
      instructions: "Call lookup_order, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order a-1042?",
    { middleware: [normalizeOrderIds, hideInternalNotes] } // (4)
  );
  const [call] = result.toolResults;
  console.log(`tool result: ${JSON.stringify(call?.content)}`);
  console.log(`arguments edited by: ${call?.metadata?.["argumentsEditedBy"]}`);
  console.log(`result edited by: ${call?.metadata?.["resultEditedBy"]}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
