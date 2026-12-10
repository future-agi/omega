// OTLP page, minimal example: build the exporter from the standard OpenTelemetry variables, run an
// agent, and wait for the trace to reach the collector. The test serves the model from recorded
// OpenAI responses and stands in for the collector on 127.0.0.1.
import {
  CompositeTraceSink,
  InMemoryTraceSink,
  resolveOtelEgressFromEnv,
  runAgent,
  tool
} from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main(env: Record<string, string | undefined> = process.env) {
  const egress = resolveOtelEgressFromEnv(env); // (1)
  if (egress === undefined) throw new Error("Set OTEL_EXPORTER_OTLP_ENDPOINT to export traces.");
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]); // (2)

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
  console.log(`spans exported: ${stats.exported}, failed posts: ${stats.failedPosts}`);
  return { result, stats };
}

if (process.argv[1] === import.meta.filename) await main();
