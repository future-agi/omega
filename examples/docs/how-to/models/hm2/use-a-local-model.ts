// How-to "Use a local model": an agent on a model server on your machine that speaks OpenAI's Chat
// Completions API, such as Ollama, LM Studio or vLLM. No API key and no vendor.
import { chatCompletionsModel, runAgent, tool } from "@omega/core";

export function localModel(baseUrl: string, model: string) {
  return chatCompletionsModel({
    id: "local", // (1)
    baseUrl, // (2)
    model // (3)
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

export async function main(baseUrl = "http://localhost:11434/v1", model = "qwen2.5:3b") {
  const local = localModel(baseUrl, model);
  const result = await runAgent(
    {
      name: "Order status",
      instructions: "Call get_order_status, then answer in one sentence.",
      model: local.id, // (1)
      tools: [getOrderStatus]
    },
    "Where is order A-1001?",
    { providers: [local] } // (2)
  );
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
