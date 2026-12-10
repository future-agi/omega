import { describe, expect, it } from "vitest";

import type { MemoryEvalDataset } from "@omega/core/harness-os-memory-eval";

import { planLongMemEvalAnswerWork, runLongMemEvalAnswerLane } from "./memory-eval-cli.js";
import type { RunOptions } from "./memory-eval-run.js";

/**
 * A CONTROL ROW MAY NOT WEAR THE MEMORY ARM'S LABEL.
 *
 * At `b775c1d3` the LongMemEval answering lane chose each question's context with one expression:
 *
 *   > ```ts
 *   > // memory-eval-cli.ts:727-730 @ b775c1d3
 *   > const ranking = rankings.get(question.id);
 *   > // An abstention question is skipped by the RETRIEVAL lane, so it has no ranking. Answering it
 *   > // still matters, so it is answered over the corpus order.
 *   > const ranked = ranking ?? dataset.corpus.map((item) => item.id);
 *   > ```
 *
 * `dataset.corpus.map((item) => item.id)` is RAW CORPUS ORDER, and raw corpus order is — by the
 * identical construction at `memory-eval-cli.ts:849` — what `answerControlArm` feeds the NO-MEMORY
 * control. So every question the retrieval lane skipped was answered by the control arm and then
 * counted under the memory arm's headline, with nothing in the report saying so.
 *
 * It was not a corner: at the published n=500 run it was **81 questions, 16.2% of the headline**
 * (30 abstention + 51 zero-evidence). Re-scored at $0 from the recorded rows, the published 0.5860
 * is 0.5740 under corrected labels and `single-session-assistant` falls 0.1786 → 0.0536.
 * Measured in the 2026-08-12 LongMemEval relabeling pass.
 *
 * This test holds three separate promises, because the defect could return through any of them:
 *   1. the OLD rule really did mislabel — reproduced here so the regression has a witness, not a story;
 *   2. the new planner routes an unranked question to `fallback` WITH ITS REASON;
 *   3. the assembled report SEPARATES the two populations, so no reader has to know this file exists.
 */

const CORPUS = [
  { id: "c1", text: "User: I signed the lease in Lisbon.", sessionId: "s1", timestamp: "2023/01/02 (Mon) 09:00" },
  { id: "c2", text: "User: The movers arrive Tuesday.", sessionId: "s1", timestamp: "2023/01/03 (Tue) 09:00" },
  { id: "c3", text: "User: I moved to Porto last spring.", sessionId: "s2", timestamp: "2023/04/04 (Tue) 09:00" },
  { id: "c4", text: "User: Porto has better coffee.", sessionId: "s2", timestamp: "2023/04/05 (Wed) 09:00" }
] as const;

const RANKED_QUESTION = "Which city did the user move to?";
const ABSTENTION_QUESTION = "What is the user's blood type?";
const ZERO_EVIDENCE_QUESTION = "What did the assistant recommend for the commute?";

const DATASET: MemoryEvalDataset = {
  benchmarkId: "longmemeval",
  split: "s",
  source: "fixture",
  granularity: "turn",
  corpus: [...CORPUS],
  questions: [
    {
      id: "q-ranked",
      text: RANKED_QUESTION,
      goldAnswer: "Porto",
      questionType: "single-session-user",
      evidenceIds: ["c3"]
    },
    {
      id: "q-abs_abs",
      text: ABSTENTION_QUESTION,
      goldAnswer: "The conversation never states a blood type.",
      questionType: "multi-session",
      evidenceIds: [],
      abstention: true
    },
    {
      id: "q-zeroev",
      text: ZERO_EVIDENCE_QUESTION,
      goldAnswer: "Take the metro",
      questionType: "single-session-assistant",
      evidenceIds: []
    }
  ]
};

// The retrieval lane ranked exactly one of the three. The other two are `retrieval.ts:139-149`'s
// abstention and zero-evidence skips. The ranking is deliberately NOT corpus order, so a row that
// carries corpus order is distinguishable from a row that carries the store's ranking.
const RANKINGS = new Map<string, readonly string[]>([["q-ranked", ["c3", "c4", "c1", "c2"]]]);

const CORPUS_ORDER = CORPUS.map((item) => item.id);

const OPTIONS: RunOptions = {
  datasetRoot: "",
  cutoffs: [1, 5, 10, 50],
  graph: true,
  retrievalMode: "hybrid",
  judgeRuns: 1,
  contextK: 2,
  concurrency: 1,
  runId: "lme-answer-labeling"
};

/**
 * The rule as it shipped, reproduced so the regression is witnessed rather than asserted.
 * Verbatim from `memory-eval-cli.ts:723-739` @ `b775c1d3`, reduced to the labeling decision.
 */
function planUnderTheOldRule(
  datasets: readonly MemoryEvalDataset[],
  rankings: ReadonlyMap<string, readonly string[]>
): readonly { questionId: string; rankedIds: readonly string[] }[] {
  const work: { questionId: string; rankedIds: readonly string[] }[] = [];
  for (const dataset of datasets) {
    for (const question of dataset.questions) {
      const ranking = rankings.get(question.id);
      const ranked = ranking ?? dataset.corpus.map((item) => item.id);
      work.push({ questionId: question.id, rankedIds: ranked });
    }
  }
  return work;
}

/**
 * A model that answers and judges without a provider.
 *
 * Judge prompts are the six `get_anscheck_prompt` variants, every one of which opens
 * "I will give you" and closes "Answer yes or no only."; the answerer prompt is
 * `buildAnswerPrompt`'s, which closes "Answer:". The split is on that, not on call order, so the
 * fake does not silently depend on `concurrency`.
 *
 * The verdicts are rigged by question so the two populations CANNOT produce the same number: the
 * memory-ranked question is graded correct and both fallback questions are graded wrong. A report
 * that still shows one undifferentiated accuracy is the defect, and the assertions below see it.
 */
function fakeModel(): { readonly id: string; complete(input: { system?: string; prompt: string }): Promise<string> } {
  return {
    id: "fake-judge",
    complete: ({ prompt }) =>
      Promise.resolve(
        prompt.startsWith("I will give you") ? (prompt.includes(RANKED_QUESTION) ? "yes" : "no") : "an answer"
      )
  };
}

describe("LongMemEval answering: which arm's context a row actually carried", () => {
  it("REPRODUCES THE DEFECT: the old rule handed unranked questions the control's context under the memory label", () => {
    const planned = planUnderTheOldRule([DATASET], RANKINGS);

    // All three rows came back in one undifferentiated list. That list WAS the memory-arm
    // denominator: the old lane emitted a single "accuracy" metric over it and nothing else.
    expect(planned.map((entry) => entry.questionId)).toEqual(["q-ranked", "q-abs_abs", "q-zeroev"]);

    // And two of the three carry raw corpus order — byte-identical to the context
    // `answerControlArm` builds at `memory-eval-cli.ts:849`.
    const controlContext = DATASET.corpus.map((item) => item.id);
    expect(planned.find((entry) => entry.questionId === "q-abs_abs")?.rankedIds).toEqual(controlContext);
    expect(planned.find((entry) => entry.questionId === "q-zeroev")?.rankedIds).toEqual(controlContext);
    expect(planned.find((entry) => entry.questionId === "q-ranked")?.rankedIds).not.toEqual(controlContext);

    // The defect in one line: the old rule exposed no way to tell the 2 control rows from the 1
    // memory row, so 2 of 3 rows scored the control while wearing the memory arm's label.
    expect(planned.filter((entry) => entry.rankedIds.join() === controlContext.join())).toHaveLength(2);
  });

  it("partitions unranked questions into `fallback` WITH the reason retrieval skipped them", () => {
    const plan = planLongMemEvalAnswerWork([DATASET], RANKINGS);

    expect(plan.ranked).toEqual(["q-ranked"]);
    expect(plan.fallback).toEqual([
      {
        questionId: "q-abs_abs",
        reason: "abstention question has no retrievable evidence (upstream drops it too)"
      },
      { questionId: "q-zeroev", reason: "no usable evidence labels in source data" }
    ]);

    // The lane still ANSWERS everything: upstream's denominator is every question, and the
    // abstention-accuracy cell needs the abstention rows. Partitioning is a labeling change, not a
    // change to what gets bought.
    expect(plan.available).toBe(3);
    expect(plan.work).toHaveLength(3);
    expect(plan.work.map((item) => item.question.id)).toEqual(["q-ranked", "q-abs_abs", "q-zeroev"]);

    // The fallback rows still carry corpus order — the fix is that they are now NAMED, not hidden.
    for (const id of ["q-abs_abs", "q-zeroev"]) {
      expect(plan.work.find((item) => item.question.id === id)?.rankedIds).toEqual(CORPUS_ORDER);
    }
    expect(plan.work.find((item) => item.question.id === "q-ranked")?.rankedIds).toEqual(["c3", "c4", "c1", "c2"]);
  });

  it("partitions on the RANKING, not on the question's labels, so an unenumerated skip still lands in fallback", () => {
    // `retrieval.ts` has a third skip branch (`retrievalExcludedReason`) and may grow a fourth. A
    // question with evidence and no abstention flag that STILL has no ranking must not be labelled
    // memory just because its labels look answerable.
    const plan = planLongMemEvalAnswerWork([DATASET], new Map());

    expect(plan.ranked).toEqual([]);
    expect(plan.fallback.map((entry) => entry.questionId)).toEqual(["q-ranked", "q-abs_abs", "q-zeroev"]);
    expect(plan.fallback[0]?.reason).toBe("the retrieval lane produced no ranking for this question");
  });

  it("REPORTS the two populations separately, so the mix is legible without reading this test", async () => {
    const report = await runLongMemEvalAnswerLane(
      [DATASET],
      new Map(RANKINGS),
      OPTIONS,
      fakeModel(),
      "fake-judge",
      "s"
    );

    const named = (fragment: string) => report.metrics.find((metric) => metric.name.includes(fragment));

    // The upstream-comparable number survives — with the mix disclosed IN ITS NAME.
    const mixed = named("MIXED");
    expect(mixed?.name).toContain("1 memory-ranked + 2 control-context");
    expect(mixed?.value).toBeCloseTo(1 / 3, 10);
    expect(mixed?.n).toBe(3);

    // The memory label's denominator no longer contains a control row.
    expect(named("MEMORY-RANKED")).toMatchObject({ value: 1, n: 1 });
    expect(named("CONTROL-CONTEXT")).toMatchObject({ value: 0, n: 2 });

    // Upstream's denominator is untouched: every question was answered and scored.
    expect(report.denominator).toMatchObject({ scored: 3, available: 3 });

    // And the reasons are printed, counted, next to the number.
    const notes = report.notes?.join("\n") ?? "";
    expect(notes).toContain("2 of 3 questions had NO retrieval ranking");
    expect(notes).toContain("1 × abstention question has no retrievable evidence (upstream drops it too)");
    expect(notes).toContain("1 × no usable evidence labels in source data");
  });

  it("says so plainly when nothing fell back — a clean run must not carry a MIXED label", async () => {
    const everyQuestionRanked = new Map<string, readonly string[]>(
      DATASET.questions.map((question) => [question.id, ["c3", "c4", "c1", "c2"]])
    );
    const report = await runLongMemEvalAnswerLane(
      [DATASET],
      everyQuestionRanked,
      OPTIONS,
      fakeModel(),
      "fake-judge",
      "s"
    );

    expect(report.metrics[0]?.name).toBe("accuracy (official per-type judge)");
    expect(report.metrics.some((metric) => metric.name.includes("CONTROL-CONTEXT"))).toBe(false);
    expect(report.notes?.join("\n")).toContain(
      "Every question carried a retrieval ranking: the headline is a pure memory-arm number."
    );
  });
});
