import { describe, expect, it } from "vitest";
import { answerQuestion, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

function scripted(): JudgeModel & { readonly prompts: string[] } {
  const prompts: string[] = [];
  return { id: "scripted", prompts, complete: async ({ prompt }) => { prompts.push(prompt); return "Answer: ok"; } };
}
const q: MemoryEvalQuestion = { id: "q", text: "What did Caroline do?", goldAnswer: "x", questionType: "single-session-user", evidenceIds: ["m1"] };
const item = (id: string, text: string, speaker?: string, sessionId = "s1"): MemoryEvalCorpusItem =>
  ({ id, text, sessionId, timestamp: "2026-05-20", ...(speaker === undefined ? {} : { speaker }) });
const off = { contextK: 10 } as AnswerContextOptions;
const on = { contextK: 10, speakerAttribution: true } as AnswerContextOptions;
const named = [item("m1", "went to the support group", "Caroline"), item("m2", "painted a sunrise", "Melanie")];

async function run(corpus: readonly MemoryEvalCorpusItem[], options: AnswerContextOptions) {
  const model = scripted();
  const result = await answerQuestion(model, q, corpus.map((c) => c.id), corpus, options);
  return { result, prompt: model.prompts[0]! };
}

describe("speakerAttribution: every shown memory line names its speaker", () => {
  it("(a) a flat pack prefixes each line with its speaker's name", async () => {
    const { result, prompt } = await run(named, on);
    expect(prompt).toContain("Caroline: went to the support group");
    expect(prompt).toContain("Melanie: painted a sunrise");
    expect((result as { speakerAttribution?: unknown }).speakerAttribution).toEqual({ labelled: 2 });
  });

  it("(b) a line that already starts with the name is unchanged and not counted", async () => {
    const corpus = [item("m1", "Caroline: went to the support group", "Caroline"), named[1]!];
    const { result, prompt } = await run(corpus, on);
    expect(prompt).not.toContain("Caroline: Caroline:");
    expect(prompt).toContain("Melanie: painted a sunrise");
    expect((result as { speakerAttribution?: unknown }).speakerAttribution).toEqual({ labelled: 1 });
  });

  it("(c) user and assistant role speakers get no prefix: the prompt equals OFF and the record has no key", async () => {
    const corpus = [item("m1", "went to the support group", "user"), item("m2", "painted a sunrise", "assistant"), item("m3", "no speaker here")];
    const base = await run(corpus, off), result = await run(corpus, on);
    expect(result.prompt).toBe(base.prompt);
    expect(Object.hasOwn(result.result, "speakerAttribution")).toBe(false);
  });

  it("(d) session-grouped context is already labelled: unchanged and no record key", async () => {
    const grouped = { contextK: 10, sessionGroupedContext: true } as AnswerContextOptions;
    const base = await run(named, grouped), result = await run(named, { ...grouped, speakerAttribution: true } as AnswerContextOptions);
    expect(result.prompt).toBe(base.prompt);
    expect(Object.hasOwn(result.result, "speakerAttribution")).toBe(false);
  });

  it("(e) false, inherited and accessor values are byte-identical to OFF and the getter never runs", async () => {
    const base = await run(named, off);
    let reads = 0;
    const accessor = Object.defineProperty({ contextK: 10 }, "speakerAttribution", { enumerable: true, get: () => { reads += 1; return true; } }) as AnswerContextOptions;
    const inherited = Object.create({ speakerAttribution: true }, { contextK: { value: 10, enumerable: true } }) as AnswerContextOptions;
    for (const options of [{ contextK: 10, speakerAttribution: false } as AnswerContextOptions, inherited, accessor]) {
      const variant = await run(named, options);
      expect(variant.prompt).toBe(base.prompt);
      expect(variant.result).toEqual(base.result);
    }
    expect(reads).toBe(0);
  });

  it("(f) the number of model calls is the same on and off", async () => {
    const a = scripted(), b = scripted();
    await answerQuestion(a, q, ["m1", "m2"], named, off);
    await answerQuestion(b, q, ["m1", "m2"], named, on);
    expect(b.prompts).toHaveLength(a.prompts.length);
  });

  it("(g) a speaker with surrounding whitespace is trimmed and not doubled", async () => {
    const { prompt } = await run([item("m1", "went to the support group", "Caroline ")], on);
    expect(prompt).toContain("Caroline: went to the support group");
    expect(prompt).not.toContain("Caroline : ");
    const already = await run([item("m1", "Caroline: went to the support group", "Caroline ")], on);
    expect(already.prompt).not.toContain("Caroline: Caroline:");
    expect(already.prompt).not.toContain("Caroline : ");
    expect((already.result as { speakerAttribution?: unknown }).speakerAttribution).toBeUndefined();
  });

  it("(h) a whitespace-only speaker gets no prefix", async () => {
    const corpus = [item("m1", "went to the support group", "  ")];
    const base = await run(corpus, off), result = await run(corpus, on);
    expect(result.prompt).toBe(base.prompt);
    expect(Object.hasOwn(result.result, "speakerAttribution")).toBe(false);
  });
});
