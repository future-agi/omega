import { describe, expect, it, vi } from "vitest";
import { DIRECT_ANSWERER_PROMPT_EVIDENCE, DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE, DIRECT_ANSWERER_PROMPT_GROUNDED } from "./answer-format.js";
import { answerQuestion, buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import { hasAnswerSupport, normalizeAnswerSupportToken } from "./answer-support-gate.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const legacy: AnswerContextOptions = { contextK: 2, planAnswerBudget: false, answerFromRecalledEvidence: true };
const strict: AnswerContextOptions = { ...legacy, strictAnswerSupport: true };
const people = ["Caroline researched adoption agencies.", "Melanie went camping."];
const swapped = "What did Melanie research?";
const doctors = "How many different doctors did I visit?";

// Exercise both the preflight and the options-forwarding path that sends the actual answer prompt.
async function assemble(text: string, memories: readonly string[], options = strict) {
  const question: MemoryEvalQuestion = { id: "q", text, questionType: "fixture", goldAnswer: "unused", evidenceIds: [] };
  const corpus: MemoryEvalCorpusItem[] = memories.map((memory, i) => ({
    id: `m${i}`, sessionId: "session", timestamp: `2023-06-0${i + 1}`, text: memory
  }));
  const ids = corpus.map(({ id }) => id);
  const built = buildAnswerPrompt(question, ids, corpus, options);
  const complete = vi.fn(async () => "Answer: fixture reply");
  const attempt = await answerQuestion({ id: "stub", complete }, question, ids, corpus, options);
  expect(complete).toHaveBeenCalledExactlyOnceWith({ prompt: built.prompt });
  expect(attempt.answer).toBe("fixture reply");
  expect(attempt.contextIds).toStrictEqual(built.contextIds);
  expect(attempt.evidenceGate).toBe(built.evidenceGate);
  return built;
}

function assertRoute(built: Awaited<ReturnType<typeof assemble>>, expected: "evidence" | "grounded-no-support") {
  expect(built.evidenceGate).toBe(expected);
  const contracts = expected === "evidence"
    ? [DIRECT_ANSWERER_PROMPT_EVIDENCE, DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE]
    : [DIRECT_ANSWERER_PROMPT_GROUNDED];
  expect(contracts.some(contract => built.prompt.startsWith(`${contract}\nMemories, oldest first:\n`))).toBe(true);
}

describe("strict co-occurring answer support (deterministic eval fixtures)", () => {
  it("SWAPPED_PERSON_GROUNDS", async () => {
    // Own data true need not be enumerable to survive forwarding.
    const options = Object.defineProperty({ ...legacy }, "strictAnswerSupport", { value: true });
    const built = await assemble(swapped, people, options);
    expect(built.contextIds).toEqual(["m0", "m1"]);
    assertRoute(built, "grounded-no-support");
  });

  it("ABSENT_PREDICATE_GROUNDS", async () => {
    assertRoute(await assemble("What instrument does Ada play?", ["Ada took a train to Paris."]), "grounded-no-support");
  });

  it("SUPPORTED_STAYS_EVIDENCE", async () => {
    const text = "What did Caroline research?";
    assertRoute(await assemble(text, people), "evidence");
    expect(hasAnswerSupport(text, people, { requirePredicate: true })).toBe(true);
  });

  it("INFLECTION_RECOVERS", async () => {
    for (const memory of ["I had a visit with doctor number 3.", "I visited doctor number 3."]) {
      assertRoute(await assemble(doctors, [memory]), "evidence");
    }
    assertRoute(await assemble("Which paintings did Ada finish?", ["Ada finished painting a sunset."]), "evidence");
  });

  it("WEAK_CUES_REQUIRE_CO_OCCURRENCE", async () => {
    for (const memories of [["I visit regularly."], ["The doctors arrived."], ["I visit regularly.", "The doctors arrived."]]) {
      assertRoute(await assemble(doctors, memories), "grounded-no-support");
    }
    const shortObject = "What did I research at the zoo?";
    assertRoute(await assemble(shortObject, ["I researched travel.", "I visited the zoo."]), "grounded-no-support");
    assertRoute(await assemble(shortObject, ["I researched animals at the zoo."]), "evidence");
  });

  it("913e-1: a multiword object needs its predicate in the same memory", async () => {
    const text = "What did I research about adoption agencies?";
    const objectOnly = "I drove past the adoption agencies.";
    const predicateOnly = "I researched local history.";
    assertRoute(await assemble(text, ["I researched the fees at adoption agencies."]), "evidence");
    assertRoute(await assemble(text, [predicateOnly]), "grounded-no-support");
    assertRoute(await assemble(text, [objectOnly]), "grounded-no-support");
    assertRoute(await assemble(text, [objectOnly, predicateOnly]), "grounded-no-support");
  });

  it("913e-2: Cook needs a distinct cook predicate in the same memory", async () => {
    const text = "What did Cook cook?";
    const anchorOnly = "Cook never opened the stove.";
    assertRoute(await assemble(text, [anchorOnly]), "grounded-no-support");
    assertRoute(await assemble(text, [anchorOnly, "Mira cooked pasta."]), "grounded-no-support");
    assertRoute(await assemble(text, ["Cook cooked pasta."]), "evidence");
  });

  it("STRONG_ANCHORS_STAY_CONTIGUOUS_AND_ARE_NOT_PREDICATES", () => {
    const text = 'What did Mary Ann research about "Blue Lanterns"?';
    const supports = (memories: string[]) => hasAnswerSupport(text, memories, { requirePredicate: true });
    expect(supports(["Mary Ann researched Blue Lantern."])).toBe(true);
    expect(supports(["Mary researched Blue Lantern with Ann."])).toBe(false);
    expect(supports(["Mary Ann researched the blue and yellow lantern."])).toBe(false);
    expect(supports(["Mary Ann read Blue Lantern."])).toBe(false);
    expect(hasAnswerSupport("Who visited caroline’s doctors?", ["Melanie visited the doctors."], { requirePredicate: true })).toBe(false);
  });

  it("STRICT-PREDICATE-ROLE: a named subject and fronted object cannot replace the action", async () => {
    assertRoute(await assemble("What instrument does Ada play?", ["Ada repaired the instrument."]), "grounded-no-support");
  });

  it("STRICT-PREDICATE-ROLE: different can be the requested relation", async () => {
    assertRoute(await assemble("How are Anna and Bill different?", ["Anna and Bill are different in age."]), "evidence");
  });

  it("STRICT-NAME-FOLDING: Jon is not the surname Jones", async () => {
    assertRoute(await assemble("What did Jones research?", ["Jon researched adoption agencies."]), "grounded-no-support");
  });

  it("STRICT-NAME-FOLDING: the internal apostrophe in D’Sá is not a possessive", async () => {
    assertRoute(await assemble("Where did D’Sá camp?", ["D’Sá went camping in Kenya."]), "evidence");
  });

  it("R3-WEAK-QUESTION-REGRESSION: a perfect auxiliary retains the action and object", async () => {
    assertRoute(await assemble("Where have I seen elephants?", ["I have seen elephants in Kenya."]), "evidence");
  });

  it("R3-WEAK-QUESTION-REGRESSION: a time adverb is not a required location word", async () => {
    assertRoute(await assemble("What did I research at the zoo recently?", ["I researched animals at the zoo yesterday."]), "evidence");
  });

  it("NORMALISER_TABLE", () => {
    for (const [input, expected] of [
      ["RESEARCH", "research"], ["Ada's", "ada"], ["Ada’s", "ada"], ["agencies", "agency"],
      ["boxes", "box"], ["doctors", "doctor"], ["studied", "study"], ["visited", "visit"],
      ["painting", "paint"], ["glass", "glass"], ["bus", "bus"], ["red", "red"], ["sing", "sing"]
    ] as const) expect(normalizeAnswerSupportToken(input), input).toBe(expected);
  });

  it("STRICT-OFF-EVAL: snapshots the legacy gate question before reading selected text", () => {
    const reads: string[] = [];
    let current = "What did Ada research?";
    const question: MemoryEvalQuestion = {
      id: "q", questionType: "fixture", goldAnswer: "unused", evidenceIds: [],
      get text() { reads.push(`question: ${current}`); return current; }
    };
    const item: MemoryEvalCorpusItem = {
      id: "m", sessionId: "s", timestamp: "2023-06-01",
      get text() { reads.push("memory"); current = "What did Ben research?"; return "Ada researched adoption agencies."; }
    };
    const built = buildAnswerPrompt(question, ["m"], [item], legacy);
    expect(built.evidenceGate).toBe("evidence");
    expect(reads).toEqual(["question: What did Ada research?", "question: What did Ada research?", "memory", "memory", "question: What did Ben research?"]);
    expect(built.prompt).toContain("Question: What did Ben research?");
  });

  it("OFF_BYTE_IDENTICAL", async () => {
    // Pin the pre-change prompt, not just equality between two calls to the code under test.
    const expectedPrompt = `You are answering a question using memories recalled from past conversations.
Use ONLY the memories below. Do not invent names, dates, numbers or places that do not appear in them.
When the memories contain the answer, give it, including an answer that is spread across several memories or that you reach by counting them or by working out a date from them. If the memories do not contain the answer, say exactly: no information available. A memory about a different person, object or event does not answer the question. A memory that is merely related to the topic, or that is about a different person, thing or occasion, does not support an answer.
Give the answer itself and nothing else. Do not restate the question, do not repeat its subject back, and do not explain your reasoning. Give a date or time as the calendar date it refers to, never as "yesterday" or "last week".

Memories, oldest first:
(2023-06-01) Caroline researched adoption agencies.
(2023-06-02) Melanie went camping.

Question: What did Melanie research?

Answer:`;
    const get = vi.fn(() => { throw new Error("unexpected option getter"); });
    for (const options of [legacy, { ...legacy, strictAnswerSupport: false },
      Object.setPrototypeOf({ ...legacy }, { strictAnswerSupport: true }),
      Object.defineProperty({ ...legacy }, "strictAnswerSupport", { enumerable: true, get })]) {
      const built = await assemble(swapped, people, options);
      expect(built).toStrictEqual({ prompt: expectedPrompt, evidenceGate: "evidence", contextIds: ["m0", "m1"], contextK: 2, finalAnswerLine: false });
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("STRICT_REQUIRES_OWN_DATA_EVIDENCE_OPT_IN", async () => {
    const base = { contextK: 2, strictAnswerSupport: true };
    const get = vi.fn(() => { throw new Error("unexpected evidence option getter"); });
    for (const options of [base, { ...base, answerFromRecalledEvidence: false },
      Object.setPrototypeOf({ ...base }, { answerFromRecalledEvidence: true }),
      Object.defineProperty({ ...base }, "answerFromRecalledEvidence", { enumerable: true, get })]) {
      const built = await assemble(swapped, people, options);
      expect(built).not.toHaveProperty("evidenceGate");
      expect(built.prompt.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
    }
    expect(get).not.toHaveBeenCalled();
    assertRoute(await assemble(swapped, people, { ...base, answerFromRecalledEvidence: true }), "grounded-no-support");
  });
});
