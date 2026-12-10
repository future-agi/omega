// serviceName and serviceVersion: how the collector labels what this process sends.
import { CompositeTraceSink, InMemoryTraceSink, OtelEgressSink, runAgent } from "@omega/core";

const helper = {
  id: "helper",
  name: "Helper",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini"
};

export async function main(collector = "http://localhost:4318", labelled = true) {
  const egress = new OtelEgressSink({
    endpoint: collector,
    ...(labelled ? { serviceName: "support-api", serviceVersion: "2.3.0" } : {}) // (1)
  });
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]);
  await runAgent(helper, "What is 2 + 2?", { trace });
  await egress.flush();
  egress.close();
  return egress.stats();
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
