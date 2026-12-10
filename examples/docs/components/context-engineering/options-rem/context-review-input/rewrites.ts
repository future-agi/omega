// ContextReviewInput: the fields a fresh start and a compaction rebuild the transcript from.
import { RuntimeContextManager, type ContextReviewInput, type Message } from "@omega/core";

const pages = [1, 2, 3, 4].flatMap((page): Message[] => [
  { role: "assistant", content: `Reading page ${page}.` },
  { role: "user", content: `Page ${page}: ${"revenue, costs and notes; ".repeat(10)}` }
]);

const turn: ContextReviewInput = {
  turn: 5,
  anchor: {
    systemPrompt: "Read the report, then summarise it.", // (1)
    goal: "Summarise the report.",
    constraints: []
  },
  messages: [{ role: "system", content: "Read the report, then summarise it." }, ...pages], // (2)
  estTokens: 300,
  recallCoverage: 0.5,
  rotSignals: [],
  repeatCount: 1,
  turnsSinceCoreProgress: 0,
  sandboxId: "run-7" // (3)
};

export async function main() {
  const summarised: string[] = [];
  const manager = new RuntimeContextManager({
    windowMax: 1_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 1
    },
    transcriptSummarizer: async ({ goal, transcript }) => {
      summarised.push(`${goal} / ${transcript.split("\n").length} lines`);
      return "Pages 1 to 3 were read; they list revenue, costs and notes.";
    },
    compactionKeepRecent: 2
  });

  const stuck = await manager.reviewTurn({
    ...turn,
    repeatCount: 3,
    repeatedToolKey: 'read_page:{"page":4}'
  });
  const full = await manager.reviewTurn({
    ...turn,
    estTokens: 750, // (4)
    recalledMemoryPointers: ["mem:report-outline"] // (5)
  });
  return { freshStart: stuck.freshStartMessages, compacted: full.compactedMessages, summarised };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
