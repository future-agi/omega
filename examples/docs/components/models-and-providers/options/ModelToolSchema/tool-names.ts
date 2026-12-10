// A dotted tool name. OpenAI, Anthropic and Chat Completions endpoints allow only letters, digits, `_`
// and `-` in a tool name, so the provider renames it on the wire and maps the model's call back.
import { runAgent, tool } from "@omega/core";

export const lookUpOrder = tool({
  name: "orders.look_up", // (1)
  description: "The status of an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main(model = "openai:gpt-4o-mini") {
  return runAgent(
    { name: "Support", instructions: "Look up orders and answer briefly.", model, tools: [lookUpOrder] },
    "Where is order A-1001?"
  );
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).content);
