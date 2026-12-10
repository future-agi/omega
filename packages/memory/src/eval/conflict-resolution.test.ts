import { describe, expect, it } from "vitest";
import {
  CONFLICT_RESOLUTION_RULE,
  detectRetrievedConflicts,
  renderConflictNote,
  resolveRetrievedConflicts,
  summariseConflictResolutions,
  type RetrievedFact
} from "./conflict-resolution.js";
import {
  CONFLICT_SELECTION_RULE_2026_08_08,
  DIRECT_ANSWERER_PROMPT_CONFLICT_RESOLVED,
  DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT,
  DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT_LINE3,
  assertContractIntact,
  containsGuessLicence
} from "./abstention-contract.js";
import { DIRECT_ANSWERER_PROMPT_GROUNDED } from "./answer-format.js";
import { FINGERPRINT_JACCARD_THRESHOLD, MIN_SHARED_TOKENS } from "../guards/contradiction.js";

/** The held-out `sup-1` pair, verbatim from `held-out.ts` — the shape the lane was commissioned for. */
const SUPERSESSION_PAIR: readonly RetrievedFact[] = [
  { id: "sup-1-old", text: "The approval limit for a team lead is 5,000 USD.", timestamp: "2026-01-03T09:00:00.000Z" },
  {
    id: "sup-1-new",
    text: "As of 15 January 2026 the approval limit for a team lead changed to 12,000 USD.",
    timestamp: "2026-01-15T09:00:00.000Z"
  }
];

describe("detectRetrievedConflicts", () => {
  it("reuses the shipped guard thresholds rather than restating them", () => {
    // If these ever diverge, the answer-time step and the write-time guard disagree about what a
    // conflict IS, and two surfaces of one layer would give different answers about the same pair.
    expect(CONFLICT_RESOLUTION_RULE.minSharedTokens).toBe(MIN_SHARED_TOKENS);
    expect(CONFLICT_RESOLUTION_RULE.jaccardThreshold).toBe(FINGERPRINT_JACCARD_THRESHOLD);
  });

  it("finds the same-slot different-value pair", () => {
    const items: readonly RetrievedFact[] = [
      { id: "a", text: "The api rate limit is 100 requests", timestamp: "2026-01-01T00:00:00.000Z" },
      { id: "b", text: "The api rate limit is 500 requests", timestamp: "2026-02-01T00:00:00.000Z" }
    ];
    const conflicts = detectRetrievedConflicts(items);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.aId).toBe("a");
    expect(conflicts[0]?.bId).toBe("b");
    expect(conflicts[0]?.basis).toBe("token-fingerprint");
  });

  it("does NOT fire on a pure elaboration — one side merely adding tokens is not a conflict", () => {
    const items: readonly RetrievedFact[] = [
      { id: "a", text: "api rate limit 100 requests", timestamp: "2026-01-01T00:00:00.000Z" },
      { id: "b", text: "api rate limit 100 requests per minute enforced globally", timestamp: "2026-02-01T00:00:00.000Z" }
    ];
    expect(detectRetrievedConflicts(items)).toHaveLength(0);
  });

  it("MISSES a paraphrased conflict, which is the documented limit and not a bug", () => {
    // "deploys are slow" vs "deploys are fine" shares one token below the Jaccard floor. The write-time
    // guard states this limit at contradiction.ts:22-27; the answer-time step inherits it, and the
    // HaluMem premise population is exactly why the prompt clause exists alongside this detector.
    const items: readonly RetrievedFact[] = [
      { id: "a", text: "deploys are slow", timestamp: "2026-01-01T00:00:00.000Z" },
      { id: "b", text: "deploys are fine", timestamp: "2026-02-01T00:00:00.000Z" }
    ];
    expect(detectRetrievedConflicts(items)).toHaveLength(0);
  });

  it("reaches the held-out sup-1 pair", () => {
    expect(detectRetrievedConflicts(SUPERSESSION_PAIR)).toHaveLength(1);
  });
});

describe("resolveRetrievedConflicts", () => {
  it("resolves to the LATEST state and carries the superseded one with it", () => {
    const conflicts = detectRetrievedConflicts(SUPERSESSION_PAIR);
    const [resolution] = resolveRetrievedConflicts(conflicts, SUPERSESSION_PAIR);
    expect(resolution?.kind).toBe("latest-valid");
    if (resolution?.kind !== "latest-valid") throw new Error("unreachable");
    expect(resolution.currentId).toBe("sup-1-new");
    expect(resolution.supersededId).toBe("sup-1-old");
    expect(resolution.currentText).toContain("12,000 USD");
    expect(resolution.supersededText).toContain("5,000 USD");
  });

  it("resolves the same pair the same way whichever order it is retrieved in", () => {
    const reversed = [...SUPERSESSION_PAIR].reverse();
    const [resolution] = resolveRetrievedConflicts(detectRetrievedConflicts(reversed), reversed);
    if (resolution?.kind !== "latest-valid") throw new Error("expected a resolution");
    expect(resolution.currentId).toBe("sup-1-new");
  });

  it("DECLINES when nothing orders the two states — the refusal stands", () => {
    const undated: readonly RetrievedFact[] = [
      { id: "a", text: "The api rate limit is 100 requests" },
      { id: "b", text: "The api rate limit is 500 requests" }
    ];
    const [resolution] = resolveRetrievedConflicts(detectRetrievedConflicts(undated), undated);
    expect(resolution?.kind).toBe("unorderable");
    if (resolution?.kind !== "unorderable") throw new Error("unreachable");
    expect(resolution.reason).toBe("no-parseable-timestamp");
  });

  it("DECLINES when both states claim the same instant", () => {
    const sameInstant: readonly RetrievedFact[] = [
      { id: "a", text: "The api rate limit is 100 requests", timestamp: "2026-01-01T00:00:00.000Z" },
      { id: "b", text: "The api rate limit is 500 requests", timestamp: "2026-01-01T00:00:00.000Z" }
    ];
    const [resolution] = resolveRetrievedConflicts(detectRetrievedConflicts(sameInstant), sameInstant);
    expect(resolution?.kind).toBe("unorderable");
    if (resolution?.kind !== "unorderable") throw new Error("unreachable");
    expect(resolution.reason).toBe("same-instant");
  });

  it("refuses to resolve conflicts computed over a different item set", () => {
    const conflicts = detectRetrievedConflicts(SUPERSESSION_PAIR);
    expect(() => resolveRetrievedConflicts(conflicts, [SUPERSESSION_PAIR[0]!])).toThrow(/SAME set/);
  });
});

describe("renderConflictNote", () => {
  it("quotes both states verbatim, so the note cannot invent", () => {
    const note = renderConflictNote(resolveRetrievedConflicts(detectRetrievedConflicts(SUPERSESSION_PAIR), SUPERSESSION_PAIR));
    for (const item of SUPERSESSION_PAIR) {
      expect(note).toContain(item.text);
      expect(note).toContain(item.timestamp!);
    }
  });

  it("renders NOTHING for an unorderable conflict", () => {
    const undated: readonly RetrievedFact[] = [
      { id: "a", text: "The api rate limit is 100 requests" },
      { id: "b", text: "The api rate limit is 500 requests" }
    ];
    expect(renderConflictNote(resolveRetrievedConflicts(detectRetrievedConflicts(undated), undated))).toBe("");
  });
});

describe("summariseConflictResolutions", () => {
  it("counts resolved and declined separately", () => {
    const items: readonly RetrievedFact[] = [
      ...SUPERSESSION_PAIR,
      { id: "c", text: "The deploy freeze starts on the 20th" },
      { id: "d", text: "The deploy freeze starts on the 25th" }
    ];
    const summary = summariseConflictResolutions(resolveRetrievedConflicts(detectRetrievedConflicts(items), items));
    expect(summary.total).toBe(summary.resolved + summary.unorderable);
    expect(summary.resolved).toBeGreaterThanOrEqual(1);
    expect(summary.byReason["no-parseable-timestamp"]).toBeGreaterThanOrEqual(1);
  });
});

describe("the conflict answerer candidates", () => {
  const candidates = [
    ["premise-conflict", DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT],
    ["conflict-resolved", DIRECT_ANSWERER_PROMPT_CONFLICT_RESOLVED],
    ["premise-conflict-line3", DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT_LINE3]
  ] as const;

  it("the positional candidate differs from c1 by POSITION ONLY — same clause, same words", () => {
    const line3 = DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT_LINE3.split("\n");
    const c1 = DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT.split("\n");
    // The clause sits on its own line straight after the three-line preamble...
    const clause = line3[3] ?? "";
    expect(clause).toMatch(/^If the question takes something for granted/);
    // ...and it is byte-identical to the text c1 appended to its instruction line.
    expect((c1[3] ?? "").endsWith(clause)).toBe(true);
    // ...and the instruction line itself is restored unchanged, one line lower.
    expect(line3[4]).toBe(DIRECT_ANSWERER_PROMPT_GROUNDED.split("\n")[3]);
  });

  it.each(candidates)("%s keeps the shipped preamble byte for byte", (label, candidate) => {
    expect(() => assertContractIntact(candidate, label)).not.toThrow();
  });

  it.each(candidates)("%s contains no phrase that licenses a guess", (_label, candidate) => {
    expect(containsGuessLicence(candidate)).toBeUndefined();
  });

  it.each(candidates)("%s names no question type, benchmark or dataset", (_label, candidate) => {
    expect(candidate).not.toMatch(/halumem|locomo|conflict question|memory boundary|benchmark/i);
  });

  it("is a strict lineage: resolved minus premise is exactly the latest-state clause", () => {
    // Both clauses are appended INSIDE the instruction line (line 3), so the lineage is a property of
    // that line, not of the whole string — compare the line and read the delta off it.
    const premiseLine = DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT.split("\n")[3] ?? "";
    const resolvedLine = DIRECT_ANSWERER_PROMPT_CONFLICT_RESOLVED.split("\n")[3] ?? "";
    expect(resolvedLine.startsWith(premiseLine)).toBe(true);
    const delta = resolvedLine.slice(premiseLine.length).trim();
    expect(delta).toContain("later date");
    expect(delta).toContain("no information available");
  });

  it("keeps the unorderable decline IN the prompt, not only in the module", () => {
    // The bright line is that an undated contradiction has no derivable winner. The clause says so
    // and `resolveRetrievedConflicts` returns `unorderable` for it; if either drifts they disagree.
    expect(DIRECT_ANSWERER_PROMPT_CONFLICT_RESOLVED).toMatch(/do not put them in order, say exactly: no information available/);
    expect(Object.keys(CONFLICT_RESOLUTION_RULE.declines)).toContain("no-parseable-timestamp");
  });

  it("fires only on a contradiction — neither clause tells the answerer to answer regardless", () => {
    const instructionLine = DIRECT_ANSWERER_PROMPT_CONFLICT_RESOLVED.split("\n")[3] ?? "";
    expect(instructionLine).toMatch(/contradicts/);
    expect(instructionLine).not.toMatch(/regardless|anyway|even if/i);
  });

  it("neither candidate is the shipped default", () => {
    expect(DIRECT_ANSWERER_PROMPT_PREMISE_CONFLICT).not.toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
    expect(DIRECT_ANSWERER_PROMPT_CONFLICT_RESOLVED).not.toBe(DIRECT_ANSWERER_PROMPT_GROUNDED);
  });

  it("the selection rule guards the populations we currently win", () => {
    expect(CONFLICT_SELECTION_RULE_2026_08_08.conditions.b).toMatch(/Memory Boundary/);
    expect(CONFLICT_SELECTION_RULE_2026_08_08.conditions.c).toMatch(/Hallucination/);
    expect(CONFLICT_SELECTION_RULE_2026_08_08.alpha).toBe(0.05);
  });
});
