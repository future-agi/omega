// A run's `messages` is its transcript in the Message shape: the system message, the user's turn,
// each tool turn and the answer. Pass it back as `history` to continue the conversation.
import { runAgent, tool, type Message } from "@omega/core";

const lookUpOrder = tool({
  name: "look_up_order",
  description: "The status of an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const support = {
  name: "Support",
  instructions: "Look up orders and answer briefly.",
  model: "openai:gpt-4o-mini",
  tools: [lookUpOrder]
};

export async function main() {
  const first = await runAgent(support, "Where is order A-1001?");
  const history: Message[] = first.messages.filter((message) => message.role !== "system"); // (1)
  const second = await runAgent(support, { input: "Has it left the warehouse?", history }); // (2)
  return { first, second };
}

if (process.argv[1] === import.meta.filename) {
  const { second } = await main();
  console.log(second.content);
}
