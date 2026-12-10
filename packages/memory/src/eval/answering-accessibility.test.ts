import { describe, expect, it } from "vitest";
import { containsGuessLicence } from "./abstention-contract.js";
import { answerQuestion, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const LINE = /^Accessibility \(lexical overlap of question words with the memories above\): (high|low)$/;
const REFUSAL = "no information available";

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "Maria said something about Lisbon in June 2025, and it went well.", sessionId: "s1", timestamp: "2025-06-10" },
  { id: "m2", text: "Maria was mentioned once.", sessionId: "s1", timestamp: "2025-06-11" },
  { id: "m3", text: "The sky was blue today.", sessionId: "s2", timestamp: "2025-06-12" }
];
const question: MemoryEvalQuestion = { id: "q1", text: "What did Maria say about Lisbon in June 2025?", goldAnswer: "it went well", questionType: "single-session", evidenceIds: ["m1"] };

function scripted(replies: readonly string[]): { model: JudgeModel; prompts: string[] } {
  const prompts: string[] = [];
  let at = 0;
  const model: JudgeModel = { id: "scripted", complete: async ({ prompt }) => { prompts.push(prompt); return replies[Math.min(at++, replies.length - 1)]!; } } as JudgeModel;
  return { model, prompts };
}
const run = async (options: object, ids: readonly string[], replies: readonly string[]) => {
  const { model, prompts } = scripted(replies);
  const result = await answerQuestion(model, question, ids, corpus, options as AnswerContextOptions);
  return { result, prompts };
};
const base = { contextK: 3 };

describe("accessibilityFeatures at the answerer: the line", () => {
  it("ON adds one line before the Question cue; prompt lines 0-2 equal OFF; the line licenses no guess", async () => {
    const off = await run(base, ["m1", "m3"], ["it went well"]);
    const on = await run({ ...base, accessibilityFeatures: true }, ["m1", "m3"], ["it went well"]);
    const offLines = off.prompts[0]!.split("\n");
    const onLines = on.prompts[0]!.split("\n");
    expect(onLines.slice(0, 3)).toEqual(offLines.slice(0, 3));
    const found = onLines.filter((line) => LINE.test(line));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("high");
    expect(containsGuessLicence(found[0]!)).toBeUndefined();
    expect(on.prompts[0]!.indexOf(found[0]!)).toBeLessThan(on.prompts[0]!.lastIndexOf("\nQuestion: "));
    expect(on.prompts[0]!.replace(`\n\n${found[0]!}`, "")).toBe(off.prompts[0]);
    expect(on.result.accessibility).toMatchObject({ level: "high", entitySupport: true, recheckRouted: false });
    expect(off.result).not.toHaveProperty("accessibility");
  });

  it("an uncarried corpus item cannot raise the level", async () => {
    const on = await run({ ...base, accessibilityFeatures: true }, ["m3"], ["no information available"]);
    expect(on.result.accessibility?.level).toBe("low");
  });

  it("the margin follows the ranking, not the order the memories are rendered", async () => {
    const a = await run({ ...base, accessibilityFeatures: true }, ["m1", "m2"], ["x"]);
    const b = await run({ ...base, accessibilityFeatures: true }, ["m2", "m1"], ["x"]);
    expect(a.result.accessibility!.margin).toBeGreaterThan(0);
    expect(b.result.accessibility!.margin).toBeLessThan(0);
  });

  it("an enumerable own getter is never run, and its option stays off", async () => {
    let runs = 0;
    const options = { ...base };
    Object.defineProperty(options, "accessibilityFeatures", { enumerable: true, get() { runs += 1; return true; } });
    const got = await run(options, ["m1"], ["it went well"]);
    expect(runs).toBe(0);
    expect(got.prompts[0]!.split("\n").some((line) => LINE.test(line))).toBe(false);
    expect(got.result).not.toHaveProperty("accessibility");
  });
});

describe("accessibilityFeatures at the answerer: the recheck", () => {
  it("ON, citedRecheck off: high + refusal gives one recheck that never sees the line", async () => {
    const got = await run({ ...base, accessibilityFeatures: true }, ["m1", "m3"], [REFUSAL, REFUSAL]);
    expect(got.prompts).toHaveLength(2);
    expect(got.prompts[1]).not.toContain("Accessibility");
    expect(got.prompts[1]).toContain("Maria said something about Lisbon");
    expect(got.result.accessibility).toMatchObject({ level: "high", recheckRouted: true });
  });
});

describe("guards (green at BASE, not counted)", () => {
  it("OFF is byte-identical whether the option is omitted, false or only inherited", async () => {
    const omitted = await run(base, ["m1", "m3"], ["it went well"]);
    const off = await run({ ...base, accessibilityFeatures: false }, ["m1", "m3"], ["it went well"]);
    const inherited = await run(Object.create({ accessibilityFeatures: true }, { contextK: { value: 3, enumerable: true } }), ["m1", "m3"], ["it went well"]);
    expect(off.prompts).toEqual(omitted.prompts);
    expect(inherited.prompts).toEqual(omitted.prompts);
    expect(off.result).toEqual(omitted.result);
  });

  it("ON, low + refusal: no recheck", async () => {
    const got = await run({ ...base, accessibilityFeatures: true }, ["m3"], [REFUSAL, REFUSAL]);
    expect(got.prompts).toHaveLength(1);
  });

  it("citedRecheck on: a recheck on every refusal, low or high", async () => {
    for (const ids of [["m3"], ["m1"]]) {
      const got = await run({ ...base, accessibilityFeatures: true, citedRecheck: true }, ids, [REFUSAL, REFUSAL]);
      expect(got.prompts).toHaveLength(2);
    }
  });

  it("an answered question is never rechecked", async () => {
    const got = await run({ ...base, accessibilityFeatures: true }, ["m1"], ["it went well"]);
    expect(got.prompts).toHaveLength(1);
  });
});
