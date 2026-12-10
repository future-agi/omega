import { describe, expect, it, vi } from "vitest";
import { answerAll, answerQuestion } from "./answering.js";
import { citedRecheck } from "../memory-cited-recheck.js";
import { createModelMemorySelector } from "../memory-selection-model.js";
import { selectMemoryCandidates } from "../memory-selection.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const question: MemoryEvalQuestion = { id: "silent-answer", text: "What colour is the wall?", goldAnswer: "blue", questionType: "single-session-user", evidenceIds: ["fact"] };
const corpus: MemoryEvalCorpusItem[] = [{ id: "fact", text: "The wall is blue.", sessionId: "s" }];
const options = { contextK: 1, citedRecheck: true, typedResolutionBeforeRefusal: true };
// This package's completion port receives text, not provider envelopes. Core's decoder and extraction
// adapters are exercised separately with the same empty/null x stop/length wire matrix. No model calls.
const cases = ["stop", "length"].flatMap(finishReason => ["", null].map(content => ({
  label: `${content === null ? "null" : "empty"}-${finishReason}`, content, finishReason
})));

describe.each(cases)("T0 memory consumers $label", row => {
  it("T0COV-001 answerer refuses no visible answer before scoring or recheck", async () => {
    const complete = vi.fn(async () => row.content ?? "");
    await expect(answerQuestion({ id: "t0", complete }, question, ["fact"], corpus, options))
      .rejects.toMatchObject({ code: "OMEGA_ANSWER_NO_OUTPUT", questionId: question.id, stage: "answering" });
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it("answerAll propagates the typed invalid row rather than emitting a scoreable blank", async () => {
    await expect(answerAll({ id: "t0", complete: async () => row.content ?? "" }, [{ question, rankedIds: ["fact"], corpus }],
      { ...options, concurrency: 1 })).rejects.toMatchObject({ code: "OMEGA_ANSWER_NO_OUTPUT", questionId: question.id });
  });
  it("cited recheck cannot override refusal without visible quoted evidence", async () => {
    expect(await citedRecheck({ id: "t0", complete: async () => row.content ?? "" },
      { question: question.text, memories: corpus[0]!.text })).toEqual({ quotes: [], kept: "no-quote", reply: "" });
  });
  it("model selector preserves retrieval order with explicit full fallback", async () => {
    const generate = vi.fn(async () => ({ content: row.content, usage: { inputTokens: 4789, outputTokens: 5171 } }));
    const selector = createModelMemorySelector({ provider: { id: "t0", generate } });
    const rows = ["m1", "m2", "m3"].map(id => ({ id, candidate: { id, content: `Fact ${id}` }, row: { id } }));
    const evidence: unknown[] = [];
    expect(await selectMemoryCandidates(selector, { query: question.text, limit: 2 }, rows,
      (value, e) => { evidence.push(e); return value; })).toEqual([{ id: "m1" }, { id: "m2" }]);
    expect(evidence).toMatchObject([{ fallback: "full", named: 0 }, { fallback: "full", named: 0 }]);
    expect(generate.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(generate.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe("T0 answerer boundary controls", () => {
  it.each(["   \n\t", '""', "Answer: "])("rejects blank visible content after wrapper stripping: %j", async raw => {
    await expect(answerQuestion({ id: "t0", complete: async () => raw }, question, ["fact"], corpus, options))
      .rejects.toMatchObject({ code: "OMEGA_ANSWER_NO_OUTPUT", questionId: question.id });
  });
  it.each(["blue", "no information available."])("keeps a real answer or explicit refusal: %s", async raw => {
    const result = await answerQuestion({ id: "t0", complete: async () => raw }, question, ["fact"], corpus,
      { contextK: 1, citedRecheck: false, typedResolutionBeforeRefusal: false });
    expect(result.answer).toBe(raw);
    expect(result.contextIds).toEqual(["fact"]);
  });
  it("a visible refusal followed by a silent recheck retains the refusal", async () => {
    const complete = vi.fn().mockResolvedValueOnce("no information available.").mockResolvedValueOnce("");
    const result = await answerQuestion({ id: "t0", complete }, question, ["fact"], corpus,
      { ...options, typedResolutionBeforeRefusal: false });
    expect(result.answer).toBe("no information available.");
    expect(result.citedRecheck).toMatchObject({ converted: false, kept: "no-quote" });
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
