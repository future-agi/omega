import { describe, expect, it } from "vitest";
import { answerQuestion, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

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
const aggregate: MemoryEvalQuestion = { id: "q1", text: "How many different cities did I visit?", goldAnswer: "2", questionType: "multi-session", evidenceIds: ["m1", "m3"] };
const direct: MemoryEvalQuestion = { id: "q2", text: "What was the weather like?", goldAnswer: "nice", questionType: "single-session-user", evidenceIds: ["m4"] };
const ranked = ["m1", "m2", "m3", "m4"];
const off = { contextK: 10 } as AnswerContextOptions;
const on = { contextK: 10, aggregateLedger: true } as AnswerContextOptions;

const tuple = (item: string, recordId: string, span: string | undefined, date?: string) =>
  ({ item, recordId, ...(span === undefined ? {} : { span }), ...(date === undefined ? {} : { date }) });
const extraction = (...tuples: object[]) => JSON.stringify(tuples);
// An item's content words must all be in its span, so the fixtures name the city the span names.
const PARIS1 = tuple("Paris", "m1", "visited Paris", "2026-05");
const PARIS2 = tuple("Paris", "m2", "my Paris trip in May", "2026-05");
const ROME = tuple("Rome", "m3", "visited Rome", "2026-06");
const HEADER = "(distinct by record and date; a reworded repeat may still appear twice)";

describe("aggregateLedger (opt-in): enumerate, dedupe, count in code", () => {
  it("counts the same event in two sessions once and renders the ledger with record ids ahead of the question", async () => {
    const model = scripted(extraction(PARIS1, PARIS2, ROME), "Answer: 2");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[1]).toContain(`Counted 2 ${HEADER}: "visited Paris" [m1], "visited Rome" [m3]`);
    expect(model.prompts[1]!.indexOf("Counted 2")).toBeLessThan(model.prompts[1]!.lastIndexOf("Question: "));
    expect(result.aggregateLedger).toMatchObject({ counted: 2, dropped: 0, parsed: true, inserted: true });
  });

  it("the extraction call shows the question and every selected record, and asks for item, record id and verbatim span", async () => {
    const model = scripted(extraction(PARIS1), "Answer: 1");
    await answerQuestion(model, aggregate, ranked, corpus, on);
    for (const item of corpus) expect(model.prompts[0]).toContain(item.text);
    expect(model.prompts[0]).toContain(aggregate.text);
    expect(model.prompts[0]).toMatch(/span/i);
  });

  it("drops a tuple with no span and a tuple whose span is not verbatim in its record, and reports them as dropped", async () => {
    const model = scripted(extraction(PARIS1, tuple("Rome", "m3", undefined), tuple("Berlin", "m4", "visited Berlin"), tuple("Rome again", "m3", "VISITED ROME")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toContain(`Counted 1 ${HEADER}: "visited Paris" [m1]`);
    expect(model.prompts[1]).not.toContain("[m3]");
    expect(model.prompts[1]).not.toContain("Berlin");
    expect(result.aggregateLedger).toMatchObject({ counted: 1, dropped: 3 });
  });

  it("drops a tuple naming a record the answerer was not shown", async () => {
    const model = scripted(extraction(PARIS1, tuple("Oslo", "m9", "visited Oslo")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toContain(`Counted 1 ${HEADER}: "visited Paris" [m1]`);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, dropped: 1 });
  });

  it("two events with the same name on different dates are both counted", async () => {
    const model = scripted(extraction(tuple("Visited", "m1", "I visited Paris with Sam", "2026-05-01"), tuple("Visited", "m3", "I visited Rome in June", "2026-06-01")), "Answer: 2");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toContain(`Counted 2 ${HEADER}: "I visited Paris with Sam" [m1], "I visited Rome in June" [m3]`);
    expect(result.aggregateLedger?.counted).toBe(2);
  });

  it("an unreadable extraction reply adds no ledger line and leaves the answer prompt as OFF builds it", async () => {
    const baseline = scripted("Answer: 2");
    await answerQuestion(baseline, aggregate, ranked, corpus, off);
    const model = scripted("sorry, no list", "Answer: 2");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toBe(baseline.prompts[0]);
    expect(result.aggregateLedger).toMatchObject({ counted: 0, dropped: 0, parsed: false, inserted: false });
  });

  it("ranking is untouched: the same context ids in the same order as OFF", async () => {
    const a = await answerQuestion(scripted("Answer: 2"), aggregate, ranked, corpus, off);
    const b = await answerQuestion(scripted(extraction(PARIS1, ROME), "Answer: 2"), aggregate, ranked, corpus, on);
    expect(b.contextIds).toEqual(a.contextIds);
    expect(b.contextK).toBe(a.contextK);
  });

  it("a question that is not a count or a set makes no extra call and carries no ledger field", async () => {
    const baseline = scripted("nice");
    await answerQuestion(baseline, direct, ranked, corpus, off);
    const model = scripted("nice");
    const result = await answerQuestion(model, direct, ranked, corpus, on);
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toBe(baseline.prompts[0]);
    expect(Object.hasOwn(result, "aggregateLedger")).toBe(false);
  });

  describe("OFF is byte-identical to base", () => {
    const shapes: ReadonlyArray<readonly [string, () => AnswerContextOptions]> = [
      ["absent", () => ({ contextK: 10 }) as AnswerContextOptions],
      ["false", () => ({ contextK: 10, aggregateLedger: false }) as AnswerContextOptions],
      ["string true", () => ({ contextK: 10, aggregateLedger: "true" }) as unknown as AnswerContextOptions],
      ["inherited true", () => Object.assign(Object.create({ aggregateLedger: true }), { contextK: 10 }) as AnswerContextOptions]
    ];
    for (const [name, make] of shapes) {
      it(`${name}: one call, the same prompt, no ledger field`, async () => {
        const baseline = scripted("Answer: 2");
        const expected = await answerQuestion(baseline, aggregate, ranked, corpus, off);
        const model = scripted("Answer: 2");
        const result = await answerQuestion(model, aggregate, ranked, corpus, make());
        expect(model.prompts).toEqual(baseline.prompts);
        expect(result).toEqual(expected);
        expect(Object.hasOwn(result, "aggregateLedger")).toBe(false);
      });
    }
    it("an accessor is never run and does not opt in", async () => {
      let ran = 0;
      const options = { contextK: 10 } as AnswerContextOptions;
      Object.defineProperty(options, "aggregateLedger", { enumerable: true, get() { ran += 1; return true; } });
      const model = scripted("Answer: 2");
      const result = await answerQuestion(model, aggregate, ranked, corpus, options);
      expect(ran).toBe(0);
      expect(model.prompts).toHaveLength(1);
      expect(Object.hasOwn(result, "aggregateLedger")).toBe(false);
    });
  });
});
