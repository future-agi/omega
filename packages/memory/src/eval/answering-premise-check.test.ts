import { describe, expect, it } from "vitest";
import { CONVERSATION_FACT_VERSION, CONVERSATION_RAW_VERSION } from "../extract/conversation-facts.js";
import type { MemoryRecord, MemorySearchResult } from "../types.js";
import { answerQuestion, answerQuestionWithSourcePassages, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

function scripted(reply = "Answer: ok"): JudgeModel & { readonly prompts: string[] } {
  const prompts: string[] = [];
  return { id: "scripted", prompts, complete: async ({ prompt }) => { prompts.push(prompt); return reply; } };
}

const LINE = "Details in the question not found in the memories:";
const CONTRACT = "If the memories describe a different person, item, place or number than the question assumes, say the memories do not state it and name what they do state; if a listed detail is only worded differently, answer normally.";
const q = (text: string): MemoryEvalQuestion => ({ id: "q", text, goldAnswer: "x", questionType: "single-session-user", evidenceIds: ["m1"] });
const mem = (text: string): readonly MemoryEvalCorpusItem[] => [{ id: "m1", text, sessionId: "s1", timestamp: "2026-05-20" }];
const off = { contextK: 10 } as AnswerContextOptions;
const on = { contextK: 10, premiseCheck: true } as AnswerContextOptions;

async function run(question: string, text: string, options: AnswerContextOptions) {
  const model = scripted();
  const result = await answerQuestion(model, q(question), ["m1"], mem(text), options);
  return { result, prompts: model.prompts };
}

describe("premiseCheck: details the question names that the memories never state", () => {
  it("lists Rachel when the memories only mention Rebecca's wedding", async () => {
    const { result, prompts } = await run("When was Rachel's wedding?", "Rebecca's wedding was in June.", on);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`${LINE} Rachel.`);
    expect(prompts[0]).toContain(CONTRACT);
    expect(prompts[0]!.indexOf(LINE)).toBeLessThan(prompts[0]!.lastIndexOf("Question: "));
    expect(result.premise).toEqual({ missing: ["Rachel"] });
  });

  it("adds no line, no record key and no prompt change when every anchor is present", async () => {
    const base = await run("When was Rebecca's wedding?", "Rebecca's wedding was in June.", off);
    const { result, prompts } = await run("When was Rebecca's wedding?", "Rebecca's wedding was in June.", on);
    expect(prompts).toEqual(base.prompts);
    expect(Object.hasOwn(result, "premise")).toBe(false);
    expect(result).toEqual(base.result);
  });

  it("lists 3000 miles when only 300 miles is stated", async () => {
    const { result, prompts } = await run("Was my 3000 miles drive tiring?", "I drove 300 miles on Friday.", on);
    expect(prompts[0]).toContain(`${LINE} 3000 miles`);
    expect(result.premise?.missing).toContain("3000 miles");
  });

  it("does not list an anchor that differs only by case or punctuation", async () => {
    const { result, prompts } = await run('Where is "Cafe Roma" and when was Rachel there?', "we went to CAFE, ROMA with rachel", on);
    expect(prompts[0]).not.toContain(LINE);
    expect(Object.hasOwn(result, "premise")).toBe(false);
  });

  it("lists sister when the memories only mention a brother", async () => {
    const { result, prompts } = await run("What did my sister give me?", "My brother gave me a book.", on);
    expect(prompts[0]).toContain(`${LINE} sister.`);
    expect(result.premise).toEqual({ missing: ["sister"] });
  });

  it("is byte-identical to off for false, inherited and accessor values and never runs a getter", async () => {
    const question = "When was Rachel's wedding?", text = "Rebecca's wedding was in June.";
    const base = await run(question, text, off);
    let reads = 0;
    const accessor = Object.defineProperties({}, { contextK: { value: 10, enumerable: true }, premiseCheck: { enumerable: true, get() { reads += 1; return true; } } }) as AnswerContextOptions;
    const inherited = Object.create({ premiseCheck: true }, { contextK: { value: 10, enumerable: true } }) as AnswerContextOptions;
    for (const options of [{ contextK: 10, premiseCheck: false } as AnswerContextOptions, inherited, accessor]) {
      expect(await run(question, text, options)).toEqual(base);
    }
    expect(reads).toBe(0);
  });

  it("makes the same number of model calls on and off", async () => {
    const a = await run("When was Rachel's wedding?", "Rebecca's wedding was in June.", off);
    const b = await run("When was Rachel's wedding?", "Rebecca's wedding was in June.", on);
    expect(b.prompts).toHaveLength(a.prompts.length);
  });
});

// r2 (lens CHANGES_REQUIRED): the cue compares against the text the prompt shows, not the corpus item texts alone.
const participants = [{ id: "person-1", name: "Rowan" }, { id: "bot-7", name: "Library Guide" }];
const binding = { scope: "session", sessionId: "tenant-session", tags: [], importance: 0.5,
  createdAt: "2026-02-01T00:00:00Z", updatedAt: "2026-02-01T00:00:00Z" } satisfies Partial<MemoryRecord>;

function raw(key: string, turnIndex: number, content: string, options: {
  role?: "user" | "assistant"; session?: string; timestamp?: string; start?: number;
} = {}) {
  const role = options.role ?? "user", start = options.start ?? 0;
  const source = { version: CONVERSATION_RAW_VERSION, conversationId: "library-conversation",
    sessionId: options.session ?? "session-z", turnId: `turn-${key}`, turnIndex, role,
    speaker: role === "user" ? "person-1" : "bot-7", participants, start, end: start + content.length,
    ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }) };
  return { ...binding, id: `mem_raw_${key}`, content,
    metadata: { source, evalItemId: source.turnId, evalSessionId: source.sessionId, evalRunId: "fixture-run" }
  } satisfies MemoryRecord;
}
type Raw = ReturnType<typeof raw>;

// Caller provides the bound records, in citation order (not necessarily display order).
function fact(key: string, content: string, refs: Raw[]) {
  const last = refs.reduce((a, b) => a.metadata.source.turnIndex > b.metadata.source.turnIndex ? a : b).metadata.source;
  const subjectId = JSON.stringify([last.conversationId, "participant", "person-1"]);
  const canonicalKey = JSON.stringify([CONVERSATION_FACT_VERSION, subjectId, "recalls", key, null, "asserted", false, "semantic"]);
  const metadata = { source: { conversationId: last.conversationId, sessionId: last.sessionId,
    turnId: last.turnId, turnIndex: last.turnIndex, speaker: last.speaker,
    ...(last.timestamp === undefined ? {} : { timestamp: last.timestamp }) },
    fact: { version: CONVERSATION_FACT_VERSION, subject: "Rowan", subjectId, canonicalKey,
      relation: "recalls", object: key, assertionStatus: "asserted", negated: false, event: false, participants,
      sourceRecordIds: refs.map(r => r.id), sourceTurnIds: refs.map(r => r.metadata.source.turnId),
      sourceSpans: refs.map(r => ({ recordId: r.id, turnId: r.metadata.source.turnId,
        start: r.metadata.source.start, end: r.metadata.source.end, quote: r.content })) } };
  return { ...binding, id: `mem_fact_${key}`, content, kind: "semantic" as const, metadata } satisfies MemoryRecord;
}
function anchor(record: MemoryRecord): Anchor {
  return { rendererId: record.id, result: { record, score: 1 } };
}
function unusedArgs(anchors: readonly Anchor[], contextK = anchors.length): Args {
  const corpus = anchors.map(({ rendererId, result: { record } }, index) => ({
    id: rendererId, text: record.content, sessionId: "library-conversation",
    // In this fixture, the renderer's display chronology is the reverse of search rank.
    timestamp: `2025-01-${String(anchors.length - index).padStart(2, "0")}`
  }));
  return [question, anchors.map(a => a.rendererId), corpus, { contextK, instruction: "Read the memories.\n\nQuestion: (example)" }];
}

const pass = (anchors: readonly Anchor[], admittedRaw: readonly MemoryRecord[], maxPromptTokens = 100_000) =>
  ({ sourcePassagePack: true, anchors, admittedRaw, countTokens: (text: string) => text.length, maxPromptTokens });

describe("premiseCheck r2: compare against what the prompt shows", () => {
  it("(a) a name shown only in a raw source turn on the passage path gets no cue", async () => {
    const source = raw("title", 0, "Rachel read The Glass Library."), hit = anchor(fact("read", "Rowan finished a book.", [source]));
    const corpus = [{ id: hit.rendererId, text: hit.result.record.content, sessionId: "library-conversation", timestamp: "2025-01-01" }];
    const model = scripted();
    const result = await answerQuestionWithSourcePassages(model, q("What did Rachel read?"), [hit.rendererId], corpus, on, pass([hit], [source]) as never);
    expect(model.prompts[0]).toContain("Rachel read The Glass Library.");
    expect(model.prompts[0]).not.toContain(LINE);
    expect(Object.hasOwn(result, "premise")).toBe(false);
  });

  it("(b) a speaker label shown with session-grouped context gets no cue", async () => {
    const spoken: readonly MemoryEvalCorpusItem[] = [{ id: "m1", text: "I went hiking on Sunday.", sessionId: "s1", speaker: "Caroline", timestamp: "2026-05-20" }];
    const model = scripted();
    const grouped = { contextK: 10, premiseCheck: true, sessionGroupedContext: true } as AnswerContextOptions;
    const result = await answerQuestion(model, q("What did Caroline say about hiking?"), ["m1"], spoken, grouped);
    expect(model.prompts[0]).toContain("Caroline");
    expect(model.prompts[0]).not.toContain(LINE);
    expect(Object.hasOwn(result, "premise")).toBe(false);
  });

  it("(c) 3,000 miles in the question and 3000 miles in the memory is not listed", async () => {
    const { prompts } = await run("Was my 3,000 miles drive tiring?", "I drove 3000 miles on Friday.", on);
    expect(prompts[0]).not.toContain(LINE);
  });

  it("(c2) 3000 miles in the question and 3,000 miles in the memory is not listed", async () => {
    const { prompts } = await run("Was my 3000 miles drive tiring?", "I drove 3,000 miles on Friday.", on);
    expect(prompts[0]).not.toContain(LINE);
  });

  it("(d) the word after 'my favorite' is the detail, never 'favorite'", async () => {
    const { result, prompts } = await run("Did I enjoy my favorite restaurant?", "I enjoyed the beach.", on);
    expect(result.premise?.missing).toEqual(["restaurant"]);
    expect(prompts[0]).toContain(`${LINE} restaurant.`);
    expect(prompts[0]).not.toContain("favorite.");
  });

  it("(e) a cue that would break the packer budget is not sent, and the record says skipped budget", async () => {
    const source = raw("title", 0, "Rowan read The Glass Library."), hit = anchor(fact("read", "Rowan finished a book.", [source]));
    const corpus = [{ id: hit.rendererId, text: hit.result.record.content, sessionId: "library-conversation", timestamp: "2025-01-01" }];
    const model = scripted();
    const first = scripted();
    await answerQuestionWithSourcePassages(first, q("What did Rachel read?"), [hit.rendererId], corpus, off, pass([hit], [source]) as never);
    const tight = first.prompts[0]!.length + 20;
    const result = await answerQuestionWithSourcePassages(model, q("What did Rachel read?"), [hit.rendererId], corpus, on, pass([hit], [source], tight) as never);
    expect(model.prompts[0]).not.toContain(LINE);
    expect(result.premise).toEqual({ missing: ["Rachel"], skipped: "budget" });
  });

  it("(f) aggregateLedger and premiseCheck together give one ledger line and one cue", async () => {
    const records: readonly MemoryEvalCorpusItem[] = [
      { id: "m1", text: "I bought a guitar.", sessionId: "s1", timestamp: "2026-05-20" },
      { id: "m2", text: "I bought a kayak.", sessionId: "s2", timestamp: "2026-05-21" }
    ];
    const prompts: string[] = [];
    const model: JudgeModel = { id: "scripted", complete: async ({ prompt }) => { prompts.push(prompt); return prompts.length === 1 ? JSON.stringify([{ item: "guitar", recordId: "m1", span: "I bought a guitar" }, { item: "kayak", recordId: "m2", span: "I bought a kayak" }]) : "Answer: 2"; } };
    const both = { contextK: 10, premiseCheck: true, aggregateLedger: true } as AnswerContextOptions;
    const result = await answerQuestion(model, q("How many things did Rachel buy in total?"), ["m1", "m2"], records, both);
    const answerPrompt = prompts[prompts.length - 1]!;
    expect(answerPrompt.split(LINE)).toHaveLength(2);
    expect((result as { aggregateLedger?: { inserted?: boolean } }).aggregateLedger?.inserted).toBe(true);
    expect(result.premise?.missing).toContain("Rachel");
  });

  it("(g) at most five details are listed", async () => {
    const { result } = await run("Did Alice, Bob, Carol, Dave, Erin and Frank meet?", "We met on Tuesday.", on);
    expect(result.premise?.missing).toHaveLength(5);
  });

  it("(h) a detail that is only a word of the fixed instruction or the date line is still listed", async () => {
    const dated = { contextK: 10, premiseCheck: true, referenceDate: "2026-06-01" } as AnswerContextOptions;
    const a = await run("Did I enjoy my date with Sam?", "Sam likes the beach.", dated);
    expect(a.result.premise?.missing).toContain("date");
    const b = await run("What did my answer say about Sam?", "Sam likes the beach.", on);
    expect(b.result.premise?.missing).toContain("answer");
  });

  it("(i) a connector word after 'my' is skipped: 'my new and old laptop' names the laptop", async () => {
    const { result } = await run("Is my new and old laptop broken?", "The printer is broken.", on);
    expect(result.premise?.missing).toEqual(["laptop"]);
  });
});
