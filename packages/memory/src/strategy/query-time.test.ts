import { describe, expect, it, vi } from "vitest";
import * as variants from "./query-variants.js";
import { planMemoryRetrieval } from "./plan.js";
import { takeMemoryDialogueGroups } from "../memory-reply-promotion.js";
import type { ResolvedQueryTimeInterval } from "../temporal/relative-time.js";
import type { MemoryCandidatePlan, MemoryQueryTimeRequest } from "./types.js";
import type { MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";

// Absent-capability shim allows assertion-level RED at the pinned base without
// adding product exports or substituting a different implementation in GREEN.
const match = (variants as { memoryCandidateIntervalMatch?: (
  record: MemoryRecord, interval: ResolvedQueryTimeInterval
) => 0 | 0.5 | 1 }).memoryCandidateIntervalMatch ?? (() => 0);
const now = { now: "2024-03-01T12:00:00Z" };
const question = "Which museum did Ada visit yesterday?";
const policy = { answerFromRecalledEvidence: true, boundedQueryVariants: "fast" } as const;
const queryInterval: ResolvedQueryTimeInterval = { phrase: "yesterday", startOffset: 0, endOffset: 9,
  anchorDay: "2024-03-01", startDay: "2024-02-29", endDayExclusive: "2024-03-01", granularity: "day" };
const raw = (id: string, score = 10, metadata: NonNullable<MemoryRecord["metadata"]> = {}, content = "Ada visited the museum."): MemorySearchResult => ({
  record: { id, scope: "workspace", workspaceId: "w", agentId: "a", content, tags: [], importance: 0,
    createdAt: "2024-02-29T12:00:00Z", updatedAt: "2024-02-29T12:00:00Z", metadata }, score, reason: "original"
});
const event = (id: string, value: string, granularity = "day", score = 10) => raw(id, score, {
  source: { timestamp: "2024-02-29" }, fact: { eventTime: { value, granularity } }
});
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function plan(p: MemoryRetrievalPolicy = policy): MemoryCandidatePlan {
  // Casting only the call signature keeps old 3-argument planners callable on RED.
  const call = variants.planMemoryQueryVariants as (q: string, p: MemoryRetrievalPolicy, c: undefined, t: MemoryQueryTimeRequest) => MemoryCandidatePlan | undefined;
  const result = call(question, p, undefined, now);
  expect(result?.queryTime).toMatchObject({ startDay: "2024-02-29", endDayExclusive: "2024-03-01" });
  return result!;
}

describe("explicit request-time planning", () => {
  it("threads the fourth argument without changing law, caller weights or original text", () => {
    const p = planMemoryRetrieval(question, { ...policy, recencyWeight: 0, entityWeight: 9 }, "auto", now);
    expect(p.candidates?.queryTime).toMatchObject({ startDay: "2024-02-29", endDayExclusive: "2024-03-01", granularity: "day" });
    expect(p.candidates?.original).toBe(question);
    expect(p.policy).toMatchObject({ recencyWeight: 0, entityWeight: 9 });
    expect(p.candidates?.variants.join(" ")).toContain("ada");
    expect(p.candidates?.variants.join(" ")).toContain("museum");
    expect(p.candidates?.variants.join(" ")).not.toContain("yesterday");
    expect(p.candidates?.variants.length).toBeLessThanOrEqual(2);
    expect(p.candidates?.facets).toEqual([{ id: "query-time:2024-02-29/2024-03-01", terms: [] }]);
    expect(p.candidates?.dates).toEqual([]);
    expect(JSON.stringify(p)).not.toMatch(/asOf|validTime|transactionTime|scopes/);
    const negated = variants.planMemoryQueryVariants("Which museum did Ada not visit yesterday?", policy, undefined, now);
    expect(negated?.variants.join(" ")).toContain("not");
    expect(negated?.variants.join(" ")).not.toContain("yesterday");
    expect(variants.planMemoryQueryVariants("Did Ada visit yesterday?", policy, undefined, now)).toBeDefined();
    expect(variants.planMemoryQueryVariants("yesterday?", policy, undefined, now)).toBeUndefined();
    const pair = variants.planMemoryQueryVariants("Which museum did Ada and Bora visit yesterday?", policy, undefined, now)!;
    expect(pair.facets.map((f) => f.id)).toEqual(["subject:ada", "subject:bora", "query-time:2024-02-29/2024-03-01"]);
  });

  it("preserves no-clock fixture bytes and unresolved-call plans", () => {
    const fixtures = [
      { query: "What hobbies do Ada and Bora share?", subjects: ["Ada", "Bora"], topicTerms: ["hobbies"],
        variants: ["ada hobbies", "bora hobbies"], facets: [{ id: "subject:ada", terms: ["ada"] }, { id: "subject:bora", terms: ["bora"] }], dates: [] },
      { query: "How many museums did Ada visit?", subjects: ["Ada"], topicTerms: ["museums", "visit"],
        variants: ["ada museums visit", "museums visit"], facets: [{ id: "subject:ada", terms: ["ada"] }], dates: [] },
      { query: "When did Ada start and finish the course?", subjects: ["Ada"], topicTerms: ["course"],
        variants: ["ada start course", "ada finish course"], facets: [{ id: "event:start", terms: ["start"] }, { id: "event:finish", terms: ["finish"] }], dates: [] },
      { query: "Where was Ada on 2023-10-03?", subjects: ["Ada"], topicTerms: [],
        variants: ["ada"], facets: [{ id: "date:2023-10-03", terms: [] }], dates: ["2023-10-03"] }
    ];
    for (const { query, ...expected } of fixtures) {
      const legacy = variants.planMemoryQueryVariants(query, policy);
      expect(legacy).toEqual({ original: query, ...expected, poolSize: 50, rawQuota: 20, factQuota: 20, variantQuota: 10 });
      expect(variants.planMemoryQueryVariants(query, policy, undefined, now)).toEqual(legacy);
      expect(variants.planMemoryQueryVariants(query, policy, undefined, { now: "invalid" })).toEqual(legacy);
    }
    expect(variants.planMemoryQueryVariants("Ada museum", policy)).toBeUndefined();
    const ambiguous = "Which museums did Ada visit yesterday and 2024-02-29?";
    expect(variants.planMemoryQueryVariants(ambiguous, policy, undefined, now)).toEqual(variants.planMemoryQueryVariants(ambiguous, policy));
    expect(variants.planMemoryQueryVariants(ambiguous, policy)?.dates).toEqual(["2024-02-29"]);
  });

  it.each([
    "no later than yesterday", "no earlier than yesterday", "up to yesterday", "other than yesterday",
    "not only yesterday", "not just yesterday", "not just on yesterday", "not only on yesterday",
    "yesterday and last quarter", "yesterday and this quarter", "yesterday and next quarter",
    "yesterday and two quarters ago", "last quarter and yesterday"
  ])("preserves the whole legacy branch when the interval is declined: %s", (phrase) => {
    for (const prefix of ["Which museums", "How many museums"]) {
      const q = `${prefix} did Ada visit ${phrase}?`;
      const legacy = variants.planMemoryQueryVariants(q, policy);
      const timed = variants.planMemoryQueryVariants(q, policy, undefined, now);
      expect(timed).toStrictEqual(legacy);
      expect(planMemoryRetrieval(q, policy, "auto", now)).toStrictEqual(planMemoryRetrieval(q, policy, "auto"));
      if (prefix === "How many museums") {
        // Nonempty legacy plans prove that declining leaves all variants/facets/quotas intact.
        expect(timed).toBeDefined();
        expect(timed).not.toHaveProperty("queryTime");
        expect(timed?.original).toBe(q);
        expect(timed?.variants.join(" ")).toContain("yesterday");
      }
    }
  });

  it("retains all pre-existing opt-out and exact/opaque/length guards", () => {
    for (const p of [{}, { boundedQueryVariants: "off" }, { ...policy, mode: "exact" }] as const) {
      expect(variants.planMemoryQueryVariants(question, p, undefined, now)).toBeUndefined();
    }
    for (const q of ['"Ada yesterday"', "'Ada yesterday'", "When did TASK-QZ19 start yesterday?", "When did opaque_83a9 start yesterday?", "x".repeat(4097)]) {
      expect(variants.planMemoryQueryVariants(q, policy, undefined, now)).toBeUndefined();
    }
  });

  it("does not read inherited clocks or accessors, even on bypasses", () => {
    const getter = vi.fn(() => { throw new Error("accessor executed"); });
    const accessor = Object.defineProperty({}, "now", { get: getter }) as MemoryQueryTimeRequest;
    for (const request of [accessor, Object.create(now) as MemoryQueryTimeRequest]) {
      expect(variants.planMemoryQueryVariants(question, policy, undefined, request)).toEqual(variants.planMemoryQueryVariants(question, policy));
    }
    const summer = "Which museum did Ada visit last summer?";
    const inheritedHemisphere = Object.assign(Object.create({ hemisphere: "north" }), now) as MemoryQueryTimeRequest;
    const accessorHemisphere = Object.defineProperty({ ...now }, "hemisphere", { get: getter });
    for (const request of [inheritedHemisphere, accessorHemisphere]) {
      expect(variants.planMemoryQueryVariants(summer, policy, undefined, request)).toEqual(variants.planMemoryQueryVariants(summer, policy));
    }
    expect(variants.planMemoryQueryVariants('"yesterday"', policy, undefined, accessor)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });
});

describe("interval evidence, not recording or write time", () => {
  it("distinguishes explicit events, source-only hints and missing source", () => {
    expect(match(event("event", "2024-02-29").record, queryInterval)).toBe(1);
    expect(match(raw("source", 10, { source: { timestamp: "2024-02-29" } }).record, queryInterval)).toBe(0.5);
    expect(match(raw("write").record, queryInterval)).toBe(0);
    expect(match(event("outside", "2024-02-28").record, queryInterval)).toBe(0);
    const sourceRelative = raw("relative", 10, { source: { timestamp: "2023-10-04" } }, "Ada visited the museum yesterday.");
    const october = { ...queryInterval, startDay: "2023-10-03", endDayExclusive: "2023-10-04" };
    expect(match({ ...sourceRelative.record, createdAt: "2026-01-01", updatedAt: "2026-01-01" }, october)).toBe(1);
    expect(match(raw("outside-relative", 10, { source: { timestamp: "2024-02-29" } }, "Ada visited yesterday.").record, queryInterval)).toBe(0);
    expect(match(raw("duration", 10, { source: { timestamp: "2024-03-01" } }, "Ada has visited for one day now.").record, queryInterval)).toBe(0);
    // Duration is not event proof, but an independent source-day hint may still nominate.
    expect(match(raw("duration-source", 10, { source: { timestamp: "2024-02-29" } }, "Ada studied for one year now.").record, queryInterval)).toBe(0.5);
    const anchored = raw("anchor-only", 10, { fact: { eventTime: { anchor: "2024-03-01" } } }, "Ada visited yesterday.");
    expect(match(anchored.record, queryInterval)).toBe(1);
  });

  it("requires whole evidence-interval containment and preserves legacy week semantics", () => {
    const year = { ...queryInterval, startDay: "2024-01-01", endDayExclusive: "2025-01-01", granularity: "year" as const };
    for (const value of ["2024-02", "February 2024"]) {
      expect(match(event("month", value, "month").record, year)).toBe(1);
      expect(match(event("month", value, "month").record, queryInterval)).toBe(0);
    }
    expect(match(event("year", "2024", "year").record, year)).toBe(1);
    const partial = { ...year, startDay: "2024-02-10", endDayExclusive: "2024-03-01" };
    expect(match(event("partial", "2024-02", "month").record, partial)).toBe(0);
    const source = { source: { timestamp: "2024-03-06" } };
    const week = raw("week", 10, source, "Ada visited the museum last week.").record;
    expect(match(week, { ...queryInterval, startDay: "2024-02-28", endDayExclusive: "2024-03-06", granularity: "week" })).toBe(1);
    expect(match(week, { ...queryInterval, startDay: "2024-02-26", endDayExclusive: "2024-03-04", granularity: "week" })).toBe(0);
    expect(match(raw("month", 10, source, "Ada visited last month.").record, year)).toBe(1);
  });

  it.each(["", "x".repeat(33), undefined, null, 7])("does not lose an explicit malformed granularity in projection: %j", (granularity) => {
    // undefined is not a JsonValue: define the explicit key as an own data property, so the record
    // still carries it while the metadata keeps its JSON type.
    const eventTime = Object.defineProperty({ anchor: "2024-03-01" }, "granularity", { value: granularity, enumerable: true, writable: true, configurable: true });
    const record = raw("bad-granularity", 10, {
      source: { timestamp: "2024-02-29" }, fact: { eventTime }
    }).record;
    // No value field: presence of granularity alone must block the otherwise matching source day.
    expect(match(record, queryInterval)).toBe(0);
  });

  it("does not invoke granularity accessors or confuse them with anchor-only evidence", () => {
    const getter = vi.fn(() => { throw new Error("granularity getter"); });
    const accessor = Object.defineProperty({ anchor: "2024-03-01" }, "granularity", { get: getter });
    const source = { timestamp: "2024-02-29" };
    expect(match(raw("accessor-granularity", 10, { source, fact: { eventTime: accessor } }).record, queryInterval)).toBe(0);
    expect(getter).not.toHaveBeenCalled();
    expect(match(raw("anchor-only-source", 10, { source, fact: { eventTime: { anchor: "2024-03-01" } } }).record, queryInterval)).toBe(0.5);
  });

  it("rejects malformed explicit evidence and untrusted metadata without source fallback", () => {
    for (const [value, granularity] of [["2024-02-30", "day"], ["2024-02-29", "week"], ["2024-13", "month"], ["Feb 2024", "month"], ["bad", "day"], ["", "day"], ["x".repeat(65), "day"]]) {
      expect(match(event("bad", value!, granularity!).record, queryInterval)).toBe(0);
    }
    const getter = vi.fn(() => { throw new Error("metadata getter"); });
    const record = raw("getter").record;
    Object.defineProperty(record, "metadata", { get: getter });
    expect(match(record, queryInterval)).toBe(0);
    const accessorValue = Object.defineProperty({ granularity: "day" }, "value", { get: getter });
    const accessorEvent = raw("accessor", 10, { source: { timestamp: "2024-02-29" }, fact: { eventTime: accessorValue } });
    expect(match(accessorEvent.record, queryInterval)).toBe(0);
    const invalid = Object.defineProperty({}, "startDay", { get: getter }) as ResolvedQueryTimeInterval;
    expect(match(raw("invalid").record, invalid)).toBe(0);
    for (const changes of [{ startDay: "2024-02-30" }, { endDayExclusive: "2024-02-29" }, { startDay: "2024-03-02" }]) {
      expect(match(raw("invalid").record, { ...queryInterval, ...changes })).toBe(0);
    }
    expect(match(raw("oversize", 10, {}, "x".repeat(32769)).record, queryInterval)).toBe(0);
    expect(getter).not.toHaveBeenCalled();
    // Frozen legacy exact-date matching deliberately keeps its weaker source fallback.
    const outside = raw("outside", 10, { source: { timestamp: "2024-02-29" } }, "Ada visited yesterday.");
    expect(variants.memoryCandidateDateMatch(outside.record, ["2024-02-29"])).toBe(0.5);
  });
});

describe("bounded soft nomination and coverage", () => {
  it.each([
    { answerFromRecalledEvidence: true, boundedQueryVariants: "fast" as const },
    { answerFromRecalledEvidence: true, boundedQueryVariants: "quality" as const },
    { answerFromRecalledEvidence: true, boundedQueryVariants: "quality" as const, selectionRerank: "deterministic-v1" as const, selectionRerankPool: 31 },
    { answerFromRecalledEvidence: true, boundedQueryVariants: "quality" as const, selectionRerank: "learned-v1" as const, selectionRerankPool: 31 },
    { answerFromRecalledEvidence: true, boundedQueryVariants: "quality" as const, answerTimeSelection: true, selectionPool: 23 }
  ])("shares existing quotas and head protection: %j", (p) => {
    const planned = { ...plan(p), variants: [] };
    const expectedPool = "selectionRerankPool" in p ? 31 : "selectionPool" in p ? 23 : p.boundedQueryVariants === "fast" ? 50 : 100;
    expect(planned.poolSize).toBe(expectedPool);
    expect(planned.rawQuota).toBe(Math.floor(expectedPool * 0.4));
    expect(planned.factQuota).toBe(Math.floor(expectedPool * 0.4));
    expect(planned.variantQuota).toBe(expectedPool - 2 * Math.floor(expectedPool * 0.4));
    const original = Array.from({ length: p.boundedQueryVariants === "fast" ? 60 : 120 }, (_, i) => raw(`raw-${i}`, 10 - i / 1000));
    const nominee = raw("event", 4, { source: { timestamp: "2024-03-01" } }, "Ada visited the museum yesterday.");
    const wrongSubject = { ...event("wrong-subject", "2024-02-29"), record: { ...event("wrong-subject", "2024-02-29").record, content: "Bora visited the museum." } };
    const wrongTopic = { ...event("wrong-topic", "2024-02-29"), record: { ...event("wrong-topic", "2024-02-29").record, content: "Ada painted." } };
    const admitted = [...original, nominee, wrongSubject, wrongTopic];
    const before = JSON.stringify(admitted);
    const mixed = variants.mixMemoryQueryCandidates(original, admitted, planned);
    expect(mixed).toHaveLength(planned.poolSize);
    expect(ids(mixed).slice(0, Math.min(10, planned.rawQuota, planned.factQuota))).toEqual(ids(original).slice(0, Math.min(10, planned.rawQuota, planned.factQuota)));
    expect(ids(mixed)).toContain("event");
    expect(ids(mixed)).not.toContain("wrong-subject");
    expect(ids(mixed)).not.toContain("wrong-topic");
    const selected = mixed.find((r) => r.record.id === "event")!;
    expect(selected).toMatchObject({ score: nominee.score, reason: nominee.reason,
      signals: { boundedVariant: { intervalMatch: 1, dateMatch: 0, legs: ["query-time"] } } });
    expect(new Set(ids(mixed)).size).toBe(mixed.length);
    expect(mixed.filter((r) => !ids(original).includes(r.record.id)).length).toBeLessThanOrEqual(planned.variantQuota);
    expect(variants.mixMemoryQueryCandidates(original, admitted, planned)).toEqual(mixed);
    expect(JSON.stringify(admitted)).toBe(before);
    // The omitted row may exist elsewhere, but only admitted rows are inspectable here.
    expect(ids(variants.mixMemoryQueryCandidates(original, original, planned))).not.toContain(nominee.record.id);
    expect(variants.mixMemoryQueryCandidates(original, original, planned)).toEqual(original.slice(0, planned.poolSize));
  });

  it("preserves the original bounded prefix on corpus/row/score limits", () => {
    const p = plan();
    const original = Array.from({ length: 60 }, (_, i) => raw(`r-${i}`));
    const oversized = raw("long", 1, {}, "x".repeat(32769));
    const corpus = Array.from({ length: 62 }, (_, i) => raw(`c-${i}`, 1, {}, "x".repeat(32768)));
    for (const admitted of [Array.from({ length: 4097 }, () => original[0]!), [oversized], corpus, [raw("nan", NaN)]]) {
      expect(variants.mixMemoryQueryCandidates(original, admitted, p)).toEqual(original.slice(0, 50));
    }
  });

  it("uses one shared novelty allowance and keeps outside/undated rows eligible", () => {
    const p = plan();
    const rows = [raw("head", 10), event("outside", "2024-02-28", "day", 9.9), event("inside", "2024-02-29", "day", 9.8), raw("weak", 0.1)];
    const before = JSON.stringify(rows);
    const result = variants.coverMemoryQueryFacets(rows, p);
    expect(ids(result)).toEqual(["head", "inside", "outside", "weak"]);
    expect(new Set(result)).toEqual(new Set(rows));
    expect(JSON.stringify(rows)).toBe(before);
    const decisive = [raw("head", 10), raw("strong", 9.9), event("weak-event", "2024-02-29", "day", 0.1)];
    expect(ids(variants.coverMemoryQueryFacets(decisive, p))).toEqual(ids(decisive));
    const sourceOnly = [raw("head", 10), raw("outside", 9.9), raw("source", 9.8, { source: { timestamp: "2024-02-29" } })];
    expect(ids(variants.coverMemoryQueryFacets(sourceOnly, p))).toEqual(ids(sourceOnly));
    expect(variants.coverMemoryQueryFacets(rows.slice(0, 2), p)).toEqual(rows.slice(0, 2));
  });

  it("covers from a supported member without splitting or adding group slots", () => {
    const p = plan();
    const group = { anchorId: "answer", recordIds: ["source", "answer"] };
    const source = { ...event("source", "2024-02-29", "day", 9.8), dialogueGroup: group };
    const answer = { ...raw("answer", 9.8), dialogueGroup: group };
    const covered = variants.coverMemoryQueryFacets([raw("head", 10), raw("outside", 9.9), source, answer], p);
    expect(ids(covered)).toEqual(["head", "source", "answer", "outside"]);
    expect(ids(takeMemoryDialogueGroups(covered, 3))).toEqual(["head", "source", "answer"]);
    expect(ids(takeMemoryDialogueGroups(covered, 2))).toEqual(["head", "outside"]);
  });
});
