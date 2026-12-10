/** Judge harness: runJudge averaging, Cohen's kappa by hand, the validation gate and its refusals. */
import { describe, expect, it } from "vitest";
import { runJudge, runJudgeDiscriminationProbe, type JudgeDefinition, type JudgeModel } from "./judge.js";
import {
  assertJudgeValidated,
  goldTokenOverlap,
  JUDGE_VALIDATION_GATE,
  lexicalOverlapFloor,
  runJudgeValidation
} from "./judge-validation.js";
import type { JudgeValidationCase } from "./judge-validation-cases.js";
import { LOCOMO_JSCORE_JUDGE, locomoJScorePrompt, parseJScoreVerdict, parseYesNoVerdict } from "./judge-prompts.js";

const definition: JudgeDefinition = {
  provenance: LOCOMO_JSCORE_JUDGE("scripted", 0, 1),
  buildPrompt: (r) => locomoJScorePrompt(r.question, r.goldAnswer, r.response),
  parse: parseJScoreVerdict
};

/** A scripted judge model: looks the response up in the prompt and answers from a table. */
function table(verdicts: Record<string, string | (() => string)>): JudgeModel {
  return {
    id: "scripted",
    async complete({ prompt }) {
      for (const [needle, v] of Object.entries(verdicts)) {
        if (prompt.includes(`Generated answer: ${needle}`)) return typeof v === "function" ? v() : v;
      }
      return "";
    }
  };
}

const mk = (i: number, label: "CORRECT" | "WRONG"): JudgeValidationCase => ({
  id: `c${i}`,
  rubricClause: "1",
  questionType: "single-hop",
  question: `Where did person ${i} go?`,
  goldAnswer: `place${i} garden`,
  // CORRECT answers share no tokens with gold; WRONG ones parrot the gold tokens (the lexical cheat fails).
  response: label === "CORRECT" ? `answer-c${i} is a park` : `answer-w${i} not place${i} garden`,
  label,
  why: "constructed for the test",
  origin: "constructed",
  source: "test"
});
const cases = [...Array.from({ length: 6 }, (_, i) => mk(i, "CORRECT")), ...Array.from({ length: 6 }, (_, i) => mk(i + 6, "WRONG"))];
const labelOf = (c: JudgeValidationCase) => (c.label === "CORRECT" ? '{"label": "CORRECT"}' : '{"label": "WRONG"}');
const perfect = () => table(Object.fromEntries(cases.map((c) => [c.response, labelOf(c)])));

describe("parsers", () => {
  it("J-score parse prefers the JSON label, WRONG beats CORRECT in a whole-text scan", () => {
    expect(parseJScoreVerdict('{"reasoning":"x","label":"CORRECT"}')).toBe(1);
    expect(parseJScoreVerdict('{"label": "wrong"}')).toBe(0);
    expect(parseJScoreVerdict("this is not correct, it is WRONG")).toBe(0);
    expect(parseJScoreVerdict("CORRECT")).toBe(1);
    expect(parseJScoreVerdict("")).toBe(0);
    expect(parseYesNoVerdict("Yes.")).toBe(1);
    expect(parseYesNoVerdict("no")).toBe(0);
  });
});

describe("runJudge", () => {
  it("averages repeated runs per question and keeps provenance with run count", async () => {
    let n = 0;
    const flip: JudgeModel = { id: "m", complete: async () => ((n += 1) % 2 === 1 ? '{"label":"CORRECT"}' : '{"label":"WRONG"}') };
    const reqs = [{ questionId: "q", questionType: "t", question: "?", goldAnswer: "g", response: "r" }];
    const out = await runJudge(flip, definition, reqs, { runs: 4, concurrency: 1 });
    expect(out.graded).toHaveLength(1);
    expect(out.graded[0]?.score).toBe(0.5);
    expect(out.provenance.runs).toBe(4);
  });
  it("refuses a judge whose provenance is incomplete", async () => {
    const bad = { ...definition, provenance: { ...definition.provenance, judgeModel: "" } };
    await expect(runJudge(perfect(), bad, [], { runs: 1 })).rejects.toThrow(/provenance is incomplete/);
  });
  it("discrimination probe = accepted(correct) - accepted(near-miss)", async () => {
    const model = table({ right: '{"label":"CORRECT"}', "almost right": '{"label":"CORRECT"}', nope: '{"label":"WRONG"}' });
    const probe = await runJudgeDiscriminationProbe(
      model,
      definition,
      [
        { id: "a", questionType: "t", question: "q", goldAnswer: "g", correctAnswer: "right", nearMissAnswer: "nope" },
        { id: "b", questionType: "t", question: "q", goldAnswer: "g", correctAnswer: "right", nearMissAnswer: "almost right" }
      ],
      { runs: 1 }
    );
    expect(probe).toMatchObject({ cases: 2, acceptedCorrect: 1, acceptedNearMiss: 0.5, discrimination: 0.5 });
  });
});

describe("lexical floor", () => {
  it("overlap is the fraction of GOLD tokens present in the response", () => {
    expect(goldTokenOverlap("the red balloon", "red balloon!")).toBe(1);
    expect(goldTokenOverlap("red", "red balloon")).toBe(0.5);
    expect(goldTokenOverlap("x", "")).toBe(0);
  });
  it("best fitted cutoff on the set; empty set is 0", () => {
    expect(lexicalOverlapFloor([]).accuracy).toBe(0);
    // parroting wrong answers have overlap 1, correct have 0 -> the best cutoff (reject high overlap) cannot be found by >=: floor is 0.5
    expect(lexicalOverlapFloor(cases).accuracy).toBe(0.5);
  });
});

describe("runJudgeValidation", () => {
  it("a perfect judge: accuracy 1, kappa 1, passes the gate", async () => {
    const r = await runJudgeValidation(perfect(), definition, { runs: 3, cases, ambiguityCases: [] });
    expect(r).toMatchObject({ cases: 12, acceptCases: 6, rejectCases: 6, accuracy: 1, sensitivity: 1, specificity: 1, kappa: 1, unstable: 0 });
    expect(() => assertJudgeValidated(r)).not.toThrow();
  });
  it("5/6 right on each side: accuracy 10/12, kappa (10/12-0.5)/0.5 = 2/3, and the gate names every failing cell", async () => {
    const wrongOne = cases[0] as JudgeValidationCase;
    const wrongTwo = cases[6] as JudgeValidationCase;
    const verdicts = Object.fromEntries(cases.map((c) => [c.response, labelOf(c)]));
    verdicts[wrongOne.response] = '{"label":"WRONG"}';
    verdicts[wrongTwo.response] = '{"label":"CORRECT"}';
    const r = await runJudgeValidation(table(verdicts), definition, { runs: 3, cases, ambiguityCases: [] });
    expect(r.accuracy).toBeCloseTo(10 / 12, 12);
    expect(r.sensitivity).toBeCloseTo(5 / 6, 12);
    expect(r.specificity).toBeCloseTo(5 / 6, 12);
    expect(r.kappa).toBeCloseTo(2 / 3, 12);
    expect(r.perCase.filter((p) => !p.agreed).map((p) => p.id)).toEqual(["c0", "c6"]);
    expect(() => assertJudgeValidated(r)).toThrow(/accuracy 0\.8333 < 0\.9[\s\S]*kappa 0\.6667 < 0\.8/);
  });
  it("a constant judge has kappa 0; an accept-all judge on a balanced set is accuracy 0.5", async () => {
    const r = await runJudgeValidation(table(Object.fromEntries(cases.map((c) => [c.response, '{"label":"CORRECT"}']))), definition, { runs: 3, cases, ambiguityCases: [] });
    expect(r.accuracy).toBe(0.5);
    expect(r.kappa).toBe(0);
    expect(r.specificity).toBe(0);
  });
  it("REFUSES to grade: a dead judge (empty output) is inconclusive, never specificity 1.0", async () => {
    const r = await runJudgeValidation({ id: "dead", complete: async () => "" }, definition, { runs: 3, cases, ambiguityCases: [] });
    expect(r.inconclusive).toMatch(/returned nothing on 12 of 12/);
    expect(() => assertJudgeValidated(r)).toThrow(/INCONCLUSIVE/);
  });
  it("a judge that flips between runs is flagged unstable and fails the gate", async () => {
    const seen = new Map<string, number>();
    const flaky: JudgeModel = {
      id: "f",
      complete: async ({ prompt }) => {
        const k = (seen.get(prompt) ?? 0) + 1;
        seen.set(prompt, k);
        return k % 2 === 0 ? '{"label":"CORRECT"}' : '{"label":"WRONG"}';
      }
    };
    const r = await runJudgeValidation(flaky, { ...definition, }, { runs: 4, concurrency: 1, cases, ambiguityCases: [] });
    expect(r.unstable).toBeGreaterThan(0);
    expect(() => assertJudgeValidated(r)).toThrow(/unstable/);
  });
  it("single-run validation and too-few cases are refused; unbalanced sets are rejected up front", async () => {
    const r = await runJudgeValidation(perfect(), definition, { runs: 1, cases, ambiguityCases: [] });
    expect(() => assertJudgeValidated(r)).toThrow(/runs 1 < 3/);
    await expect(runJudgeValidation(perfect(), definition, { runs: 3, cases: cases.slice(0, 7), ambiguityCases: [] })).rejects.toThrow(/balanced/);
    const small = [mk(0, "CORRECT"), mk(1, "WRONG")];
    const rs = await runJudgeValidation(perfect(), definition, { runs: 3, cases: small, ambiguityCases: [] });
    expect(rs.inconclusive).toMatch(new RegExp(`needs at least ${JUDGE_VALIDATION_GATE.minCases}`));
  });
});
