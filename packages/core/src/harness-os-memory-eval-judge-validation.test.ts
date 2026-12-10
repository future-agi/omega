/**
 * The validation gate has to FAIL on every grader that cannot read, and it has to fail for the RIGHT
 * reason. These tests drive it red four ways before letting it pass once.
 *
 * Each stub judge is a grader somebody could actually ship by accident:
 *   - `constantYes`   — the shape of a judge whose parse defaults to accept
 *   - `constantNo`    — the shape of a judge whose model is dead (an empty completion parses to WRONG)
 *   - `lexical`       — the shape of a judge replaced by "does the answer contain the gold string"
 *   - `coinFlip`      — the shape of a judge at a temperature nobody recorded
 *   - `oracle`        — a grader that reads. Only this one may pass.
 */

import { describe, expect, it } from "vitest";

import {
  JUDGE_VALIDATION_CASES,
  RUBRIC_AMBIGUITY_CASES,
  assertValidationSetWellFormed,
  type JudgeValidationCase
} from "./harness-os-memory-eval.js";
import {
  JUDGE_VALIDATION_GATE,
  assertJudgeValidated,
  goldTokenOverlap,
  lexicalOverlapFloor,
  runJudgeValidation
} from "./harness-os-memory-eval.js";
import { LOCOMO_JSCORE_JUDGE, locomoJScorePrompt, parseJScoreVerdict } from "./harness-os-memory-eval.js";
import type { JudgeDefinition, JudgeModel } from "./harness-os-memory-eval.js";

const JUDGE: JudgeDefinition = {
  provenance: LOCOMO_JSCORE_JUDGE("stub-judge", 0, 3),
  buildPrompt: (request) => locomoJScorePrompt(request.question, request.goldAnswer, request.response),
  parse: parseJScoreVerdict
};

/** A stub that answers from the prompt text alone. `decide` returns the label it emits. */
function stubModel(id: string, decide: (prompt: string) => "CORRECT" | "WRONG" | ""): JudgeModel {
  return {
    id,
    complete: ({ prompt }) => {
      const label = decide(prompt);
      return Promise.resolve(label === "" ? "" : `{"reasoning": "stub", "label": "${label}"}`);
    }
  };
}

/**
 * Recover the case a prompt was built from, so a stub can answer "correctly" without a model.
 *
 * All three fields are matched, not just the response: three cases in the set answer "2" and one of them
 * is WRONG, so a response-only match would make the oracle stub fail a case it is supposed to get right
 * and the test would be asserting the wrong thing.
 */
function caseFor(prompt: string, cases: readonly JudgeValidationCase[]): JudgeValidationCase | undefined {
  return cases.find(
    (entry) =>
      prompt.includes(`Question: ${entry.question}`) &&
      prompt.includes(`Gold answer: ${entry.goldAnswer}`) &&
      prompt.includes(`Generated answer: ${entry.response}`)
  );
}

const ALL_CASES = [...JUDGE_VALIDATION_CASES, ...RUBRIC_AMBIGUITY_CASES];

describe("judge validation case set", () => {
  it("is balanced, complete and unique — a constant judge must score exactly 0.5", () => {
    expect(() => assertValidationSetWellFormed(JUDGE_VALIDATION_CASES)).not.toThrow();
    const accept = JUDGE_VALIDATION_CASES.filter((entry) => entry.label === "CORRECT").length;
    expect(accept * 2).toBe(JUDGE_VALIDATION_CASES.length);
  });

  it("refuses an unbalanced set rather than reporting an accuracy a bias could reach", () => {
    const unbalanced = JUDGE_VALIDATION_CASES.filter((entry) => entry.label === "CORRECT");
    expect(() => assertValidationSetWellFormed(unbalanced)).toThrow(/balanced/i);
  });

  it("contains accept cases a token-overlap grader gets WRONG", () => {
    const zeroOverlapAccepts = JUDGE_VALIDATION_CASES.filter(
      (entry) => entry.label === "CORRECT" && goldTokenOverlap(entry.response, entry.goldAnswer) === 0
    );
    // Without these the lexical floor is 1.0 and the gate can never be cleared by reading.
    expect(zeroOverlapAccepts.length).toBeGreaterThanOrEqual(3);
  });

  it("cannot be passed by a fitted token-overlap grader", () => {
    const floor = lexicalOverlapFloor(JUDGE_VALIDATION_CASES);
    expect(floor.accuracy).toBeLessThan(JUDGE_VALIDATION_GATE.minAccuracy);
    expect(floor.accuracy).toBeGreaterThan(0.5);
  });
});

describe("the gate fails every grader that cannot read", () => {
  it("fails a judge that always says CORRECT", async () => {
    const result = await runJudgeValidation(stubModel("constant-yes", () => "CORRECT"), JUDGE, { runs: 3 });
    expect(result.accuracy).toBeCloseTo(0.5, 10);
    expect(result.specificity).toBe(0);
    expect(result.kappa).toBeCloseTo(0, 10);
    expect(() => assertJudgeValidated(result)).toThrow(/specificity/);
  });

  it("fails a judge that always says WRONG", async () => {
    const result = await runJudgeValidation(stubModel("constant-no", () => "WRONG"), JUDGE, { runs: 3 });
    expect(result.accuracy).toBeCloseTo(0.5, 10);
    expect(result.sensitivity).toBe(0);
    expect(() => assertJudgeValidated(result)).toThrow(/sensitivity/);
  });

  it("fails a token-overlap grader even at its own best threshold", async () => {
    const floor = lexicalOverlapFloor(JUDGE_VALIDATION_CASES);
    const model = stubModel("lexical", (prompt) => {
      const entry = caseFor(prompt, ALL_CASES);
      if (entry === undefined) {
        return "WRONG";
      }
      return goldTokenOverlap(entry.response, entry.goldAnswer) >= floor.threshold ? "CORRECT" : "WRONG";
    });
    const result = await runJudgeValidation(model, JUDGE, { runs: 3 });
    expect(result.accuracy).toBeCloseTo(floor.accuracy, 10);
    expect(() => assertJudgeValidated(result)).toThrow(/token-overlap floor|accuracy/);
  });

  it("reports INCONCLUSIVE, not a specificity of 1.0, when the model returns nothing", async () => {
    const result = await runJudgeValidation(stubModel("dead", () => ""), JUDGE, { runs: 3 });
    expect(result.inconclusive).toMatch(/returned nothing/);
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it("fails a judge that changes its verdict between runs, even at perfect accuracy", async () => {
    const seen = new Map<string, number>();
    const model = stubModel("unstable", (prompt) => {
      const entry = caseFor(prompt, ALL_CASES);
      if (entry === undefined) {
        return "WRONG";
      }
      // Right on two runs in three, wrong on the third, PER CASE. The majority vote still lands on the
      // correct verdict, so accuracy, sensitivity, specificity and kappa are all perfect and the only
      // cell that can catch this is instability. That is the whole reason the cell exists.
      const count = (seen.get(entry.id) ?? 0) + 1;
      seen.set(entry.id, count);
      const truth = entry.label;
      return count % 3 === 0 ? (truth === "CORRECT" ? "WRONG" : "CORRECT") : truth;
    });
    const result = await runJudgeValidation(model, JUDGE, { runs: 3, concurrency: 1 });
    expect(result.accuracy).toBe(1);
    expect(result.unstable).toBeGreaterThan(JUDGE_VALIDATION_GATE.maxUnstableRate * result.cases);
    expect(() => assertJudgeValidated(result)).toThrow(/unstable/);
  });

  it("fails a single-run validation however well it scores", async () => {
    const model = stubModel("oracle", (prompt) => caseFor(prompt, ALL_CASES)?.label ?? "WRONG");
    const result = await runJudgeValidation(model, JUDGE, { runs: 1 });
    expect(result.accuracy).toBe(1);
    expect(() => assertJudgeValidated(result)).toThrow(/runs 1 </);
  });

  it("passes a grader that reads, and only that one", async () => {
    const model = stubModel("oracle", (prompt) => caseFor(prompt, ALL_CASES)?.label ?? "WRONG");
    const result = await runJudgeValidation(model, JUDGE, { runs: 3 });
    expect(result.accuracy).toBe(1);
    expect(result.sensitivity).toBe(1);
    expect(result.specificity).toBe(1);
    expect(result.kappa).toBe(1);
    expect(result.unstable).toBe(0);
    expect(result.rubricAmbiguity.agreed).toBe(RUBRIC_AMBIGUITY_CASES.length);
    expect(result.inconclusive).toBeUndefined();
    expect(() => assertJudgeValidated(result)).not.toThrow();
  });
});

describe("the gate refuses a set too small to conclude on", () => {
  it("is INCONCLUSIVE below the declared minimum, not a pass", async () => {
    const tiny = [
      JUDGE_VALIDATION_CASES.find((entry) => entry.label === "CORRECT"),
      JUDGE_VALIDATION_CASES.find((entry) => entry.label === "WRONG")
    ].filter((entry): entry is JudgeValidationCase => entry !== undefined);
    const model = stubModel("oracle", (prompt) => caseFor(prompt, ALL_CASES)?.label ?? "WRONG");
    const result = await runJudgeValidation(model, JUDGE, { runs: 3, cases: tiny, ambiguityCases: [] });
    expect(result.accuracy).toBe(1);
    expect(result.inconclusive).toMatch(/only 2 validation cases/);
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });
});
