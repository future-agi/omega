// RuntimeContextManagerOptions, fresh-start group: thresholds.stuckRepeatCount, stallTurns and
// maxFreshStarts decide when a stuck run starts again from a brief; briefSynthesizer writes it.
import { RuntimeContextManager, type BriefSynthesizerPort } from "@omega/core";
import { contextEvents, readerApp } from "./reader.ts";

const briefSynthesizer: BriefSynthesizerPort = {
  id: "fixed-brief",
  async synthesize() { // (1)
    return {
      keyFacts: ["The report has 4 pages."],
      lessonsLearned: ["Reading page 1 again returns the same text."],
      frameShift: "Read each page once, in order, then answer."
    };
  }
};

export async function main() {
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 2, // (2)
      stallTurns: 2, // (3)
      maxFreshStarts: 1, // (4)
      consolidateAtEpisodicPressure: 1_000_000
    },
    briefSynthesizer
  });
  const { app, trace } = readerApp(contextManager);

  const stuck = await app.run("Read page 1."); // (5)
  const stalled = await app.run("Read page 9.");
  return { stuck, stalled, events: contextEvents(trace) };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
