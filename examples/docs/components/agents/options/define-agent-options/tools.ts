// DefineAgentOptions: `tools`. Tool objects, names of tools the app already has, "all", an empty
// list and no key at all each offer the model a different set.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const cancelOrder = tool({
    name: "cancel_order",
    description: "Cancel an order that has not shipped.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, cancelled: true })
  });

  const instructions = "Answer order questions.";
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    tools: [cancelOrder], // (1)
    agents: [
      agent({ id: "objects", name: "Objects", instructions, model, tools: [lookupOrder] }), // (2)
      agent({ id: "names", name: "Names", instructions, model, tools: ["cancel_order"] }), // (3)
      agent({ id: "every", name: "Every", instructions, model, tools: "all" }), // (4)
      agent({ id: "none", name: "None", instructions, model, tools: [] }), // (5)
      agent({ id: "unlisted", name: "Unlisted", instructions, model }) // (6)
    ]
  });

  const results = [];
  for (const id of ["objects", "names", "every", "none", "unlisted"]) {
    results.push(await app.run(id, "Where is order A-1042?"));
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
