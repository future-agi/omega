import { describe, expect, it } from "vitest";
import { memoryAnswerBasis, memoryAnswerContract, memoryRecallEvidenceNote } from "./memory-answer-contract.js";
import {
  DIRECT_ANSWERER_PROMPT,
  DIRECT_ANSWERER_PROMPT_GROUNDED,
  DIRECT_ANSWERER_PROMPT_RECOMMENDING,
  DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2,
  SUPPORTED_INFERENCE_ANSWERER_PROMPT
} from "./eval/answer-format.js";
import { answerQuestion, buildAnswerPrompt } from "./eval/answering.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./eval/types.js";

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "degree", sessionId: "s", timestamp: "2026-01-02", text: "Ari is studying policymaking for a degree." },
  { id: "food", sessionId: "s", timestamp: "2026-01-01", text: "Ari prefers chicken for dinner." },
  { id: "limits", sessionId: "s", timestamp: "2026-01-03", text: "Ari has twenty minutes and a small dinner budget." },
  { id: "excluded", sessionId: "s", timestamp: "2026-01-04", text: "Not in the selected context." }
];
const question = (text: string): MemoryEvalQuestion => ({
  id: "q", text, goldAnswer: "CONTROL_NOT_AN_INPUT", questionType: "CONTROL_TYPE", evidenceIds: ["excluded"]
});
const ranked = ["limits", "degree", "food", "excluded"];
const candidate = { contextK: 3, instruction: SUPPORTED_INFERENCE_ANSWERER_PROMPT };

// These are instruction/delivery tests, not claims about a model's generated answers or J.
describe("memory answer contract", () => {
  it("makes the new candidate a coherent shared policy, not an append to the historical refusal", () => {
    expect(SUPPORTED_INFERENCE_ANSWERER_PROMPT).toBe(`${memoryAnswerContract("question-sensitive")}\n`);
    expect(SUPPORTED_INFERENCE_ANSWERER_PROMPT).not.toContain("Use ONLY the memories below.");
    expect(SUPPORTED_INFERENCE_ANSWERER_PROMPT).not.toContain("If the memories do not contain the answer, say exactly");
    expect(SUPPORTED_INFERENCE_ANSWERER_PROMPT).not.toContain("do not explain your reasoning");
    expect(SUPPORTED_INFERENCE_ANSWERER_PROMPT).toContain("live question");
    expect(SUPPORTED_INFERENCE_ANSWERER_PROMPT).toContain("relevant remembered premises");
  });

  it("permits a qualified likely-field inference, but keeps precise biography unknown", () => {
    const inferred = buildAnswerPrompt(question("What field might Ari study?"), ranked, corpus, candidate).prompt;
    expect(inferred).toContain(corpus[0]!.text);
    expect(inferred).toContain("might/likely/would");
    expect(inferred).toContain("short, qualified inference or suggestion");
    expect(inferred).toContain("cite the remembered premise");
    for (const text of ["What is Ari's exact birthdate?", "How old is Ari?", "Would you tell me Ari's exact age?"]) {
      const factual = buildAnswerPrompt(question(text), ranked, corpus, candidate).prompt;
      expect(factual).toContain("Unsupported birthdates, ages, biography, locations and preferences remain unknown");
      expect(factual).toContain("A polite 'would you tell me' is still factual recall");
      expect(factual).toContain("no information available");
    }
    const explicit = memoryAnswerContract("factual-recall");
    expect(explicit).toContain("Mode: factual-recall. Do not offer speculative personal inferences or recommendations.");
    expect(explicit).not.toContain("you may offer a short, qualified inference or suggestion");
    expect(explicit).toContain("supported arithmetic");
  });

  it("carries both recommendation premises without endorsing the suggestion as a preference", () => {
    const prompt = buildAnswerPrompt(question("Can you suggest a quick cheap dinner for Ari?"), ranked, corpus, candidate).prompt;
    expect(prompt).toContain(corpus[1]!.text);
    expect(prompt).toContain(corpus[2]!.text);
    expect(prompt).toContain("use all relevant constraints");
    expect(prompt).toContain("never persist it as an endorsed user preference without explicit user confirmation");
    expect(memoryAnswerContract("supported-inference")).toContain("Factual subquestions still follow factual-recall rules");
  });

  it("permits public-knowledge transformations but does not fabricate source statements or event times", () => {
    const contract = memoryAnswerContract();
    expect(contract).toContain("city to country");
    expect(contract).toContain("not words the user said");
    expect(contract).toContain("source time is not automatically event time");
    expect(contract).toContain("preserve the supported precision");
    expect(contract).toContain("not the time the record was written");
  });

  it("does not equate nonempty recall with an answer or empty recall with an empty store", () => {
    expect(memoryRecallEvidenceNote(true)).toBe("Related evidence was recalled; it may not answer the live question.");
    expect(memoryRecallEvidenceNote(false)).toBe("No relevant memories were recalled by this search; this does not mean nothing is stored.");
    expect(memoryAnswerContract()).toContain("unrelated hits do not justify an answer");
  });

  it("projects source and assertion basis without confusing source time with write time", () => {
    expect(memoryAnswerBasis({ updatedAt: "2026-11-01", metadata: {
      source: { timestamp: "2026-01-02", speaker: "user" },
      fact: { assertionStatus: "asserted", sourceRecordIds: ["raw-1"], sourceTurnIds: ["turn-1"] }
    } })).toEqual({ basis: "derived", assertionStatus: "asserted", sourceTime: "2026-01-02", speaker: "user", sourceRecordIds: ["raw-1"], sourceTurnIds: ["turn-1"], written: "2026-11-01" });
    expect(memoryAnswerBasis({ updatedAt: "2026-11-01", metadata: { fact: { assertionStatus: "asserted" } } })).toEqual({ basis: "asserted", assertionStatus: "asserted", written: "2026-11-01" });
    expect(memoryAnswerBasis({ updatedAt: "2026-11-01", metadata: { fact: { assertionStatus: "hypothetical" }, source: { timestamp: 0 } } })).toEqual({ basis: "unknown", assertionStatus: "hypothetical", written: "2026-11-01" });
    expect(memoryAnswerBasis({ updatedAt: "2026-11-01" })).toEqual({ basis: "recorded", written: "2026-11-01" });
  });

  it("projects only three distinct verbatim support IDs from a legacy fifty-support fact", () => {
    const sourceRecordIds = Array.from({ length: 50 }, (_, index) => `raw-${index}`);
    const sourceTurnIds = Array.from({ length: 50 }, (_, index) => `turn-${index}`);
    const record = { updatedAt: "2026-11-01", metadata: { fact: {
      assertionStatus: "asserted", sourceRecordIds: ["", ...sourceRecordIds, "raw-0"],
      sourceTurnIds: [null, "turn-0", ...sourceTurnIds]
    } } };
    const before = JSON.stringify(record);
    expect(memoryAnswerBasis(record)).toEqual({ basis: "derived", written: "2026-11-01",
      assertionStatus: "asserted", sourceRecordIds: sourceRecordIds.slice(0, 3), sourceTurnIds: sourceTurnIds.slice(0, 3) });
    expect(JSON.stringify(record)).toBe(before);
  });

  it("keeps selected IDs, memory text, chronology, annotations and reference-date bytes identical", () => {
    for (const ordering of ["chronological", "legacy-string-compare"] as const) {
      for (const eventTimeResolution of ["off", "annotate", "phrase-only"] as const) {
        const options = { contextK: 3, ordering, eventTimeResolution, referenceDate: "2026-01-10" };
        const q = question("What might Ari study?");
        const control = buildAnswerPrompt(q, ranked, corpus, { ...options, instruction: DIRECT_ANSWERER_PROMPT_GROUNDED });
        const treatment = buildAnswerPrompt(q, ranked, corpus, { ...options, instruction: SUPPORTED_INFERENCE_ANSWERER_PROMPT });
        expect(treatment.contextIds).toEqual(control.contextIds);
        expect(treatment.contextIds).toEqual(["food", "degree", "limits"]);
        expect(treatment.prompt.slice(SUPPORTED_INFERENCE_ANSWERER_PROMPT.length)).toBe(control.prompt.slice(DIRECT_ANSWERER_PROMPT_GROUNDED.length));
        expect(treatment.prompt).not.toContain(corpus[3]!.text);
        const changedLabels = { ...q, goldAnswer: "DIFFERENT_GOLD", questionType: "DIFFERENT_TYPE", evidenceIds: [], abstention: true, meta: { category: 999 } };
        expect(buildAnswerPrompt(changedLabels, ranked, corpus, { ...options, instruction: SUPPORTED_INFERENCE_ANSWERER_PROMPT })).toEqual(treatment);
      }
    }
  });

  it("delivers the candidate through answerQuestion's existing instruction option", async () => {
    let delivered = "";
    const answer = await answerQuestion({ id: "capture", complete: async ({ prompt }) => {
      delivered = prompt;
      return "Public policy seems plausible given the policymaking degree premise.";
    } }, question("What field might Ari study?"), ranked, corpus, { ...candidate, typedResolutionBeforeRefusal: false });
    expect(delivered.startsWith(SUPPORTED_INFERENCE_ANSWERER_PROMPT)).toBe(true);
    expect(answer.contextIds).toEqual(["food", "degree", "limits"]);
    expect(answer.typedConversion).toBeUndefined();
  });

  it("preserves GROUNDED and both rejected RECOMMENDING controls, and GROUNDED still rebuilds the shipped-before prompt", () => {
    const preamble = [
      "You are answering a question using memories recalled from past conversations.",
      "Use ONLY the memories below. Do not invent names, dates, numbers or places that do not appear in them.",
      "If the memories do not contain the answer, say exactly: no information available."
    ];
    expect(DIRECT_ANSWERER_PROMPT_GROUNDED).toBe([...preamble,
      'Give the answer itself and nothing else. Do not restate the question, do not repeat its subject back, and do not explain your reasoning. Give a date or time as the calendar date it refers to, never as "yesterday" or "last week".', ""
    ].join("\n"));
    expect(DIRECT_ANSWERER_PROMPT).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    for (const control of [DIRECT_ANSWERER_PROMPT_RECOMMENDING, DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2]) {
      expect(control.split("\n").slice(0, 3)).toEqual(preamble);
      expect(control).toContain("giving one IS the answer");
    }
    // answerFromRecalledEvidence defaults OFF: omission preserves the shipped-before GROUNDED
    // prompt, including its refusal wording (eval/answering.ts:202-209).
    // The explicit GROUNDED instruction must rebuild those same default bytes.
    const evalDefault = buildAnswerPrompt(question("What is recorded?"), [], corpus, { contextK: 3 }).prompt;
    const control = buildAnswerPrompt(question("What is recorded?"), [], corpus, { contextK: 3, instruction: DIRECT_ANSWERER_PROMPT_GROUNDED }).prompt;
    expect(control.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
    expect(evalDefault).toBe(control);
    expect(evalDefault).toContain("If the memories do not contain the answer, say exactly");
    expect(evalDefault).toContain("say exactly: no information available");
    expect(evalDefault.split("\n").slice(0, 2)).toEqual(preamble.slice(0, 2));
  });
});
