// EvalRunnerOptions: an EvalRunner runs a suite with one runtime and one agent. The runtime's trace
// sink decides whether the judges that read the trace can score.
import {
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  agent,
  evalSuite,
  type TraceEvent
} from "@omega/core";

const desk = agent({ id: "desk", name: "Desk", instructions: "Answer.", model: "echo" });
const suite = evalSuite({
  name: "Desk",
  judges: [{ id: "no-failure", kind: "trace.excludes", params: { kinds: ["run.failed"] } }],
  cases: [{ id: "order", input: "Where is order A-100?", expectedOutputContains: "A-100" }]
});

export async function main() {
  const trace = new InMemoryTraceSink();
  const runner = new EvalRunner({
    runtime: new OmegaRuntime({ trace }), // (1)
    agent: desk.spec // (2)
  });
  const listed = await runner.runSuite(suite);

  const exported: TraceEvent[] = [];
  const exportOnly = new OmegaRuntime({ trace: { record: (event) => void exported.push(event) } });
  const blindRunner = new EvalRunner({ runtime: exportOnly, agent: desk.spec }); // (3)
  const blind = await blindRunner.runSuite(suite);

  return { listed, blind, recorded: await trace.list(), exported };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
