// Reading a RunOutput: the answer, each tool call with its result, the transcript, the usage and
// the ids that tie the run to its trace.
import { runAgent, tool } from "@omega/core";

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
  const support = {
    name: "Order support",
    instructions: "Answer questions about orders. Call lookup_order before you answer.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  };
  const result = await runAgent(support, "Where is order A-1042?");

  console.log(`content: ${result.content}`); // (1)
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok}: ${JSON.stringify(call.content)}`); // (2)
  }
  console.log(`messages: ${result.messages.map((message) => message.role).join(", ")}`); // (3)
  console.log(`usage: ${JSON.stringify(result.usage)}`); // (4)
  const learned = result.learningItems.map((item) => item.content);
  console.log(`learningItems: ${learned.join("; ")}`); // (5)
  console.log(`agentId: ${result.agentId}`); // (6)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
