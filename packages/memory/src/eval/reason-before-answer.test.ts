import { describe, expect, it } from "vitest";
import { isAbstention } from "./jscore-arm.js";
import { answerQuestion, buildAnswerPrompt, PLAIN_ANSWERER_PROMPT, type AnswerContextOptions } from "./answering.js";
import { containsGuessLicence } from "./abstention-contract.js";
import { DIRECT_ANSWERER_PROMPT_EVIDENCE, DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE, DIRECT_ANSWERER_PROMPT_GROUNDED } from "./answer-format.js";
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
  { id: "m1", text: "my monthly rent is 1800 usd", sessionId: "s1", timestamp: "2026-01-10" },
  { id: "m2", text: "my monthly rent is 2100 usd", sessionId: "s2", timestamp: "2026-07-22" }
];
const question: MemoryEvalQuestion = {
  id: "q1",
  text: "What is my monthly rent?",
  goldAnswer: "2100 usd",
  questionType: "knowledge-update",
  evidenceIds: ["m2"]
};
const ranked = ["m1", "m2"];
const on = { contextK: 10, reasonBeforeAnswer: true } as AnswerContextOptions;
const REASON = "First reason briefly over the memories";
const FINAL_LINE = 'then write the final answer on a last line that starts with "Answer:" and holds the answer itself and nothing else.';
const FINAL_ABSTENTION = "When no memory supports an answer, that last line is: Answer: no information available.";

/** The memory lines of a prompt, exactly as the answerer saw them. */
function memoryLines(prompt: string): string {
  return prompt.slice(prompt.indexOf("Memories"), prompt.lastIndexOf("\nQuestion: "));
}

describe("reasonBeforeAnswer (opt-in)", () => {
  it("reasonBeforeAnswer asks for reasoning then a final Answer line, and only the final line is scored", async () => {
    const off = buildAnswerPrompt(question, ranked, corpus, { contextK: 10 });
    const built = buildAnswerPrompt(question, ranked, corpus, on);
    expect(built.finalAnswerLine).toBe(true);
    expect(off.finalAnswerLine).toBe(false);
    expect(built.prompt).toContain(REASON);
    expect(built.prompt).toContain(FINAL_LINE);
    expect(built.prompt).toContain(FINAL_ABSTENTION);
    // The grounded instruction's "do not explain your reasoning" is the line replaced, nothing else.
    expect(built.prompt).not.toContain("do not explain your reasoning");
    const offLines = off.prompt.split("\n");
    const onLines = built.prompt.split("\n");
    expect(onLines.slice(0, 3)).toEqual(offLines.slice(0, 3));
    expect(onLines[3]).toContain('Give a date or time as the calendar date it refers to, never as "yesterday" or "last week".');
    expect(memoryLines(built.prompt)).toBe(memoryLines(off.prompt));
    expect(built.contextIds).toEqual(off.contextIds);
    expect(built.contextK).toBe(off.contextK);
    expect(containsGuessLicence(built.prompt)).toBeUndefined();

    const reply = "The 2026-07-22 memory is the latest and says the rent is 2100 usd; the January one is older.\nAnswer: 2100 usd";
    const model = scripted(reply);
    const attempt = await answerQuestion(model, question, ranked, corpus, on);
    expect(model.prompts).toEqual([built.prompt]);
    expect(attempt.answer).toBe("2100 usd");
    expect(attempt.looksTruncated).toBe(false);
    expect(Object.hasOwn(attempt, "typedConversion")).toBe(false);
  });

  it("a reasoning paragraph that contains a refusal phrase does not make the answer an abstention when the final line answers", async () => {
    for (const reasoning of ["no information available.", "There is no information available about the old lease, but the July memory gives the rent."]) {
      const model = scripted(`${reasoning}\nAnswer: 2100 usd`);
      const attempt = await answerQuestion(model, question, ranked, corpus, { ...on, citedRecheck: true });
      expect(attempt.answer).toBe("2100 usd");
      expect(isAbstention(attempt.answer)).toBe(false);
      expect(model.prompts).toHaveLength(1);
      expect(Object.hasOwn(attempt, "citedRecheck")).toBe(false);
      expect(Object.hasOwn(attempt, "typedConversion")).toBe(false);
    }
  });

  it("a final-line abstention is still an abstention, and the cited recheck reads only the final line", async () => {
    const options = { ...on, citedRecheck: true, typedResolutionBeforeRefusal: false } as AnswerContextOptions;
    const control = scripted("no information available", "no quote");
    const controlAttempt = await answerQuestion(control, question, ranked, corpus, { contextK: 10, citedRecheck: true, typedResolutionBeforeRefusal: false });
    // Reasoning that names an answer does not rescue a final-line refusal.
    const model = scripted("The memories mention 2100 usd, but for a different flat.\nAnswer: no information available.", "no quote");
    const attempt = await answerQuestion(model, question, ranked, corpus, options);
    expect(attempt.answer).toBe("no information available.");
    expect(isAbstention(attempt.answer)).toBe(true);
    expect(model.prompts).toHaveLength(2);
    expect(attempt.citedRecheck).toStrictEqual(controlAttempt.citedRecheck);
    // The recheck is built from the memories, never from the reasoning the first reply carried.
    expect(model.prompts[1]).toBe(control.prompts[1]);
    expect(model.prompts[1]).not.toContain("different flat");
  });

  it("reasonBeforeAnswer OFF, false, a string, inherited or a throwing accessor is byte-identical to omitted", async () => {
    let invoked = 0;
    const variants: Record<string, () => AnswerContextOptions> = {
      false: () => ({ contextK: 10, reasonBeforeAnswer: false }),
      string: () => ({ contextK: 10, reasonBeforeAnswer: "true" }) as unknown as AnswerContextOptions,
      inherited: () => Object.assign(Object.create({ reasonBeforeAnswer: true }), { contextK: 10 }),
      accessor: () => Object.defineProperty({ contextK: 10 }, "reasonBeforeAnswer", {
        enumerable: true,
        get() {
          invoked += 1;
          throw new Error("reasonBeforeAnswer getter invoked");
        }
      }) as AnswerContextOptions
    };
    const reply = "The latest memory says 2100 usd.\nAnswer: 2100 usd";
    for (const extra of [{}, { citedRecheck: true, typedResolutionBeforeRefusal: false }, { answerFromRecalledEvidence: true }, { instruction: DIRECT_ANSWERER_PROMPT_GROUNDED }]) {
      const omitted = { contextK: 10, ...extra } as AnswerContextOptions;
      const expectedPrompt = buildAnswerPrompt(question, ranked, corpus, omitted);
      const omittedModel = scripted(reply, "no quote");
      const expectedAttempt = await answerQuestion(omittedModel, question, ranked, corpus, omitted);
      for (const [name, make] of Object.entries(variants)) {
        const withExtra = (): AnswerContextOptions => Object.assign(make(), extra);
        expect(buildAnswerPrompt(question, ranked, corpus, withExtra()), name).toStrictEqual(expectedPrompt);
        const model = scripted(reply, "no quote");
        expect(await answerQuestion(model, question, ranked, corpus, withExtra()), name).toStrictEqual(expectedAttempt);
        expect(model.prompts, name).toEqual(omittedModel.prompts);
      }
    }
    expect(invoked).toBe(0);
  });

  it("composes with questionEventOffset: offsets still appear on memory lines, and the final line is parsed", async () => {
    const q: MemoryEvalQuestion = { id: "q", text: "When did Ana visit Lisbon?", goldAnswer: "29 February 2024", questionType: "temporal", evidenceIds: ["visit"] };
    const memories: MemoryEvalCorpusItem[] = [
      { id: "visit", sessionId: "visit", text: "Ana: I visited Lisbon yesterday.", timestamp: "2024-03-01T00:30:00+14:00" },
      { id: "note", sessionId: "note", text: "Ana: I packed my bag.", timestamp: "2024-02-28" }
    ];
    const ids = memories.map((m) => m.id);
    const leapOffset = ' [question offset: "yesterday" = -4 calendar days (before question date)]';
    const offsetOnly = { contextK: 2, eventTimeResolution: "annotate", referenceDate: "2024/03/04", questionEventOffset: true } as AnswerContextOptions;
    const both = { ...offsetOnly, reasonBeforeAnswer: true } as AnswerContextOptions;
    const control = buildAnswerPrompt(q, ids, memories, offsetOnly);
    const built = buildAnswerPrompt(q, ids, memories, both);
    expect(control.prompt).toContain(leapOffset);
    expect(built.prompt).toContain(`Ana: I visited Lisbon yesterday. [dates: "yesterday" = 29 February 2024]${leapOffset}`);
    expect(memoryLines(built.prompt)).toBe(memoryLines(control.prompt));
    // The offset header still replaces the plain date line.
    expect(built.prompt.split("\n")[built.prompt.split("\n").indexOf("Memories, oldest first:") - 1]).toBe(control.prompt.split("\n")[control.prompt.split("\n").indexOf("Memories, oldest first:") - 1]);
    expect(built.prompt).toContain(REASON);
    expect(built.finalAnswerLine).toBe(true);

    const model = scripted("The visit memory is stamped 1 March 2024 and says yesterday, which the bracket resolves.\n**Answer:** 29 February 2024");
    const attempt = await answerQuestion(model, q, ids, memories, both);
    expect(model.prompts).toEqual([built.prompt]);
    expect(attempt.answer).toBe("29 February 2024");

    // An explicit instruction keeps its own text, with the reasoning step added after it.
    const instruction = "Use only these memories. If unknown, say no information available.";
    const custom = buildAnswerPrompt(q, ids, memories, { ...both, instruction });
    expect(custom.prompt.startsWith(`${instruction}\n`)).toBe(true);
    expect(custom.prompt).toContain(REASON);
    expect(custom.prompt).toContain(leapOffset);
    expect(custom.finalAnswerLine).toBe(true);
  });

  it("composes with answerFromRecalledEvidence: the evidence contract stays and gains the reasoning step", () => {
    const built = buildAnswerPrompt(question, ranked, corpus, { ...on, answerFromRecalledEvidence: true });
    const evidence = buildAnswerPrompt(question, ranked, corpus, { contextK: 10, answerFromRecalledEvidence: true });
    expect(evidence.prompt.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE)).toBe(true);
    const evidenceLines = DIRECT_ANSWERER_PROMPT_EVIDENCE.split("\n");
    expect(built.prompt.split("\n").slice(0, 3)).toEqual(evidenceLines.slice(0, 3));
    expect(built.prompt).toContain(REASON);
    expect(built.prompt).not.toContain("do not explain your reasoning");
    expect(built.evidenceGate).toBe(evidence.evidenceGate);
    expect(built.finalAnswerLine).toBe(true);
  });

  it("the pre-refusal seam reads only the final line: a reasoned answer is never converted, a final-line refusal still is", async () => {
    const answered = await answerQuestion(scripted("no information available.\nAnswer: 1800 usd"), question, ranked, corpus, on);
    expect(answered.answer).toBe("1800 usd");
    expect(Object.hasOwn(answered, "typedConversion")).toBe(false);
    const refused = await answerQuestion(scripted("The rent changed twice.\nAnswer: no information available"), question, ranked, corpus, on);
    const control = await answerQuestion(scripted("no information available"), question, ranked, corpus, { contextK: 10 });
    expect(refused.answer).toBe(control.answer);
    expect(refused.typedConversion).toStrictEqual(control.typedConversion);
  });

  it("the plain instruction loses its no-reasoning line, and the enumerate route is used unchanged", () => {
    const plain = buildAnswerPrompt(question, ranked, corpus, { ...on, instruction: PLAIN_ANSWERER_PROMPT });
    expect(plain.prompt).not.toMatch(/do not explain your reasoning/i);
    expect(plain.prompt).toContain(REASON);
    expect(plain.prompt.split("\n").slice(0, 3)).toEqual(PLAIN_ANSWERER_PROMPT.split("\n").slice(0, 3));
    const count: MemoryEvalQuestion = { ...question, id: "count", text: "How many times did my rent change?" };
    const enumerate = buildAnswerPrompt(count, ranked, corpus, { contextK: 10, answerFromRecalledEvidence: true });
    expect(enumerate.prompt.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE_ENUMERATE)).toBe(true);
    expect(buildAnswerPrompt(count, ranked, corpus, { ...on, answerFromRecalledEvidence: true })).toStrictEqual(enumerate);
  });
});
