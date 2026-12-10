// An afterModel hook can steer the run after a response. { jumpTo: "model" } skips the response's tool
// calls and asks the model again; { jumpTo: "tools" } runs them as if the hook had returned nothing.
import { runAgent, tool, type RuntimeMiddleware } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const steer = (jumpTo: "model" | "tools"): RuntimeMiddleware => {
  let jumped = false;
  return {
    name: `jump-${jumpTo}`,
    afterModel: (response) => {
      if (jumped || !response.toolCalls?.length) return; // (1)
      jumped = true;
      return { jumpTo }; // (2)
    }
  };
};

export async function main(jumpTo: "model" | "tools") {
  return runAgent(
    {
      name: "Order support",
      instructions: "Call lookup_order, then answer.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?",
    { middleware: [steer(jumpTo)] } // (3)
  );
}

if (process.argv[1] === import.meta.filename) await main("model");
