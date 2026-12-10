// MonitorThresholds.lowConfidence: act when the manager's confidence estimate falls below it. The
// estimate averages the judge's confidence (when consulted) and how much the recall found.
import {
  RuntimeContextManager,
  type MetacognitionPort,
  type RuntimeContextManagerOptions
} from "@omega/core";
import { contextEvents, readerApp } from "./reader.ts";

const unsure: MetacognitionPort = {
  id: "unsure-judge",
  async assessConfidence() {
    return { confidence: 0.05, rationale: "The pages read so far do not answer the question." };
  }
};

async function run(options: Partial<RuntimeContextManagerOptions>) {
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000,
      lowConfidence: 0.3 // (1)
    },
    ...options
  });
  const { app, trace } = readerApp(contextManager);
  const result = await app.run("Read page 1.");
  return { events: contextEvents(trace), content: result.content };
}

const twoNotes = () => ["The report has 4 pages.", "Page 1 is the summary."];

export async function main() {
  const noRecall = await run({}); // (2)
  const withRecall = await run({ recall: twoNotes }); // (3)
  const unsureJudge = await run({
    recall: twoNotes,
    metacognition: unsure,
    metacognitionTrigger: "always" // (4)
  });
  return { noRecall, withRecall, unsureJudge };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
