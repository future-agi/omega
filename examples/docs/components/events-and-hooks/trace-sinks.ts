// Keep a readable copy of the trace next to your own sink: CompositeTraceSink records into each
// child in order, and reads back through the first child that can list.
import { CompositeTraceSink, InMemoryTraceSink, runAgent, type TraceEvent } from "@omega/core";

export async function main() {
  const modelCalls: string[] = [];
  const meter = {
    record: async (event: TraceEvent) => { // (1)
      if (event.kind === "model.requested") modelCalls.push(event.runId);
    }
  };
  const trace = new CompositeTraceSink([new InMemoryTraceSink(), meter]); // (2)

  const agent = { name: "Helper", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" };
  const first = await runAgent(agent, "What is 2 + 2?", { trace });
  const second = await runAgent(agent, "What is 3 + 3?", { trace });

  const firstRun = await trace.list!(first.traceId); // (3)
  const [start, end] = [firstRun[0]?.kind, firstRun.at(-1)?.kind];
  console.log(`first run: ${firstRun.length} events, ${start} to ${end}`);
  console.log(`both runs: ${(await trace.list!()).length} events`);
  console.log(`model calls counted by the meter: ${modelCalls.length}`);
  return { first, second, firstRun };
}

if (process.argv[1] === import.meta.filename) await main();
