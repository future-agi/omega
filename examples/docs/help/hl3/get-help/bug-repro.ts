// A bug report's repro, as help/get-help describes it: one file that runs with no key or network,
// because a scripted model plays the vendor's replies. Replace the replies, the tool and the agent
// with the smallest ones that still show the problem.
import { runAgent, tool } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by id.",
  inputSchema: { id: "string" },
  execute: ({ id }: { id: string }) => ({ id, status: "shipped" })
});

export async function main() {
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "c1", name: "lookup_order", arguments: { id: "A-42" } }] },
      "Order A-42 has shipped." // (1)
    ]
  });
  const result = await runAgent(
    { name: "Repro", instructions: "Look the order up.", model: model.id, tools: [lookupOrder] },
    "Where is order A-42?",
    { providers: [model] } // (2)
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`); // (3)
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
