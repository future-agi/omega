import { describe, expect, it, vi } from "vitest";
import {
  OMEGA_MODEL_GRADED_EVALUATOR_PROTOCOL,
  createModelGradedEvaluator,
  deterministicStringSimilarityScorer,
  runModelGradedEval,
  type ModelGradedEvaluatorScorer,
} from "./model-graded-evaluator.js";
import type { OmegaWeakTaskDatasetRow } from "./learning-dataset.js";

// ---------------------------------------------------------------------------
// Minimal test fixtures
// ---------------------------------------------------------------------------

function makeRow(
  rowId: string,
  taskInput: string,
  correction: string,
  capability = "test-cap"
): OmegaWeakTaskDatasetRow {
  return {
    protocol: "omega-weak-task-dataset-row/v0",
    rowId,
    fingerprint: `fp-${rowId}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    capability,
    judgeKind: "correctness",
    taskInput,
    correction,
    failedJudge: { kind: "correctness", reason: "wrong" },
    evidenceRefs: [],
    sourceExperienceId: `src-${rowId}`
  };
}

const ROW_A = makeRow("wtd-aaa", "What is the capital of France?", "Paris");
const ROW_B = makeRow("wtd-bbb", "What is 6 * 7?", "42");
const ROW_C = makeRow("wtd-ccc", "Name a primary color.", "red");

// ---------------------------------------------------------------------------
// 1. Deterministic string scorer unit tests
// ---------------------------------------------------------------------------

describe("deterministicStringSimilarityScorer", () => {
  it("returns 1.0 for identical strings", () => {
    expect(deterministicStringSimilarityScorer("Paris", "Paris")).toBe(1.0);
  });

  it("returns 1.0 when strings match after normalization (case + whitespace)", () => {
    expect(deterministicStringSimilarityScorer("  Paris  ", "paris")).toBe(1.0);
  });

  it("returns 0.0 when one string is empty and the other is not", () => {
    expect(deterministicStringSimilarityScorer("Paris", "")).toBe(0.0);
    expect(deterministicStringSimilarityScorer("", "Paris")).toBe(0.0);
  });

  it("returns 0.0 when both strings are empty: an empty answer never matches", () => {
    expect(deterministicStringSimilarityScorer("", "")).toBe(0.0);
  });

  it("returns 0.0 for completely unrelated strings", () => {
    const score = deterministicStringSimilarityScorer("Paris", "Tokyo");
    expect(score).toBe(0.0);
  });

  it("returns intermediate score for partial token overlap", () => {
    // "the quick brown fox" vs "the quick red fox" → 3/5 tokens shared
    const score = deterministicStringSimilarityScorer(
      "the quick brown fox",
      "the quick red fox"
    );
    // intersection: the, quick, fox = 3; union: the, quick, brown, fox, red = 5
    expect(score).toBeCloseTo(3 / 5);
  });

  it.each([
    ["Alice follows Bob", "Bob follows Alice"],
    ["go now", "go go now"]
  ])("gives full marks to unequal strings with identical token sets: %s / %s", async (expected, actual) => {
    expect(expected).not.toBe(actual);
    expect(deterministicStringSimilarityScorer(expected, actual)).toBe(1);
    const row = makeRow("token-set", "Compare the text", expected);
    const options = { outputs: { model: { "token-set": actual } }, passThreshold: 1 };
    expect((await createModelGradedEvaluator(options)([row], "model"))["token-set"]).toEqual({ passed: true, score: 1 });
    expect((await runModelGradedEval([row], "model", options)).results["token-set"]).toEqual({ passed: true, score: 1 });
  });

  it("is deterministic: same inputs always return the same score", () => {
    const s1 = deterministicStringSimilarityScorer("hello world", "hello earth");
    const s2 = deterministicStringSimilarityScorer("hello world", "hello earth");
    expect(s1).toBe(s2);
  });

  it("near-match (whitespace difference) produces a high score", () => {
    // Trailing space on actual — normalizes away → exact match
    const score = deterministicStringSimilarityScorer("Paris", "Paris ");
    expect(score).toBe(1.0);
  });

  it("returns a value in [0, 1] for arbitrary strings", () => {
    const pairs: Array<[string, string]> = [
      ["foo bar baz", "foo bar"],
      ["alpha beta gamma", "delta epsilon"],
      ["x", "x y z"],
    ];
    for (const [a, b] of pairs) {
      const score = deterministicStringSimilarityScorer(a, b);
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. createModelGradedEvaluator — pass-rate controls
// ---------------------------------------------------------------------------

describe("createModelGradedEvaluator", () => {
  it("all correct outputs → pass-rate 1.0 (all rows passed)", async () => {
    const evaluate = createModelGradedEvaluator({
      outputs: {
        "model-v1": {
          "wtd-aaa": "Paris",
          "wtd-bbb": "42",
          "wtd-ccc": "red"
        }
      }
    });
    const results = await evaluate([ROW_A, ROW_B, ROW_C], "model-v1");
    expect(results["wtd-aaa"]?.passed).toBe(true);
    expect(results["wtd-bbb"]?.passed).toBe(true);
    expect(results["wtd-ccc"]?.passed).toBe(true);
  });

  it("all wrong outputs → pass-rate 0.0 (all rows failed)", async () => {
    const evaluate = createModelGradedEvaluator({
      outputs: {
        "model-bad": {
          "wtd-aaa": "London",
          "wtd-bbb": "99",
          "wtd-ccc": "purple"
        }
      }
    });
    const results = await evaluate([ROW_A, ROW_B, ROW_C], "model-bad");
    expect(results["wtd-aaa"]?.passed).toBe(false);
    expect(results["wtd-bbb"]?.passed).toBe(false);
    expect(results["wtd-ccc"]?.passed).toBe(false);
  });

  it("partial match → some rows pass, some fail (correct fraction)", async () => {
    const evaluate = createModelGradedEvaluator({
      outputs: {
        "model-partial": {
          "wtd-aaa": "Paris",   // correct
          "wtd-bbb": "99",      // wrong
          "wtd-ccc": "red"      // correct
        }
      }
    });
    const results = await evaluate([ROW_A, ROW_B, ROW_C], "model-partial");
    expect(results["wtd-aaa"]?.passed).toBe(true);
    expect(results["wtd-bbb"]?.passed).toBe(false);
    expect(results["wtd-ccc"]?.passed).toBe(true);
    // 2 out of 3 passed
    const passed = Object.values(results).filter((r) => r.passed).length;
    expect(passed).toBe(2);
  });

  it("missing entry in outputs map → treated as empty output → row fails", async () => {
    const evaluate = createModelGradedEvaluator({
      outputs: {
        "model-v1": {
          // wtd-aaa intentionally omitted
          "wtd-bbb": "42"
        }
      }
    });
    const results = await evaluate([ROW_A, ROW_B], "model-v1");
    expect(results["wtd-aaa"]?.passed).toBe(false); // empty → score 0 → fail
    expect(results["wtd-bbb"]?.passed).toBe(true);
  });

  it("no outputs wired → all rows get empty output → all fail", async () => {
    const evaluate = createModelGradedEvaluator();
    const results = await evaluate([ROW_A, ROW_B], "any-model");
    expect(results["wtd-aaa"]?.passed).toBe(false);
    expect(results["wtd-bbb"]?.passed).toBe(false);
  });

  it("score is populated on each OmegaHoldoutResult", async () => {
    const evaluate = createModelGradedEvaluator({
      outputs: { "m1": { "wtd-aaa": "Paris" } }
    });
    const results = await evaluate([ROW_A], "m1");
    expect(typeof results["wtd-aaa"]?.score).toBe("number");
    expect(results["wtd-aaa"]?.score).toBeGreaterThan(0);
  });

  it("near-match output scores via similarity scorer and passes (not just exact)", async () => {
    // Row correction: "Paris". Candidate output: "Paris France" →
    //   normalized expected tokens: ["paris"]
    //   normalized actual tokens:   ["paris", "france"]
    //   intersection: {paris} = 1; union: {paris, france} = 2; jaccard = 1/2 = 0.5
    // With passThreshold = 0.4, 0.5 >= 0.4 → pass (near-match, not just exact)
    const evaluate = createModelGradedEvaluator({
      passThreshold: 0.4,
      outputs: { "m1": { "wtd-aaa": "Paris France" } }
    });
    const results = await evaluate([ROW_A], "m1");
    // Score should be 0.5 (jaccard) which is >= 0.4
    expect(results["wtd-aaa"]?.passed).toBe(true);
    expect(results["wtd-aaa"]?.score).toBeGreaterThan(0);
  });

  it("is deterministic: same inputs always return the same results", async () => {
    const evaluate = createModelGradedEvaluator({
      outputs: {
        "m1": { "wtd-aaa": "Paris", "wtd-bbb": "42" }
      }
    });
    const r1 = await evaluate([ROW_A, ROW_B], "m1");
    const r2 = await evaluate([ROW_A, ROW_B], "m1");
    expect(r1).toEqual(r2);
  });

  it("injected scorer overrides the default scorer", async () => {
    // Always-zero scorer → everything fails regardless of output
    const alwaysZero: ModelGradedEvaluatorScorer = () => 0;
    const evaluate = createModelGradedEvaluator({
      outputs: { "m1": { "wtd-aaa": "Paris" } },
      scorer: alwaysZero
    });
    const results = await evaluate([ROW_A], "m1");
    expect(results["wtd-aaa"]?.passed).toBe(false);
    expect(results["wtd-aaa"]?.score).toBe(0);
  });

  it("injected async scorer (LLM-judge port) works end-to-end", async () => {
    // Always-1 async scorer → everything passes
    const alwaysOne: ModelGradedEvaluatorScorer = async () => {
      return Promise.resolve(1.0);
    };
    const evaluate = createModelGradedEvaluator({
      outputs: { "m1": { "wtd-aaa": "anything" } },
      scorer: alwaysOne
    });
    const results = await evaluate([ROW_A], "m1");
    expect(results["wtd-aaa"]?.passed).toBe(true);
    expect(results["wtd-aaa"]?.score).toBe(1.0);
  });

  it("outputProvider is called when static outputs map is absent", async () => {
    const provider = vi.fn((_row: OmegaWeakTaskDatasetRow, _modelId: string) => "Paris");
    const evaluate = createModelGradedEvaluator({ outputProvider: provider });
    await evaluate([ROW_A], "m1");
    expect(provider).toHaveBeenCalledOnce();
  });

  it("static outputs map takes precedence over outputProvider", async () => {
    const provider = vi.fn(() => "WRONG");
    const evaluate = createModelGradedEvaluator({
      outputs: { "m1": { "wtd-aaa": "Paris" } },
      outputProvider: provider
    });
    const results = await evaluate([ROW_A], "m1");
    // Static map had the correct answer → passed
    expect(results["wtd-aaa"]?.passed).toBe(true);
    // Provider should NOT have been called
    expect(provider).not.toHaveBeenCalled();
  });

  it("passThreshold: set to 1.0 requires full scorer marks", async () => {
    const evaluate = createModelGradedEvaluator({
      passThreshold: 1.0,
      outputs: {
        "m1": {
          "wtd-aaa": "Paris is the answer",  // partial overlap but not exact
          "wtd-bbb": "42"                     // exact
        }
      }
    });
    const results = await evaluate([ROW_A, ROW_B], "m1");
    expect(results["wtd-aaa"]?.passed).toBe(false); // partial overlap < 1.0
    expect(results["wtd-bbb"]?.passed).toBe(true);  // exact → score 1.0
  });
});

// ---------------------------------------------------------------------------
// 3. runModelGradedEval — aggregate pass-rate
// ---------------------------------------------------------------------------

describe("runModelGradedEval", () => {
  it("all correct → passRate 1.0", async () => {
    const result = await runModelGradedEval(
      [ROW_A, ROW_B, ROW_C],
      "m-perfect",
      {
        outputs: {
          "m-perfect": {
            "wtd-aaa": "Paris",
            "wtd-bbb": "42",
            "wtd-ccc": "red"
          }
        }
      }
    );
    expect(result.passRate).toBe(1.0);
    expect(result.passCount).toBe(3);
    expect(result.totalCount).toBe(3);
  });

  it("all wrong → passRate 0.0", async () => {
    const result = await runModelGradedEval(
      [ROW_A, ROW_B, ROW_C],
      "m-bad",
      {
        outputs: {
          "m-bad": {
            "wtd-aaa": "Berlin",
            "wtd-bbb": "99",
            "wtd-ccc": "purple"
          }
        }
      }
    );
    expect(result.passRate).toBe(0.0);
    expect(result.passCount).toBe(0);
  });

  it("partial match → passRate equals correct fraction", async () => {
    const result = await runModelGradedEval(
      [ROW_A, ROW_B, ROW_C],
      "m-partial",
      {
        outputs: {
          "m-partial": {
            "wtd-aaa": "Paris", // pass
            "wtd-bbb": "99",    // fail
            "wtd-ccc": "red"    // pass
          }
        }
      }
    );
    expect(result.passRate).toBeCloseTo(2 / 3);
    expect(result.passCount).toBe(2);
    expect(result.totalCount).toBe(3);
  });

  it("returns the correct protocol constant", async () => {
    const result = await runModelGradedEval([ROW_A], "m1", {
      outputs: { "m1": { "wtd-aaa": "Paris" } }
    });
    expect(result.protocol).toBe(OMEGA_MODEL_GRADED_EVALUATOR_PROTOCOL);
  });

  it("is deterministic: same inputs → same fingerprint", async () => {
    const opts = { outputs: { "m1": { "wtd-aaa": "Paris", "wtd-bbb": "42" } } };
    const r1 = await runModelGradedEval([ROW_A, ROW_B], "m1", opts);
    const r2 = await runModelGradedEval([ROW_A, ROW_B], "m1", opts);
    expect(r1.fingerprint).toBe(r2.fingerprint);
  });

  it("rowResults contains actualOutput, expectedOutput, score, passed", async () => {
    const result = await runModelGradedEval([ROW_A], "m1", {
      outputs: { "m1": { "wtd-aaa": "Paris" } }
    });
    const rowResult = result.rowResults[0]!;
    expect(rowResult.rowId).toBe("wtd-aaa");
    expect(rowResult.actualOutput).toBe("Paris");
    expect(rowResult.expectedOutput).toBe("Paris");
    expect(rowResult.score).toBe(1.0);
    expect(rowResult.passed).toBe(true);
  });

  it("empty row list → passRate 0 (not NaN)", async () => {
    const result = await runModelGradedEval([], "m1");
    expect(result.passRate).toBe(0);
    expect(result.totalCount).toBe(0);
  });

  it("injected scorer overrides default in runModelGradedEval", async () => {
    const alwaysHalf: ModelGradedEvaluatorScorer = () => 0.5;
    const result = await runModelGradedEval([ROW_A], "m1", {
      outputs: { "m1": { "wtd-aaa": "anything" } },
      scorer: alwaysHalf,
      passThreshold: 0.6  // 0.5 < 0.6 → fail
    });
    expect(result.rowResults[0]?.score).toBe(0.5);
    expect(result.rowResults[0]?.passed).toBe(false);
    expect(result.passRate).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Drop-in compatibility with OmegaSelfLearningLoopEvaluator seam
// ---------------------------------------------------------------------------

describe("seam compatibility: OmegaSelfLearningLoopEvaluator", () => {
  it("return type satisfies Record<string, OmegaHoldoutResult>", async () => {
    // The loop calls evaluate(rows, modelId) and passes the result directly to
    // createOmegaAdaptationPromotionGate as baseline/candidate maps.
    // Verify the shape: every key is a rowId and every value has { passed: boolean }.
    const evaluate = createModelGradedEvaluator({
      outputs: { "m1": { "wtd-aaa": "Paris", "wtd-bbb": "42" } }
    });
    const results = await evaluate([ROW_A, ROW_B], "m1");
    // All rowId keys present
    expect(Object.keys(results).sort()).toEqual(["wtd-aaa", "wtd-bbb"]);
    // Each result has a boolean `passed`
    for (const result of Object.values(results)) {
      expect(typeof result.passed).toBe("boolean");
    }
  });

  it("different modelIds return different results (baseline vs candidate)", async () => {
    const evaluate = createModelGradedEvaluator({
      outputs: {
        "base-model": { "wtd-aaa": "London" },   // wrong → fail
        "candidate":  { "wtd-aaa": "Paris" }      // right → pass
      }
    });
    const baselineResults = await evaluate([ROW_A], "base-model");
    const candidateResults = await evaluate([ROW_A], "candidate");
    expect(baselineResults["wtd-aaa"]?.passed).toBe(false);
    expect(candidateResults["wtd-aaa"]?.passed).toBe(true);
    // This is the signal createOmegaAdaptationPromotionGate sees as "improved"
  });
});
