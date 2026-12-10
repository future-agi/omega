/** L3 FIX2 (review #2165 F1/F2): answerQuestion forwards eventTimeLayout only from own data, never running a getter. */
import { describe, expect, it, vi } from "vitest";
import { answerQuestion, buildAnswerPrompt } from "./answering.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "Ana: I visited Lisbon yesterday.", timestamp: "2023-05-25T13:14:00.000Z" },
  { id: "m2", text: "Bo: we booked the trip two weeks ago.", timestamp: "2023-06-02T10:00:00.000Z" }
] as never;
const question = { id: "q", text: "When did Ana visit Lisbon?", goldAnswer: "x", questionType: "x", evidenceIds: [] } as unknown as MemoryEvalQuestion;
const ranked = ["m1", "m2"];
const base = { contextK: 2, eventTimeResolution: "annotate" as const, typedResolutionBeforeRefusal: false };
function capture() {
  const prompts: string[] = [];
  return { prompts, model: { id: "capture", complete: async (input: { readonly prompt: string }) => { prompts.push(input.prompt); return "24 May 2023"; } } };
}

describe("L3 FIX2: eventTimeLayout forwarding through answerQuestion", () => {
  it("F1: an enumerable getter (returning \"field\" or throwing) is never run and keeps the inline prompt", async () => {
    const inline = buildAnswerPrompt(question, ranked, corpus, base).prompt;
    expect(buildAnswerPrompt(question, ranked, corpus, { ...base, eventTimeLayout: "field" }).prompt).not.toBe(inline);
    for (const impl of [() => "field", () => { throw new Error("getter ran"); }]) {
      const get = vi.fn(impl);
      const { prompts, model } = capture();
      const options = Object.defineProperty({ ...base }, "eventTimeLayout", { get, enumerable: true });
      await answerQuestion(model, question, ranked, corpus, options as never);
      expect(prompts[0]).toBe(inline);
      expect(get).not.toHaveBeenCalled();
    }
  });

  it("F2: a non-enumerable own data \"field\" opts in exactly as buildAnswerPrompt does", async () => {
    const { prompts, model } = capture();
    const options = Object.defineProperty({ ...base }, "eventTimeLayout", { value: "field", enumerable: false });
    await answerQuestion(model, question, ranked, corpus, options as never);
    expect(prompts[0]).toBe(buildAnswerPrompt(question, ranked, corpus, options as never).prompt);
    expect(prompts[0]).toBe(buildAnswerPrompt(question, ranked, corpus, { ...base, eventTimeLayout: "field" }).prompt);
  });
});
