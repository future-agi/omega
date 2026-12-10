// RunAgentOptions: `trace`, `contextVersions` and `contextCapture`. The trace sink receives every
// event of the run; the context registry keeps a record of the context each run assembled.
import { InMemoryContextVersionRegistry, InMemoryTraceSink, runAgent } from "@omega/core";

export async function main() {
  const support = {
    name: "Support",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini"
  };

  const trace = new InMemoryTraceSink(); // (1)
  const contextVersions = new InMemoryContextVersionRegistry(); // (2)
  const captured = await runAgent(support, "Where is order A-1042?", { trace, contextVersions });

  const quietTrace = new InMemoryTraceSink();
  const uncaptured = await runAgent(support, "Where is order A-1042?", {
    trace: quietTrace,
    contextCapture: "off" // (3)
  });

  return {
    captured,
    uncaptured,
    kinds: trace.events.map((event) => event.kind),
    quietKinds: quietTrace.events.map((event) => event.kind),
    records: await contextVersions.list()
  };
}

if (process.argv[1] === import.meta.filename) await main();
