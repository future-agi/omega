import { describe, expect, it, vi } from "vitest";
import type { OmegaWeakTaskDatasetRow } from "./learning-dataset.js";
import {
  createModelGradedEvaluator,
  deterministicStringSimilarityScorer,
  runModelGradedEval,
  type CreateModelGradedEvaluatorOptions,
} from "./model-graded-evaluator.js";

function makeRow(correction: string): OmegaWeakTaskDatasetRow {
  return {
    protocol: "omega-weak-task-dataset-row/v0",
    rowId: "empty-output",
    fingerprint: "fp-empty-output",
    createdAt: "2026-01-01T00:00:00.000Z",
    capability: "test-cap",
    judgeKind: "correctness",
    taskInput: "Give an answer.",
    correction,
    failedJudge: { kind: "correctness", reason: "wrong" },
    evidenceRefs: [],
    sourceExperienceId: "src-empty-output",
  };
}

const missingResult = {
  passed: false,
  score: 0,
  reason: "No answer was provided. Supply a non-empty answer.",
};

const outputCases: Array<{
  name: string;
  options: CreateModelGradedEvaluatorOptions;
}> = [
  { name: "no output source", options: {} },
  { name: "missing model", options: { outputs: {} } },
  { name: "missing row", options: { outputs: { model: {} } } },
  { name: "empty static answer", options: { outputs: { model: { "empty-output": "" } } } },
  { name: "blank static answer", options: { outputs: { model: { "empty-output": " \t\n " } } } },
  { name: "empty provider answer", options: { outputProvider: () => "" } },
  { name: "blank async provider answer", options: { outputProvider: async () => " \t\n " } },
];

describe("C05519: missing answers never earn credit", () => {
  it.each(["", " \t\n ", "Paris"])(
    "scores every blank answer zero for correction %j",
    (correction) => {
      for (const actual of ["", " \t\n "]) {
        expect(deterministicStringSimilarityScorer(correction, actual)).toBe(0);
      }
    },
  );

  for (const { name, options } of outputCases) {
    it.each(["", " \t\n ", "Paris"])(
      `${name} fails with a reason for correction %j`,
      async (correction) => {
        const row = makeRow(correction);
        const results = await createModelGradedEvaluator(options)([row], "model");
        expect(results[row.rowId]).toEqual(missingResult);
        const full = await runModelGradedEval([row], "model", options);
        expect(full.results).toEqual(results);
        expect(full.rowResults).toEqual([
          expect.objectContaining({ ...missingResult, rowId: row.rowId, expectedOutput: correction }),
        ]);
        expect(full.passCount).toBe(0);
        expect(full.totalCount).toBe(1);
        expect(full.passRate).toBe(0);
      },
    );

    it(`${name} bypasses an injected full-credit scorer even at threshold zero`, async () => {
      const scorer = vi.fn(async () => 1);
      const configured = { ...options, scorer, passThreshold: 0 };
      const row = makeRow("");
      expect((await createModelGradedEvaluator(configured)([row], "model"))[row.rowId]).toEqual(missingResult);
      const full = await runModelGradedEval([row], "model", configured);
      expect(full.results[row.rowId]).toEqual(missingResult);
      expect(full.rowResults[0]).toMatchObject(missingResult);
      expect(full.passRate).toBe(0);
      expect(scorer).not.toHaveBeenCalled();
    });
  }

  it("keeps an explicitly blank static answer ahead of a nonblank provider", async () => {
    const provider = vi.fn(() => "Paris");
    const options = { outputs: { model: { "empty-output": " " } }, outputProvider: provider };
    const row = makeRow("Paris");
    expect((await createModelGradedEvaluator(options)([row], "model"))[row.rowId]).toEqual(missingResult);
    expect((await runModelGradedEval([row], "model", options)).results[row.rowId]).toEqual(missingResult);
    expect(provider).not.toHaveBeenCalled();
  });

  it("keeps provider fallback, mixed pass counts, and fingerprints deterministic", async () => {
    const blank = makeRow("");
    const answered = { ...makeRow("Paris"), rowId: "answered" };
    const provider = vi.fn(async () => " PARIS ");
    const options = { outputs: { model: { "empty-output": "" } }, outputProvider: provider };
    const rows = [blank, answered];
    const results = await createModelGradedEvaluator(options)(rows, "model");
    const full = await runModelGradedEval(rows, "model", options);
    expect(results).toEqual({ "empty-output": missingResult, answered: { passed: true, score: 1 } });
    expect(full.results).toEqual(results);
    expect(full.passCount).toBe(1);
    expect(full.totalCount).toBe(2);
    expect(full.passRate).toBe(0.5);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(full.fingerprint).toBe((await runModelGradedEval(rows, "model", options)).fingerprint);
  });

  it.each([
    { correction: "Paris", actual: " PARIS ", score: 1, threshold: 0.8, passed: true },
    { correction: "Paris", actual: "Paris France", score: 0.5, threshold: 0.4, passed: true },
    { correction: "Paris", actual: "Tokyo", score: 0, threshold: 0.8, passed: false },
    { correction: "", actual: "Paris", score: 0, threshold: 0, passed: true },
    { correction: "go now", actual: "go go now", score: 1, threshold: 1, passed: true },
  ])("preserves nonblank scoring: $correction / $actual", async ({ correction, actual, score, threshold, passed }) => {
    const row = makeRow(correction);
    const options = { outputs: { model: { [row.rowId]: actual } }, passThreshold: threshold };
    expect(deterministicStringSimilarityScorer(correction, actual)).toBe(score);
    expect((await createModelGradedEvaluator(options)([row], "model"))[row.rowId]).toEqual({ passed, score });
    const full = await runModelGradedEval([row], "model", options);
    expect(full.results[row.rowId]).toEqual({ passed, score });
    expect(full.rowResults[0]).not.toHaveProperty("reason");
  });

  it.each([
    { raw: 2, score: 1, passed: true },
    { raw: -1, score: 0, passed: false },
    { raw: Number.NaN, score: 0, passed: false },
    { raw: Number.POSITIVE_INFINITY, score: 0, passed: false },
    { raw: 0.5, score: 0.5, passed: false },
  ])("preserves injected nonblank scoring and clamping: $raw", async ({ raw, score, passed }) => {
    const row = makeRow("");
    const scorer = vi.fn(async () => raw);
    const options = { outputs: { model: { [row.rowId]: "answer" } }, scorer };
    expect((await createModelGradedEvaluator(options)([row], "model"))[row.rowId]).toEqual({ passed, score });
    const full = await runModelGradedEval([row], "model", options);
    expect(full.results[row.rowId]).toEqual({ passed, score });
    expect(full.rowResults[0]).not.toHaveProperty("reason");
    expect(scorer).toHaveBeenCalledTimes(2);
    expect(scorer).toHaveBeenCalledWith("", "answer");
  });
});
