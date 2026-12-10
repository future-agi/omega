// The minimal example on integrations/models/ollama: an agent on a model your Ollama server runs,
// through Ollama's native /api/chat with a context window you choose.
import { createOllamaChatProvider, runAgent, tool } from "@omega/core";

export function ollamaModel(baseUrl = "http://localhost:11434", model = "qwen3:8b") {
  return createOllamaChatProvider({
    baseUrl, // (1)
    model, // (2)
    numCtx: 32768 // (3)
  });
}

const ORDERS: Record<string, { status: string; eta: string }> = {
  "A-1001": { status: "shipped", eta: "2026-09-26" }
};

const getOrderStatus = tool({
  name: "get_order_status",
  description: "Status and expected delivery date of one order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, ...(ORDERS[orderId] ?? {}) })
});

export async function main(baseUrl?: string, model?: string) {
  const ollama = ollamaModel(baseUrl, model);
  const result = await runAgent(
    {
      name: "Order status",
      instructions: "Call get_order_status, then answer in one sentence.",
      model: ollama.id, // (4)
      tools: [getOrderStatus]
    },
    "Where is order A-1001?",
    { providers: [ollama] }
  );
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
