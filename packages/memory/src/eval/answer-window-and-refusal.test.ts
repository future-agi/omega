/**
 * The product answer path answers from its context when the context holds the answer.
 *
 * Three changes, each pinned here without a model. Where a model would answer, a scripted reply stands
 * in, so the only variable is the code under test:
 *
 *   (a) The opted-in contract line refuses only when no memory supports an answer, keeps the literal
 *       refusal `no information available` that the judges key on, and names a merely related memory,
 *       or one about a different person, thing or occasion, as no support.
 *   (b) A count, set or time question (strategy classifier `aggregate` or `temporal`, read from the
 *       question text) gets an enumerate-then-answer instruction, and the attempt's answer is the final
 *       `Answer:` line, so the refusal checks, the seam and the recheck read the answer, not the list.
 *   (c) The answer window comes from the retrieval plan's `answerBudget` when the plan sets one, else
 *       `contextK`. The plan is mocked so the reading is tested whether or not the planner sets the field.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as answerFormat from "./answer-format.js";
import { DIRECT_ANSWERER_PROMPT_GROUNDED, SUPPORTED_INFERENCE_ANSWERER_PROMPT } from "./answer-format.js";
import { answerQuestion, buildAnswerPrompt } from "./answering.js";
import { containsGuessLicence, MANDATED_ABSTENTION, refusalShape } from "./abstention-contract.js";
import { isAbstention } from "./jscore-arm.js";
import { memoryAnswerContract } from "../memory-answer-contract.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

/** The answer budget the mocked planner puts on every plan; `undefined` means the plan carries none. */
const injected = vi.hoisted(() => ({ answerBudget: undefined as unknown }));

vi.mock("../strategy/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../strategy/index.js")>();
  return {
    ...actual,
    planMemoryRetrieval: (...args: Parameters<typeof actual.planMemoryRetrieval>) => {
      // Drop whatever the real planner set, so each test states the budget it reads.
      const { answerBudget: _planned, ...plan } = actual.planMemoryRetrieval(...args) as ReturnType<
        typeof actual.planMemoryRetrieval
      > & { readonly answerBudget?: unknown };
      return injected.answerBudget === undefined ? plan : { ...plan, answerBudget: injected.answerBudget };
    }
  };
});

afterEach(() => {
  injected.answerBudget = undefined;
});

interface ScriptedModel extends JudgeModel {
  readonly prompts: string[];
}

/** A model that gives the same scripted reply to every call and keeps the prompts it was sent. */
function scripted(reply: string): ScriptedModel {
  const prompts: string[] = [];
  return {
    id: "scripted",
    prompts,
    complete: async ({ prompt }) => {
      prompts.push(prompt);
      return reply;
    }
  };
}

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "User: I moved to Porto in March.", sessionId: "s1", timestamp: "2023/03/30 (Thu) 08:00" },
  { id: "m2", text: "User: I am leading the Alpha migration project at work.", sessionId: "s2", timestamp: "2023/05/01 (Mon) 09:00" },
  { id: "m3", text: "User: I just started leading the Beta onboarding project too.", sessionId: "s3", timestamp: "2023/06/10 (Sat) 10:00" },
  { id: "m4", text: "User: My monthly rent is 2100 usd.", sessionId: "s4", timestamp: "2023/07/22 (Sat) 11:00" }
];
const ranked = ["m2", "m3", "m1", "m4"];

const question = (id: string, text: string, questionType: string): MemoryEvalQuestion => ({
  id,
  text,
  goldAnswer: "x",
  questionType,
  evidenceIds: []
});
/** `aggregate` on the decisive "how many" cue alone. */
const COUNT = question("q-count", "How many projects am I leading?", "multi-session");
/** `temporal` on the decisive "when" cue alone. */
const TIME = question("q-time", "When did I move to Porto?", "temporal-reasoning");
/** No cue beats the focused baseline ("what is" is a 0.8 entity hint against 1). */
const FOCUSED = question("q-focused", "What is my monthly rent?", "single-session-user");

const SHIPPED_CONTRACT_LINE = "If the memories do not contain the answer, say exactly: no information available.";

describe("(a) the evidence contract: refuse only when no memory supports an answer", () => {
  it("ignores inherited answerFromRecalledEvidence and preserves the default GROUNDED prompt and context window", () => {
    injected.answerBudget = 3;
    const baseline = buildAnswerPrompt(COUNT, ranked, corpus, { contextK: 1 });
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "answerFromRecalledEvidence");
    try {
      Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", { value: true, configurable: true, writable: true });
      const inherited = buildAnswerPrompt(COUNT, ranked, corpus, { contextK: 1 });
      expect(inherited).toEqual(baseline);
      expect(inherited.prompt.startsWith(`${DIRECT_ANSWERER_PROMPT_GROUNDED}\nMemories`)).toBe(true);
      expect(inherited.contextIds).toEqual(["m2"]);
      expect(inherited.contextK).toBe(1);
      expect(inherited.finalAnswerLine).toBe(false);
      expect(buildAnswerPrompt(COUNT, ranked, corpus, { contextK: 1, answerFromRecalledEvidence: false })).toEqual(baseline);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "answerFromRecalledEvidence");
      else Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", descriptor);
    }
  });

  it("an own true answerFromRecalledEvidence enables the evidence prompt and the planned context window", () => {
    injected.answerBudget = 3;
    const built = buildAnswerPrompt(COUNT, ranked, corpus, { contextK: 1, answerFromRecalledEvidence: true });
    expect(built.prompt.startsWith(`${answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE}\nMemories`)).toBe(true);
    expect(built.contextIds).toHaveLength(3);
    expect(built.contextK).toBe(3);
    expect(built.finalAnswerLine).toBe(true);
  });

  it("is selected for an opted-in focused question, and differs from the shipped-before prompt in the contract line only", () => {
    const evidence = answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE;
    const built = buildAnswerPrompt(FOCUSED, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4 });
    expect(built.prompt.startsWith(`${evidence}\nMemories`)).toBe(true);
    expect(built.prompt).toContain(SHIPPED_CONTRACT_LINE);
    const lines = evidence.split("\n");
    const grounded = DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n");
    expect(lines).toHaveLength(grounded.length);
    expect(lines.map((line, index) => (line === grounded[index] ? -1 : index)).filter((index) => index >= 0)).toEqual([2]);
  });

  it("keeps the literal refusal, and makes it conditional on no supporting memory", () => {
    const contract = answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE.split("\n")[2] ?? "";
    expect(contract).toContain("When the memories contain the answer, give it");
    expect(contract).toContain("spread across several memories");
    expect(contract).toContain(SHIPPED_CONTRACT_LINE);
    expect(contract).toContain("A memory about a different person, object or event does not answer the question.");
    expect(contract).not.toBe(SHIPPED_CONTRACT_LINE);
  });

  it("names a merely related memory, or one about a different person, thing or occasion, as no support", () => {
    for (const prompt of [answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE, answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE]) {
      expect(typeof prompt).toBe("string");
      expect(prompt).toContain("A memory that is merely related to the topic");
      expect(prompt).toContain("about a different person, thing or occasion, does not support an answer.");
    }
  });

  it("licenses no guess, states no length bound and names no question type", () => {
    for (const prompt of [answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE, answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE]) {
      expect(typeof prompt).toBe("string");
      expect(containsGuessLicence(prompt)).toBeUndefined();
      expect(prompt).not.toMatch(/shortest|fewest|as short|at most|no more than|\bwords?\b|\btokens?\b|\bbrief\b|\bconcise\b/i);
      expect(prompt).not.toMatch(/single-hop|multi-hop|open-domain|temporal|category/i);
    }
  });

  it("keeps the role and grounding lines byte-identical, and avoids the strings other code keys on", () => {
    for (const prompt of [answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE, answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE]) {
      expect(typeof prompt).toBe("string");
      expect(prompt.split("\n").slice(0, 2)).toEqual(DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n").slice(0, 2));
      // `answering.ts::memoriesBlock` cuts the prompt at the first "Memories"; the core harness tests forbid
      // "score" and "rank" in a prompt, and "oldest first" under the legacy ordering.
      expect(prompt).not.toContain("Memories");
      expect(prompt).not.toMatch(/score|rank|oldest first/i);
      expect(prompt).toContain("no information available");
    }
  });

  it("rebuilds the shipped-before prompt byte for byte when the caller passes GROUNDED", () => {
    const built = buildAnswerPrompt(TIME, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4, instruction: DIRECT_ANSWERER_PROMPT_GROUNDED });
    expect(built.prompt.startsWith(`${DIRECT_ANSWERER_PROMPT_GROUNDED}\nMemories`)).toBe(true);
    expect(built.prompt).toContain(SHIPPED_CONTRACT_LINE);
  });

  it("keeps the supported-inference arm (M03) byte-identical, selectable, unrouted and uncut", async () => {
    expect(SUPPORTED_INFERENCE_ANSWERER_PROMPT).toBe(`${memoryAnswerContract("question-sensitive")}\n`);
    const reply = "- (2023/03/30) moved to Porto\nAnswer: March 2023";
    const model = scripted(reply);
    const attempt = await answerQuestion(model, TIME, ranked, corpus, {
      answerFromRecalledEvidence: true, contextK: 4,
      instruction: SUPPORTED_INFERENCE_ANSWERER_PROMPT
    });
    expect(model.prompts[0]?.startsWith(`${SUPPORTED_INFERENCE_ANSWERER_PROMPT}\nMemories`)).toBe(true);
    expect(attempt.answer).toBe(reply);
  });
});

describe("(b) enumerate-then-answer for count, set and time questions", () => {
  it("routes a count question and a time question to the enumerating instruction, from the question text alone", () => {
    const enumerate = answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE;
    expect(typeof enumerate).toBe("string");
    // The same count text under a different type label routes the same way: the label is never read.
    for (const asked of [COUNT, TIME, { ...COUNT, questionType: "single-session-user" }]) {
      expect(buildAnswerPrompt(asked, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4 }).prompt.startsWith(`${enumerate}\nMemories`)).toBe(true);
    }
    expect(buildAnswerPrompt(FOCUSED, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4 }).prompt.startsWith(`${enumerate}\nMemories`)).toBe(false);
  });

  it("asks for one line per supporting memory with its date, then the answer alone on a final Answer: line", () => {
    const enumerate = answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE;
    expect(typeof enumerate).toBe("string");
    const lines = enumerate.split("\n");
    const grounded = DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n");
    expect(lines).toHaveLength(grounded.length);
    expect(lines[2]).toBe(answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE.split("\n")[2]);
    const instruction = lines[3] ?? "";
    expect(instruction).toContain("one per line, as its date followed by what it says");
    expect(instruction).toContain("listing each distinct item once");
    expect(instruction).toContain('starts with "Answer:" and holds the answer itself and nothing else.');
    expect(instruction).toContain("that last line is: Answer: no information available.");
    expect(instruction).toContain("do not repeat its subject back");
    // The reasoning ban is dropped for this shape only; the calendar-date clause is kept as shipped.
    expect(instruction).not.toContain("do not explain your reasoning");
    const shippedInstruction = grounded[3] ?? "";
    const calendarClause = shippedInstruction.slice(shippedInstruction.indexOf("Give a date or time"));
    expect(calendarClause.length).toBeGreaterThan(0);
    expect(instruction.endsWith(` ${calendarClause}`)).toBe(true);
    expect(answerFormat.DIRECT_ANSWERER_PROMPT_EVIDENCE.split("\n")[3]).toBe(shippedInstruction);
  });

  it("answers from the final Answer: line, not from the list", async () => {
    const reply = [
      "- (2023/05/01) leading the Alpha migration project",
      "- (2023/06/10) leading the Beta onboarding project",
      "Answer: 2"
    ].join("\n");
    const attempt = await answerQuestion(scripted(reply), COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4 });
    expect(attempt.answer).toBe("2");
    expect(attempt.looksTruncated).toBe(false);
  });

  it("reads a final label wrapped in markdown emphasis", async () => {
    const reply = "- (2023/03/30) moved to Porto\n**Answer:** March 2023";
    const attempt = await answerQuestion(scripted(reply), TIME, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4 });
    expect(attempt.answer).toBe("March 2023");
  });

  it("keeps a listed refusal a strict refusal, so the cited recheck still runs on it", async () => {
    const reply = "- none of these records a move\nAnswer: no information available";
    const model = scripted(reply);
    const attempt = await answerQuestion(model, TIME, ranked, corpus, {
      answerFromRecalledEvidence: true, contextK: 4,
      typedResolutionBeforeRefusal: false,
      citedRecheck: true
    });
    expect(attempt.answer).toBe("no information available");
    expect(isAbstention(attempt.answer)).toBe(true);
    expect(MANDATED_ABSTENTION.test(attempt.answer)).toBe(true);
    expect(refusalShape(attempt.answer).strict).toBe(true);
    // The recheck made the second call; the scripted reply quotes nothing, so the refusal stands.
    expect(model.prompts).toHaveLength(2);
    expect(attempt.citedRecheck?.converted).toBe(false);
  });

  it("keeps a reply with no Answer: line whole", async () => {
    const attempt = await answerQuestion(scripted("2"), COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4 });
    expect(attempt.answer).toBe("2");
  });

  it("never cuts a focused question's reply, or any reply under an explicit instruction", async () => {
    const reply = "Rent went up in July.\nAnswer: 2100 usd";
    const focused = await answerQuestion(scripted(reply), FOCUSED, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 4 });
    expect(focused.answer).toBe(reply);
    const explicit = await answerQuestion(scripted(reply), COUNT, ranked, corpus, {
      answerFromRecalledEvidence: true, contextK: 4,
      instruction: DIRECT_ANSWERER_PROMPT_GROUNDED
    });
    expect(explicit.answer).toBe(reply);
  });
});

describe("(c) the answer window comes from the retrieval plan when it sets one", () => {
  it("ignores an inherited planAnswerBudget opt-out but honors an own false", () => {
    injected.answerBudget = 3;
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "planAnswerBudget");
    try {
      Object.defineProperty(Object.prototype, "planAnswerBudget", { value: false, configurable: true, writable: true });
      const inherited = buildAnswerPrompt(COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 1 });
      expect(inherited.contextK).toBe(3);
      expect(inherited.contextIds).toHaveLength(3);
      const own = buildAnswerPrompt(COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 1, planAnswerBudget: false });
      expect(own.contextK).toBe(1);
      expect(own.contextIds).toEqual(["m2"]);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "planAnswerBudget");
      else Object.defineProperty(Object.prototype, "planAnswerBudget", descriptor);
    }
  });

  it("ignores an inherited answerBudget on the retrieval plan", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "answerBudget");
    try {
      Object.defineProperty(Object.prototype, "answerBudget", { value: 3, configurable: true, writable: true });
      const built = buildAnswerPrompt(FOCUSED, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 1 });
      expect(built.contextK).toBe(1);
      expect(built.contextIds).toEqual(["m2"]);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "answerBudget");
      else Object.defineProperty(Object.prototype, "answerBudget", descriptor);
    }
  });

  it("uses plan.answerBudget instead of contextK, in the prompt the preflight builds and on the attempt", async () => {
    injected.answerBudget = 3;
    const built = buildAnswerPrompt(COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 1 });
    expect(built.contextIds).toHaveLength(3);
    expect(built.contextK).toBe(3);
    const attempt = await answerQuestion(scripted("Answer: 2"), COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 1 });
    expect(attempt.contextIds).toHaveLength(3);
    expect(attempt.contextK).toBe(3);
  });

  it("keeps the default window when an explicit instruction has no subject support in planned candidates", () => {
    injected.answerBudget = 3;
    const built = buildAnswerPrompt(FOCUSED, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 1, instruction: DIRECT_ANSWERER_PROMPT_GROUNDED });
    expect(built.contextIds).toEqual(["m2"]);
    expect(built.contextK).toBe(1);
    expect(built.evidenceGate).toBe("grounded-no-support");
    expect(built.prompt.startsWith(`${DIRECT_ANSWERER_PROMPT_GROUNDED}\nMemories`)).toBe(true);
  });

  it("keeps contextK when the plan sets no budget", async () => {
    const attempt = await answerQuestion(scripted("Answer: 2"), COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 2 });
    expect(attempt.contextIds).toHaveLength(2);
    expect(attempt.contextK).toBe(2);
  });

  it("pins the window at contextK when planAnswerBudget is false", async () => {
    injected.answerBudget = 3;
    const attempt = await answerQuestion(scripted("Answer: 2"), COUNT, ranked, corpus, {
      answerFromRecalledEvidence: true, contextK: 1,
      planAnswerBudget: false
    });
    expect(attempt.contextIds).toHaveLength(1);
    expect(attempt.contextK).toBe(1);
  });

  it.each([0, -2, 2.5, Number.NaN, "30", null])("ignores a budget of %s, which is not a positive whole number", async (budget) => {
    injected.answerBudget = budget;
    const attempt = await answerQuestion(scripted("Answer: 2"), COUNT, ranked, corpus, { answerFromRecalledEvidence: true, contextK: 2 });
    expect(attempt.contextIds).toHaveLength(2);
    expect(attempt.contextK).toBe(2);
  });
});
