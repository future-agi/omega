// The agent loop, printed from the run's own transcript: the model asks for a tool, the runtime
// runs it, and the model answers from the result. `maxTurns: 1` lets one turn call tools, so the
// answer comes from one more model call with tools switched off.
import { runAgent, tool, type Message } from "@omega/core";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Shipping status of an order, by order id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", eta: "Friday" })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look up the order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order 42?",
    { maxTurns: 1 } // (1)
  );
  for (const message of result.messages) console.log(line(message)); // (2)
  return result;
}

function line(message: Message): string {
  const said = typeof message.content === "string" ? message.content : "[content parts]";
  const calls = (message.toolCalls ?? []).map((c) => `${c.name} ${JSON.stringify(c.arguments)}`);
  const text = calls.length > 0 ? `asks for ${calls.join(", ")}` : said;
  return `${message.role.padEnd(9)} ${text}`;
}

if (process.argv[1] === import.meta.filename) await main();
