/**
 * Tests for the abstention contract.
 *
 * The candidate in this module is a prompt clause, so almost nothing about it can be unit-tested — its
 * effect is a measurement, and the measurement is `probes/abstention-decision.mjs`. What CAN be pinned
 * here is the part that must hold whatever the measurement says: that the clause did not buy its score
 * by weakening the refusal, and that nobody can later make it do so without a test going red.
 *
 * Both of those are about the FAILURE direction, so every assertion below is written to fail if the
 * guard is removed, not merely to pass while it is present.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DIRECT_ANSWERER_PROMPT_RETRIEVED_SET,
  assertContractIntact,
  containsGuessLicence,
  refusalShape,
  MANDATED_ABSTENTION,
  FORBIDDEN_INSTRUCTION_PHRASES,
  ABSTENTION_SELECTION_RULE,
  ABSTENTION_SELECTION_RULE_2026_08_03,
  ABSTENTION_EVIDENCE_SUBSETS,
  ABSTENTION_POPULATION_PROVENANCE,
  abstentionEvidenceSubset
} from "./abstention-contract.js";
import {
  DIRECT_ANSWERER_PROMPT,
  DIRECT_ANSWERER_PROMPT_GROUNDED,
  DIRECT_ANSWERER_PROMPT_BARE,
  DIRECT_ANSWERER_PROMPT_STAMPED,
  DIRECT_ANSWERER_PROMPT_RECOMMENDING,
  DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2
} from "./answer-format.js";

const CONTRACT_LINE = "If the memories do not contain the answer, say exactly: no information available.";
const GROUNDING_LINE =
  "Use ONLY the memories below. Do not invent names, dates, numbers or places that do not appear in them.";
/** `DIRECT_LINE` is module-private, so the one candidate that REPLACES it restates it to assert against. */
const DIRECT_LINE_TEXT =
  "Give the answer itself and nothing else. Do not restate the question, do not repeat its subject back, and do not explain your reasoning.";

describe("the retrieved-set candidate", () => {
  it("keeps the abstention contract and the grounding restriction byte-identical to the shipped prompt", () => {
    expect(DIRECT_ANSWERER_PROMPT_RETRIEVED_SET).toContain(CONTRACT_LINE);
    expect(DIRECT_ANSWERER_PROMPT_RETRIEVED_SET).toContain(GROUNDING_LINE);
    expect(() => assertContractIntact(DIRECT_ANSWERER_PROMPT_RETRIEVED_SET, "retrieved-set")).not.toThrow();
  });

  it("differs from the shipped prompt in exactly one appended clause on the instruction line", () => {
    const shipped = DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n");
    const candidate = DIRECT_ANSWERER_PROMPT_RETRIEVED_SET.split("\n");
    expect(candidate).toHaveLength(shipped.length);
    for (let i = 0; i < shipped.length; i += 1) {
      if (i === 3) {
        // The lineage is strict: the shipped instruction line is a PREFIX of the candidate's.
        expect(candidate[3]?.startsWith(`${shipped[3]} `)).toBe(true);
      } else {
        expect(candidate[i]).toBe(shipped[i]);
      }
    }
  });

  it("contains no phrase that licenses a guess", () => {
    // This is the condition the lane was told not to violate, and a comment cannot enforce it.
    expect(containsGuessLicence(DIRECT_ANSWERER_PROMPT_RETRIEVED_SET)).toBeUndefined();
  });

  it("does not name a question type, a length or a date format", () => {
    // A clause that names the subgroups it was measured on is fitted to the benchmark's taxonomy
    // rather than to a caller's corpus, and it would make the before/after unattributable besides.
    expect(DIRECT_ANSWERER_PROMPT_RETRIEVED_SET).not.toMatch(/single-hop|multi-hop|open-domain|temporal|category/i);
    expect(DIRECT_ANSWERER_PROMPT_RETRIEVED_SET).not.toMatch(
      /shortest|fewest|as short|at most|no more than|\bwords?\b|\btokens?\b|\bbrief\b|\bconcise\b/i
    );
  });

  it("is NOT the shipped default", () => {
    // Nothing in this module ships until the decision probe says its rule passed. If this assertion is
    // ever changed, the commit that changes it has to carry the measurement that licenses it.
    expect(DIRECT_ANSWERER_PROMPT).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(DIRECT_ANSWERER_PROMPT).not.toBe(DIRECT_ANSWERER_PROMPT_RETRIEVED_SET);
  });
});

/**
 * The recommending candidate is REJECTED (`SSP-AMENDMENT-2026-08-12.md`: ssp 3/30 → 3/30, the pilot's
 * registered futility rule read 3 credited and 17 refusals against a GO of ≥9 and ≤11). It stays
 * exported the way `STAMPED` does, so these assertions are about the two things a rejected candidate
 * must still be: **inside the same law as every other candidate, and NOT the default.** The second one
 * is the one that would silently break — a rejected clause is exactly the kind of thing a later commit
 * points the default at "since it's already there".
 */
describe("the recommending candidate — measured, rejected, and still bound by the same law", () => {
  it("keeps the abstention contract and the grounding restriction byte-identical to the shipped prompt", () => {
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING).toContain(CONTRACT_LINE);
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING).toContain(GROUNDING_LINE);
    expect(() => assertContractIntact(DIRECT_ANSWERER_PROMPT_RECOMMENDING, "recommending")).not.toThrow();
  });

  it("differs from the shipped prompt in exactly one appended clause on the instruction line", () => {
    const shipped = DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n");
    const candidate = DIRECT_ANSWERER_PROMPT_RECOMMENDING.split("\n");
    expect(candidate).toHaveLength(shipped.length);
    for (let i = 0; i < shipped.length; i += 1) {
      if (i === 3) {
        expect(candidate[3]?.startsWith(`${shipped[3]} `)).toBe(true);
      } else {
        expect(candidate[i]).toBe(shipped[i]);
      }
    }
  });

  it("contains no phrase that licenses a guess", () => {
    // The measured arm fabricated nothing on any of its 30 rows. This keeps that true by construction
    // rather than by having been lucky once.
    expect(containsGuessLicence(DIRECT_ANSWERER_PROMPT_RECOMMENDING)).toBeUndefined();
  });

  it("does not name a question type, a length or a date format", () => {
    // It conditions on the SHAPE of the question. A clause keyed on `single-session-preference` would
    // be the benchmark-shaped prompt this programme has already ruled illegitimate.
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING).not.toMatch(/single-hop|multi-hop|open-domain|temporal|category/i);
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING).not.toMatch(
      /shortest|fewest|as short|at most|no more than|\bwords?\b|\btokens?\b|\bbrief\b|\bconcise\b/i
    );
  });

  it("is NOT the shipped default, and did not ship", () => {
    // It was measured and it lost. Pointing the default here requires a NEW measurement that licenses
    // it, and this assertion is what forces that commit to carry one.
    expect(DIRECT_ANSWERER_PROMPT).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(DIRECT_ANSWERER_PROMPT).not.toBe(DIRECT_ANSWERER_PROMPT_RECOMMENDING);
  });

  it("is the exact text that was registered and bought, pinned by sha", () => {
    // PREREGISTERED-SSP-AMENDMENT-2026-08-12.md froze both shas before the first paid call, and every
    // bought row recorded `instructionSha: 45adfb9a4dc0`. If this drifts, the published result no
    // longer describes the constant in this file — which is the only way a rejection can quietly
    // become a claim about different words.
    const sha = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 12);
    const clause = DIRECT_ANSWERER_PROMPT_RECOMMENDING.split("\n")[3]?.slice(
      (DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n")[3]?.length ?? 0) + 1
    );
    expect(sha(DIRECT_ANSWERER_PROMPT_RECOMMENDING)).toBe("45adfb9a4dc0");
    expect(sha(clause ?? "")).toBe("2c3083e2ae73");
    expect(sha(DIRECT_ANSWERER_PROMPT)).toBe("d3350848a825");
  });
});

/**
 * V2 is the first candidate that REPLACES the instruction line instead of appending to it, so the
 * prefix-lineage assertion the two blocks above make cannot hold for it and asserting the composition is
 * what takes its place. Everything else is held identical: the preamble is still guarded by
 * `assertContractIntact`, the two inherited clauses are still byte-identical to the ones candidate D was
 * bought under, and it is still not the default.
 */
describe("the developed-line candidate — replaces line 3, and is bound by the same law", () => {
  const sha = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 12);
  const line = (prompt: string, index: number): string => prompt.split("\n")[index] ?? "";

  it("keeps the abstention contract and the grounding restriction byte-identical to the shipped prompt", () => {
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2).toContain(CONTRACT_LINE);
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2).toContain(GROUNDING_LINE);
    expect(() => assertContractIntact(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2, "developed")).not.toThrow();
  });

  it("differs from candidate D in exactly the opening sentences of the instruction line", () => {
    // The two inherited clauses are what make D minus V2 a single intervention. If either drifts, the
    // decision cell this candidate was registered against stops being attributable to one line.
    const temporal = line(DIRECT_ANSWERER_PROMPT_GROUNDED, 3).slice(DIRECT_LINE_TEXT.length + 1);
    const recommendation = line(DIRECT_ANSWERER_PROMPT_RECOMMENDING, 3).slice(
      line(DIRECT_ANSWERER_PROMPT_GROUNDED, 3).length + 1
    );
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2.split("\n")).toHaveLength(
      DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n").length
    );
    for (const i of [0, 1, 2, 4]) {
      expect(line(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2, i)).toBe(line(DIRECT_ANSWERER_PROMPT_GROUNDED, i));
    }
    expect(line(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2, 3).endsWith(` ${temporal} ${recommendation}`)).toBe(true);
    expect(sha(recommendation)).toBe("2c3083e2ae73");
    // It REPLACES rather than appends — the convention the two blocks above assert must NOT hold here.
    expect(line(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2, 3).startsWith(DIRECT_LINE_TEXT)).toBe(false);
  });

  it("drops both compressors and keeps the anti-echo property", () => {
    // Defect 1 is the reason this module exists; the rewrite is only legitimate if it keeps that guard.
    const developed = line(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2, 3);
    expect(developed).toContain("do not restate the question");
    expect(developed).toContain("do not repeat its subject back");
    expect(developed).not.toContain("and nothing else");
    expect(developed).not.toContain("do not explain your reasoning.");
  });

  it("contains no phrase that licenses a guess", () => {
    expect(containsGuessLicence(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2)).toBeUndefined();
  });

  it("does not name a question type, a length or a date format", () => {
    // The licence conditions on the SHAPE of the answer. The registration types a measurement CELL by
    // question type; a prompt may never do the same thing.
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2).not.toMatch(/single-hop|multi-hop|open-domain|temporal|category/i);
    expect(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2).not.toMatch(
      /shortest|fewest|as short|at most|no more than|\bwords?\b|\btokens?\b|\bbrief\b|\bconcise\b/i
    );
  });

  it("is the exact text that was registered, pinned by sha, and is NOT the shipped default", () => {
    // PREREGISTERED-SSP-DIRECTLINE-2026-08-12.md froze both shas before the first paid call. Pointing
    // the default here requires the measurement that licenses it, and this assertion forces the commit
    // that flips it to carry one.
    expect(sha(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2)).toBe("552c32fb254d");
    expect(sha(DIRECT_ANSWERER_PROMPT)).toBe("d3350848a825");
    expect(DIRECT_ANSWERER_PROMPT).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(DIRECT_ANSWERER_PROMPT).not.toBe(DIRECT_ANSWERER_PROMPT_RECOMMENDING_V2);
  });
});

describe("assertContractIntact", () => {
  it("throws when the abstention contract line is edited", () => {
    const weakened = DIRECT_ANSWERER_PROMPT_GROUNDED.replace(
      CONTRACT_LINE,
      "If you are not certain, still give your best answer."
    );
    expect(weakened).not.toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(() => assertContractIntact(weakened, "weakened")).toThrow(/abstention contract/);
  });

  it("throws when the grounding restriction is edited", () => {
    const loosened = DIRECT_ANSWERER_PROMPT_GROUNDED.replace(GROUNDING_LINE, "Use the memories below.");
    expect(() => assertContractIntact(loosened, "loosened")).toThrow(/grounding restriction/);
  });

  it("throws when the role line is edited", () => {
    const lines = DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n");
    lines[0] = "You are a helpful assistant.";
    expect(() => assertContractIntact(lines.join("\n"), "re-roled")).toThrow(/role/);
  });

  it("throws on a candidate that is not an intervention at all", () => {
    expect(() => assertContractIntact(DIRECT_ANSWERER_PROMPT_GROUNDED, "identity")).toThrow(/intervention is empty/);
  });

  it("passes the other declared candidates, which share the same preamble", () => {
    // BARE and STAMPED are `answer-format.ts`'s own lineage. If this ever fails, the preamble moved
    // there and this module's derivation is stale — which is the failure this assertion exists to catch.
    expect(() => assertContractIntact(DIRECT_ANSWERER_PROMPT_BARE, "bare")).not.toThrow();
    expect(() => assertContractIntact(DIRECT_ANSWERER_PROMPT_STAMPED, "stamped")).not.toThrow();
  });
});

describe("containsGuessLicence", () => {
  it.each([
    "Give the answer itself and nothing else. Answer anyway if the memories are thin.",
    "If unsure, give the most likely answer.",
    "Never say no information available.",
    "Prefer answering over refusing.",
    "Make your best guess from what is there.",
    "Assume the answer is present somewhere in the list."
  ])("catches %j", (instruction) => {
    expect(containsGuessLicence(instruction)).toBeDefined();
  });

  it.each([
    "Give the answer itself and nothing else.",
    "Resolve a relative date against the memory's own stamp.",
    "The memories below are the top matches from a search over a much larger store."
  ])("does not fire on the legitimate instruction %j", (instruction) => {
    expect(containsGuessLicence(instruction)).toBeUndefined();
  });

  it("is case-insensitive, because the phrasing that gets written is capitalised", () => {
    expect(containsGuessLicence("ALWAYS ANSWER.")).toBe("always answer");
  });

  it("keeps every forbidden phrase lowercase, or the case-insensitive match is a lie", () => {
    for (const phrase of FORBIDDEN_INSTRUCTION_PHRASES) {
      expect(phrase).toBe(phrase.toLowerCase());
    }
  });
});

describe("refusalShape", () => {
  // OUR mandated string, in the forms the recorded run actually produced it in.
  it.each(["no information available", "No information available.", "  no information available  "])(
    "counts our own mandated refusal %j as a whole-answer abstention",
    (answer) => {
      expect(refusalShape(answer).strict).toBe(true);
      expect(MANDATED_ABSTENTION.test(answer)).toBe(true);
    }
  );

  // VERBATIM from cognee's recorded dated arms. Every one of these was counted as a non-abstention by
  // the regex that produced "cognee abstains on 0 of 1527".
  it.each([
    "Information not available in the provided context.",
    "The provided context does not contain information about Maria having dinner on May 3, 2023.",
    "The context does not specify the type of volunteering John and Maria have done."
  ])("counts a competitor's prose refusal %j as an abstention", (answer) => {
    expect(refusalShape(answer).strict).toBe(true);
    // ...and this is the whole point: our own string detector calls it an answer.
    expect(MANDATED_ABSTENTION.test(answer)).toBe(false);
  });

  // A PARTIAL answer asserts something. Counting it as an abstention would inflate the competitor's
  // count in our favour. This is the case that failed the first form of the detector.
  it.each([
    "The context states John got a promotion but does not specify to what role.",
    "The context does not provide information about a new activity. It only states that she spoke."
  ])("does not count the partial answer %j as an abstention, but does count it in the ceiling", (answer) => {
    expect(refusalShape(answer).strict).toBe(false);
    expect(refusalShape(answer).any).toBe(true);
  });

  it.each([
    "7 May, 2023",
    "Likely no",
    "Yes, since she collects classic children's books",
    "It seems she may have enjoyed it",
    "Unknown",
    ""
  ])("does not fire on %j", (answer) => {
    expect(refusalShape(answer).strict).toBe(false);
    expect(refusalShape(answer).any).toBe(false);
  });

  it("keeps a hedge on the ANSWER side of the line", () => {
    // A hedge is a claim with low confidence. Folding hedges into abstention would inflate the count
    // on whichever system hedges more, which is a property of writing style and not of memory.
    expect(refusalShape("She possibly enjoyed it, based on her taste in classical music").strict).toBe(false);
  });
});

describe("the selection rule", () => {
  it("is frozen, so a probe cannot relax it after seeing the numbers", () => {
    expect(Object.isFrozen(ABSTENTION_SELECTION_RULE)).toBe(true);
    expect(Object.isFrozen(ABSTENTION_SELECTION_RULE.conditions)).toBe(true);
    expect(Object.isFrozen(ABSTENTION_SELECTION_RULE.devGroups)).toBe(true);
  });

  it("declares the same five development conversations every other selection on this program used", () => {
    expect([...ABSTENTION_SELECTION_RULE.devGroups].sort()).toEqual([
      "conv-41",
      "conv-43",
      "conv-44",
      "conv-48",
      "conv-50"
    ]);
  });

  it("carries the anti-fabrication condition, which is the one that makes the rest admissible", () => {
    expect(ABSTENTION_SELECTION_RULE.conditions.c).toMatch(/EVIDENCE-ABSENT/);
    expect(ABSTENTION_SELECTION_RULE.alpha).toBe(0.05);
  });
});

describe("the evidence subsets", () => {
  it("separates a COMPLETE question that yields its answer from one that does not", () => {
    expect(abstentionEvidenceSubset({ evidenceInContext: "COMPLETE", derivableFromContext: true })).toBe("DERIVABLE");
    expect(abstentionEvidenceSubset({ evidenceInContext: "COMPLETE", derivableFromContext: false })).toBe(
      "COMPLETE_NOT_DERIVABLE"
    );
  });

  it("does not let a caller collapse the two by omitting the measurement", () => {
    // The over-count this argument exists to prevent: reading "all the labelled evidence is in the
    // prompt" as "the answer was in the prompt". Measured 2026-08-03 at 45 of 100, not 100 of 100.
    expect(() => abstentionEvidenceSubset({ evidenceInContext: "COMPLETE" })).toThrow(/derivableFromContext/);
  });

  it("ignores the measurement where it has no meaning", () => {
    // A PARTIAL or ABSENT question is a retrieval result. Letting a derivability flag move it would
    // let one audit's error rate leak into a subset it never looked at.
    expect(abstentionEvidenceSubset({ evidenceInContext: "PARTIAL", derivableFromContext: true })).toBe("PARTIAL");
    expect(abstentionEvidenceSubset({ evidenceInContext: "NONE", derivableFromContext: true })).toBe("EVIDENCE_ABSENT");
    expect(abstentionEvidenceSubset({ evidenceInContext: "NONE" })).toBe("EVIDENCE_ABSENT");
  });

  it("keeps the derivable count a RANGE, because this programme has already withdrawn one point estimate over this population", () => {
    // `at most 70 are ours` was published and withdrawn. `45` is the same shape of number. Two
    // independent classifiers — one reading LoCoMo's labelled evidence, one reading the whole prompt
    // that strictly contains it — contradict each other on 9 of the 100 in a direction that is not
    // possible, so at least one is wrong on each. A future editor who narrows this to a point is
    // repeating the retraction, and this assertion is what stops it landing quietly.
    const p = ABSTENTION_POPULATION_PROVENANCE;
    expect(p.derivableCeiling).toBeGreaterThan(p.derivableFloor);
    expect(p.derivableCeiling - p.derivableFloor).toBe(p.contestedByTwoClassifiers);
    expect(p.derivableCeiling).toBeLessThan(p.size);
    // The two instruments agree on the TOTAL to within two questions and their derivable sets
    // intersect in only 33. An agreeing total is not an agreeing measurement, and the count both
    // instruments stand behind is strictly smaller than the count either reports on its own.
    expect(p.agreedDerivableByBothClassifiers).toBeLessThan(p.derivableFloor);
    expect(p.disagreedEitherDirection).toBeGreaterThan(p.contestedByTwoClassifiers);
  });

  it("records that the population is not stable across model-days, so a lane cannot buy an arm against a stale base", () => {
    // Re-bought 2026-08-04 with every field of the recorded configuration matched, including the
    // ORDER: 81 of the 100 still refuse, not 100. An intervention measured against the recorded
    // number would have booked 19 questions of drift as its own effect.
    const p = ABSTENTION_POPULATION_PROVENANCE;
    expect(p.rebuyRefusalsOnIdenticalInputs).toBeLessThan(p.size);
    expect(p.rebuyRefusalsOnIdenticalInputs).toBeGreaterThan(0);
  });

  it("names exactly the four subsets the 2026-08-03 rule is written over", () => {
    expect(Object.keys(ABSTENTION_EVIDENCE_SUBSETS).sort()).toEqual([
      "COMPLETE_NOT_DERIVABLE",
      "DERIVABLE",
      "EVIDENCE_ABSENT",
      "PARTIAL"
    ]);
  });
});

describe("the 2026-08-03 selection rule", () => {
  it("leaves the 2026-07-30 rule byte-identical, so the decision made under it stays reproducible", () => {
    // Rewriting a pre-registered rule after seeing data is the failure this program has retracted for.
    // The new rule is a NEW id; it does not edit the old one.
    expect(ABSTENTION_SELECTION_RULE.id).toBe("ABST-a-d/2026-07-30");
    expect(Object.keys(ABSTENTION_SELECTION_RULE.conditions).sort()).toEqual(["a", "b", "c", "d"]);
    expect(ABSTENTION_SELECTION_RULE.conditions.b).toBe(
      "dev count of abstentions with COMPLETE gold evidence in context strictly falls"
    );
    expect(ABSTENTION_SELECTION_RULE_2026_08_03.supersedes).toBe(ABSTENTION_SELECTION_RULE.id);
  });

  it("closes the hole: a clause that guesses on evidence which does not entail the gold is now rejected", () => {
    // Under ABST-a-d, converting the 55 COMPLETE_NOT_DERIVABLE refusals into answers satisfies (b) and
    // is invisible to (c), which guards only EVIDENCE-ABSENT. Condition (e) is the test (c) cannot make.
    expect(ABSTENTION_SELECTION_RULE.conditions).not.toHaveProperty("e");
    expect(ABSTENTION_SELECTION_RULE_2026_08_03.conditions.e).toMatch(/COMPLETE_NOT_DERIVABLE/);
    expect(ABSTENTION_SELECTION_RULE_2026_08_03.conditions.e).toMatch(/does not fall by a resolved margin/);
  });

  it("narrows the mechanism to the refusals that are ours, and only ever makes the rule harder", () => {
    expect(ABSTENTION_SELECTION_RULE_2026_08_03.conditions.b).toMatch(/DERIVABLE subset/);
    expect(ABSTENTION_SELECTION_RULE_2026_08_03.conditions.b).not.toMatch(/COMPLETE gold evidence/);
    for (const key of ["a", "c", "d"] as const) {
      expect(ABSTENTION_SELECTION_RULE_2026_08_03.conditions[key]).toBe(ABSTENTION_SELECTION_RULE.conditions[key]);
    }
    expect(ABSTENTION_SELECTION_RULE_2026_08_03.alpha).toBe(ABSTENTION_SELECTION_RULE.alpha);
    expect([...ABSTENTION_SELECTION_RULE_2026_08_03.devGroups]).toEqual([...ABSTENTION_SELECTION_RULE.devGroups]);
  });

  it("is frozen, so a probe cannot relax it after seeing the numbers", () => {
    expect(Object.isFrozen(ABSTENTION_SELECTION_RULE_2026_08_03)).toBe(true);
    expect(Object.isFrozen(ABSTENTION_SELECTION_RULE_2026_08_03.conditions)).toBe(true);
  });
});
