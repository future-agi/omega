// An agent with a tool and an output contract. runJson runs the same tool loop as app.run, then
// parses and checks only the final reply.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput, tool } from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({
      orderId,
      status: "shipped",
      eta: "2 October"
    })
  });
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({
        name: "Order status",
        instructions: "Call lookup_order, then report the order's status.",
        model,
        tools: [lookupOrder], // (1)
        output: jsonObjectOutput({
          orderId: { type: "string" },
          status: { type: "string", enum: ["processing", "shipped", "delivered"] },
          eta: { type: "string" }
        })
      })
    ]
  });

  const result = await app.runJson("Where is order A-1042?"); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
