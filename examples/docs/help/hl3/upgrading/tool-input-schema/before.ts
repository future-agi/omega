import { agent, createOmega, type ModelProvider, type ToolDefinition } from "@omega/core";
import { orderModel } from "./order-model.ts";

const lookupOrder = {
  name: "lookup_order",
  description: "Look up an order by id.",
  parameters: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"]
  },
  execute: ({ id }: { id: string }) => ({ id, status: "shipped" })
} as unknown as ToolDefinition; // an OpenAI-style tool; JavaScript needs no cast

export async function main(model: ModelProvider = orderModel()) {
  const support = agent({
    id: "support",
    name: "Support",
    instructions: "Look the order up.",
    model: model.id,
    tools: ["lookup_order"]
  });
  const app = createOmega({ providers: [model], tools: [lookupOrder], agents: [support] });

  const result = await app.run("support", "Where is order A-42?");
  return { answer: result.content, calls: result.toolResults };
}

if (process.argv[1] === import.meta.filename) console.log((await main()).answer);
