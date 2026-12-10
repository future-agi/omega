import { expect, it } from "vitest";
import { buildAnswerPrompt } from "./answering.js";
import { runRetrieval, type Ranker } from "./retrieval.js";
import type { MemoryEvalDataset } from "./types.js";

it("uses the ranker's validated answer-head order at contextK 1 without reordering metrics", async () => {
  const corpus = ["a", "b", "c"].map((id) => ({ id, text: `The marker is ${id}.`, sessionId: "s" }));
  const question = { id: "q", text: "Which marker was chosen?", goldAnswer: "b", questionType: "fact", evidenceIds: ["b"] };
  const dataset: MemoryEvalDataset = { benchmarkId: "synthetic", source: "fixture", split: "test", granularity: "turn", corpus, questions: [question] };
  const run = async (rank: Ranker["rank"]) => {
    const out = await runRetrieval({ label: "synthetic", rank }, dataset, { cutoffs: [1, 2] });
    const ranking = out.rankings[0]!;
    expect(ranking.rankedIds).toEqual(["a", "b", "c"]);
    expect(out.results[0]!.metrics.map((metric) => metric.recallAny)).toEqual([0, 1]);
    const reader = buildAnswerPrompt(question, ranking.answerIds ?? ranking.rankedIds, corpus, { contextK: 1 });
    return { ranking, reader };
  };

  const control = await run(async () => ["a", "b", "c"]);
  expect(control.ranking).not.toHaveProperty("answerIds");
  expect(control.reader.contextIds).toEqual(["a"]);

  const selected = await run(async (_question, _dataset, onAnswerHead) => {
    onAnswerHead?.(["b", "a"]);
    return ["a", "b", "c"];
  });
  expect(selected.reader.contextIds).toEqual(["b"]);
  expect(selected.ranking.answerIds).toEqual(["b", "a"]);

  const partial = await run(async (_question, _dataset, onAnswerHead) => {
    // c is in the corpus but only enters the metrics ranking through completion.
    onAnswerHead?.(["unknown", "c", "b", "b", "a"]);
    return ["a", "b"];
  });
  expect(partial.ranking.returnedCount).toBe(2);
  expect(partial.ranking.answerIds).toEqual(["b", "a"]);
});
