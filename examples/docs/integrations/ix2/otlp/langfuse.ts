// Langfuse page, minimal example: with OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS set
// for Langfuse (langfuse.env.sh), a plain runAgent call is traced to Langfuse; the code never names it.
// The test serves the model's replies from recorded OpenAI responses and stands in for Langfuse on
// 127.0.0.1.
import { closeDefaultTraceEgress, runAgent, tool } from "@omega/core";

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

  await closeDefaultTraceEgress(); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
