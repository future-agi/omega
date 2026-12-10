import { describe, expect, it } from "vitest";
import { answerQuestion, buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const LINE = "When asked for a recommendation, tailor it to the user's stated preferences in the recalled memories; "
  + "do not refuse only because no memory states the answer directly; say which preference you used.";

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "I love hiking with my dog on coastal trails", sessionId: "s1", timestamp: "2026-01-10" },
  { id: "m2", text: "I usually avoid crowded places", sessionId: "s2", timestamp: "2026-02-10" }
];
const ranked = ["m1", "m2"];
const asks: MemoryEvalQuestion = { id: "q1", text: "Can you recommend some trails near the coast?", goldAnswer: "x", questionType: "single-session-preference", evidenceIds: ["m1"] };
const plain: MemoryEvalQuestion = { id: "q2", text: "What is my dog's name?", goldAnswer: "x", questionType: "single-session-user", evidenceIds: ["m1"] };
const base = { contextK: 10 } as AnswerContextOptions;
const on = { contextK: 10, preferenceAnswerContract: true } as AnswerContextOptions;
const model = (prompts: string[]): JudgeModel => ({ id: "scripted", complete: async ({ prompt }) => { prompts.push(prompt); return "Answer: the coastal trail."; } });

describe("eval preferenceAnswerContract", () => {
  it("fired: the prompt is the omitted prompt plus exactly one line, and the result carries preferenceRoute", () => {
    const off = buildAnswerPrompt(asks, ranked, corpus, base);
    const built = buildAnswerPrompt(asks, ranked, corpus, on);
    const offLines = off.prompt.split("\n");
    const onLines = built.prompt.split("\n");
    expect(onLines).toHaveLength(offLines.length + 1);
    expect(onLines.filter((line) => line === LINE)).toHaveLength(1);
    expect(onLines.filter((line) => line !== LINE)).toEqual(offLines);
    expect(built.contextIds).toEqual(off.contextIds);
    expect((built as Record<string, unknown>)["preferenceRoute"]).toEqual({ fires: true, cue: "recommend" });
    expect(Object.hasOwn(off, "preferenceRoute")).toBe(false);
  });

  it("not fired: byte-identical to omitted, route reported as not fired", () => {
    const off = buildAnswerPrompt(plain, ranked, corpus, base);
    const built = buildAnswerPrompt(plain, ranked, corpus, on);
    expect(built.prompt).toBe(off.prompt);
    expect((built as Record<string, unknown>)["preferenceRoute"]).toEqual({ fires: false, cue: undefined });
  });

  const shapes: ReadonlyArray<readonly [string, () => AnswerContextOptions]> = [
    ["own false", () => ({ ...base, preferenceAnswerContract: false } as AnswerContextOptions)],
    ["own string \"true\"", () => ({ ...base, preferenceAnswerContract: "true" } as unknown as AnswerContextOptions)],
    ["own number 1", () => ({ ...base, preferenceAnswerContract: 1 } as unknown as AnswerContextOptions)],
    ["inherited true", () => Object.assign(Object.create({ preferenceAnswerContract: true }) as object, base) as AnswerContextOptions],
    ["accessor", () => Object.defineProperty({ ...base }, "preferenceAnswerContract", { enumerable: true, get: () => { throw new Error("getter ran"); } }) as AnswerContextOptions]
  ];
  for (const [name, make] of shapes) {
    it(`OFF ${name}: byte-identical prompt, no preferenceRoute, no getter run (answerQuestion)`, async () => {
      const offPrompts: string[] = [];
      const variantPrompts: string[] = [];
      const off = await answerQuestion(model(offPrompts), asks, ranked, corpus, base);
      const variant = await answerQuestion(model(variantPrompts), asks, ranked, corpus, make());
      expect(variantPrompts).toEqual(offPrompts);
      expect(variant).toEqual(off);
      expect(Object.hasOwn(variant, "preferenceRoute")).toBe(false);
    });
  }

  it("answerQuestion forwards the own boolean and reports the route only when on", async () => {
    const prompts: string[] = [];
    const attempt = await answerQuestion(model(prompts), asks, ranked, corpus, on);
    expect(prompts[0]).toContain(LINE);
    expect((attempt as Record<string, unknown>)["preferenceRoute"]).toEqual({ fires: true, cue: "recommend" });
  });

  it("works with the answer arm and the reasoning step, and the line never reaches a non-preference question", () => {
    const arm = { contextK: 10, answerFromRecalledEvidence: true, preferenceAnswerContract: true } as AnswerContextOptions;
    const armOff = { contextK: 10, answerFromRecalledEvidence: true } as AnswerContextOptions;
    expect(buildAnswerPrompt(asks, ranked, corpus, arm).prompt).toContain(LINE);
    expect(buildAnswerPrompt(plain, ranked, corpus, arm).prompt).toBe(buildAnswerPrompt(plain, ranked, corpus, armOff).prompt);
    const reasoning = { ...arm, reasonBeforeAnswer: true } as AnswerContextOptions;
    expect(buildAnswerPrompt(asks, ranked, corpus, reasoning).prompt).toContain(LINE);
  });
});
