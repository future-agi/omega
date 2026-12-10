import { afterEach, describe, expect, it, vi } from "vitest";
import { answerAll, answerQuestion, buildAnswerPrompt, DEFAULT_TYPED_RESOLUTION_BEFORE_REFUSAL } from "./eval/answering.js";
import { DIRECT_ANSWERER_PROMPT_GROUNDED, DIRECT_ANSWERER_PROMPT_EVIDENCE, DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE } from "./eval/answer-format.js";
import * as slots from "./eval/slot-extraction.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./eval/types.js";
import type { MemoryRetrievalPolicy } from "./types.js";
import { planMemoryRetrieval } from "./strategy/plan.js";
import * as strategies from "./strategy/index.js";
import { planMemoryQueryVariants } from "./strategy/query-variants.js";
import { resolveMemoryRetrievalPlan } from "./stores/memory.js";

// RED specification against the ungated 913dc4af port; execution belongs to the cloud proof.
// Each test exercises a real seam, without a model, fixture corpus download or network access.
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const COUNT = "How many different doctors did I visit?";
const TIME = "When did Melanie paint a sunrise?";
const FOCUSED = "What is my monthly rent?";
const RELATIVE = "What did Mina do last week?";
const NOW = "2026-11-09T12:00:00Z";
const corpus: readonly MemoryEvalCorpusItem[] = Array.from({ length: 40 }, (_, i) => ({
  id: `memory-${i}`, text: `I visited doctor number ${i}.`, sessionId: "source", timestamp: "2026-11-05T12:00:00Z"
}));
// Opt-in controls must now carry lexical subject support; keep original OFF fixtures intact.
const supportedCorpus = corpus.map((item) => ({ ...item,
  text: `${item.text} These doctors saw me. Melanie painted a sunrise. My monthly rent is 2100 usd.`
}));
const ranked = corpus.map(({ id }) => id);
const question = (text: string): MemoryEvalQuestion => ({
  id: "question", text, goldAnswer: "unused", questionType: "unused", evidenceIds: []
});
const model = { id: "scripted", complete: async () => "no information available" };

describe("answerFromRecalledEvidence is the single default-off answer arm", () => {
  it.each([{}, { answerFromRecalledEvidence: false }])("keeps the fixed window and GROUNDED prompt with %j", (option) => {
    for (const text of [COUNT, TIME, FOCUSED]) {
      const built = buildAnswerPrompt(question(text), ranked, corpus, { contextK: 10, ...option });
      expect(built.contextK).toBe(10);
      expect(built.contextIds).toHaveLength(10);
      expect(built.prompt.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
      expect(built.finalAnswerLine).toBe(false);
      expect(planMemoryRetrieval(text, option, "auto")).not.toHaveProperty("answerBudget");
    }
  });

  it("enables the wider window and evidence-first prompt with one option", () => {
    for (const text of [COUNT, TIME]) {
      const built = buildAnswerPrompt(question(text), ranked, supportedCorpus, { contextK: 10, answerFromRecalledEvidence: true });
      expect(built.contextK).toBe(30);
      expect(built.contextIds).toHaveLength(30);
      expect(built.prompt.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE)).toBe(true);
      expect(built.finalAnswerLine).toBe(true);
    }
    const focused = buildAnswerPrompt(question(FOCUSED), ranked, supportedCorpus, { contextK: 10, answerFromRecalledEvidence: true });
    expect(focused.contextK).toBe(10);
    expect(focused.prompt.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE)).toBe(true);
    expect(focused.finalAnswerLine).toBe(false);
  });

  it("does not let the old budget switch independently opt in", () => {
    const built = buildAnswerPrompt(question(COUNT), ranked, corpus, { contextK: 10, planAnswerBudget: true });
    expect(built.contextK).toBe(10);
    expect(built.prompt.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
  });

  it("honors explicit narrow windows and custom prompt controls within the opted-in arm", () => {
    const built = buildAnswerPrompt(question(COUNT), ranked, corpus, {
      contextK: 7, answerFromRecalledEvidence: true, planAnswerBudget: false, instruction: DIRECT_ANSWERER_PROMPT_GROUNDED
    });
    expect(built.contextK).toBe(7);
    expect(built.contextIds).toHaveLength(7);
    expect(built.prompt.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
    expect(built.finalAnswerLine).toBe(false);
  });

  it.each([{}, { answerFromRecalledEvidence: false }, { answerFromRecalledEvidence: true }])(
    "preserves the shipped refusal seam and its explicit opt-out with %j",
    async (option) => {
      // Base's seam predates the evidence arm. A resolvable supersession proves that this is
      // real conversion, not merely a spy call over an unresolvable corpus.
      const facts: readonly MemoryEvalCorpusItem[] = [
        { id: "rent-before", text: "my monthly rent is 1800 usd", sessionId: "s1", timestamp: "2026-01-10" },
        { id: "rent-now", text: "my monthly rent is 2100 usd", sessionId: "s2", timestamp: "2026-07-22" }
      ];
      const ids = facts.map(({ id }) => id);
      const options = { contextK: 10, ...option };
      const seam = vi.spyOn(slots, "applySlotExtractionBeforeRefusal");
      expect(DEFAULT_TYPED_RESOLUTION_BEFORE_REFUSAL).toBe(true);
      const automatic = await answerQuestion(model, question(FOCUSED), ids, facts, options);
      expect(automatic.answer).toContain("1800");
      expect(automatic.answer).toContain("2100");
      expect(automatic.typedConversion?.law).toBe("latest-valid");
      expect([...(automatic.typedConversion?.citedIds ?? [])].sort()).toEqual(ids);
      const enabled = await answerQuestion(model, question(FOCUSED), ids, facts, {
        ...options, typedResolutionBeforeRefusal: true
      });
      expect(enabled).toEqual(automatic);
      expect(seam).toHaveBeenCalledTimes(2);
      seam.mockClear();
      const disabled = await answerQuestion(model, question(FOCUSED), ids, facts, {
        ...options, typedResolutionBeforeRefusal: false
      });
      expect(disabled.answer).toBe("no information available");
      expect(disabled).not.toHaveProperty("typedConversion");
      expect(seam).not.toHaveBeenCalled();
    }
  );

  it("only extracts the final enumerated answer when the evidence prompt was selected", async () => {
    const reply = "- first visit\n- second visit\nAnswer: 2";
    const scripted = { id: "scripted", complete: async () => reply };
    const off = await answerQuestion(scripted, question(COUNT), ranked, corpus, { contextK: 10 });
    const on = await answerQuestion(scripted, question(COUNT), ranked, supportedCorpus, { contextK: 10, answerFromRecalledEvidence: true });
    expect(off.answer).toBe(reply);
    expect(on.answer).toBe("2");
    expect(on.contextK).toBe(30);
  });

  it.each([{}, { answerFromRecalledEvidence: false }])("does not resolve query-relative dates with %j, even with bounded variants and an explicit clock", (option) => {
    const policy: MemoryRetrievalPolicy = { boundedQueryVariants: "fast", ...option };
    const candidates = planMemoryQueryVariants(RELATIVE, policy, undefined, { now: NOW });
    expect(candidates?.queryTime).toBeUndefined();
    expect(candidates).toEqual(planMemoryQueryVariants(RELATIVE, policy));
    expect(resolveMemoryRetrievalPlan({ text: RELATIVE, scopes: ["workspace"], now: NOW, retrieval: policy })?.candidates?.queryTime).toBeUndefined();
  });

  it("enables relative-date planning through store search's planner with the same single option", () => {
    const policy: MemoryRetrievalPolicy = { answerFromRecalledEvidence: true };
    const plan = resolveMemoryRetrievalPlan({ text: RELATIVE, scopes: ["workspace"], now: NOW, retrieval: policy });
    expect(plan?.candidates?.queryTime).toMatchObject({ startDay: "2026-11-02", endDayExclusive: "2026-11-09" });
    expect(plan?.candidates?.poolSize).toBe(50);
    expect(plan?.candidates?.original).toBe(RELATIVE);
    expect(plan).not.toHaveProperty("asOf");
    expect(policy).toEqual({ answerFromRecalledEvidence: true });
  });

  it("only captures a fallback search clock inside the master opt-in", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    const planner = vi.spyOn(strategies, "planMemoryRetrieval");
    resolveMemoryRetrievalPlan({ text: RELATIVE, scopes: ["workspace"], retrieval: { boundedQueryVariants: "fast" } });
    expect(planner.mock.calls[0]?.[3]).toBeUndefined();
    const request = Object.freeze({ text: RELATIVE, scopes: ["workspace" as const], retrieval: { answerFromRecalledEvidence: true } });
    const on = resolveMemoryRetrievalPlan(request);
    expect(on?.candidates?.queryTime).toMatchObject({ startDay: "2026-11-02", endDayExclusive: "2026-11-09" });
    expect(request).not.toHaveProperty("now");
  });

  it("does not let an inherited retrieval option opt in", () => {
    const policy = Object.create({ answerFromRecalledEvidence: true }) as MemoryRetrievalPolicy;
    expect(planMemoryRetrieval(COUNT, policy, "auto")).not.toHaveProperty("answerBudget");
    expect(planMemoryQueryVariants(RELATIVE, policy, undefined, { now: NOW })).toBeUndefined();
  });

  it("preserves exact and explicit bounded-variant off controls", () => {
    for (const policy of [
      { answerFromRecalledEvidence: true, mode: "exact" as const },
      { answerFromRecalledEvidence: true, boundedQueryVariants: "off" as const }
    ]) {
      expect(planMemoryQueryVariants(RELATIVE, policy, undefined, { now: NOW })).toBeUndefined();
    }
  });
});

describe("913 F3: the final-answer cut belongs to the opted-in arm", () => {
  const reply = "1. 2023-05-01 Dr. Adams\n2. 2023-06-02 Dr. Brook\nAnswer: 2";
  const listing = { id: "scripted-list", complete: async () => reply };

  it.each([{}, { answerFromRecalledEvidence: false }])("OFF_EXPLICIT_ENUM_INSTRUCTION_PRESERVES_NEXT_POSTPROCESSING with %j", async (option) => {
    const built = buildAnswerPrompt(question(COUNT), ranked, corpus, { contextK: 10, instruction: DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE, ...option });
    // The explicit instruction is still used verbatim; only the reply cut is the opted-in arm's.
    expect(built.prompt.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE)).toBe(true);
    expect(built.finalAnswerLine).toBe(false);
    const attempt = await answerQuestion(listing, question(COUNT), ranked, corpus,
      { contextK: 10, instruction: DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE, typedResolutionBeforeRefusal: false, ...option });
    expect(attempt.answer).toContain("Dr. Adams");
    expect(attempt.answer).not.toBe("2");
  });

  it("OFF_EXPLICIT_ENUM_INSTRUCTION_PRESERVES_NEXT_POSTPROCESSING with an inherited true", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "answerFromRecalledEvidence");
    try {
      Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", { value: true, configurable: true, writable: true });
      expect(buildAnswerPrompt(question(COUNT), ranked, corpus, { contextK: 10, instruction: DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE }).finalAnswerLine).toBe(false);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "answerFromRecalledEvidence");
      else Object.defineProperty(Object.prototype, "answerFromRecalledEvidence", descriptor);
    }
  });

  it("OWN_TRUE_ENUM_INSTRUCTION_EXTRACTS_FINAL_ANSWER", async () => {
    const options = { contextK: 10, instruction: DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE, answerFromRecalledEvidence: true, typedResolutionBeforeRefusal: false };
    expect(buildAnswerPrompt(question(COUNT), ranked, supportedCorpus, options).finalAnswerLine).toBe(true);
    const attempt = await answerQuestion(listing, question(COUNT), ranked, supportedCorpus, options);
    expect(attempt.answer).toBe("2");
  });
});

describe("913 R8-F1: answerQuestion forwards only an own data opt-in, never running an accessor", () => {
  const reply = "1. 2023-05-01 Dr. Adams\n2. 2023-06-02 Dr. Brook\nAnswer: 2";
  function capturing() {
    const prompts: string[] = [];
    return { prompts, model: { id: "capture", complete: async (input: { readonly prompt: string }) => { prompts.push(input.prompt); return reply; } } };
  }
  const base = { contextK: 10, typedResolutionBeforeRefusal: false } as const;

  it("an enumerable getter returning true stays OFF: GROUNDED prompt, fixed window, whole reply", async () => {
    for (const instruction of [undefined, DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE]) {
      const { prompts, model } = capturing();
      const options = Object.defineProperty({ ...base, ...(instruction === undefined ? {} : { instruction }) }, "answerFromRecalledEvidence", { get: () => true, enumerable: true });
      const attempt = await answerQuestion(model, question(COUNT), ranked, corpus, options as never);
      expect(prompts[0]!.startsWith(instruction ?? DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
      expect(attempt.contextIds).toHaveLength(10);
      expect(attempt.answer).not.toBe("2");
    }
  });

  it("a throwing getter is never executed, through answerQuestion and answerAll", async () => {
    const options = Object.defineProperty({ ...base, concurrency: 1 }, "answerFromRecalledEvidence", { get() { throw new Error("getter sentinel ran"); }, enumerable: true });
    const { model } = capturing();
    await expect(answerQuestion(model, question(COUNT), ranked, corpus, options as never)).resolves.toBeDefined();
    await expect(answerAll(model, [{ question: question(COUNT), rankedIds: ranked, corpus }] as never, options as never)).resolves.toHaveLength(1);
  });

  it("control: a non-enumerable own data true opts in (evidence prompt, planned window, final-line cut)", async () => {
    const { prompts, model } = capturing();
    const options = Object.defineProperty({ ...base }, "answerFromRecalledEvidence", { value: true, enumerable: false });
    const attempt = await answerQuestion(model, question(COUNT), ranked, supportedCorpus, options as never);
    expect(prompts[0]!.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE)).toBe(true);
    expect(attempt.contextIds).toHaveLength(30);
    expect(attempt.answer).toBe("2");
  });
});

describe("913 R9-F2/F3: inherited descriptors never opt in, and frozen options keep next's referenceDate override", () => {
  const reply = "1. 2023-05-01 Dr. Adams\n2. 2023-06-02 Dr. Brook\nAnswer: 2";
  const KEY = "answerFromRecalledEvidence";
  const saved = Object.getOwnPropertyDescriptor(Object.prototype, KEY);
  const restore = () => { if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY); else Object.defineProperty(Object.prototype, KEY, saved); };
  function capturing() {
    const prompts: string[] = [];
    return { prompts, model: { id: "capture", complete: async (input: { readonly prompt: string }) => { prompts.push(input.prompt); return reply; } } };
  }

  it("a throwing Object.prototype getter neither runs nor opts in, through answerQuestion and answerAll", async () => {
    Object.defineProperty(Object.prototype, KEY, { get() { throw new Error("prototype getter ran"); }, configurable: true });
    try {
      const { prompts, model } = capturing();
      const options = { contextK: 10, typedResolutionBeforeRefusal: false };
      const attempt = await answerQuestion(model, question(COUNT), ranked, corpus, options);
      expect(prompts[0]!.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
      expect(attempt.contextIds).toHaveLength(10);
      await expect(answerAll(model, [{ question: question(COUNT), rankedIds: ranked, corpus }], { ...options, concurrency: 1 })).resolves.toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("a descriptor-shaped inherited value { value: true } is not the caller's descriptor", async () => {
    Object.defineProperty(Object.prototype, KEY, { value: { value: true }, configurable: true, writable: true });
    try {
      const { prompts, model } = capturing();
      const attempt = await answerQuestion(model, question(COUNT), ranked, corpus, { contextK: 10, typedResolutionBeforeRefusal: false, instruction: DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE });
      expect(prompts[0]!.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE)).toBe(true);
      expect(attempt.contextIds).toHaveLength(10);
      expect(attempt.answer).not.toBe("2");
    } finally {
      restore();
    }
  });

  it.each([false, true])("frozen options with a referenceDate take the question's date (opt-in %s)", async (optIn) => {
    const { prompts, model } = capturing();
    const options = Object.freeze({ contextK: 10, referenceDate: "2026-01-01", answerFromRecalledEvidence: optIn, typedResolutionBeforeRefusal: false });
    const dated = { ...question(COUNT), referenceDate: "2026-02-01" } as MemoryEvalQuestion;
    await expect(answerQuestion(model, dated, ranked, optIn ? supportedCorpus : corpus, options)).resolves.toBeDefined();
    expect(prompts[0]).toContain("Today's date for this question is 2026-02-01.");
    expect(prompts[0]!.startsWith(optIn ? DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE : DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
  });
});

describe("913 R10: next's option-copy order, and no inherited `value` on an accessor descriptor", () => {
  const capture = () => {
    const prompts: string[] = [];
    return { prompts, model: { id: "capture", complete: async (input: { readonly prompt: string }) => { prompts.push(input.prompt); return "Dr. Adams"; } } };
  };
  const savedValue = Object.getOwnPropertyDescriptor(Object.prototype, "value");
  const restoreValue = () => { if (savedValue === undefined) Reflect.deleteProperty(Object.prototype, "value"); else Object.defineProperty(Object.prototype, "value", savedValue); };

  it("R10-F1: a getter that hides a later option before it is copied hides it, as next's spread does", async () => {
    const { prompts, model } = capture();
    const options: Record<string, unknown> = { contextK: 10 };
    Object.defineProperty(options, "instruction", { enumerable: true, configurable: true, get() {
      Object.defineProperty(options, "referenceDate", { enumerable: false });
      return DIRECT_ANSWERER_PROMPT_GROUNDED;
    } });
    options["referenceDate"] = "2026-01-01";
    options["typedResolutionBeforeRefusal"] = false;
    await answerQuestion(model, question(COUNT), ranked, corpus, options as never);
    expect(prompts[0]).not.toContain("Today's date for this question is");
  });

  it("R10-F2: the question date is read after the options are copied, as next's spread does", async () => {
    const { prompts, model } = capture();
    let date = "2026-01-01";
    const dated = Object.defineProperty({ ...question(COUNT) }, "referenceDate", { get: () => date, enumerable: true }) as MemoryEvalQuestion;
    const options = Object.defineProperty({ contextK: 10, typedResolutionBeforeRefusal: false }, "instruction", { enumerable: true, get() { date = "2026-02-01"; return DIRECT_ANSWERER_PROMPT_GROUNDED; } });
    await answerQuestion(model, dated, ranked, corpus, options as never);
    expect(prompts[0]).toContain("Today's date for this question is 2026-02-01.");
  });

  it("R10-F3/F4: a policy accessor with Object.prototype.value = true plans no evidence window or variants", () => {
    const policy = Object.defineProperty({}, "answerFromRecalledEvidence", { get: () => false, enumerable: true });
    Object.defineProperty(Object.prototype, "value", { value: true, configurable: true, writable: true });
    let plan: Record<string, unknown>;
    try {
      plan = planMemoryRetrieval(COUNT, policy, "auto") as unknown as Record<string, unknown>;
    } finally {
      // Restore before asserting: the matcher itself defines accessor descriptors, which an inherited `value` breaks.
      restoreValue();
    }
    expect(plan["answerBudget"]).toBeUndefined();
    expect(plan["candidates"]).toBeUndefined();
  });

  it("R10-F4: planning never runs the policy's opt-in getter and never launders it into the plan", () => {
    for (const get of [() => true, () => { throw new Error("planner getter ran"); }]) {
      const policy = Object.defineProperty({ mode: "hybrid" }, "answerFromRecalledEvidence", { get, enumerable: true });
      const plan = planMemoryRetrieval(COUNT, policy as never, "auto") as unknown as { policy: Record<string, unknown>; answerBudget?: number };
      expect(Object.hasOwn(plan.policy, "answerFromRecalledEvidence")).toBe(false);
      expect(plan.answerBudget).toBeUndefined();
    }
    const own = planMemoryRetrieval(COUNT, { answerFromRecalledEvidence: true }, "auto") as unknown as { policy: Record<string, unknown>; answerBudget?: number };
    expect(own.policy["answerFromRecalledEvidence"]).toBe(true);
    expect(own.answerBudget).toBeGreaterThan(0);
  });
});

describe("913 FIX7-G: the strategy layer copies with next's Object.entries semantics and define writes", () => {
  it("R11-F1: a getter that hides a later policy key leaves that key out, as next's Object.entries does", () => {
    const policy: Record<string, unknown> = {};
    Object.defineProperty(policy, "entityWeight", { enumerable: true, configurable: true, get() {
      Object.defineProperty(policy, "recencyWeight", { enumerable: false });
      return 9;
    } });
    Object.defineProperty(policy, "recencyWeight", { value: 9, enumerable: true, configurable: true, writable: true });
    const plan = planMemoryRetrieval(COUNT, policy as never, "auto") as unknown as { policy: Record<string, unknown> };
    expect(plan.policy["entityWeight"]).toBe(9);
    expect(plan.policy["recencyWeight"]).not.toBe(9);
  });

  it("a getter-only Object.prototype opt-in never intercepts the planner's copy (OFF and ON)", async () => {
    const KEY = "answerFromRecalledEvidence";
    const saved = Object.getOwnPropertyDescriptor(Object.prototype, KEY);
    Object.defineProperty(Object.prototype, KEY, { get: () => false, configurable: true });
    try {
      expect(() => planMemoryRetrieval(COUNT, { answerFromRecalledEvidence: false }, "auto")).not.toThrow();
      const on = planMemoryRetrieval(COUNT, { answerFromRecalledEvidence: true }, "auto") as unknown as { policy: Record<string, unknown> };
      expect(Object.getOwnPropertyDescriptor(on.policy, KEY)?.value).toBe(true);
      expect(buildAnswerPrompt(question(COUNT), ranked, corpus, { contextK: 10 }).prompt.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY); else Object.defineProperty(Object.prototype, KEY, saved);
    }
  });
});
