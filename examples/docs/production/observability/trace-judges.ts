// Trace judges read the run back through the runtime's sink, so an export-only sink leaves them
// nothing to read. Keep an in-memory (or file) sink beside the exporter.
import {
  CompositeTraceSink,
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  OtelEgressSink,
  ProviderRegistry,
  createProviderFromModel,
  type EvalSuite,
  type TraceSink
} from "@omega/core";

const suite: EvalSuite = {
  id: "smoke",
  cases: [
    {
      id: "answers",
      input: "What is 2 + 2?",
      judges: [{ kind: "trace.includes", params: { kinds: ["model.responded"] } }]
    }
  ]
};

export async function main(collector = "http://localhost:4318") {
  const egress = new OtelEgressSink({ endpoint: collector });
  const sinks: [string, TraceSink][] = [
    ["egress only", egress], // (1)
    ["egress + in-memory", new CompositeTraceSink([egress, new InMemoryTraceSink()])] // (2)
  ];
  const verdicts = [];
  for (const [label, trace] of sinks) {
    const provider = createProviderFromModel("openai:gpt-4o-mini");
    const providers = new ProviderRegistry().register(provider);
    const runtime = new OmegaRuntime({ providers, trace });
    const agent = { id: "helper", name: "Helper", instructions: "Answer.", model: provider.id };
    const result = await new EvalRunner({ runtime, agent }).runSuite(suite);
    const judge = result.caseResults[0]!.judgeResults[0]!;
    console.log(`${label}: ${judge.passed ? "pass" : "fail"} (${judge.reason})`);
    verdicts.push({ label, passed: judge.passed, reason: judge.reason });
  }
  await egress.flush();
  egress.close();
  return verdicts;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
