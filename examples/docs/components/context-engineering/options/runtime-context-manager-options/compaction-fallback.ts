// RuntimeContextManagerOptions.noopCompactEscapeThreshold: how many compactions that change nothing
// the manager accepts before it lets a stuck agent start fresh instead.
import { RuntimeContextManager } from "@omega/core";
import { contextEvents, readerApp } from "./reader.ts";

async function run(noopCompactEscapeThreshold?: number) {
  const contextManager = new RuntimeContextManager({
    windowMax: 200,
    thresholds: {
      compactAtTokenFraction: 0.1, // (1)
      stuckRepeatCount: 2,
      stallTurns: 6,
      maxFreshStarts: 1,
      consolidateAtEpisodicPressure: 1_000_000
    },
    transcriptSummarizer: async () => "", // (2)
    ...(noopCompactEscapeThreshold !== undefined ? { noopCompactEscapeThreshold } : {})
  });
  const { app, trace } = readerApp(contextManager);
  await app.run("Read page 1.");
  return contextEvents(trace);
}

export async function main() {
  const escapeAfter2 = await run(2); // (3)
  const byDefault = await run(); // (4)
  return { escapeAfter2, byDefault };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
