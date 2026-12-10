import { describe, expect, it } from "vitest";

import {
  SLOT_EXTRACTION_RULE,
  applySlotExtractionBeforeRefusal,
  extractSlotAssertionSet,
  extractSlotAssertions,
  provenanceViolations,
  resolveWithExtraction,
  slotShapedTokenCount
} from "./slot-extraction.js";
import { SLOT_ASSERTION_TOKEN_BOUND, resolveTypedConflicts, type TypedFact } from "./typed-resolution.js";
import { holdoutCorpus } from "./held-out.js";

/** The held-out supersession pair, read from the set that authored it rather than restated here. */
const holdoutItem = (id: string): TypedFact => {
  const item = holdoutCorpus().find((entry) => entry.id === id);
  if (item === undefined) {
    throw new Error(`held-out corpus has no ${id}`);
  }
  return { id: item.id, text: item.text, ...(item.timestamp === undefined ? {} : { timestamp: item.timestamp }) };
};

describe("slot extraction — the gate measure is shared, not restated", () => {
  it("counts exactly what the typed law's slot-shape gate counts", () => {
    // `is` is a stopword and `my` is not — the count is the gate's, not an intuition about words.
    expect(slotShapedTokenCount("my favorite drink is matcha")).toBe(4);
    expect(SLOT_EXTRACTION_RULE.bound).toBe(SLOT_ASSERTION_TOKEN_BOUND);
    expect(SLOT_ASSERTION_TOKEN_BOUND).toBe(8);
  });

  it("is a NO-OP on a record the gate already admits, preserving the id", () => {
    const record: TypedFact = { id: "o1", text: "my favorite drink is coffee", timestamp: "2025-01-10", kind: "preference" };
    const outcome = extractSlotAssertions(record);
    expect(outcome.kind).toBe("extracted");
    if (outcome.kind !== "extracted") return;
    expect(outcome.assertions).toHaveLength(1);
    expect(outcome.assertions[0]?.id).toBe("o1");
    expect(outcome.assertions[0]?.text).toBe("my favorite drink is coffee");
    expect(outcome.assertions[0]?.pattern).toBe("identity");
    expect(outcome.assertions[0]?.kind).toBe("preference");
  });
});

describe("the held-out sup-1 cost the typed lane named — paid by extraction, not by a looser bound", () => {
  const question = "What is the approval limit for a team lead today?";
  const pair = [holdoutItem("sup-1-old"), holdoutItem("sup-1-new")];

  it("stands not-slot-shaped under the typed law alone (the cost, restated as a test)", () => {
    const outcome = resolveTypedConflicts(question, pair);
    expect(outcome.kind).toBe("stand");
    if (outcome.kind !== "stand") return;
    expect(outcome.reason).toBe("not-slot-shaped");
  });

  it("lifts the temporal adjunct and resolves latest-valid to the NEW state", () => {
    const { outcome, view } = resolveWithExtraction(question, pair);
    const lifted = view.assertions.find((a) => a.sourceId === "sup-1-new");
    expect(lifted?.pattern).toBe("temporal-prefix-lift");
    expect(lifted?.text).toBe("the approval limit for a team lead changed to 12,000 USD");
    expect(slotShapedTokenCount(lifted?.text ?? "")).toBeLessThanOrEqual(SLOT_ASSERTION_TOKEN_BOUND);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.law).toBe("latest-valid");
    expect(outcome.answer).toContain("12,000");
    expect(outcome.answer).toContain("5,000");
    expect(view.assertions.find((a) => a.id === outcome.currentId)?.sourceId).toBe("sup-1-new");
    expect(view.assertions.find((a) => a.id === outcome.supersededId)?.sourceId).toBe("sup-1-old");
  });

  it("does NOT rescue sup-2 — the detector's paraphrase limit is untouched by extraction", () => {
    const { outcome } = resolveWithExtraction("When does the deployment freeze begin?", [
      holdoutItem("sup-2-old"),
      holdoutItem("sup-2-new")
    ]);
    expect(outcome.kind).toBe("stand");
    if (outcome.kind !== "stand") return;
    expect(outcome.reason).toBe("no-conflict");
  });

  it("keeps the bound and the source records: nothing is overwritten or dropped", () => {
    const { view } = resolveWithExtraction(question, pair);
    for (const assertion of view.assertions) {
      expect(pair.some((source) => source.id === assertion.sourceId)).toBe(true);
    }
    expect(pair[1]?.text).toContain("As of 15 January 2026");
  });
});

describe("the ambiguity rule — the guard that keeps chatty prose out", () => {
  it("refuses a multi-sentence turn that offers more than one candidate", () => {
    const turn: TypedFact = {
      id: "t1",
      text:
        "As of March 2026 the venue is the seaside hotel. " +
        "From April 2026 the caterer is Northbay Foods, which the committee approved last week."
    };
    const outcome = extractSlotAssertions(turn);
    expect(outcome.kind).toBe("none");
    if (outcome.kind !== "none") return;
    expect(outcome.reason).toBe("ambiguous-extraction");
  });

  it("refuses long conversational prose that matches no pattern", () => {
    const turn: TypedFact = {
      id: "t2",
      text:
        "assistant: Leaving a legacy of empowerment and a health-focused culture is a noble aspiration. " +
        "Inspiring lasting change and growth aligns beautifully with your life goal of impacting lives positively.",
      timestamp: "Nov 15, 2025, 08:28:26"
    };
    const outcome = extractSlotAssertions(turn);
    expect(outcome.kind).toBe("none");
    if (outcome.kind !== "none") return;
    expect(outcome.reason).toBe("over-bound");
  });

  it("refuses when the lifted prose date contradicts the record's own stamp", () => {
    const record: TypedFact = {
      id: "r1",
      text: "As of 15 January 2026 the approval limit for a team lead changed to 12,000 USD.",
      timestamp: "2026-09-15T09:00:00.000Z"
    };
    const outcome = extractSlotAssertions(record);
    expect(outcome.kind).toBe("none");
    if (outcome.kind !== "none") return;
    expect(outcome.reason).toBe("stamp-disagreement");
  });

  it("refuses an assertion that still exceeds the bound after every trim", () => {
    const record: TypedFact = {
      id: "r2",
      text: "The quarterly procurement approval limit for a regional team lead in the northern division is 5,000 USD.",
      timestamp: "2026-01-03T09:00:00.000Z"
    };
    const outcome = extractSlotAssertions(record);
    expect(outcome.kind).toBe("none");
    if (outcome.kind !== "none") return;
    expect(outcome.reason).toBe("over-bound");
  });
});

describe("the removed pattern — the rows that removed it, kept as a regression guard", () => {
  // Both texts are VERBATIM from the frozen raw-turn replay that caught `trailing-adjunct-trim`
  // (PREREGISTERED-SLOT-EXTRACTION-AMENDMENT-2026-08-08 §2). The first is the chatty assistant turn
  // it cut into a bare noun phrase; the second is the Memory Boundary row where it manufactured a
  // supersession between two byte-identical texts. Neither may extract again.
  it("refuses the assistant turn it cut into a noun phrase", () => {
    const outcome = extractSlotAssertions({
      id: "b1",
      text:
        "assistant: Your gratitude for the foundation you've built and the support you've received is " +
        "heartwarming, Sarah. The encouragement from your social network and the financial stability " +
        "provided by your savings after your job relocation are vital elements in maintaining focus.",
      timestamp: "Jan 15, 2038, 10:55:19"
    });
    expect(outcome.kind).toBe("none");
  });

  it("refuses the Memory Boundary turn it manufactured a supersession from", () => {
    const outcome = extractSlotAssertions({
      id: "b2",
      text:
        "assistant: Deepening your understanding of human psychology through insights into character " +
        "motivations and narrative structures is a wonderful goal, Martin. I also remember a friend " +
        "recommending a psychological thriller to you, which you have not yet watched.",
      timestamp: "Jul 21, 2034, 12:52:35"
    });
    expect(outcome.kind).toBe("none");
  });

  it("refuses the income narration the gold-absent breach cited", () => {
    // "Donald Smith's monthly income increased to $25,000" was TRIMMED out of a longer record. The
    // from-to pattern is untouched and still reads a narration that names BOTH states.
    const trimmedShape = extractSlotAssertions({
      id: "b3",
      text: "Donald Smith's monthly income increased to $25,000 after his promotion to regional director.",
      timestamp: "Dec 01, 2027, 15:27:42"
    });
    expect(trimmedShape.kind).toBe("none");
  });
});

describe("the update narration — two linked states, and the link is a LINK", () => {
  const record: TypedFact = {
    id: "u1",
    text: 'Sarah Garcia updated monthly_income from "$18,000" to "$20,000".',
    timestamp: "Oct 05, 2025, 23:22:31"
  };

  it("emits the older and newer state, both within the bound", () => {
    const outcome = extractSlotAssertions(record);
    expect(outcome.kind).toBe("extracted");
    if (outcome.kind !== "extracted") return;
    expect(outcome.assertions.map((a) => a.text)).toEqual([
      "Sarah Garcia monthly_income is $18,000",
      "Sarah Garcia monthly_income is $20,000"
    ]);
    for (const assertion of outcome.assertions) {
      expect(slotShapedTokenCount(assertion.text)).toBeLessThanOrEqual(SLOT_ASSERTION_TOKEN_BOUND);
      expect(assertion.pattern).toBe("from-to-update");
      expect(assertion.sourceId).toBe("u1");
    }
  });

  it("writes the supersession as a link and overwrites nothing", () => {
    const outcome = extractSlotAssertions(record);
    if (outcome.kind !== "extracted") throw new Error("expected an extraction");
    expect(outcome.links).toEqual([
      { supersededId: "u1#s1", supersedingId: "u1#s2", sourceId: "u1", pattern: "from-to-update" }
    ]);
    // The superseded state is still present and still addressable — retirement is by link, never
    // by deletion (the continued-influence prohibition).
    expect(outcome.assertions.some((a) => a.id === outcome.links[0]?.supersededId)).toBe(true);
  });
});

describe("the provenance falsifier — extraction may SELECT, never invent", () => {
  it("finds no violation across every pattern", () => {
    const sources: TypedFact[] = [
      { id: "a", text: "my favorite drink is matcha", timestamp: "2026-01-01" },
      { id: "b", text: "As of 15 January 2026 the approval limit for a team lead changed to 12,000 USD.", timestamp: "2026-01-15T00:00:00.000Z" },
      { id: "c", text: 'Sarah Garcia updated monthly_income from "$18,000" to "$20,000".', timestamp: "Oct 05, 2025, 23:22:31" },
      { id: "d", text: "Sarah Garcia's physical health status improved from 'Normal' to 'Improved' due to her structured exercise regimen.", timestamp: "Nov 15, 2025, 08:32:43" }
    ];
    const view = extractSlotAssertionSet(sources);
    expect(view.assertions.length).toBeGreaterThanOrEqual(4);
    expect(provenanceViolations(view.assertions, sources)).toEqual([]);
  });

  it("catches an invented token when one is planted", () => {
    const planted = [{ id: "a", text: "my favorite drink is oolong", sourceId: "a", pattern: "identity" as const }];
    expect(provenanceViolations(planted, [{ id: "a", text: "my favorite drink is matcha" }])).toHaveLength(1);
  });
});

describe("the seam contract — inherited from the typed seam, and re-proven here", () => {
  const facts = [holdoutItem("sup-1-old"), holdoutItem("sup-1-new")];
  const question = "What is the approval limit for a team lead today?";

  it("never edits a non-refusal", () => {
    const applied = applySlotExtractionBeforeRefusal({
      questionText: question,
      facts,
      rawAnswer: "The approval limit is 12,000 USD."
    });
    expect(applied.converted).toBe(false);
    expect(applied.answer).toBe("The approval limit is 12,000 USD.");
  });

  it("converts a strict refusal only when a typed law resolves", () => {
    const applied = applySlotExtractionBeforeRefusal({
      questionText: question,
      facts,
      rawAnswer: "no information available"
    });
    expect(applied.converted).toBe(true);
    expect(applied.answer).toContain("12,000");
  });

  it("keeps the refusal when the question names another subject", () => {
    const applied = applySlotExtractionBeforeRefusal({
      questionText: "What is the office wifi password?",
      facts,
      rawAnswer: "no information available"
    });
    expect(applied.converted).toBe(false);
    expect(applied.answer).toBe("no information available");
    expect(applied.outcome.kind).toBe("stand");
  });

  it("keeps the refusal when a record extracts but nothing conflicts", () => {
    const applied = applySlotExtractionBeforeRefusal({
      questionText: "What is the approval limit for a team lead today?",
      facts: [holdoutItem("sup-1-new")],
      rawAnswer: "no information available"
    });
    expect(applied.converted).toBe(false);
  });
});

describe("the rule freeze", () => {
  it("pins the mechanism id and its prohibitions", () => {
    expect(SLOT_EXTRACTION_RULE.id).toBe("SLOT-EXTRACTION/2026-08-08");
    expect(Object.keys(SLOT_EXTRACTION_RULE.patterns)).toEqual([
      "identity",
      "temporal-prefix-lift",
      "from-to-update"
    ]);
    expect(SLOT_EXTRACTION_RULE.amendments.some((a) => a.includes("trailing-adjunct-trim"))).toBe(true);
    expect(SLOT_EXTRACTION_RULE.prohibitions.boundInflation).toContain("unchanged at 8");
  });
});
