import { describe, expect, it, vi } from "vitest";
import { runJudge, type JudgeDefinition } from "./judge.js";
import { assertJudgeWasHeard } from "./jscore-arm.js";
import { runJudgeValidation } from "./judge-validation.js";
import {
  LONGMEMEVAL_OFFICIAL_JUDGE, LOCOMO_JSCORE_JUDGE, LOCOMO_JSCORE_SYSTEM_PROMPT,
  longMemEvalJudgePrompt, locomoJScorePrompt, parseJScoreVerdict, parseYesNoVerdict
} from "./judge-prompts.js";

const request = { questionId: "fixture-q", questionType: "single-session-user", question: "Where?", goldAnswer: "garden", response: "garden" };
const definitions: { name: string; judge: JudgeDefinition; good: string }[] = [
  { name: "LoCoMo", good: '{"label":"CORRECT","reasoning":"matches"}', judge: {
    provenance: LOCOMO_JSCORE_JUDGE("fixture", 0, 1), system: LOCOMO_JSCORE_SYSTEM_PROMPT,
    buildPrompt: r => locomoJScorePrompt(r.question, r.goldAnswer, r.response), parse: parseJScoreVerdict
  } },
  { name: "LongMemEval", good: "yes", judge: {
    provenance: LONGMEMEVAL_OFFICIAL_JUDGE("fixture", 0, 1),
    buildPrompt: r => longMemEvalJudgePrompt(r.questionType, r.question, r.goldAnswer, r.response, false), parse: parseYesNoVerdict
  } }
];

// The text-completion seam exposes normalized visible text only, not hidden reasoning.
// This matrix retains the wire facts to distinguish a STOP with only reasoning from LENGTH.
const cases = ["stop", "length"].flatMap(finish_reason => ["", null].map(content => ({
  label: `${content === null ? "null" : "empty"}-${finish_reason}`,
  choices: [{ finish_reason, message: { content, reasoning_content: "synthetic reasoning", tool_calls: [] } }],
  usage: { completion_tokens: 5171, completion_tokens_details: { reasoning_tokens: 5171 } }
})));

describe.each(definitions)("T0REASON-003 $name judge silence", ({ judge, good }) => {
  it.each(cases)("$label is INVALID before the verdict parser can turn it into zero", async envelope => {
    const parse = vi.fn(judge.parse);
    const model = { id: "fixture", complete: async () => envelope.choices[0]!.message.content ?? "" };
    await expect(runJudge(model, { ...judge, parse }, [request], { runs: 1, concurrency: 1 }))
      .rejects.toMatchObject({ code: "OMEGA_JUDGE_NO_OUTPUT", questionId: request.questionId, run: 0 });
    expect(parse).not.toHaveBeenCalled();
  });
  it("a silent second run cannot hide behind the first run's nonempty rationale", async () => {
    let calls = 0;
    const model = { id: "fixture", complete: async () => ++calls === 1 ? good : "" };
    await expect(runJudge(model, judge, [request], { runs: 2, concurrency: 1 }))
      .rejects.toMatchObject({ code: "OMEGA_JUDGE_NO_OUTPUT", questionId: request.questionId, run: 1 });
    expect(calls).toBe(2);
  });
  it("whitespace is not a grade", async () => {
    await expect(runJudge({ id: "fixture", complete: async () => " \n\t" }, judge, [request], { runs: 1 }))
      .rejects.toMatchObject({ code: "OMEGA_JUDGE_NO_OUTPUT" });
  });
  it("valid repeated verdicts keep their real score and provenance", async () => {
    const out = await runJudge({ id: "fixture", complete: async () => good }, judge, [request], { runs: 2, concurrency: 1 });
    expect(out.graded[0]?.score).toBe(1);
    expect(out.provenance.runs).toBe(2);
    expect(() => assertJudgeWasHeard(out.graded)).not.toThrow();
  });
});

describe("T0 calibration compatibility", () => {
  it("a silent later repetition returns INCONCLUSIVE without losing the other cases", async () => {
    const cases = Array.from({ length: 12 }, (_, i) => ({
      id: `case-${i}`, questionType: "single-hop", question: "Where?", goldAnswer: "garden",
      response: `answer-${i}`, label: i < 6 ? "CORRECT" as const : "WRONG" as const,
      rubricClause: "1", why: "fixture", origin: "constructed" as const, source: "test"
    }));
    const seen = new Map<string, number>();
    const model = { id: "fixture", complete: async ({ prompt }: { prompt: string }) => {
      const row = cases.find(c => prompt.includes(`Generated answer: ${c.response}\n`))!;
      const count = (seen.get(row.id) ?? 0) + 1; seen.set(row.id, count);
      return row.id === "case-0" && count === 2 ? "" : JSON.stringify({ label: row.label });
    } };
    const result = await runJudgeValidation(model, definitions[0]!.judge, { runs: 3, concurrency: 2, cases, ambiguityCases: [] });
    expect(result.inconclusive).toMatch(/returned nothing on 1 of 12/);
    expect(result.perCase.filter(c => c.rationale.length > 0)).toHaveLength(11);
    expect(seen.get("case-0")).toBe(2);
  });
});

describe("T0 memory judge fenced-output contracts", () => {
  it.each(["CORRECT", "WRONG"] as const)("LoCoMo consumes fenced JSON label %s", async label => {
    const judge = definitions[0]!.judge;
    const out = await runJudge({ id: "fixture", complete: async () => `\`\`\`json\n{"label":"${label}","reasoning":"fixture"}\n\`\`\`` }, judge, [request], { runs: 1 });
    expect(out.graded[0]?.score).toBe(label === "CORRECT" ? 1 : 0);
  });
  it("LongMemEval explicitly requests yes/no, not JSON; the official parser remains byte-compatible", () => {
    const prompt = definitions[1]!.judge.buildPrompt(request);
    expect(prompt).toContain("Answer yes or no only.");
    // Document upstream behavior, not permission to rescore a strict adapter's INVALID row.
    expect(parseYesNoVerdict('```json\n{"answer":"yes"}\n```')).toBe(1);
    expect(parseYesNoVerdict('```json\n{"answer":"no"}\n```')).toBe(0);
  });
  it("keeps legacy pure parser behavior while the live judge runner rejects silence", () => {
    expect(parseJScoreVerdict("")).toBe(0);
    expect(parseYesNoVerdict("")).toBe(0);
  });
});
