// Future AGI tracing page, explicit export: send one finished run when your code decides to, with
// keys passed in code. The test serves the model's replies from recorded OpenAI responses and stands
// in for Future AGI on 127.0.0.1.
import { FutureAgiTraceExporter, InMemoryTraceSink, runAgent, tool } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main(endpoint: string, apiKey: string, secretKey: string) {
  const exporter = new FutureAgiTraceExporter({ endpoint, apiKey, secretKey, projectName: "order-desk" }); // (1)
  const trace = new InMemoryTraceSink(); // (2)
  const result = await runAgent(
    {
      id: "order-desk",
      name: "Order desk",
      instructions: "Call lookup_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?",
    { trace }
  );

  const events = await trace.list(result.traceId);
  const response = await exporter.export(events); // (3)
  exporter.close();

  console.log(`answer: ${result.content}`);
  console.log(`exported ${events.length} events: HTTP ${response.status}`);
  return { result, events, status: response.status };
}
