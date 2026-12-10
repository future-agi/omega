// endpoint and headers: where the sink posts, and what it sends with every POST.
import { CompositeTraceSink, InMemoryTraceSink, OtelEgressSink, runAgent } from "@omega/core";

const helper = {
  id: "helper",
  name: "Helper",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini"
};

export async function main(collector = "http://localhost:4318") {
  const egress = new OtelEgressSink({
    endpoint: collector, // (1)
    headers: { authorization: `Bearer ${process.env.COLLECTOR_TOKEN}` } // (2)
  });
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]);
  await runAgent(helper, "What is 2 + 2?", { trace });
  await egress.flush();
  egress.close();
  return egress.stats();
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
