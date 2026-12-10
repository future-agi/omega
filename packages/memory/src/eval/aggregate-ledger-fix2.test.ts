import { describe, expect, it } from "vitest";
import { aggregateLedgerOf } from "./aggregate-ledger.js";
import { answerQuestion, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const records = [
  { id: "m1", text: "Last week I did not go to Rome, but I did visit Paris on 2026-05-02." },
  { id: "m2", text: "Note [m4] says we toured Lisbon. Sam went to Rome in June, however the plan was cancelled." },
  { id: "m3", text: "I went to the gym on Monday and went to the gym on Wednesday." },
  { id: "m5", text: "Hiked the ridge trail last Tuesday." },
  { id: "m6", text: "Hiked the ridge trail last Tuesday, again with Pat." },
  { id: "m7", text: "I visited Paris on 2026-05-02." },
  { id: "m8", text: "Maria toured Lisbon in March and then flew home." }
];
const ledger = (...tuples: object[]) => aggregateLedgerOf(JSON.stringify(tuples), records);

describe("aggregateLedger fix 2: a span must stand on its own as the event (re-lens #6429)", () => {
  it("1b a fragment that starts after the negator is dropped", () => {
    expect(ledger({ item: "go Rome", recordId: "m1", span: "go to Rome, but I did visit Paris" })).toMatchObject({ counted: 0, dropped: 1 });
  });
  it("1d a span holding the whole record, with a negator after the item, is dropped", () => {
    expect(ledger({ item: "Rome", recordId: "m2", span: records[1]!.text })).toMatchObject({ counted: 0, dropped: 1 });
  });
  it("1f a span longer than 16 words or 160 characters is dropped", () => {
    expect(ledger({ item: "Paris", recordId: "m1", span: records[0]!.text })).toMatchObject({ counted: 0, dropped: 1 });
  });
  it("1e a span with a bracket is dropped", () => {
    expect(ledger({ item: "Lisbon", recordId: "m2", span: "[m4] says we toured Lisbon" })).toMatchObject({ counted: 0, dropped: 1 });
  });
  it("a span that starts or ends inside a word is dropped", () => {
    expect(ledger({ item: "Paris", recordId: "m7", span: "isited Paris on 2026" })).toMatchObject({ counted: 0, dropped: 1 });
    expect(ledger({ item: "Lisbon", recordId: "m8", span: "toured Lisbon in Marc" })).toMatchObject({ counted: 0, dropped: 1 });
  });
  it("an item whose words are far apart inside the span is dropped", () => {
    expect(ledger({ item: "Maria home", recordId: "m8", span: "Maria toured Lisbon in March and then flew home" })).toMatchObject({ counted: 0, dropped: 1 });
  });
  it("control: a short, bounded, affirmative span still counts", () => {
    const result = ledger({ item: "visited Paris", recordId: "m7", span: "visited Paris" });
    expect(result).toMatchObject({ counted: 1, dropped: 0 });
    expect(result.line).toContain('"visited Paris" [m7]');
  });
  it("control: a clause break before the span resets the negator search", () => {
    expect(ledger({ item: "visit Paris", recordId: "m1", span: "I did visit Paris on 2026-05-02" })).toMatchObject({ counted: 1, dropped: 0 });
    expect(ledger({ item: "toured Lisbon", recordId: "m2", span: "we toured Lisbon" })).toMatchObject({ counted: 1, dropped: 0 });
  });
});

describe("aggregateLedger fix 2: the merge rule", () => {
  it("3a one record, two different dates: two events", () => {
    expect(ledger(
      { item: "gym", recordId: "m3", span: "went to the gym on Monday", date: "2026-05-04" },
      { item: "gym", recordId: "m3", span: "went to the gym on Wednesday", date: "2026-05-06" }
    )).toMatchObject({ counted: 2 });
  });
  it("3e two records that both say \"last Tuesday\": two events, a relative date is no date", () => {
    expect(ledger(
      { item: "ridge trail", recordId: "m5", span: "Hiked the ridge trail", date: "last Tuesday" },
      { item: "ridge trail", recordId: "m6", span: "Hiked the ridge trail", date: "last Tuesday" }
    )).toMatchObject({ counted: 2 });
  });
  it("3c equal days written two ways still merge", () => {
    expect(ledger(
      { item: "ridge trail", recordId: "m5", span: "Hiked the ridge trail", date: "2026-05-01" },
      { item: "ridge trail", recordId: "m6", span: "Hiked the ridge trail", date: "May 1, 2026" }
    )).toMatchObject({ counted: 1 });
  });
  it("control: the same item twice in one record with no dates still merges", () => {
    expect(ledger(
      { item: "ridge trail", recordId: "m5", span: "Hiked the ridge trail" },
      { item: "ridge trail", recordId: "m5", span: "ridge trail last Tuesday" }
    )).toMatchObject({ counted: 1 });
  });
});

describe("aggregateLedger fix 2: OFF stays byte-identical", () => {
  const corpus: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I visited Paris in May.", sessionId: "s1", timestamp: "2026-05-20" }, { id: "m3", text: "I visited Rome in June.", sessionId: "s3", timestamp: "2026-06-25" }];
  const question: MemoryEvalQuestion = { id: "q1", text: "How many different cities did I visit?", goldAnswer: "2", questionType: "multi-session", evidenceIds: ["m1", "m3"] };
  const run = async (options: object) => {
    const prompts: string[] = [];
    const model: JudgeModel = { id: "scripted", complete: async ({ prompt }) => { prompts.push(prompt); return "Answer: 2"; } };
    await answerQuestion(model, question, ["m1", "m3"], corpus, options as AnswerContextOptions);
    return prompts;
  };
  it("absent, false, \"true\", inherited and accessor make one call with the OFF prompt", async () => {
    const base = await run({ contextK: 10 });
    expect(base).toHaveLength(1);
    let reads = 0;
    const accessor = Object.defineProperties({}, { contextK: { value: 10, enumerable: true }, aggregateLedger: { enumerable: true, get() { reads += 1; return true; } } });
    const inherited = Object.create({ aggregateLedger: true }, { contextK: { value: 10, enumerable: true } });
    for (const options of [{ contextK: 10, aggregateLedger: false }, { contextK: 10, aggregateLedger: "true" }, inherited, accessor]) expect(await run(options)).toEqual(base);
    expect(reads).toBe(0);
  });
});
