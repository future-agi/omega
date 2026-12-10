/**
 * The J-score arm: the two asymmetries have to be arithmetic, not adjectives, and the report has to
 * refuse an unvalidated judge.
 *
 * Every bound in `jscore-arm.ts` is an exact re-average, so each one is checked here against a hand-worked
 * case rather than against itself. And the two refusals — an unvalidated judge, a run above the truncation
 * floor — are driven red before anything is allowed to pass.
 */

import { describe, expect, it } from "vitest";

import {
  ABSTENTION_PHRASE,
  TRUNCATION_FLOOR,
  abstentionAccounting,
  assertJudgeWasHeard,
  assertTruncationFloor,
  buildJScoreReport,
  isAbstention,
  judgeValidationReport,
  truncationAccounting
} from "./harness-os-memory-eval.js";
import {
  DEFAULT_OUTPUT_TOKENS_PER_VERDICT,
  assertCostCeiling,
  estimateJudgeCost,
  priceFor,
  renderCostEstimate,
  totalCost
} from "./harness-os-memory-eval.js";
import { runJudgeValidation } from "./harness-os-memory-eval.js";
import {
  JUDGE_VALIDATION_CASES,
  RUBRIC_AMBIGUITY_CASES
} from "./harness-os-memory-eval.js";
import {
  LOCOMO_JSCORE_JUDGE,
  LOCOMO_JSCORE_SYSTEM_PROMPT,
  locomoJScorePrompt,
  parseJScoreVerdict
} from "./harness-os-memory-eval.js";
import type { JudgeDefinition, JudgeModel } from "./harness-os-memory-eval.js";
import type { AnswerAttempt, GradedAnswer } from "./harness-os-memory-eval.js";

const GRADER = LOCOMO_JSCORE_JUDGE("stub-judge", 0, 3);
const JUDGE: JudgeDefinition = {
  provenance: GRADER,
  buildPrompt: (request) => locomoJScorePrompt(request.question, request.goldAnswer, request.response),
  parse: parseJScoreVerdict
};
const ALL_CASES = [...JUDGE_VALIDATION_CASES, ...RUBRIC_AMBIGUITY_CASES];

function oracleModel(): JudgeModel {
  return {
    id: "oracle",
    complete: ({ prompt }) => {
      const entry = ALL_CASES.find(
        (candidate) =>
          prompt.includes(`Question: ${candidate.question}`) &&
          prompt.includes(`Gold answer: ${candidate.goldAnswer}`) &&
          prompt.includes(`Generated answer: ${candidate.response}`)
      );
      return Promise.resolve(`{"reasoning": "stub", "label": "${entry?.label ?? "WRONG"}"}`);
    }
  };
}

function attempt(id: string, answer: string, truncated = false): AnswerAttempt {
  return { questionId: id, answer, contextK: 10, contextIds: [], model: "stub", looksTruncated: truncated };
}
function graded(id: string, score: number, type = "single-hop"): GradedAnswer {
  // A rationale is REQUIRED by `assertJudgeWasHeard`: an empty one means the judge said nothing and the
  // parser turned its silence into a wrong answer by the memory layer.
  return { questionId: id, questionType: type, score, grader: GRADER, rationale: '{"label": "X"}' };
}

describe("refusal detection", () => {
  it("recognises the contract phrase and nothing else", () => {
    expect(isAbstention(ABSTENTION_PHRASE)).toBe(true);
    expect(isAbstention("No information available.")).toBe(true);
    expect(isAbstention("  no information available  ")).toBe(true);
    expect(isAbstention("no information available about her sister")).toBe(false);
    expect(isAbstention("The memories have no information available on that")).toBe(false);
    expect(isAbstention("sage")).toBe(false);
  });
});

describe("the refusal asymmetry is arithmetic", () => {
  // 4 questions: 1 correct answer, 1 wrong answer, 2 refusals scored 0.
  const attempts = [
    attempt("q1", "sage"),
    attempt("q2", "oregano"),
    attempt("q3", ABSTENTION_PHRASE),
    attempt("q4", "no information available.")
  ];
  const verdicts = [graded("q1", 1), graded("q2", 0), graded("q3", 0), graded("q4", 0)];

  it("reports the headline, the answered-only subset and both ceilings exactly", () => {
    const result = abstentionAccounting(verdicts, attempts);
    expect(result.n).toBe(4);
    expect(result.abstentions).toBe(2);
    expect(result.rate).toBe(0.5);
    expect(result.jScore).toBe(0.25);
    expect(result.jAnsweredOnly).toBe(0.5);
    expect(result.jAbstained).toBe(0);
    // Every refusal becomes a correct guess: 3 of 4.
    expect(result.guessCeiling).toBe(0.75);
    // Refusals guess as well as we answer (0.5 each): (1 + 0 + 0.5 + 0.5) / 4.
    expect(result.guessAtAnsweredRate).toBe(0.5);
  });

  it("stays exact when a refusal somehow scored above zero", () => {
    const scoredRefusal = [graded("q1", 1), graded("q2", 0), graded("q3", 1), graded("q4", 0)];
    const result = abstentionAccounting(scoredRefusal, attempts);
    expect(result.jScore).toBe(0.5);
    expect(result.jAbstained).toBe(0.5);
    // The `jScore + rate` shorthand would say 1.0 here and be wrong: only two questions can still move.
    expect(result.guessCeiling).toBe(0.75);
  });

  it("refuses to score when a judged question has no recorded answer", () => {
    expect(() => abstentionAccounting([...verdicts, graded("q5", 1)], attempts)).toThrow(/no recorded answer/);
  });
});

describe("the output-cap asymmetry is arithmetic", () => {
  it("separates cut-off answers and bounds what repairing them could buy", () => {
    const attempts = [
      attempt("q1", "sage"),
      attempt("q2", "John lost his job at the", true),
      attempt("q3", "oregano")
    ];
    const verdicts = [graded("q1", 1), graded("q2", 0), graded("q3", 0)];
    const result = truncationAccounting(verdicts, attempts, 256);
    expect(result.truncated).toBe(1);
    expect(result.rate).toBeCloseTo(1 / 3, 10);
    expect(result.jScore).toBeCloseTo(1 / 3, 10);
    expect(result.jComplete).toBeCloseTo(0.5, 10);
    expect(result.jTruncated).toBe(0);
    expect(result.repairCeiling).toBeCloseTo(2 / 3, 10);
    expect(result.maxOutputTokens).toBe(256);
    expect(result.aboveFloor).toBe(true);
  });

  it("refuses to publish a run above the truncation floor", () => {
    const attempts = [attempt("q1", "sage"), attempt("q2", "John lost his job at the", true)];
    const verdicts = [graded("q1", 1), graded("q2", 0)];
    expect(() => assertTruncationFloor(truncationAccounting(verdicts, attempts, 256))).toThrow(
      /stop mid-clause/
    );
  });

  it("passes a run at or below the floor", () => {
    const attempts = Array.from({ length: 400 }, (_, index) => attempt(`q${index}`, "sage"));
    const verdicts = attempts.map((entry) => graded(entry.questionId, 1));
    const result = truncationAccounting(verdicts, attempts, 1024);
    expect(result.rate).toBe(0);
    expect(result.rate).toBeLessThanOrEqual(TRUNCATION_FLOOR);
    expect(() => assertTruncationFloor(result)).not.toThrow();
  });
});

describe("the report refuses an unvalidated judge", () => {
  const attempts = [attempt("q1", "sage"), attempt("q2", ABSTENTION_PHRASE)];
  const verdicts = [graded("q1", 1), graded("q2", 0)];
  const base = {
    benchmarkId: "locomo",
    split: "locomo10 (answering, industry J-score)",
    source: "locomo10.json",
    systemUnderTest: "test",
    grader: GRADER,
    graded: verdicts,
    attempts,
    answererMaxOutputTokens: 1024,
    competitorMaxOutputTokens: 16384,
    available: 2,
    exclusions: [],
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString()
  };

  it("throws when a judge call returned nothing, because silence parses to WRONG", async () => {
    const validation = await runJudgeValidation(oracleModel(), JUDGE, { runs: 3 });
    const silent: GradedAnswer[] = [
      graded("q1", 1),
      { questionId: "q2", questionType: "single-hop", score: 0, grader: GRADER, rationale: "" }
    ];
    expect(() => buildJScoreReport({ ...base, graded: silent, validation })).toThrow(/EMPTY grader output/);
    expect(() => assertJudgeWasHeard(silent)).toThrow(/EMPTY grader output/);
  });

  it("throws when the caller's own transport counted a failed call", async () => {
    const validation = await runJudgeValidation(oracleModel(), JUDGE, { runs: 3 });
    expect(() => buildJScoreReport({ ...base, validation, judgeCallFailures: 1 })).toThrow(
      /reported 1 failed call/
    );
    expect(() => buildJScoreReport({ ...base, validation, judgeCallFailures: 0 })).not.toThrow();
  });

  it("throws when the judge failed its gate", async () => {
    const constantYes: JudgeModel = {
      id: "constant-yes",
      complete: () => Promise.resolve('{"reasoning": "stub", "label": "CORRECT"}')
    };
    const validation = await runJudgeValidation(constantYes, JUDGE, { runs: 3 });
    expect(() => buildJScoreReport({ ...base, validation })).toThrow(/FAILED validation gate/);
  });

  it("builds every asymmetry row once the judge has passed", async () => {
    const validation = await runJudgeValidation(oracleModel(), JUDGE, { runs: 3 });
    const report = buildJScoreReport({ ...base, validation });
    const names = report.metrics.map((entry) => entry.name);
    expect(names[0]).toMatch(/^J-score/);
    expect(names.filter((name) => name.startsWith("[bound]"))).toHaveLength(3);
    expect(names.some((name) => name.includes("refusal rate"))).toBe(true);
    expect(names.some((name) => name.includes("maxOutputTokens=1024"))).toBe(true);
    // The headline is the only unprefixed row, so a script scanning for "the number" cannot pick a bound.
    expect(names.filter((name) => !name.startsWith("[")).length).toBe(1);
    expect(report.notes?.some((note) => note.includes("JUDGE VALIDATED BEFORE SCORING"))).toBe(true);
    expect(report.notes?.some((note) => note.includes("16384"))).toBe(true);
  });

  it("emits the validation itself as a report, pass or fail", async () => {
    const validation = await runJudgeValidation(oracleModel(), JUDGE, { runs: 3 });
    const report = judgeValidationReport(validation, {
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString()
    });
    expect(report.grader.kind).toBe("llm-judge");
    expect(report.metrics.map((entry) => entry.name)).toContain("Cohen's kappa");
    expect(report.metrics.some((entry) => entry.name.startsWith("[floor]"))).toBe(true);
  });
});

describe("the run is costed before it is spent", () => {
  const prompts = JUDGE_VALIDATION_CASES.map((entry) =>
    locomoJScorePrompt(entry.question, entry.goldAnswer, entry.response)
  );

  it("counts the real prompts rather than guessing at them", () => {
    const estimate = estimateJudgeCost({
      prompts,
      runs: 3,
      price: priceFor("gemini-2.5-flash"),
      systemPrompt: LOCOMO_JSCORE_SYSTEM_PROMPT
    });
    expect(estimate.calls).toBe(prompts.length * 3);
    expect(estimate.outputTokens).toBe(estimate.calls * DEFAULT_OUTPUT_TOKENS_PER_VERDICT);
    const chars = prompts.reduce((sum, prompt) => sum + prompt.length + LOCOMO_JSCORE_SYSTEM_PROMPT.length, 0);
    expect(estimate.inputTokens).toBe(Math.ceil(chars / 4) * 3);
    expect(estimate.usd).toBeGreaterThan(0);
    expect(estimate.assumptions.join(" ")).toMatch(/ASSUMED/);
  });

  it("throws on a model it cannot price rather than reporting $0.00", () => {
    expect(() => priceFor("some-unpriced-model")).toThrow(/cannot be costed/);
    expect(() =>
      priceFor("some-unpriced-model", { inputUsdPerMillion: 1, outputUsdPerMillion: 2 })
    ).not.toThrow();
  });

  it("says a subscription route is unpriced rather than free", () => {
    const estimate = estimateJudgeCost({ prompts, runs: 3, price: priceFor("gpt-5.6-terra") });
    expect(estimate.usd).toBe(0);
    expect(estimate.assumptions.join(" ")).toMatch(/UNPRICED, NOT FREE/);
  });

  it("refuses the run before the first call when it exceeds the ceiling", () => {
    const estimate = estimateJudgeCost({ prompts, runs: 3, price: priceFor("gemini-2.5-flash") });
    expect(() => assertCostCeiling(estimate, 0.0001)).toThrow(/exceeds the ceiling/);
    expect(() => assertCostCeiling(estimate, 1000)).not.toThrow();
  });

  it("sums lanes that run one after another and keeps both sets of assumptions", () => {
    const a = estimateJudgeCost({ prompts, runs: 3, price: priceFor("gemini-2.5-flash") });
    const b = estimateJudgeCost({ prompts: prompts.slice(0, 2), runs: 1, price: priceFor("gemini-2.5-flash") });
    const both = totalCost([a, b]);
    expect(both.calls).toBe(a.calls + b.calls);
    expect(both.usd).toBeCloseTo(a.usd + b.usd, 12);
    expect(renderCostEstimate("full-n", both)).toMatch(/ESTIMATE \$/);
  });
});
