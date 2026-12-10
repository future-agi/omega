/**
 * THE PRE-REFUSAL SEAM, wired into the answering path — the three proofs the flip's commit 1 owes.
 *
 * The seam has existed and been measured for two passes without ever being reachable from the
 * product's answering path. Commit 1 wires it with `DEFAULT_TYPED_RESOLUTION_BEFORE_REFUSAL = false`,
 * so the flip (F5) is one byte and is auditable as a seam-only change. These tests are the registered
 * W6/W7/W8 cells of GATE3-WITHDRAWAL-AND-SEAM-WIRING-2026-08-11.md:
 *
 *   W6  flag OFF is byte-identical — on an answer the seam WOULD convert.
 *   W7  flag ON is a no-op on anything that is not a STRICT refusal.
 *   W8  flag ON converts a strict refusal, and records what it cited.
 */
import { describe, expect, it } from "vitest";
import { answerQuestion, DEFAULT_TYPED_RESOLUTION_BEFORE_REFUSAL } from "./answering.js";
import { refusalShape } from "./abstention-contract.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

/** A model that returns one canned answer, so the only variable is the seam. */
const canned = (answer: string): JudgeModel => ({
  id: "canned",
  complete: async () => answer
});

/** A resolvable fact supersession: same slot, two states, both within the slot-shape bound. */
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
const REFUSAL = "no information available.";
const options = { contextK: 10 } as const;

describe("the pre-refusal seam, wired into the answering path", () => {
  it("ships ON — flipped at F5 (FLIP-PREREQUISITE-REREGISTRATION-2026-08-11, F1-F4 green), one named place", () => {
    expect(DEFAULT_TYPED_RESOLUTION_BEFORE_REFUSAL).toBe(true);
  });

  it("W6 — flag OFF (now explicit, the default flipped) returns the model's own refusal untouched, on an answer the seam WOULD convert", async () => {
    expect(refusalShape(REFUSAL).strict).toBe(true);
    const off = await answerQuestion(canned(REFUSAL), question, ranked, corpus, {
      ...options,
      typedResolutionBeforeRefusal: false
    });
    expect(off.answer).toBe(REFUSAL);
    // The record must carry NO new key, so a flag-off attempt is byte-identical to a published one.
    expect(Object.prototype.hasOwnProperty.call(off, "typedConversion")).toBe(false);
    // Proof the guard is what suppressed it, not an unresolvable corpus: the same inputs DO convert.
    const on = await answerQuestion(canned(REFUSAL), question, ranked, corpus, {
      ...options,
      typedResolutionBeforeRefusal: true
    });
    expect(on.answer).not.toBe(REFUSAL);
  });

  it("W7 — flag ON is a no-op on an answer that is not a strict refusal", async () => {
    const answered = "Your monthly rent is 2100 usd.";
    expect(refusalShape(answered).strict).toBe(false);
    const off = await answerQuestion(canned(answered), question, ranked, corpus, options);
    const on = await answerQuestion(canned(answered), question, ranked, corpus, {
      ...options,
      typedResolutionBeforeRefusal: true
    });
    expect(on.answer).toBe(answered);
    expect(on).toEqual(off);
  });

  it("W8 — flag ON converts a strict refusal and records the law and what it cited", async () => {
    const on = await answerQuestion(canned(REFUSAL), question, ranked, corpus, {
      ...options,
      typedResolutionBeforeRefusal: true
    });
    expect(on.answer).toContain("2100");
    // A supersession narration must quote the state it superseded, not only the winner.
    expect(on.answer).toContain("1800");
    expect(on.typedConversion?.law).toBe("latest-valid");
    expect([...(on.typedConversion?.citedIds ?? [])].sort()).toEqual(["m1", "m2"]);
  });

  it("reads ONLY the items this prompt carried, never the whole corpus", async () => {
    // contextK = 1 puts a single item in the prompt, so no conflict exists in what the model saw and
    // the seam must refuse — even though the corpus as a whole contains a resolvable one.
    const on = await answerQuestion(canned(REFUSAL), question, ranked, corpus, {
      contextK: 1,
      typedResolutionBeforeRefusal: true
    });
    expect(on.answer).toBe(REFUSAL);
    expect(on.typedConversion).toBeUndefined();
  });
});
