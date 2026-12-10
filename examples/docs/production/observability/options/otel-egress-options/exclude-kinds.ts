// excludeKinds: event kinds that never leave the process. A list you pass replaces the default one.
import {
  CompositeTraceSink,
  DEFAULT_OTEL_EXCLUDED_KINDS,
  InMemoryTraceSink,
  OtelEgressSink,
  runAgent
} from "@omega/core";

const helper = {
  id: "helper",
  name: "Helper",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini"
};

export async function main(collector = "http://localhost:4318", custom = true) {
  const excludeKinds = [...DEFAULT_OTEL_EXCLUDED_KINDS, "model.stream.raw"]; // (1)
  const egress = new OtelEgressSink({ endpoint: collector, ...(custom ? { excludeKinds } : {}) });
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]);
  await runAgent(helper, "What is 2 + 2?", { trace });
  await egress.flush();
  egress.close();
  return egress.stats();
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
