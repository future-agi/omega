import { createOmega, tool, withTextToolCalling, type ModelProvider, type ModelRequest } from "@omega/core";

/** A model that cannot call tools natively: it only writes text. This one is scripted, so no server is needed. */
export function scriptedLocalModel(replies: readonly string[]): ModelProvider {
  let next = 0;
  return {
    id: "local-text-model",
    supports: ["text"],
    async generate(_request: ModelRequest) {
      return { content: replies[next++] ?? "Final Answer: (no more replies)" };
    }
  };
}

export const lookupPrice = tool({
  name: "lookup_price",
  description: "Look up the unit price of an item, in dollars.",
  inputSchema: { item: "string" },
  annotations: { readOnly: true, approval: { mode: "never", reason: "A read-only price lookup." } },
  execute: ({ item }: { item: string }) => ({ item, price: item === "widget" ? 10 : 7.5 })
});

export async function main() {
  const model = withTextToolCalling(scriptedLocalModel([
    "Thought: I need the price.\nAction: lookup_price\nAction Input: {\"item\": \"widget\"}", // (1)
    "Thought: I have it.\nFinal Answer: One widget costs $10."
  ]));
  const app = createOmega({
    providers: [model], // (1)
    tools: [lookupPrice],
    agents: [{ id: "pricing", name: "Pricing", instructions: "Use lookup_price, then reply with the price.", model: "local-text-model", tools: ["lookup_price"] }]
  });
  const result = await app.run("pricing", "How much is one widget?");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
