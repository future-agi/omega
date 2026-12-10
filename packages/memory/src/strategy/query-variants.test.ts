import { describe, expect, it } from "vitest";
import { coverageRerank } from "./coverage.js";
import { planMemoryRetrieval } from "./plan.js";
import { canonicalCalendarDay, eventTimeAnnotationFor, resolveEventTimes } from "../temporal/relative-time.js";
import {
  memoryCandidateIdentity,
  memoryCandidateDateMatch,
  mixMemoryQueryCandidates,
  planMemoryQueryVariants
} from "./query-variants.js";
import type { MemoryRecord, MemorySearchResult } from "../types.js";

const raw = (id: string, content: string, score = 10, metadata: NonNullable<MemoryRecord["metadata"]> = {}): MemorySearchResult => ({
  record: { id, scope: "workspace", workspaceId: "w", content, tags: [], importance: 0,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", metadata }, score
});
const fact = (id: string, content: string, day = "2023-10-03", score = 10) => raw(id, content, score, {
  fact: { version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted", relation: "visited", object: "museum",
    sourceRecordIds: ["source"], sourceTurnIds: ["turn"], sourceSpans: [],
    eventTime: { value: day, granularity: "day" } }
});
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);

describe("bounded query planner", () => {
  it("is absent by default and never changes an untouched query", () => {
    expect(planMemoryQueryVariants("What hobbies do Ada and Bora share?", {})).toBeUndefined();
    expect(planMemoryQueryVariants("What hobbies do Ada and Bora share?", { boundedQueryVariants: "off" })).toBeUndefined();
  });
  for (const text of ['"Ada and Bora"', "'Ada and Bora'", "“Ada and Bora”", "lookup opaque_83a9", "7a2f8d9c-1234-4321-9234-123456789abc"]) {
    it(`bypasses quoted or opaque lookup ${text}`, () => {
      expect(planMemoryQueryVariants(text, { boundedQueryVariants: "quality" })).toBeUndefined();
    });
  }
  for (const text of [
    "When did TASK-QZ19 start?", "How many tasks did TASK-QZ19 finish?",
    "When did task-qz19 start?", "How many tasks did QZ19-TASK finish?",
    "When did RUN-QZ19-B7 start?", "When did TASK-QZ19's work start?",
    "When did TASK-QZ19: start?", "How many tasks did (TASK-QZ19) finish?"
  ]) {
    it(`bypasses non-hexadecimal hyphenated ID question ${text}`, () => {
      for (const mode of ["fast", "quality"] as const) {
        expect(planMemoryQueryVariants(text, { boundedQueryVariants: mode })).toBeUndefined();
      }
    });
  }
  it("preserves hyphenated person names and date-only tokens", () => {
    const pair = planMemoryQueryVariants("What hobbies do Anne-Marie and Jean-Luc share?", { boundedQueryVariants: "fast" });
    expect(pair?.subjects).toEqual(["Anne-Marie", "Jean-Luc"]);
    const dated = planMemoryQueryVariants("Where was Anne-Marie on 2023-10-03?", { boundedQueryVariants: "quality" });
    expect(dated?.subjects).toEqual(["Anne-Marie"]);
    expect(dated?.dates).toEqual(["2023-10-03"]);
  });
  it("never extracts a capitalized prefix or suffix of a longer subject token", () => {
    for (const text of [
      "When did TASKQZ19 start?", "When did Ada19 and Bora27 start?",
      "When did xAda and xBora start?", "When was TASKQZ19’s start?"
    ]) {
      const p = planMemoryQueryVariants(text, { boundedQueryVariants: "fast" });
      expect(p).toBeDefined();
      expect(p?.subjects).toEqual([]);
    }
  });
  it("bypasses exact mode even for a question-shaped literal", () => {
    expect(planMemoryQueryVariants("What hobbies do Ada and Bora share?", { boundedQueryVariants: "quality", mode: "exact" })).toBeUndefined();
  });
  it("retains verbatim original plus at most two deterministic subject/relation variants", () => {
    const text = "What hobbies do Ada and Bora share?";
    const a = planMemoryQueryVariants(text, { boundedQueryVariants: "quality" })!;
    expect(a.original).toBe(text);
    expect(a.variants).toHaveLength(2);
    expect(a.variants[0]).toMatch(/ada/i);
    expect(a.variants[0]).not.toMatch(/bora/i);
    expect(a.variants[1]).toMatch(/bora/i);
    expect(a.facets.map((facet) => facet.terms)).toEqual([["ada"], ["bora"]]);
    expect(a).toEqual(planMemoryQueryVariants(text, { boundedQueryVariants: "quality" }));
    expect(a.poolSize).toBe(100);
  });
  it("decomposes only literal start/end facets, without adding a date to WHEN", () => {
    const p = planMemoryQueryVariants("When did Ada start and finish the pottery course?", { boundedQueryVariants: "fast" })!;
    expect(p.variants).toHaveLength(2);
    expect(p.variants[0]).toContain("start");
    expect(p.variants[0]).not.toContain("finish");
    expect(p.variants[1]).toContain("finish");
    expect(p.dates).toEqual([]);
    expect(p.poolSize).toBe(50);
    expect(JSON.stringify(p)).not.toMatch(/asOf|validTime|transactionTime|scopes/);
  });
  it("makes count/set and single-event topic variants without benchmark name tables", () => {
    for (const text of ["How many museums did Zuri visit?", "Which museums did Zuri visit?", "When did Zuri visit the museum?"]) {
      const p = planMemoryQueryVariants(text, { boundedQueryVariants: "fast" })!;
      expect(p.variants.length).toBeGreaterThan(0);
      expect(p.variants.length).toBeLessThanOrEqual(2);
      expect(p.variants.join(" ")).toMatch(/museum/);
    }
  });
  it("keeps negation in the relation variant", () => {
    const p = planMemoryQueryVariants("Which museums did Zuri not visit?", { boundedQueryVariants: "fast" })!;
    expect(p.variants.join(" ")).toContain("not");
  });
  it("recognizes full dates but never fabricates a year, interval or replay instant", () => {
    for (const text of ["Where was Ada on 2023-10-03?", "Where was Ada on 3 October 2023?", "Where was Ada on October 3, 2023?"]) {
      const p = planMemoryQueryVariants(text, { boundedQueryVariants: "fast" })!;
      expect(p.dates).toEqual(["2023-10-03"]);
      expect(p.variants.join(" ")).not.toContain("2023");
    }
    for (const text of ["When did Ada visit on 03/04?", "When did Ada visit in spring?", "When did Ada visit on 2023-02-30?"]) {
      expect(planMemoryQueryVariants(text, { boundedQueryVariants: "fast" })!.dates).toEqual([]);
    }
  });
  it("layers caller weights and pool restrictions without changing selector mode", () => {
    const policy = { boundedQueryVariants: "quality", selectionRerank: "deterministic-v1", selectionRerankPool: 31,
      answerTimeSelection: false, recencyWeight: 0, entityWeight: 9 } as const;
    const p = planMemoryRetrieval("How many museums did Ada visit?", policy, "auto");
    expect(p.policy).toMatchObject(policy);
    expect(p.candidates?.poolSize).toBe(31);
    expect(planMemoryQueryVariants("How many museums did Ada visit?", { boundedQueryVariants: "quality", answerTimeSelection: true, selectionPool: 23 })?.poolSize).toBe(23);
  });
});

describe("bounded mixed pool", () => {
  for (const mode of ["fast", "quality"] as const) {
    it(`${mode}: reserves raw/fact/variant capacity, protects original head and stays bounded`, () => {
      const p = planMemoryQueryVariants("What hobbies do Ada and Bora share?", { boundedQueryVariants: mode })!;
      const originals = [
        ...Array.from({ length: 120 }, (_, i) => raw(`r${i}`, `Ada hobbies painting note ${i}`, 10)),
        ...Array.from({ length: 120 }, (_, i) => fact(`f${i}`, `Ada hobbies pottery fact ${i}`, "2023-10-03", 9))
      ];
      const additions = Array.from({ length: 30 }, (_, i) => raw(`v${i}`, `Bora hobbies hiking note ${i}`, 9));
      const mixed = mixMemoryQueryCandidates(originals, [...originals, ...additions], p);
      expect(mixed).toHaveLength(p.poolSize);
      expect(ids(mixed)[0]).toBe("r0");
      expect(mixed.filter((row) => row.record.id.startsWith("f") && row.signals?.boundedVariant === undefined)).toHaveLength(p.factQuota);
      expect(mixed.filter((row) => row.record.id.startsWith("v")).length).toBeLessThanOrEqual(p.variantQuota);
      expect(ids(mixed)).toContain("v0");
      expect(new Set(ids(mixed)).size).toBe(mixed.length);
      expect(ids(mixed)).toEqual(ids(mixMemoryQueryCandidates(originals, [...originals, ...additions], p)));
    });
  }
  it("backfills empty fact/variant lanes in original order, not with irrelevant dates", () => {
    const p = planMemoryQueryVariants("How many museums did Ada visit?", { boundedQueryVariants: "fast" })!;
    const originals = Array.from({ length: 70 }, (_, i) => raw(`r${i}`, `Ada museums visit ${i}`));
    expect(ids(mixMemoryQueryCandidates(originals, originals, p))).toEqual(ids(originals.slice(0, 50)));
    expect(mixMemoryQueryCandidates([], [], p)).toEqual([]);
  });
  it("deduplicates exact facts but preserves distinct dates, status, binding and stronger raw evidence", () => {
    const a = fact("a", "Ada visited the museum.");
    const duplicate = fact("duplicate", "Ada visited the museum.");
    const later = fact("later", "Ada visited the museum.", "2023-10-04");
    const rawTurn = raw("raw", "Ada visited the museum.", 12);
    const planned = { ...duplicate, record: { ...duplicate.record, metadata: {
      ...duplicate.record.metadata, fact: { ...duplicate.record.metadata!.fact as object, assertionStatus: "planned" }
    } } };
    expect(memoryCandidateIdentity(a.record)).toBe(memoryCandidateIdentity(duplicate.record));
    expect(memoryCandidateIdentity(a.record)).not.toBe(memoryCandidateIdentity(later.record));
    expect(memoryCandidateIdentity(a.record)).not.toBe(memoryCandidateIdentity(planned.record));
    expect(memoryCandidateIdentity(a.record)).not.toBe(memoryCandidateIdentity({ ...a.record, workspaceId: "other" }));
    const p = planMemoryQueryVariants("How many museums did Ada visit?", { boundedQueryVariants: "fast" })!;
    const rows = [rawTurn, a, duplicate, later];
    expect(ids(mixMemoryQueryCandidates(rows, rows, p))).toEqual(["raw", "a", "later"]);
  });
  it("does not mistake the source speaker for a third-person subject", () => {
    const p = planMemoryQueryVariants("How many museums did Ada visit?", { boundedQueryVariants: "fast" })!;
    const metadata = { source: { speaker: "Ada" } };
    const thirdPerson = raw("third", "Ada: Bora visited museums.", 0, metadata);
    const firstPerson = raw("first", "Ada: I visited museums.", 0, metadata);
    expect(ids(mixMemoryQueryCandidates([], [thirdPerson, firstPerson], p))).toEqual(["first"]);
  });
  it("stands down on oversize nomination work without scoring a partial corpus", () => {
    const p = planMemoryQueryVariants("How many museums did Ada visit?", { boundedQueryVariants: "fast" })!;
    const original = Array.from({ length: 60 }, (_, i) => raw(`r${i}`, `Ada museums visit ${i}`));
    const admitted = Array.from({ length: 4097 }, (_, i) => raw(`a${i}`, `Ada museums visit ${i}`));
    expect(mixMemoryQueryCandidates(original, admitted, p)).toEqual(original.slice(0, 50));
    expect(mixMemoryQueryCandidates(original, [raw("large", "x".repeat(32769))], p)).toEqual(original.slice(0, 50));
  });
  it("deduplicates repeated source identity only when the content agrees", () => {
    const metadata = { source: { conversationId: "c", sessionId: "s", turnId: "t", turnIndex: 1 } };
    expect(memoryCandidateIdentity(raw("a", "same", 1, metadata).record)).toBe(memoryCandidateIdentity(raw("b", "same", 1, metadata).record));
    expect(memoryCandidateIdentity(raw("a", "same", 1, metadata).record)).not.toBe(memoryCandidateIdentity(raw("b", "different", 1, metadata).record));
    expect(memoryCandidateIdentity(raw("a", "same").record)).not.toBe(memoryCandidateIdentity(raw("b", "same").record));
  });
});

describe("soft source/event dates and facet coverage", () => {
  it("round-trips every rendered month through the same canonical day parser used for nomination", () => {
    for (let month = 1; month <= 12; month += 1) {
      const mm = String(month).padStart(2, "0");
      const anchor = `2023-${mm}-15T12:00:00Z`;
      const text = "Ada: I visited the museum yesterday.";
      const resolutions = resolveEventTimes(text, anchor);
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0]?.granularity).toBe("day");
      expect(canonicalCalendarDay(resolutions[0]?.resolved)).toBe(`2023-${mm}-14`);
      expect(eventTimeAnnotationFor(text, anchor)).toContain(`"yesterday" = ${resolutions[0]!.resolved}`);
      const row = raw("r", text, 1, { source: { timestamp: anchor, speaker: "Ada" } });
      expect(memoryCandidateDateMatch(row.record, [`2023-${mm}-14`])).toBe(1);
    }
  });
  for (const [phrase, anchor, expected] of [
    ["yesterday", "2024-03-01T12:00:00Z", "2024-02-29"],
    ["yesterday", "2023-01-01T12:00:00Z", "2022-12-31"],
    ["tomorrow", "2023-12-31T12:00:00Z", "2024-01-01"],
    ["two days ago", "2023-10-04T12:00:00Z", "2023-10-02"],
    ["two weeks ago", "2023-10-04T12:00:00Z", "2023-09-20"],
    ["for two days now", "2023-10-04T12:00:00Z", "2023-10-02"]
  ] as const) {
    it(`normalizes the resolver's ${phrase} day at ${anchor}`, () => {
      const content = `Ada: I visited the museum ${phrase}.`;
      const resolutions = resolveEventTimes(content, anchor);
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0]?.granularity).toBe("day");
      expect(canonicalCalendarDay(resolutions[0]?.resolved)).toBe(expected);
      expect(memoryCandidateDateMatch(raw("r", content, 1, { source: { timestamp: anchor } }).record, [expected])).toBe(1);
    });
  }
  it("validates complete calendar days and never refines coarse, ambiguous or malformed values", () => {
    expect(canonicalCalendarDay("29 February 2024")).toBe("2024-02-29");
    for (const value of [
      undefined, "", "29 February 2023", "31 April 2023", "2023-02-30", "2023-10-03junk",
      "2023-10-03T25:00:00Z", "October 2023", "2023", "2023-10", "03/04",
      "the week before 4 October 2023", "since October 2023", "since 2023", "3 Maybe 2023"
    ]) expect(canonicalCalendarDay(value)).toBeUndefined();
    const anchor = "2023-10-04T12:00:00Z";
    for (const phrase of ["last week", "last month", "last year", "a couple of weeks ago", "last weekend"]) {
      const content = `Ada: I visited the museum ${phrase}.`;
      for (const resolution of resolveEventTimes(content, anchor)) {
        expect(resolution.granularity).not.toBe("day");
        expect(canonicalCalendarDay(resolution.resolved)).toBeUndefined();
      }
      const record = raw("r", content, 1, { source: { timestamp: anchor } }).record;
      expect(memoryCandidateDateMatch(record, ["2023-10-03"])).toBe(0);
      expect(memoryCandidateDateMatch(record, ["2023-10-04"])).toBe(0.5);
    }
    for (const granularity of ["week", "month", "year", "unknown"]) {
      const record = raw("f", "Ada visited the museum yesterday.", 1, {
        source: { timestamp: anchor }, fact: { eventTime: { value: "2023-10-03", granularity } }
      }).record;
      expect(memoryCandidateDateMatch(record, ["2023-10-03", "2023-10-04"])).toBe(0);
    }
    expect(memoryCandidateDateMatch(raw("invalid", "Ada visited the museum yesterday.", 1,
      { source: { timestamp: "2023-02-30T12:00:00Z" } }).record, ["2023-03-01"])).toBe(0);
  });
  it("nominates the raw relative day through the date leg rather than a lexical coincidence", () => {
    const p = planMemoryQueryVariants("Which museum did Ada visit on 2023-10-03?", { boundedQueryVariants: "fast" })!;
    const originals = Array.from({ length: 60 }, (_, i) => raw(`noise${i}`, `Ada museum visit research note ${i}`));
    const event = raw("event", "Ada: I visited the museum yesterday.", 1,
      { source: { timestamp: "2023-10-04T12:00:00Z", speaker: "Ada" } });
    const mixed = mixMemoryQueryCandidates(originals, [...originals, event], { ...p, variants: [] });
    expect(mixed).toHaveLength(50);
    expect(ids(mixed)).toContain("event");
    expect(mixed.find((row) => row.record.id === "event")?.signals?.boundedVariant).toMatchObject({
      dateMatch: 1, legs: ["event-date"]
    });
  });
  it("matches yesterday from source time, not write time; no anchor means no invented date", () => {
    const metadata = { source: { timestamp: "2023-10-04T12:00:00Z", speaker: "Ada" } };
    expect(memoryCandidateDateMatch(raw("r", "Ada: I visited the museum yesterday.", 1, metadata).record, ["2023-10-03"])).toBe(1);
    expect(memoryCandidateDateMatch(raw("r", "Ada: I visited the museum yesterday.").record, ["2023-10-03"])).toBe(0);
    expect(memoryCandidateDateMatch(raw("r", "Ada: I visited the museum.", 1, metadata).record, ["2026-01-01"])).toBe(0);
    expect(memoryCandidateDateMatch(fact("f", "Ada visited the museum.").record, ["2023-10-03"])).toBe(1);
    const month = fact("month", "Ada visited the museum.");
    const record = { ...month.record, metadata: { fact: { version: "conversation-fact/v1", eventTime: { value: "2023-10", granularity: "month" } } } };
    expect(memoryCandidateDateMatch(record, ["2023-10-03"])).toBe(0);
  });
  it("prefers uncovered requested facets only inside the relevance margin and preserves ties", () => {
    const candidates = [
      { id: "a", score: 10, text: "Ada hobbies pottery", facets: ["ada"] },
      { id: "a2", score: 9.9, text: "Ada hobbies pottery", facets: ["ada"] },
      { id: "b", score: 9.8, text: "Bora hobbies hiking", facets: ["bora"] },
      { id: "weak", score: 0.1, text: "Bora hobbies hiking", facets: ["bora"] }
    ];
    const plan = { weight: 0.35, poolSize: 50, facets: [{ id: "ada", terms: ["ada"] }, { id: "bora", terms: ["bora"] }] };
    const result = coverageRerank(candidates, "Ada Bora hobbies", plan);
    expect(result.slice(0, 2).map((row) => row.id)).toEqual(["a", "b"]);
    expect(result.at(-1)?.id).toBe("weak");
    expect(new Set(result.map((row) => row.id))).toEqual(new Set(candidates.map((row) => row.id)));
    expect(coverageRerank(candidates, "Ada Bora hobbies", plan)).toEqual(result);
  });
});
