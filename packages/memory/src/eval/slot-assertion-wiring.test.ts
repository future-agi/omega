/** Deterministic canned-model fixtures, not live-provider or benchmark evidence. */
import { describe, expect, it, vi } from "vitest";
import { answerAll, answerQuestion, type AnswerContextOptions } from "./answering.js";
import { applySlotExtractionBeforeRefusal } from "./slot-extraction.js";
import type { SlotAssertionSource } from "./slot-assertion-adapter.js";
import { detectRetrievedConflicts } from "./conflict-resolution.js";
import { resolveTypedConflicts } from "./typed-resolution.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const REFUSAL = "no information available.";
const question: MemoryEvalQuestion = {
  id: "q", text: "What is Mira Chen's office location?", goldAnswer: "unused",
  questionType: "knowledge-update", evidenceIds: []
};
type Source = MemoryEvalCorpusItem & SlotAssertionSource;
function source(id: string, date: string, value: string, kind: Source["kind"] = "working"): Source {
  const slot = kind === "preference" ? "favorite drink" : "office location";
  return { id, sessionId: id, subject: "Mira Chen", kind,
    text: `As of ${date}, Mira Chen's ${slot} is ${value}.`, timestamp: "2026-03-01" };
}
const sources = () => [source("old", "2026-01-14", "Rome"), source("new", "2026-01-15", "Paris")];
// The intersection permits behavioral RED against base, which has no option yet.
const options = (value: unknown): AnswerContextOptions =>
  ({ contextK: 10, slotAssertions: value } as AnswerContextOptions & { slotAssertions: unknown });
const seam = (facts = sources(), extra: object = { slotAssertions: true }, rawAnswer = REFUSAL) =>
  applySlotExtractionBeforeRefusal({ questionText: question.text, facts, rawAnswer, ...extra });

async function capture(opts: AnswerContextOptions, batch = false, items: readonly MemoryEvalCorpusItem[] = sources(),
  rankedIds = items.map((item) => item.id), q = question, raw = REFUSAL, mutate?: () => void) {
  const trace: unknown[] = [];
  const prompts: string[] = [];
  const model = { id: "canned", complete: async (input: { readonly prompt: string }) => {
    trace.push(["complete", input]); prompts.push(input.prompt); mutate?.(); return raw;
  } };
  const attempts = batch
    ? await answerAll(model, [{ question: q, rankedIds, corpus: items }], opts)
    : [await answerQuestion(model, q, rankedIds, items, opts)];
  return { attempts, prompts, trace };
}
function expectConversion(result: Awaited<ReturnType<typeof capture>>) {
  const attempt = result.attempts[0]!;
  expect(attempt.answer).toContain("Mira Chen's office location is Paris");
  expect(attempt.answer).toContain("Mira Chen's office location is Rome");
  expect(attempt.answer).toContain("2026-01-15");
  expect(attempt.answer).not.toContain("2026-03-01");
  expect(attempt.typedConversion).toEqual({ law: "slot-assertion/latest-valid", citedIds: ["new", "old"] });
  expect(result.prompts).toHaveLength(1);
  expect(JSON.parse(JSON.stringify(attempt))).toEqual(attempt);
}

describe("slot assertion wiring", () => {
  it.each([false, true])("OFF_ANSWER_AND_PROMPT_UNCHANGED batch=%s", async (batch) => {
    // Also pin legacy conversions, not just refusals, in the disabled arm.
    const legacy = [
      { id: "old", sessionId: "s", text: "my monthly rent is 1800 usd", timestamp: "2026-01-10" },
      { id: "new", sessionId: "s", text: "my monthly rent is 2100 usd", timestamp: "2026-07-22" }
    ];
    for (const [items, q] of [[sources(), question], [legacy, { ...question, text: "What is my monthly rent?" }]] as const) {
      const baseline = await capture({ contextK: 10 }, batch, items, undefined, q);
      const get = vi.fn(() => true);
      const variants = [
        { contextK: 10 }, options(false), Object.assign(Object.create({ slotAssertions: true }), { contextK: 10 }),
        Object.defineProperty({ contextK: 10 }, "slotAssertions", { get, enumerable: true }),
        Object.defineProperty({ contextK: 10 }, "slotAssertions", { get, enumerable: false })
      ];
      for (const opts of variants) {
        expect(await capture(opts, batch, items, undefined, q)).toEqual(baseline);
      }
      expect(get).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])("ON_CONVERTS_SUPPORTED_REFUSAL_WITH_CITATION batch=%s", async (batch) => {
    const before = sources();
    const bytes = JSON.stringify(before);
    const off = await capture(options(false), batch, before);
    expect(off.attempts[0]!.answer).toBe(REFUSAL);
    const on = await capture(options(true), batch, before);
    expectConversion(on);
    expect(on.prompts).toEqual(off.prompts);
    expect(on.trace).toEqual(off.trace);
    expect(JSON.stringify(before)).toBe(bytes);
  });

  it("forwards non-enumerable own DATA true", async () => {
    expectConversion(await capture(Object.defineProperty({ contextK: 10 }, "slotAssertions", { value: true })));
  });

  it.each([undefined, null, 0, 1, "true", {}, []])("malformed option %j stays off", async (value) => {
    expect(await capture(options(value))).toEqual(await capture({ contextK: 10 }));
  });

  it.each([false, true])("GETTER_NEVER_RUNS batch=%s", async (batch) => {
    const get = vi.fn(() => { throw new Error("option getter must not run"); });
    const opts = Object.defineProperty({ contextK: 10 }, "slotAssertions", { get, enumerable: true });
    expect(await capture(opts, batch)).toEqual(await capture({ contextK: 10 }, batch));
    expect(get).not.toHaveBeenCalled();
  });

  it("ON_NEVER_CITES_UNCARRIED_MEMORY", async () => {
    const items = [...sources(), source("hidden", "2026-01-16", "Berlin")];
    for (const [ranked, contextK] of [[[], 10], [["old", "new", "hidden"], 1], [["missing", "old", "new"], 2]] as const) {
      const result = await capture({ ...options(true), contextK }, false, items, [...ranked]);
      expect(result.attempts[0]!.answer).toBe(REFUSAL);
      expect(result.attempts[0]!.typedConversion).toBeUndefined();
    }
    const carried = await capture(options(true), false, items, ["old", "new"]);
    expectConversion(carried);
    expect(carried.prompts[0]).not.toContain("Berlin");
    expect(carried.attempts[0]!.typedConversion?.citedIds.every((id) => carried.attempts[0]!.contextIds.includes(id))).toBe(true);
  });

  it.each(["Paris starting tomorrow", "probably Paris", "undetermined", "New York"])("ON_LEAVES_UNSUPPORTED_REFUSAL %s", async (value) => {
    const items = [source("old", "2026-01-14", "Rome"), source("new", "2026-01-15", value)];
    const result = await capture(options(true), false, items);
    expect(result.attempts[0]!.answer).toBe(REFUSAL);
    expect(result.attempts[0]!.typedConversion).toBeUndefined();
  });

  it("does not fall back around adapter admission or infer metadata from the question/speaker", async () => {
    for (const key of ["subject", "kind"] as const) {
      const items = sources().map((item) => {
        const row = { ...item, speaker: "Mira Chen", timestamp: item.id === "old" ? "2026-01-14" : "2026-01-15" };
        Reflect.deleteProperty(row, key);
        return row;
      });
      const result = await capture(options(true), false, items);
      expect(result.attempts[0]!.answer).toBe(REFUSAL);
      expect(result.attempts[0]!.typedConversion).toBeUndefined();
    }
  });

  it.each(["subject", "kind"])("metadata %s must be own DATA and getters never run", async (key) => {
    const get = vi.fn(() => { throw new Error("metadata getter must not run"); });
    for (const mode of ["accessor", "inherited"]) {
      const items = sources().map((item) => {
        const row = { ...item };
        Reflect.deleteProperty(row, key);
        if (mode === "accessor") Object.defineProperty(row, key, { get, enumerable: true });
        else Object.setPrototypeOf(row, { [key]: key === "subject" ? "Mira Chen" : "working" });
        return row;
      });
      const result = await capture(options(true), false, items);
      expect(result.attempts[0]!.answer).toBe(REFUSAL);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("snapshots prompt-carried sources, metadata and question before completion", async () => {
    const items = sources();
    const q = { ...question };
    const result = await capture(options(true), false, items, undefined, q, REFUSAL, () => {
      Object.assign(items[1]!, { text: "As of 2026-01-16, Mira Chen's office location is Berlin.", kind: "episodic", subject: "Leah Park" });
      items.splice(0, 1);
      q.text = "What is Leah Park's favorite drink?";
    });
    expectConversion(result);
    expect(result.prompts[0]).not.toContain("Berlin");
  });

  it("does not admit newly supported text mutated after prompt construction", async () => {
    const items = sources().map((item) => ({ ...item, text: "No declared slot here." }));
    const result = await capture(options(true), false, items, undefined, question, REFUSAL, () => {
      items.forEach((item, i) => Object.assign(item, sources()[i]));
    });
    expect(result.attempts[0]!.answer).toBe(REFUSAL);
    expect(result.attempts[0]!.typedConversion).toBeUndefined();
  });

  it("uses kind-specific preference law without double-counting repeated prompt IDs", async () => {
    const items = [source("a", "2026-01-13", "coffee", "preference"), source("b", "2026-01-14", "coffee", "preference"), source("c", "2026-01-15", "tea", "preference")];
    const q = { ...question, text: "What is Mira Chen's favorite drink?" };
    const once = await capture(options(true), false, items, ["a", "b", "c"], q);
    const repeated = await capture(options(true), false, items, ["a", "a", "b", "c", "c"], q);
    expect(once.attempts[0]!.typedConversion?.law).toBe("slot-assertion/weight-of-evidence");
    expect(once.attempts[0]!.answer).toContain("2 observations vs 1");
    expect(repeated.attempts[0]!.answer).toBe(once.attempts[0]!.answer);
    expect(repeated.attempts[0]!.typedConversion).toEqual(once.attempts[0]!.typedConversion);
  });

  // Resolve the actual admitted view without the named-slot veto, so each regression proves
  // that its foreign member participates in a resolution rather than an already-refusing case.
  function admittedResolution(items: Source[], text: string) {
    const result = applySlotExtractionBeforeRefusal({ questionText: text, facts: items, rawAnswer: REFUSAL, slotAssertions: true });
    expect(result.view?.assertions).toHaveLength(items.length);
    const facts = result.view!.assertions.map((assertion) => ({ ...assertion, id: assertion.sourceId }));
    const outcome = resolveTypedConflicts(text, facts);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") throw new Error("fixture must resolve before the named-slot veto");
    return { outcome, facts };
  }

  function preference(id: string, date: string, value: string, subject = "James Martin", slot = "favorite drink"): Source {
    return { id, sessionId: id, subject, kind: "preference", text: `As of ${date}, ${subject}'s ${slot} is ${value}.` };
  }

  it("JAMES_MARTIN_REPRODUCTION vetoes the uncited Martin James coffee vote", async () => {
    const q = { ...question, text: "What is James Martin's favorite drink?" };
    const own = [preference("coffee", "2026-01-14", "coffee"), preference("tea", "2026-01-15", "tea")];
    const items = [...own, preference("foreign", "2026-01-13", "coffee", "Martin James")];
    const { outcome, facts } = admittedResolution(items, q.text);
    expect(outcome).toMatchObject({ law: "weight-of-evidence", currentId: "coffee", citedIds: ["coffee", "tea"] });
    expect(outcome.winnerIds).toContain("foreign");
    expect(outcome.citedIds).not.toContain("foreign");
    expect(resolveTypedConflicts(q.text, facts.filter((fact) => fact.id !== "foreign")))
      .toEqual({ kind: "stand", reason: "balanced-evidence" });
    expect((await capture(options(true), false, own, undefined, q)).attempts[0]!.answer).toBe(REFUSAL);
    const result = await capture(options(true), false, items, undefined, q);
    expect(result.attempts[0]!.answer).toBe(REFUSAL);
    expect(result.attempts[0]!.typedConversion).toBeUndefined();
  });

  it("UNCITED_FOREIGN_VOTE vetoes a runner-up slot mismatch without filtering and re-electing", async () => {
    const q = { ...question, text: "What is James Martin's favorite drink?" };
    const own = [
      preference("coffee-old", "2026-01-14", "coffee"), preference("coffee-new", "2026-01-15", "coffee"),
      preference("tea", "2026-01-14", "tea")
    ];
    const items = [...own, preference("foreign-slot", "2026-01-13", "tea", "James Martin", "drink favorite")];
    const { outcome } = admittedResolution(items, q.text);
    expect(outcome).toMatchObject({ currentId: "coffee-new", citedIds: ["coffee-new", "tea"] });
    expect(outcome.otherIds).toContain("foreign-slot");
    expect(outcome.winnerIds).not.toContain("foreign-slot");
    expect(outcome.citedIds).not.toContain("foreign-slot");
    // Removing the mismatch would still elect coffee; the seam must veto, not filter it out.
    expect((await capture(options(true), false, own, undefined, q)).attempts[0]!.typedConversion?.law)
      .toBe("slot-assertion/weight-of-evidence");
    const result = await capture(options(true), false, items, undefined, q);
    expect(result.attempts[0]!.answer).toBe(REFUSAL);
    expect(result.attempts[0]!.typedConversion).toBeUndefined();
  });

  it("THIRD_GROUP_FOREIGN_CLOCK vetoes an uncited observation that changes the component clock", async () => {
    const q = { ...question, text: "What is James Martin's favorite drink?" };
    const own = [
      ...["coffee-a", "coffee-b", "coffee-c"].map((id) => preference(id, "2026-01-13", "coffee")),
      ...["tea-a", "tea-b"].map((id) => preference(id, "2026-01-15", "tea"))
    ];
    const before = admittedResolution(own, q.text).outcome;
    expect(before.winnerIds).toEqual(expect.arrayContaining(["coffee-a", "coffee-b", "coffee-c"]));
    const items = [...own, preference("foreign-clock", "2026-01-16", "milk", "Martin James")];
    const { outcome, facts } = admittedResolution(items, q.text);
    expect(outcome.winnerIds).toEqual(expect.arrayContaining(["tea-a", "tea-b"]));
    expect(outcome.otherIds).toEqual(expect.arrayContaining(["coffee-a", "coffee-b", "coffee-c"]));
    expect([...outcome.winnerIds, ...outcome.otherIds, ...outcome.citedIds]).not.toContain("foreign-clock");
    expect(detectRetrievedConflicts(facts).some(({ aId, bId }) => aId === "foreign-clock" || bId === "foreign-clock")).toBe(true);
    // Only moving the third group's date back restores coffee: it moves the clock, not a top-two vote.
    const earlierClock = resolveTypedConflicts(q.text, facts.map((fact) =>
      fact.id === "foreign-clock" ? { ...fact, timestamp: "2026-01-15" } : fact));
    expect(earlierClock).toMatchObject({ kind: "resolve", currentId: before.currentId });
    const result = await capture(options(true), false, items, undefined, q);
    expect(result.attempts[0]!.answer).toBe(REFUSAL);
    expect(result.attempts[0]!.typedConversion).toBeUndefined();
  });

  it("keeps a disjoint foreign conflict component outside the selected component veto", async () => {
    const own = sources();
    const items = [...own, preference("foreign-old", "2026-01-14", "coffee"), preference("foreign-new", "2026-01-15", "tea")];
    const { facts } = admittedResolution(items, question.text);
    expect(detectRetrievedConflicts(facts).map(({ aId, bId }) => [aId, bId]))
      .toEqual([["old", "new"], ["foreign-old", "foreign-new"]]);
    const baseline = await capture(options(true), false, own);
    const result = await capture(options(true), false, items);
    expectConversion(result);
    expect(result.attempts[0]!.answer).toBe(baseline.attempts[0]!.answer);
    expect(result.attempts[0]!.typedConversion).toEqual(baseline.attempts[0]!.typedConversion);
  });

  it("episodic observations coexist instead of superseding", async () => {
    const items = sources().map((item) => ({ ...item, kind: "episodic" as const }));
    expect((await capture(options(true), false, items)).attempts[0]!.answer).toBe(REFUSAL);
  });

  it("does not fabricate support from question or evaluation labels", async () => {
    for (const text of ["What is Leah Park's office location?", "What is Mira Chen's favorite drink?"]) {
      const q = { ...question, text, goldAnswer: "Paris", evidenceIds: ["old", "new"], meta: { subject: "Mira Chen", kind: "working" } };
      expect((await capture(options(true), false, sources(), undefined, q)).attempts[0]!.answer).toBe(REFUSAL);
    }
  });

  it.each(["What is leah chen's office location?", "What is Leah Chen's office location?", "What is Mira Chen's home location?"])("rejects nonmatching full subject or slot: %s", async (text) => {
    const result = await capture(options(true), false, sources(), undefined, { ...question, text });
    expect(result.attempts[0]!.answer).toBe(REFUSAL);
    expect(result.attempts[0]!.typedConversion).toBeUndefined();
  });

  it("does not treat distinct slots as superseding states", async () => {
    const items = sources();
    items[0] = { ...items[0]!, text: "As of 2026-01-14, Mira Chen's home location is Rome." };
    for (const text of ["What is Mira Chen's home location?", question.text]) {
      const result = await capture(options(true), false, items, undefined, { ...question, text });
      expect(result.attempts[0]!.answer).toBe(REFUSAL);
      expect(result.attempts[0]!.typedConversion).toBeUndefined();
    }
  });

  it("accepts case-insensitive complete named subject and slot", async () => {
    expectConversion(await capture(options(true), false, sources(), undefined,
      { ...question, text: "What is mira chen's office location?" }));
  });

  it.each(["accessor", "inherited"])("snapshots the actual %s question text used by the prompt", async (mode) => {
    let reads = 0;
    const q = { ...question };
    Reflect.deleteProperty(q, "text");
    if (mode === "accessor") Object.defineProperty(q, "text", {
      get: () => ++reads === 1 ? question.text : "What is Leah Chen's office location?"
    });
    else Object.setPrototypeOf(q, { text: question.text });
    const result = await capture(options(true), false, sources(), undefined, q);
    expectConversion(result);
    expect(result.prompts[0]).toContain(`Question: ${question.text}`);
    if (mode === "accessor") expect(reads).toBe(1);
  });

  it("exposes declared subject on public corpus and seam input contracts", async () => {
    const items: MemoryEvalCorpusItem[] = [
      { id: "old", sessionId: "s", subject: "Mira Chen", kind: "working",
        text: "As of 2026-01-14, Mira Chen's office location is Rome." },
      { id: "new", sessionId: "s", subject: "Mira Chen", kind: "working",
        text: "As of 2026-01-15, Mira Chen's office location is Paris." }
    ];
    expectConversion(await capture({ contextK: 10, slotAssertions: true }, false, items));
    const result = applySlotExtractionBeforeRefusal({
      questionText: question.text, rawAnswer: REFUSAL, slotAssertions: true,
      facts: [
        { id: "old", subject: "Mira Chen", kind: "working", text: items[0]!.text },
        { id: "new", subject: "Mira Chen", kind: "working", text: items[1]!.text }
      ]
    });
    expect(result.converted).toBe(true);
  });

  it("keeps substantive answers and respects the existing seam opt-out", async () => {
    for (const raw of ["Paris", "No information available about the date, but the office is Paris."]) {
      expect(await capture(options(true), false, sources(), undefined, question, raw))
        .toEqual(await capture(options(false), false, sources(), undefined, question, raw));
    }
    expect((await capture({ ...options(true), typedResolutionBeforeRefusal: false })).attempts[0]!.answer).toBe(REFUSAL);
  });

  it("direct seam uses the adapter view and source IDs", () => {
    const result = seam();
    expect(result.converted).toBe(true);
    expect(result.outcome).toMatchObject({ kind: "resolve", law: "latest-valid", currentId: "new", supersededId: "old", citedIds: ["new", "old"] });
    expect(result.view?.assertions).toHaveLength(2);
    expect(result.view?.assertions.map((assertion) => assertion.sourceId)).toEqual(["old", "new"]);
    expect(result.view?.assertions.map((assertion) => assertion.id)).toEqual(["old#slot", "new#slot"]);
    expect(result.view?.links).toEqual([]);
  });

  it("direct seam ignores accessor/inherited options and does not read facts on non-refusal", () => {
    const input = { questionText: question.text, facts: sources(), rawAnswer: REFUSAL };
    const baseline = applySlotExtractionBeforeRefusal(input);
    const get = vi.fn(() => { throw new Error("direct option getter"); });
    expect(applySlotExtractionBeforeRefusal(Object.defineProperty({ ...input }, "slotAssertions", { get }))).toEqual(baseline);
    expect(applySlotExtractionBeforeRefusal(Object.assign(Object.create({ slotAssertions: true }), input))).toEqual(baseline);
    const nonRefusal = Object.defineProperty({ ...input, rawAnswer: "Paris", slotAssertions: true }, "facts", { get });
    expect(applySlotExtractionBeforeRefusal(nonRefusal).answer).toBe("Paris");
    expect(get).not.toHaveBeenCalled();
  });
});
