// A collector that fails: one retry, then the spans are dropped and counted. The run is unaffected.
import { CompositeTraceSink, InMemoryTraceSink, OtelEgressSink, runAgent } from "@omega/core";

const helper = {
  id: "helper",
  name: "Helper",
  instructions: "Answer briefly.",
  model: "openai:gpt-4o-mini"
};

export async function main(collector = "http://localhost:4318") {
  const egress = new OtelEgressSink({ endpoint: collector });
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), egress]);
  const result = await runAgent(helper, "What is 2 + 2?", { trace });
  await egress.flush();
  egress.close();

  const { exported, failedPosts, dropped } = egress.stats(); // (1)
  console.log(`answer: ${result.content}`);
  const drops = dropped.post_failed;
  console.log(`exported: ${exported}, failed posts: ${failedPosts}, dropped: ${drops}`);
  return { result, stats: egress.stats() };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
