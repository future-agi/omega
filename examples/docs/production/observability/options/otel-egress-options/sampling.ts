// sampleRatio: keep or drop whole traces, decided per trace id.
import { CompositeTraceSink, InMemoryTraceSink, OtelEgressSink, runAgent } from "@omega/core";

const helper = {
  id: "helper",
  name: "Helper",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini"
};

export async function main(collector = "http://localhost:4318", sampleRatio = 0.1) {
  const egress = new OtelEgressSink({ endpoint: collector, sampleRatio }); // (1)
  const local = new InMemoryTraceSink();
  const trace = new CompositeTraceSink([local, egress]);
  const result = await runAgent(helper, "What is 2 + 2?", { trace });
  await egress.flush();
  egress.close();
  return { stats: egress.stats(), localEvents: (await local.list(result.traceId)).length };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
