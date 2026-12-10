import { describe, expect, it } from "vitest";
import { memoryStoreRanker } from "../eval/retrieval.js";
import type { MemoryEvalDataset, MemoryEvalQuestion } from "../eval/types.js";
import type { MemoryStore } from "../stores/memory.js";
import { planMemoryRetrieval } from "./plan.js";

/**
 * LMS-1: a set, count, ordering or time question gets a wider ANSWER window on its plan, and the eval
 * lane's selected head follows it; every other question's plan and head are unchanged. The questions
 * are ones strategy.test.ts already pins to a shape. Keyless and model-free: the ranker runs against a
 * scripted store that records the limit of each search.
 */

const AGGREGATE = "How many different doctors did I visit?";
const TEMPORAL = "When did Melanie paint a sunrise?";
const FOCUSED = "Melanie realised something important";
// Verbatim questions from strategy.test.ts, across the shapes the classifier can pick.
const QUESTIONS = [
  "How many items of clothing do I need to pick up or return from a store?",
  "How many projects have I led or am currently leading?",
  AGGREGATE,
  "How much total money have I spent on bike-related expenses since the start of the year?",
  "What activities does Melanie partake in?",
  "What LGBTQ+ events has Caroline participated in?",
  "What books has Melanie read?",
  TEMPORAL,
  "When did Caroline go to the LGBTQ support group?",
  "How many days passed between my visit to the museum and the exhibit?",
  "How many weeks ago did I meet up with my aunt?",
  FOCUSED,
  "Who is Melanie?",
  ""
];

describe("planMemoryRetrieval answerBudget (LMS-1)", () => {
  it("gives a count question a 30-record answer window", () => {
    const plan = planMemoryRetrieval(AGGREGATE, { answerFromRecalledEvidence: true }, "auto");
    expect(plan.classification.strategy).toBe("aggregate");
    expect(plan.answerBudget).toBe(30);
  });

  it("gives a time question a 30-record answer window", () => {
    const plan = planMemoryRetrieval(TEMPORAL, { answerFromRecalledEvidence: true }, "auto");
    expect(plan.classification.strategy).toBe("temporal");
    expect(plan.answerBudget).toBe(30);
  });

  it("carries the field exactly when the classifier says aggregate or temporal", () => {
    let wide = 0;
    for (const text of QUESTIONS) {
      const plan = planMemoryRetrieval(text, { answerFromRecalledEvidence: true }, "auto");
      if (plan.classification.strategy === "aggregate" || plan.classification.strategy === "temporal") {
        wide += 1;
        expect(plan.answerBudget).toBe(30);
      } else {
        expect(Object.hasOwn(plan, "answerBudget")).toBe(false);
      }
    }
    expect(wide).toBeGreaterThanOrEqual(2);
  });

  it("leaves a focused question's plan exactly as it was", () => {
    const plan = planMemoryRetrieval(FOCUSED, { answerFromRecalledEvidence: true }, "auto");
    expect(plan.strategy).toBe("focused");
    expect(Object.keys(plan)).toEqual(["protocol", "strategy", "selection", "classification", "policy"]);
  });

  it("keys on the question's shape, not on a pinned law", () => {
    expect(planMemoryRetrieval(AGGREGATE, { answerFromRecalledEvidence: true }, "focused").answerBudget).toBe(30);
    expect(Object.hasOwn(planMemoryRetrieval(FOCUSED, { answerFromRecalledEvidence: true }, "aggregate"), "answerBudget")).toBe(false);
  });

  it("takes a configured budget, floored into 1..50", () => {
    const budget = (value: number) => planMemoryRetrieval(AGGREGATE, { answerFromRecalledEvidence: true }, "auto", undefined, value).answerBudget;
    expect(budget(50)).toBe(50);
    expect(budget(51)).toBe(50);
    expect(budget(10)).toBe(10);
    expect(budget(12.9)).toBe(12);
    expect(budget(0)).toBe(1);
    expect(budget(Number.NaN)).toBe(30);
    expect(Object.hasOwn(planMemoryRetrieval(FOCUSED, { answerFromRecalledEvidence: true }, "auto", undefined, 50), "answerBudget")).toBe(false);
  });
});

describe("memoryStoreRanker head follows plan.answerBudget (LMS-1)", () => {
  const corpus = Array.from({ length: 60 }, (_, i) => ({ id: `D1:${i + 1}`, text: `turn ${i + 1}`, sessionId: "D1" }));
  const dataset: MemoryEvalDataset = { benchmarkId: "t", split: "s", source: "u", granularity: "turn", corpus, questions: [] };
  const question = (text: string): MemoryEvalQuestion => ({
    id: "q", text, goldAnswer: "x", questionType: "multi-session", evidenceIds: ["D1:1"]
  });
  const selecting = { scopes: ["workspace" as const], workspaceId: "w", retrieval: { answerFromRecalledEvidence: true, answerTimeSelection: true } };

  // The head search comes first, then the full-ranking tail; each entry is the limit one search asked for.
  async function limitsFor(text: string, query: object = selecting, data: MemoryEvalDataset = dataset) {
    const limits: (number | undefined)[] = [];
    const store = {
      async search(request: { readonly limit?: number }) {
        limits.push(request.limit);
        return [];
      }
    } as unknown as MemoryStore;
    await memoryStoreRanker(store, { label: "s", query: query as never, headLimit: 10 }).rank(question(text), data);
    return limits;
  }

  it("selects a 30-record head for a count question and a time question", async () => {
    expect(await limitsFor(AGGREGATE)).toEqual([30, 60]);
    expect(await limitsFor(TEMPORAL)).toEqual([30, 60]);
  });

  it("keeps headLimit for a focused question", async () => {
    expect(await limitsFor(FOCUSED)).toEqual([10, 60]);
  });

  it("keeps headLimit when the query switches strategies off", async () => {
    const off = { ...selecting, retrieval: { answerFromRecalledEvidence: true, answerTimeSelection: true, strategy: "off" } };
    expect(await limitsFor(AGGREGATE, off)).toEqual([10, 60]);
  });

  it("never asks for more than the corpus", async () => {
    const small = { ...dataset, corpus: corpus.slice(0, 20) };
    expect(await limitsFor(AGGREGATE, selecting, small)).toEqual([20, 20]);
  });

  it("without answer-time selection, still one full-corpus search", async () => {
    expect(await limitsFor(AGGREGATE, { scopes: ["workspace"], workspaceId: "w" })).toEqual([60]);
  });
});
