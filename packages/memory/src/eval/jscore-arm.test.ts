/** J-score arm: abstention / truncation accounting by hand, the guards that stop a bad run being published, and the report. */
import { describe, expect, it } from "vitest";
import {
  abstentionAccounting,
  assertJudgeWasHeard,
  assertTruncationFloor,
  buildJScoreReport,
  isAbstention,
  judgeValidationReport,
  truncationAccounting
} from "./jscore-arm.js";
import { priceFor, estimateJudgeCost } from "./jscore-cost.js";
import type { JudgeDefinition } from "./judge.js";
import { runJudgeValidation } from "./judge-validation.js";
import type { JudgeValidationCase } from "./judge-validation-cases.js";
import { LOCOMO_JSCORE_JUDGE, locomoJScorePrompt, parseJScoreVerdict } from "./judge-prompts.js";
import type { AnswerAttempt, GradedAnswer } from "./types.js";

const grader = LOCOMO_JSCORE_JUDGE("scripted", 0, 3);
const g = (id: string, score: number, type = "single-hop", rationale = '{"label":"x"}'): GradedAnswer => ({ questionId: id, questionType: type, score, grader, rationale });
const a = (id: string, answer: string, looksTruncated = false): AnswerAttempt => ({ questionId: id, answer, contextK: 10, contextIds: [], looksTruncated });

const graded = [g("q1", 1), g("q2", 0), g("q3", 1), g("q4", 0), g("q5", 0)];
const attempts = [a("q1", "Paris"), a("q2", "No information available."), a("q3", "Rome"), a("q4", "London and", true), a("q5", "no information available, sorry")];

describe("isAbstention", () => {
  it("matches the literal phrase, with trailing punctuation or a comma/period continuation, nothing looser", () => {
    for (const yes of ["No information available", "  no information available.  ", "No information available!", "no information available, the chat never says", "No information available. Sorry"]) {
      expect(isAbstention(yes), yes).toBe(true);
    }
    for (const no of ["There is no information available about that", "unknown", "I do not know", "no information"]) expect(isAbstention(no), no).toBe(false);
  });
});

describe("abstention accounting (hand-computed)", () => {
  const acc = abstentionAccounting(graded, attempts);
  it("J=0.4, 2 refusals (rate 0.4), answered-only 2/3, refusals scored 0", () => {
    expect(acc).toMatchObject({ n: 5, abstentions: 2, rate: 0.4, jScore: 0.4, jAbstained: 0 });
    expect(acc.jAnsweredOnly).toBeCloseTo(2 / 3, 12);
  });
  it("guess ceiling = J + rate*(1-jAbstained) = 0.8; guess-at-answered-rate = 0.4 + 0.4*(2/3-0)", () => {
    expect(acc.guessCeiling).toBeCloseTo(0.8, 12);
    expect(acc.guessAtAnsweredRate).toBeCloseTo(0.4 + 0.4 * (2 / 3), 12);
  });
  it("the ceilings are exact re-averages, not the +rate shorthand, when a refusal somehow scored", () => {
    const odd = abstentionAccounting([g("q1", 1), g("q2", 0.5)], [a("q1", "x"), a("q2", "No information available")]);
    expect(odd.guessCeiling).toBeCloseTo(0.75 + 0.5 * (1 - 0.5), 12);
  });
  it("a judged question with no recorded answer is refused, not silently dropped from the denominator", () => {
    expect(() => abstentionAccounting([...graded, g("ghost", 1)], attempts)).toThrow(/1 judged questions have no recorded answer \(first: ghost\)/);
  });
});

describe("truncation accounting and floor", () => {
  const t = truncationAccounting(graded, attempts, 512);
  it("1 of 5 cut off: rate 0.2, complete mean 0.5, repair ceiling 0.4 + 0.2*(1-0) = 0.6", () => {
    expect(t).toMatchObject({ n: 5, truncated: 1, rate: 0.2, jTruncated: 0, jComplete: 0.5, aboveFloor: true, maxOutputTokens: 512 });
    expect(t.repairCeiling).toBeCloseTo(0.6, 12);
  });
  it("above the 0.5% floor the run is refused with the budget named; at/below it passes", () => {
    expect(() => assertTruncationFloor(t)).toThrow(/1 of 5 answers stop mid-clause \(20\.00%\).*0\.50% floor.*maxOutputTokens=512/);
    const clean = truncationAccounting(graded, attempts.map((x) => ({ ...x, looksTruncated: false })), 512);
    expect(assertTruncationFloor(clean)).toBe(clean);
  });
});

describe("assertJudgeWasHeard", () => {
  it("empty grader output (reads as WRONG) and transport failures both abort", () => {
    expect(() => assertJudgeWasHeard([g("q1", 0, "t", "  ")])).toThrow(/1 of 1 judged questions have EMPTY grader output/);
    expect(() => assertJudgeWasHeard(graded, 2)).toThrow(/2 failed call/);
    expect(() => assertJudgeWasHeard(graded, 0)).not.toThrow();
  });
});

describe("buildJScoreReport", () => {
  const def: JudgeDefinition = { provenance: grader, buildPrompt: (r) => locomoJScorePrompt(r.question, r.goldAnswer, r.response), parse: parseJScoreVerdict };
  const mk = (i: number, label: "CORRECT" | "WRONG"): JudgeValidationCase => ({
    id: `c${i}`, rubricClause: "1", questionType: "single-hop", question: `Q${i}?`, goldAnswer: `place${i} garden`,
    response: label === "CORRECT" ? `answer-c${i} is a park` : `answer-w${i} not place${i} garden`, label, why: "w", origin: "constructed", source: "s"
  });
  const cases = [...Array.from({ length: 6 }, (_, i) => mk(i, "CORRECT")), ...Array.from({ length: 6 }, (_, i) => mk(i + 6, "WRONG"))];
  const model = { id: "m", complete: async ({ prompt }: { prompt: string }) => (cases.find((c) => prompt.includes(`Generated answer: ${c.response}`))?.label === "CORRECT" ? '{"label":"CORRECT"}' : '{"label":"WRONG"}') };
  const input = async () => ({
    benchmarkId: "locomo", split: "s", source: "u", systemUnderTest: "sut", grader,
    graded: [g("q1", 1, "single-hop"), g("q2", 0, "temporal"), g("q3", 1, "single-hop"), g("q4", 0, "temporal")],
    attempts: [a("q1", "Paris"), a("q2", "No information available"), a("q3", "Rome"), a("q4", "Oslo")],
    validation: await runJudgeValidation(model, def, { runs: 3, cases, ambiguityCases: [] }),
    answererMaxOutputTokens: 512, available: 5, exclusions: [{ reason: "cat 5", count: 1 }],
    startedAt: "t0", finishedAt: "t1"
  });
  it("one unprefixed headline = 0.5 with a by-type partition; every control row is bracketed; the notes name both asymmetries", async () => {
    const r = buildJScoreReport(await input());
    const headline = r.metrics.filter((m) => !m.name.startsWith("["));
    expect(headline).toHaveLength(1);
    expect(headline[0]).toMatchObject({ value: 0.5, n: 4 });
    expect(headline[0]?.byType?.map((t) => [t.type, t.value, t.n]).sort()).toEqual([["single-hop", 1, 2], ["temporal", 0, 2]]);
    expect(r.metrics.find((m) => m.name.includes("refusal rate"))?.value).toBe(0.25);
    expect(r.denominator).toMatchObject({ scored: 4, available: 5 });
    expect(r.notes?.join("\n")).toMatch(/JUDGE VALIDATED BEFORE SCORING[\s\S]*ASYMMETRY 1[\s\S]*ASYMMETRY 2/);
    expect(r.notes?.join("\n")).toContain("the competitor's budget is not recorded");
  });
  it("cost, discrimination and competitor budget are noted when supplied; unprefixed extra metrics are refused", async () => {
    const base = await input();
    const cost = estimateJudgeCost({ prompts: ["x".repeat(400)], runs: 1, price: priceFor("gemini-2.5-flash") });
    const r = buildJScoreReport({ ...base, cost, competitorMaxOutputTokens: 1024, discrimination: { judge: grader, cases: 2, acceptedCorrect: 1, acceptedNearMiss: 0.5, discrimination: 0.5, perCase: [] }, extraMetrics: [{ name: "[control] x", value: 0.1, n: 4 }] });
    const notes = r.notes?.join("\n") ?? "";
    expect(notes).toContain("the systems being compared against used 1024");
    expect(notes).toContain("discrimination 0.5000 over 2 cases");
    expect(notes).toContain("Cost of the judged run");
    expect(r.metrics.at(-1)?.name).toBe("[control] x");
    expect(() => buildJScoreReport({ ...base, extraMetrics: [{ name: "headline2", value: 1, n: 1 }] })).toThrow(/no bracketed prefix/);
  });
  it("an unvalidated judge, silent judge, or truncated run cannot produce a report at all", async () => {
    const base = await input();
    expect(() => buildJScoreReport({ ...base, validation: { ...base.validation, accuracy: 0.5 } })).toThrow(/FAILED validation gate/);
    expect(() => buildJScoreReport({ ...base, graded: [g("q1", 1, "t", ""), ...base.graded.slice(1)] })).toThrow(/EMPTY grader output/);
    expect(() => buildJScoreReport({ ...base, attempts: base.attempts.map((x) => ({ ...x, looksTruncated: true })) })).toThrow(/stop mid-clause/);
  });
  it("judgeValidationReport renders the validation as its own report", async () => {
    const base = await input();
    const r = judgeValidationReport(base.validation, { startedAt: "t0", finishedAt: "t1" });
    expect(r.benchmarkId).toBe("judge-validation");
    expect(r.metrics.length).toBeGreaterThan(2);
  });
});
