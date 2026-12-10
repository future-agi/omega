// Export one agent run to an OpenTelemetry collector over OTLP/HTTP, and keep a copy you can read.
import { CompositeTraceSink, InMemoryTraceSink, OtelEgressSink, runAgent, tool } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main(endpoint = "http://localhost:4318") {
  const egress = new OtelEgressSink({ endpoint, serviceName: "order-desk" }); // (1)
  const local = new InMemoryTraceSink();
  const trace = new CompositeTraceSink([local, egress]); // (2)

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
  await egress.flush(); // (3)
  egress.close();

  const stats = egress.stats();
  console.log(`answer: ${result.content}`);
  console.log(`events kept locally: ${(await local.list(result.traceId)).length}`);
  console.log(`spans exported: ${stats.exported}, failed posts: ${stats.failedPosts}`);
  return { result, stats, local };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
