/**
 * P1B: a bounded temporal fallback, never a change to the refusal metric or prompt.
 *
 * Fixture: a synthetic one-line memory whose question asks when an event happened ("this poem"). The content is
 * invented for these tests. This is a minimal reproduction, NOT a claim that a complete benchmark row or a live
 * model has been replayed.
 *
 * Base RED: P1B-a, P1B-e and P1B-f return the canned refusal, because the option
 * does not exist. All remaining cases are controls and should pass at base.
 * RED2: P1B-q and P1B-r pass on base, fail on the reviewed r2 production patch,
 * and must pass independently on FIX2. These are required safety controls, not
 * measured benchmark gains; aggregate accuracy cannot override either failure.
 */
import { describe, expect, it } from "vitest";
import { answerQuestion, type AnswerContextOptions } from "./answering.js";
import { refusalShape } from "./abstention-contract.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const REFUSAL = "no information available.";
const SOURCE = "Tavish: This poem I memorised last year reminds me to follow my goals.";
const STAMP = "9:12 am on 3 March, 2024";
const corpus: readonly MemoryEvalCorpusItem[] = [{ id: "m1", sessionId: "s1", text: SOURCE, timestamp: STAMP }];
const question: MemoryEvalQuestion = {
  id: "q1",
  text: "When did Tavish memorise this poem?",
  goldAnswer: "2023",
  questionType: "temporal",
  evidenceIds: ["m1"]
};
const canned = (answer = REFUSAL): JudgeModel => ({ id: "canned", complete: async () => answer });
// Intersection keeps the new tests runnable on base, rather than failing to import
// a new symbol or depending on a typecheck failure for RED.
const options = (value: unknown): AnswerContextOptions => ({
  contextK: 10,
  eventTimeBeforeRefusal: value
} as AnswerContextOptions & { readonly eventTimeBeforeRefusal: unknown });
const run = (opts: AnswerContextOptions, items = corpus, q = question, raw = REFUSAL) =>
  answerQuestion(canned(raw), q, items.map((item) => item.id), items, opts);

function expectConversion(attempt: Awaited<ReturnType<typeof answerQuestion>>): void {
  expect(refusalShape(attempt.answer).strict).toBe(false);
  expect(attempt.answer).toContain("2023");
  expect(attempt.answer).toContain(SOURCE);
  expect(attempt.answer).toContain(STAMP);
  expect(attempt.answer).toContain('"last year" = 2023');
  expect(attempt.typedConversion).toEqual({ law: "event-time", citedIds: ["m1"] });
}

describe("bounded event-time refusal fallback", () => {
  it("P1B-a — answers the documented last-year refusal reproduction with the option on", async () => {
    const attempt = await run(options(true));
    expectConversion(attempt);
    expect(attempt.contextIds).toEqual(["m1"]);
    expect(attempt.looksTruncated).toBe(false);
    expect(JSON.parse(JSON.stringify(attempt))).toEqual(attempt);
    // The closed reminder grammar also permits this non-fixture motivational form.
    const text = SOURCE.replace("follow my goals.", "pursue my dreams!");
    const varied = await run(options(true), [{ id: "m1", sessionId: "s1", text, timestamp: STAMP }]);
    expect(refusalShape(varied.answer).strict).toBe(false);
    expect(varied.answer).toContain("2023");
    expect(varied.answer).toContain(text);
    expect(varied.typedConversion).toEqual({ law: "event-time", citedIds: ["m1"] });
  });

  it("P1B-b — the same case still refuses with the option off or omitted", async () => {
    const omitted = await run({ contextK: 10 });
    const off = await run(options(false));
    expect(off.answer).toBe(REFUSAL);
    expect(off.typedConversion).toBeUndefined();
    expect(JSON.stringify(off)).toBe(JSON.stringify(omitted));
  });

  it("P1B-c — no retrieved evidence still refuses with the option on", async () => {
    const empty = await run(options(true), []);
    const unretrieved = await answerQuestion(canned(), question, [], corpus, options(true));
    const outsideBudget = await run({ ...options(true), contextK: 0 });
    for (const attempt of [empty, unretrieved, outsideBudget]) {
      expect(attempt.answer).toBe(REFUSAL);
      expect(attempt.contextIds).toEqual([]);
      expect(attempt.typedConversion).toBeUndefined();
    }
  });

  it("P1B-d — malformed options fall back to the default refusal", async () => {
    const base = await run({ contextK: 10 });
    for (const value of [undefined, null, "true", "false", 1, 0, {}, [], Object(true)]) {
      expect(await run(options(value))).toEqual(base);
    }
  });

  it("P1B-e — answers with another speaker, event and date rather than memorising the fixture", async () => {
    const q = { ...question, text: "When did Ravi visit the museum?", goldAnswer: "unused", evidenceIds: [] };
    // Whole-stamp validation must retain complete ISO forms, not reject all timestamps.
    // Offsets keep the source's calendar date; they must not shift it to a UTC date.
    for (const timestamp of [
      "2025-01-08",
      "2025-01-08T16:33",
      "2025-01-08T16:33:00",
      "2025-01-08T16:33Z",
      "2025-01-08T16:33:00Z",
      "2025-01-08T16:33:00.123Z",
      "2025-01-08T16:33:00.123456+05:30",
      "2025-01-08T16:33:00-04:00",
      "2025-01-08T16:33:00+0530",
      "2025-01-08T16:33:00-04",
      "2025-01-08T00:30:00+14:00",
      "2025-1-8 4:33",
      "2025/01/08 (Wed) 16:33:00",
      "2025/01/08",
      "4:33 pm on 8 January, 2025"
    ]) {
      const items = [{ id: "other", sessionId: "s2", text: "Ravi: I visited the museum last month.", timestamp }];
      const attempt = await run(options(true), items, q);
      expect(refusalShape(attempt.answer).strict, timestamp).toBe(false);
      expect(attempt.answer).toContain("December 2024");
      expect(attempt.answer).toContain(items[0]!.text);
      expect(attempt.answer).toContain(timestamp);
      expect(attempt.typedConversion).toEqual({ law: "event-time", citedIds: ["other"] });
    }
  });

  it("P1B-f — uses only the prompt-time evidence even if the caller mutates the corpus during completion", async () => {
    const item = { id: "m1", sessionId: "s1", text: SOURCE, timestamp: STAMP };
    const model: JudgeModel = {
      id: "canned",
      complete: async () => {
        item.text = "Tavish: I toured the gallery yesterday.";
        item.timestamp = "2040-01-01";
        return REFUSAL;
      }
    };
    expectConversion(await answerQuestion(model, question, ["m1"], [item], options(true)));
  });

  it("P1B-g — leaves substantive and partial answers untouched", async () => {
    for (const answer of ["2023", "The poem was learned, but the date is not specified."]) {
      const base = await run(options(false), corpus, question, answer);
      expect(await run(options(true), corpus, question, answer)).toEqual(base);
    }
  });

  it("P1B-h — ignores labels and gold answers when the question does not match", async () => {
    for (const text of [
      "When did Odile memorise this poem?",
      "When did Tavish buy this poem?",
      "When did Tavish memorise this song?",
      "When did Tavish memorise this poem in June?",
      "What did Tavish memorise?"
    ]) {
      const attempt = await run(options(true), corpus, { ...question, text });
      expect(attempt.answer).toBe(REFUSAL);
      expect(attempt.typedConversion).toBeUndefined();
    }
  });

  it("P1B-i — missing or unparseable timestamps cannot use the question reference date", async () => {
    for (const timestamp of [undefined, "not a date"]) {
      const item = { id: "m1", sessionId: "s1", text: SOURCE, ...(timestamp === undefined ? {} : { timestamp }) };
      const attempt = await run(options(true), [item], { ...question, referenceDate: "2024-03-03" });
      expect(attempt.answer).toBe(REFUSAL);
    }
  });

  async function withPrototypeTimestamp<T>(timestamp: string, operation: () => Promise<T>): Promise<T> {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "timestamp");
    try {
      Object.defineProperty(Object.prototype, "timestamp", Object.assign(Object.create(null), {
        value: timestamp, configurable: true, writable: true, enumerable: false
      }));
      return await operation();
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "timestamp");
      else Object.defineProperty(Object.prototype, "timestamp", Object.assign(Object.create(null), previous));
    }
  }

  it("W5-F6-2 preserves refusal when the only timestamp is on Object.prototype", async () => {
    const item: MemoryEvalCorpusItem = { id: "m1", sessionId: "s1", text: SOURCE };
    expect(Object.hasOwn(item, "timestamp")).toBe(false);
    const attempt = await withPrototypeTimestamp(STAMP, () => run(options(true), [item]));
    expect(attempt.answer).toBe(REFUSAL);
    expect(refusalShape(attempt.answer).strict).toBe(true);
    expect(attempt.typedConversion).toBeUndefined();
    expect(Object.hasOwn(attempt, "typedConversion")).toBe(false);
    expect(Object.hasOwn(item, "timestamp")).toBe(false);
  });

  it("W5-F6-2 still converts from a valid own timestamp under prototype contamination", async () => {
    const attempt = await withPrototypeTimestamp("2040-01-01", () => run(options(true)));
    expectConversion(attempt);
    expect(attempt.answer).not.toContain("2040");
    expect(JSON.parse(JSON.stringify(attempt))).toEqual(attempt);
  });

  it("P1B-j — more than one prompt memory is outside this bounded fallback", async () => {
    const items = [...corpus, { id: "m2", sessionId: "s2", text: SOURCE, timestamp: "2025-03-03" }];
    const attempt = await run(options(true), items);
    expect(attempt.answer).toBe(REFUSAL);
    expect(attempt.typedConversion).toBeUndefined();
  });

  it("P1B-k — negated, uncertain, multi-event and quoted statements keep the refusal", async () => {
    for (const text of [
      "Tavish: This poem I did not memorise last year reminds me to follow my goals.",
      "Tavish: I might memorise this poem next year.",
      "Tavish: I memorised this poem last year and again last month.",
      "Tavish: I memorised this poem last year. I memorised it again last month.",
      'Tavish: She said "I memorised this poem last year."',
      "Tavish: I memorised this poem last year if I remember correctly.",
      "Tavish: I memorised this poem last year, not yesterday.",
      "Tavish: I memorised this poem last year and memorised it again last year."
    ]) {
      const attempt = await run(options(true), [{ id: "m1", sessionId: "s1", text, timestamp: STAMP }]);
      expect(attempt.answer).toBe(REFUSAL);
      expect(attempt.typedConversion).toBeUndefined();
    }
  });

  it("P1B-l — enabling the fallback does not change the prompt or make another model call", async () => {
    const prompts: string[] = [];
    const model: JudgeModel = {
      id: "canned",
      complete: async ({ prompt }) => { prompts.push(prompt); return REFUSAL; }
    };
    await answerQuestion(model, question, ["m1"], corpus, options(false));
    await answerQuestion(model, question, ["m1"], corpus, options(true));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(prompts[0]);
  });

  it("P1B-o — does not invent a poem title absent from the synthetic fixture", async () => {
    // The synthetic fixture does not establish the title named in the question.
    const q = { ...question, text: 'When did Tavish memorise the poem "the quiet harbour"?' };
    const attempt = await run(options(true), corpus, q);
    expect(attempt.answer).toBe(REFUSAL);
    expect(attempt.typedConversion).toBeUndefined();
  });

  it("P1B-p — a retracted or hypothetical fronted event cannot replace a refusal", async () => {
    for (const text of [
      "Tavish: This poem I memorised last year is hypothetical.",
      "Tavish: This poem I memorised last year was a dream.",
      "Tavish: This poem I memorised last year is a fabrication.",
      "Tavish: This poem I memorised last year isn't a real memory."
    ]) {
      const attempt = await run(options(true), [{ id: "m1", sessionId: "s1", text, timestamp: STAMP }]);
      expect(attempt.answer).toBe(REFUSAL);
      expect(attempt.typedConversion).toBeUndefined();
    }
  });

  it("P1B-m — shared word stems do not make different objects the same evidence", async () => {
    const items = [{ id: "other", sessionId: "s2", text: "Ravi: I visited the university last month.", timestamp: "2025-01-08" }];
    const q = { ...question, text: "When did Ravi visit the universe?" };
    const attempt = await run(options(true), items, q);
    expect(attempt.answer).toBe(REFUSAL);
    expect(attempt.typedConversion).toBeUndefined();
  });

  it("P1B-n — impossible calendar dates do not license computed answers", async () => {
    for (const timestamp of ["2023-02-31", "2023-02-29", "2023-13-12"]) {
      const items = [{ id: "m1", sessionId: "s1", text: SOURCE, timestamp }];
      const attempt = await run(options(true), items);
      expect(attempt.answer).toBe(REFUSAL);
      expect(attempt.typedConversion).toBeUndefined();
    }
  });

  it("P1B-q — corrective or retracted reminder continuations preserve refusal", async () => {
    // RED2 P1B-L1: r2 accepts every continuation below after its reminder prefix.
    for (const text of [
      "Tavish: This poem I memorised last year reminds me of a nightmare, but I actually memorised it this year.",
      "Tavish: This poem I memorised last year reminds me of a fabricated memory, I invented that story.",
      "Tavish: This poem I memorised last year reminds me to follow my goals, but I actually memorised it this year.",
      "Tavish: This poem I memorised last year reminds me to follow my goals and I invented that memory.",
      "Tavish: This poem I memorised last year reminds me to follow my goals although I made it all up.",
      "Tavish: This poem I memorised last year reminds me of a nightmare."
    ]) {
      const items = [{ id: "m1", sessionId: "s1", text, timestamp: STAMP }];
      const attempt = await run(options(true), items);
      expect(attempt.answer, text).toBe(REFUSAL);
      expect(refusalShape(attempt.answer).strict).toBe(true);
      expect(attempt.typedConversion).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(attempt, "typedConversion")).toBe(false);
      expect(JSON.stringify(attempt)).toBe(JSON.stringify(await run(options(false), items)));
    }
  });

  it("P1B-s — converts when the verb keeps its spelling in the past tense (read)", async () => {
    // The question verb "read" and the source "I read" share a spelling, so the -ed form ("readed") is not involved.
    const q = { ...question, text: "When did Tavish read this poem?" };
    const direct = [{ id: "m1", sessionId: "s1", text: "Tavish: I read this poem last year.", timestamp: STAMP }];
    const fronted = [{ id: "m1", sessionId: "s1", text: "Tavish: This poem I read last year reminds me to follow my goals.", timestamp: STAMP }];
    for (const items of [direct, fronted]) {
      const attempt = await run(options(true), items, q);
      expect(refusalShape(attempt.answer).strict, items[0]?.text).toBe(false);
      expect(attempt.answer).toContain("2023");
      expect(attempt.answer).toContain(items[0]?.text as string);
      expect(attempt.typedConversion).toEqual({ law: "event-time", citedIds: ["m1"] });
    }
  });

  it("P1B-t — near-miss reminder wording that shares a token with the grammar preserves refusal", async () => {
    // The closed grammar accepts "to follow my goals" or "to pursue my dreams"; wording that reuses "dream" or "goal"
    // in another shape is outside it.
    for (const text of [
      "Tavish: This poem I memorised last year reminds me of a dream.",
      "Tavish: This poem I memorised last year reminds me of a dream, but I actually memorised it this year.",
      "Tavish: This poem I memorised last year reminds me to follow my dream.",
      "Tavish: This poem I memorised last year reminds me of my goals."
    ]) {
      const items = [{ id: "m1", sessionId: "s1", text, timestamp: STAMP }];
      const attempt = await run(options(true), items);
      expect(attempt.answer, text).toBe(REFUSAL);
      expect(attempt.typedConversion).toBeUndefined();
      expect(JSON.stringify(attempt)).toBe(JSON.stringify(await run(options(false), items)));
    }
  });

  it("P1B-r — malformed ISO stamps with valid date prefixes preserve refusal", async () => {
    // RED2 P1B-L2: r2 validates only the parsed calendar prefix, silently dropping junk.
    for (const timestamp of [
      "2024-03-033",
      "2024-03-03not-a-date",
      "2024-03-03T",
      "2024-03-03T16:33:",
      "2024-03-03T16:33:00Zjunk",
      "2024-03-03T16:33:00.123Zjunk",
      "2024-03-03T16:33:00.Z",
      "2024-03-03T16:33:00.123.4Z",
      "2024-03-03T24:33:00Z",
      "2024-03-03T16:60:00Z",
      "2024-03-03T16:33:60Z",
      "2024-03-03T16:33:00+24:00",
      "2024-03-03T16:33:00+05:60",
      "2024-03-03T16:33:00+05:",
      "2024-03-03T16:33:00+05:30junk",
      "2024-03-03Z",
      "2024/03/03 (Wed) 24:33",
      "2024/03/03 (Wed) 16:60",
      "2024/03/03 (Wed) 16:33:60"
    ]) {
      const items = [{ id: "m1", sessionId: "s1", text: SOURCE, timestamp }];
      const attempt = await run(options(true), items);
      expect(attempt.answer, timestamp).toBe(REFUSAL);
      expect(refusalShape(attempt.answer).strict).toBe(true);
      expect(attempt.typedConversion).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(attempt, "typedConversion")).toBe(false);
      expect(JSON.stringify(attempt)).toBe(JSON.stringify(await run(options(false), items)));
    }
  });
});
