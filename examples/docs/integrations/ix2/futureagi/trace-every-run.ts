// Future AGI tracing page, minimal example: with FI_API_KEY and FI_SECRET_KEY in the environment, a
// plain runAgent call is traced to Future AGI. Nothing in the code mentions tracing except the last
// line, which waits for the upload instead of leaving it to the exit flush. The test sets the keys,
// serves the model's replies from recorded OpenAI responses, and stands in for Future AGI on 127.0.0.1.
import { closeFutureAgiTracing, runAgent, tool } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main() {
  const result = await runAgent( // (1)
    {
      id: "order-desk",
      name: "Order desk",
      instructions: "Call lookup_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?"
  );
  console.log(`answer: ${result.content}`);

  await closeFutureAgiTracing(); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
