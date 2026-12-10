/**
 * `RetrievalRunOptions`: the cutoffs every metric is computed at, and the session roll-up that
 * scores turn rankings at session granularity.
 */
import {
  oracleRanker,
  runRetrieval,
  shuffleRanker,
  type MemoryEvalDataset
} from "@omega/memory/eval";

const dataset: MemoryEvalDataset = {
  benchmarkId: "docs-rollup",
  split: "v1",
  source: "docs example",
  granularity: "turn",
  corpus: [
    { id: "a_1", sessionId: "a", text: "We moved the standup." },
    { id: "a_2", sessionId: "a", text: "It is at 10:00 now." },
    { id: "b_1", sessionId: "b", text: "Lunch is at noon." },
    { id: "c_1", sessionId: "c", text: "The printer is fixed." }
  ],
  questions: [{
    id: "q1",
    text: "When is standup?",
    goldAnswer: "10:00",
    questionType: "single-session",
    evidenceIds: ["a_2"]
  }]
};

export async function main() {
  const turnsOnly = await runRetrieval(oracleRanker(), dataset, { cutoffs: [1, 2, 4] }); // (1)
  const withSessions = await runRetrieval(shuffleRanker(7), dataset, {
    cutoffs: [1],
    sessionRollup: true // (2)
  });
  return { turnsOnly, withSessions };
}

if (process.argv[1] === import.meta.filename) await main();
