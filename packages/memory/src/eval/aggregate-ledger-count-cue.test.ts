import { describe, expect, it } from "vitest";
import { answerQuestion, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";
import { planMemoryRetrieval } from "../strategy/index.js";

/** A model that replays scripted replies in order and records every prompt it was sent. */
function scripted(...replies: string[]): JudgeModel & { readonly prompts: string[] } {
  const prompts: string[] = [];
  return {
    id: "scripted",
    prompts,
    complete: async ({ prompt }) => {
      prompts.push(prompt);
      return replies[Math.min(prompts.length - 1, replies.length - 1)] ?? "";
    }
  };
}

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "Back in May I visited Paris with Sam.", sessionId: "s1", timestamp: "2026-05-20" },
  { id: "m2", text: "As I said, my Paris trip in May was great.", sessionId: "s2", timestamp: "2026-06-02" },
  { id: "m3", text: "I visited Rome in June.", sessionId: "s3", timestamp: "2026-06-25" },
  { id: "m4", text: "The weather was nice all week.", sessionId: "s4", timestamp: "2026-07-01" }
];
const ranked = ["m1", "m2", "m3", "m4"];
const ask = (text: string): MemoryEvalQuestion => ({ id: "q", text, goldAnswer: "2", questionType: "multi-session", evidenceIds: ["m1", "m3"] });
const strategyOf = (text: string) => planMemoryRetrieval(text, {}, "auto").strategy;
const opts = (extra: object = {}) => ({ contextK: 10, aggregateLedger: true, ...extra }) as AnswerContextOptions;

const tuple = (item: string, recordId: string, span: string, date: string) => ({ item, recordId, span, date });
const EXTRACTION = JSON.stringify([tuple("Paris", "m1", "visited Paris", "2026-05"), tuple("Rome", "m3", "visited Rome", "2026-06")]);

const TEMPORAL_COUNT = "How many trips did I take this year?";
const CUES = ["How often did I visit Paris this year?", "What was the number of trips I took this year?", "Count the trips I took this year."];

describe("aggregateLedgerCountCue (opt-in): the ledger also runs on a count cue", () => {
  it("count cue on a temporal-routed question runs the ledger", async () => {
    expect(strategyOf(TEMPORAL_COUNT)).not.toBe("aggregate");
    const base = scripted("Answer: 2");
    const baseline = await answerQuestion(base, ask(TEMPORAL_COUNT), ranked, corpus, opts());
    expect(base.prompts).toHaveLength(1);
    const model = scripted(EXTRACTION, "Answer: 2");
    const result = await answerQuestion(model, ask(TEMPORAL_COUNT), ranked, corpus, opts({ aggregateLedgerCountCue: true }));
    expect(model.prompts).toHaveLength(2);
    expect(result.aggregateLedger).toMatchObject({ inserted: true, trigger: "count-cue" });
    expect(model.prompts[1]).toContain("Counted 2");
    expect(model.prompts[1]!.indexOf("Counted 2")).toBeLessThan(model.prompts[1]!.lastIndexOf(`\n\nQuestion: ${TEMPORAL_COUNT}`));
    expect(model.prompts[1]).toContain(`\n\nQuestion: ${TEMPORAL_COUNT}`);
    expect(result.contextIds).toEqual(baseline.contextIds);
  });

  it("how often / number of / count fire", async () => {
    for (const text of CUES) {
      expect(strategyOf(text)).not.toBe("aggregate");
      const model = scripted(EXTRACTION, "Answer: 2");
      const result = await answerQuestion(model, ask(text), ranked, corpus, opts({ aggregateLedgerCountCue: true }));
      expect(model.prompts, text).toHaveLength(2);
      expect(result.aggregateLedger?.trigger, text).toBe("count-cue");
    }
  });

  it("an enumerable getter is never run", async () => {
    let reads = 0;
    const options = opts();
    Object.defineProperty(options, "aggregateLedgerCountCue", { enumerable: true, get() { reads += 1; return true; } });
    const model = scripted(EXTRACTION, "Answer: 2");
    const result = await answerQuestion(model, ask(TEMPORAL_COUNT), ranked, corpus, options);
    expect(reads).toBe(0);
    expect(model.prompts).toHaveLength(1);
    expect(result.aggregateLedger).toBeUndefined();
  });
});

describe("aggregateLedgerCountCue guards (hold at the base too)", () => {
  it("OFF is byte-identical: no extra call, no ledger record", async () => {
    const model = scripted("Answer: 2");
    const result = await answerQuestion(model, ask(TEMPORAL_COUNT), ranked, corpus, opts());
    expect(model.prompts).toHaveLength(1);
    expect("aggregateLedger" in result).toBe(false);
  });

  it("an aggregate-routed question gives the same result with the key true or absent, with no trigger", async () => {
    const text = "How many different cities did I visit?";
    expect(strategyOf(text)).toBe("aggregate");
    const a = scripted(EXTRACTION, "Answer: 2");
    const b = scripted(EXTRACTION, "Answer: 2");
    const without = await answerQuestion(a, ask(text), ranked, corpus, opts());
    const withKey = await answerQuestion(b, ask(text), ranked, corpus, opts({ aggregateLedgerCountCue: true }));
    expect(b.prompts).toEqual(a.prompts);
    expect(withKey.aggregateLedger).toEqual(without.aggregateLedger);
    expect(withKey.aggregateLedger).toBeDefined();
    expect(withKey.aggregateLedger).not.toHaveProperty("trigger");
  });

  it("the key alone is a no-op", async () => {
    const model = scripted(EXTRACTION, "Answer: 2");
    const result = await answerQuestion(model, ask(TEMPORAL_COUNT), ranked, corpus, { contextK: 10, aggregateLedgerCountCue: true } as AnswerContextOptions);
    expect(model.prompts).toHaveLength(1);
    expect(result.aggregateLedger).toBeUndefined();
  });

  it("an inherited true is off", async () => {
    const options = Object.create({ aggregateLedgerCountCue: true }) as Record<string, unknown>;
    Object.assign(options, { contextK: 10, aggregateLedger: true });
    const model = scripted(EXTRACTION, "Answer: 2");
    await answerQuestion(model, ask(TEMPORAL_COUNT), ranked, corpus, options as unknown as AnswerContextOptions);
    expect(model.prompts).toHaveLength(1);
  });

  it("an elapsed-interval question and a non-count temporal question make no extra call", async () => {
    for (const text of ["How many days did I spend in Paris?", "When did I visit Paris this year?"]) {
      expect(strategyOf(text)).not.toBe("aggregate");
      const model = scripted(EXTRACTION, "Answer: 2");
      await answerQuestion(model, ask(text), ranked, corpus, opts({ aggregateLedgerCountCue: true }));
      expect(model.prompts).toHaveLength(1);
    }
  });
});
