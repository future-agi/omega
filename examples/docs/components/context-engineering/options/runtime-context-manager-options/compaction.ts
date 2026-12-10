// RuntimeContextManagerOptions, compaction group: windowMax, thresholds.compactAtTokenFraction,
// transcriptSummarizer and compactionKeepRecent. When the prompt passes the fraction of the window,
// the older turns of the run are replaced by one summary.
import { RuntimeContextManager, runAgent } from "@omega/core";
import { contextEvents, readerApp } from "./reader.ts";

export async function main() {
  const contextManager = new RuntimeContextManager({
    windowMax: 1_000, // (1)
    thresholds: {
      compactAtTokenFraction: 0.35, // (2)
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000
    },
    transcriptSummarizer: async ({ goal, transcript }) => { // (3)
      const summary = await runAgent(
        {
          name: "Summarizer",
          instructions: "Say in one sentence what was done so far.",
          model: "openai:gpt-4o-mini"
        },
        `Goal: ${goal}\n\nTurns to summarise:\n${transcript}`
      );
      return String(summary.content);
    },
    compactionKeepRecent: 2 // (4)
  });

  const { app, trace } = readerApp(contextManager);
  const result = await app.run("Summarise the report.");
  const events = contextEvents(trace);
  for (const line of events) console.log(line);
  console.log(`answer: ${result.content}`);
  return { result, events };
}

if (process.argv[1] === import.meta.filename) await main();
