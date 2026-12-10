// MonitorThresholds.escalateRotSeverity: how severe a context-rot signal must be before the manager
// starts the run fresh. Rot signals come from the runtime's rotDetector option.
import {
  agent,
  createContextRotDetector,
  createOmega,
  createProviderFromModel,
  InMemoryTraceSink,
  RuntimeContextManager,
  tool,
  type ContextRotDisposition
} from "@omega/core";
import { contextEvents } from "./reader.ts";

const search = tool({
  name: "search_report",
  description: "Search the report for a phrase.",
  inputSchema: { phrase: "string" },
  execute: () => [] // (1)
});

async function run(escalateRotSeverity?: ContextRotDisposition) {
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000,
      ...(escalateRotSeverity !== undefined ? { escalateRotSeverity } : {}) // (2)
    }
  });
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    trace,
    contextManager,
    rotDetector: createContextRotDetector({ // (3)
      dispositions: { empty_result_consumed: "continue_logged" }
    }),
    agents: [
      agent({
        name: "Searcher",
        instructions: "Search the report, then answer.",
        model: "openai:gpt-4o-mini",
        tools: [search]
      })
    ]
  });
  const result = await app.run("Find the section on margins.");
  const rot = result.contextRot?.map((signal) => signal.kind) ?? [];
  return { events: contextEvents(trace), rot };
}

export async function main() {
  return { byDefault: await run(), logged: await run("continue_logged") };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
