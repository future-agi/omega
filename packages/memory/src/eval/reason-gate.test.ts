import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as evalSurface from "./index.js";
import { answerQuestion, buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

type Rule = "temporal" | "aggregate" | "as-of" | "none";
interface Route { readonly routed: boolean; readonly rule: Rule }

/** Read through the public eval surface, so a missing export fails each case by name, not the file. */
function route(question: string): Route {
  const fn = (evalSurface as Record<string, unknown>)["memoryQuestionReasoningRoute"];
  if (typeof fn !== "function") throw new Error("memoryQuestionReasoningRoute is not exported from @omega/memory/eval");
  return fn(question) as Route;
}
function needsReasoning(question: string): boolean {
  const fn = (evalSurface as Record<string, unknown>)["memoryQuestionNeedsReasoning"];
  if (typeof fn !== "function") throw new Error("memoryQuestionNeedsReasoning is not exported from @omega/memory/eval");
  return fn(question) as boolean;
}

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
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "I moved to Lisbon in March and my dog Rex came with me", sessionId: "s1", timestamp: "2019-03-10" },
  { id: "m2", text: "I visited Porto and Madrid on my trip before the wedding", sessionId: "s2", timestamp: "2021-07-22" }
];
const ranked = ["m1", "m2"];
const ask = (text: string): MemoryEvalQuestion => ({ id: "q", text, goldAnswer: "x", questionType: "test", evidenceIds: ["m1"] });

/**
 * The pinned route table, as observed on the frozen rules (classifyMemoryQueryShape cues, then
 * planTemporalQuery kind). "Where did I live before 2020?" is pinned as the classifiers give it.
 */
const PINNED: readonly (readonly [string, Rule])[] = [
  ["When did I move to Lisbon?", "temporal"],
  ["How long between my trip and the wedding?", "temporal"],
  ["Which cities have I visited?", "aggregate"],
  ["How many cities have I visited?", "aggregate"],
  ["Where did I live before 2020?", "temporal"],
  ["How many times did I move before 2020?", "temporal"],
  ["What is my dog's name?", "none"],
  ["What did I eat?", "none"],
  ['"Project Helios"', "none"],
  ['"my dog\'s name"', "none"],
  ["order-7f3a9c", "none"],
  ["ticket:ABC-1234", "none"]
];

afterEach(() => {
  vi.useRealTimers();
});

describe("memoryQuestionReasoningRoute (frozen question-type gate)", () => {
  it("routes the pinned questions by the frozen rule precedence", () => {
    const observed = PINNED.map(([q]) => [q, route(q).rule] as const);
    expect(observed).toEqual(PINNED);
    for (const [q, rule] of PINNED) {
      expect(route(q), q).toStrictEqual({ routed: rule !== "none", rule });
      expect(needsReasoning(q), q).toBe(rule !== "none");
    }
  });

  it("temporal wins over aggregate, and an as-of plan is shadowed by its own temporal date cue", () => {
    // Both cue families match: temporal is rule (1).
    expect(route("How many times did I move before 2020?")).toStrictEqual({ routed: true, rule: "temporal" });
    // Every planner state-as-of / event-range question names an explicit date, so rule (1) takes it first.
    expect(route("What held at 2020-01-01T00:00:00Z?")).toStrictEqual({ routed: true, rule: "temporal" });
    expect(route("What happened before 2020?")).toStrictEqual({ routed: true, rule: "temporal" });
  });

  it("reads the question text only: no clock dependence, deterministic across calls", () => {
    const at = (iso: string): Route[] => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(iso));
      const out = [...PINNED.map(([q]) => route(q)), route("What held at 2020-01-01T00:00:00Z?")];
      vi.useRealTimers();
      return out;
    };
    expect(at("1999-12-31T23:59:59Z")).toStrictEqual(at("2031-06-15T12:00:00Z"));
    expect(route("")).toStrictEqual({ routed: false, rule: "none" });
  });
});

describe('reasonBeforeAnswer: "question-type"', () => {
  const qt = { contextK: 10, reasonBeforeAnswer: "question-type" } as unknown as AnswerContextOptions;

  it("BYTE IDENTITY: the prompt equals the true prompt when routed and the OFF prompt when not", async () => {
    for (const extra of [{}, { answerFromRecalledEvidence: true }]) {
      for (const [text, rule] of PINNED) {
        const question = ask(text);
        const off = buildAnswerPrompt(question, ranked, corpus, { contextK: 10, ...extra });
        const always = buildAnswerPrompt(question, ranked, corpus, { contextK: 10, reasonBeforeAnswer: true, ...extra });
        const gated = buildAnswerPrompt(question, ranked, corpus, { ...qt, ...extra });
        const expected = rule === "none" ? off : always;
        expect(gated.prompt, text).toBe(expected.prompt);
        expect(sha256(gated.prompt), text).toBe(sha256(expected.prompt));
        expect(gated.finalAnswerLine, text).toBe(expected.finalAnswerLine);
        expect(gated.contextIds, text).toStrictEqual(expected.contextIds);
        expect(gated.contextK, text).toBe(expected.contextK);

        // The answerer path (through forwardAnswerOptions) sends the same bytes.
        const model = scripted("Reasoning here.\nAnswer: Lisbon");
        await answerQuestion(model, question, ranked, corpus, { ...qt, ...extra });
        expect(model.prompts.map(sha256), text).toStrictEqual([sha256(expected.prompt)]);
      }
    }
  });

  it("reasoningRoute is present, value-free, only for \"question-type\"", async () => {
    for (const [text, rule] of PINNED) {
      const question = ask(text);
      const attempt = await answerQuestion(scripted("Answer: Lisbon"), question, ranked, corpus, qt);
      expect(Object.hasOwn(attempt, "reasoningRoute"), text).toBe(true);
      const meta = (attempt as unknown as { reasoningRoute: Route }).reasoningRoute;
      expect(meta, text).toStrictEqual({ routed: rule !== "none", rule });
      expect(Object.keys(meta).sort(), text).toEqual(["routed", "rule"]);
      for (const other of [{ contextK: 10 }, { contextK: 10, reasonBeforeAnswer: true }, { contextK: 10, reasonBeforeAnswer: false }] as AnswerContextOptions[]) {
        const plain = await answerQuestion(scripted("Answer: Lisbon"), question, ranked, corpus, other);
        expect(Object.hasOwn(plain, "reasoningRoute"), text).toBe(false);
      }
    }
    // A routed reply is cut at its final Answer: line; an unrouted one is scored whole, as OFF.
    const routed = await answerQuestion(scripted("I moved in March 2019.\nAnswer: March 2019"), ask("When did I move to Lisbon?"), ranked, corpus, qt);
    expect(routed.answer).toBe("March 2019");
    const control = await answerQuestion(scripted("Rex"), ask("What is my dog's name?"), ranked, corpus, { contextK: 10 });
    const unrouted = await answerQuestion(scripted("Rex"), ask("What is my dog's name?"), ranked, corpus, qt);
    const { reasoningRoute, ...rest } = unrouted as typeof unrouted & { reasoningRoute?: Route };
    expect(reasoningRoute).toStrictEqual({ routed: false, rule: "none" });
    expect(rest).toStrictEqual(control);
  });

  it("OFF shapes (absent, false, \"yes\", inherited, accessor) are byte-identical to omitted and never run the getter", async () => {
    let invoked = 0;
    const variants: Record<string, () => AnswerContextOptions> = {
      absent: () => ({ contextK: 10 }),
      false: () => ({ contextK: 10, reasonBeforeAnswer: false }),
      yes: () => ({ contextK: 10, reasonBeforeAnswer: "yes" }) as unknown as AnswerContextOptions,
      upper: () => ({ contextK: 10, reasonBeforeAnswer: "Question-Type" }) as unknown as AnswerContextOptions,
      inherited: () => Object.assign(Object.create({ reasonBeforeAnswer: "question-type" }), { contextK: 10 }),
      accessor: () => Object.defineProperty({ contextK: 10 }, "reasonBeforeAnswer", {
        enumerable: true,
        get() {
          invoked += 1;
          return "question-type";
        }
      }) as AnswerContextOptions
    };
    for (const [text] of PINNED) {
      const question = ask(text);
      const omitted = { contextK: 10 } as AnswerContextOptions;
      const expectedPrompt = buildAnswerPrompt(question, ranked, corpus, omitted);
      const omittedModel = scripted("Reasoning.\nAnswer: Lisbon");
      const expectedAttempt = await answerQuestion(omittedModel, question, ranked, corpus, omitted);
      for (const [name, make] of Object.entries(variants)) {
        expect(buildAnswerPrompt(question, ranked, corpus, make()), `${name} ${text}`).toStrictEqual(expectedPrompt);
        const model = scripted("Reasoning.\nAnswer: Lisbon");
        expect(await answerQuestion(model, question, ranked, corpus, make()), `${name} ${text}`).toStrictEqual(expectedAttempt);
        expect(model.prompts, `${name} ${text}`).toEqual(omittedModel.prompts);
      }
    }
    expect(invoked).toBe(0);
  });

  it("forwardAnswerOptions forwards \"question-type\" as own data (enumerable or not)", async () => {
    const question = ask("When did I move to Lisbon?");
    const always = buildAnswerPrompt(question, ranked, corpus, { contextK: 10, reasonBeforeAnswer: true });
    const off = buildAnswerPrompt(question, ranked, corpus, { contextK: 10 });
    expect(always.prompt).not.toBe(off.prompt);
    const hidden = Object.defineProperty({ contextK: 10 }, "reasonBeforeAnswer", { value: "question-type", enumerable: false }) as AnswerContextOptions;
    for (const options of [qt, hidden]) {
      const model = scripted("Reasoning.\nAnswer: March");
      const attempt = await answerQuestion(model, question, ranked, corpus, options);
      expect(model.prompts).toStrictEqual([always.prompt]);
      expect(attempt.answer).toBe("March");
      expect((attempt as unknown as { reasoningRoute?: Route }).reasoningRoute).toStrictEqual({ routed: true, rule: "temporal" });
    }
  });
});
