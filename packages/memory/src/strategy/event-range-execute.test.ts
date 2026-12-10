import { describe, expect, it, vi } from "vitest";
import * as variants from "./query-variants.js";
import { planMemoryRetrieval } from "./plan.js";
import type { MemoryCandidatePlan, MemoryQueryTimeRequest } from "./types.js";
import type { MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";

const now: MemoryQueryTimeRequest = { now: "2024-03-01T12:00:00Z" };
const bounded = { boundedQueryVariants: "fast" } as const;
const on = { ...bounded, eventRangeExecute: true } as MemoryRetrievalPolicy;
const before = "Which museum did Ada visit before March?";

const raw = (id: string, score: number, metadata: NonNullable<MemoryRecord["metadata"]> = {}, content = "Ada visited the museum."): MemorySearchResult => ({
  record: { id, scope: "workspace", workspaceId: "w", agentId: "a", content, tags: [], importance: 0,
    createdAt: "2024-06-30T12:00:00Z", updatedAt: "2024-06-30T12:00:00Z", metadata }, score, reason: "original"
});
const month = (id: string, value: string, score: number) => raw(id, score, { fact: { eventTime: { value, granularity: "month" } } });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function plan(query: string, policy: MemoryRetrievalPolicy = on): MemoryCandidatePlan | undefined {
  return variants.planMemoryQueryVariants(query, policy, undefined, now);
}
function required(query: string): MemoryCandidatePlan {
  const planned = plan(query);
  expect(planned?.queryTime).toBeDefined();
  return planned!;
}
// Same shape the planner emits, so the position guard also runs against BASE.
const handPlan: MemoryCandidatePlan = { original: before, variants: ["ada museum visit", "museum visit"], subjects: ["Ada"],
  topicTerms: ["museum", "visit"], facets: [{ id: "query-time:1000-01-01/2024-03-01", terms: [] }], dates: [], poolSize: 50,
  rawQuota: 20, factQuota: 20, variantQuota: 10, queryTime: { phrase: "before March", startOffset: 27, endOffset: 39,
    anchorDay: "2024-03-01", startDay: "1000-01-01", endDayExclusive: "2024-03-01", granularity: "month" } };

describe("event-range execution in the query-time lane", () => {
  it("plans before-March interval", () => {
    const planned = plan(before);
    expect(planned?.queryTime).toEqual({ phrase: "before March", startOffset: 27, endOffset: 39, anchorDay: "2024-03-01",
      startDay: "1000-01-01", endDayExclusive: "2024-03-01", granularity: "month" });
    expect(planned?.variants.join(" ")).not.toContain("before");
    expect(planned?.variants.join(" ")).not.toContain("march");
  });

  it("plans after-2023 interval", () => {
    const planned = plan("Which museum did Ada visit after 2023?");
    expect(planned?.queryTime).toMatchObject({ phrase: "after 2023", startDay: "2024-01-01", endDayExclusive: "9999-12-31", granularity: "year" });
  });

  it("nominates in-range Feb row outside base pool", () => {
    const planned = required(before);
    const original = Array.from({ length: 60 }, (_, i) => raw(`raw-${i}`, 1 - i / 1000, {}, `Bora painted number ${i}.`));
    const feb = month("feb", "2024-02", 0.1);
    const mixed = variants.mixMemoryQueryCandidates(original, [...original, feb], planned);
    expect(ids(mixed)).toContain("feb");
    expect(ids(mixed)[0]).toBe("raw-0");
  });

  it("covers Feb above equal-score June", () => {
    const planned = required(before);
    const rows = [raw("head", 1), month("june", "2024-06", 0.5), month("feb", "2024-02", 0.5)];
    const covered = variants.coverMemoryQueryFacets(rows, planned);
    expect(ids(covered)[0]).toBe("head");
    expect(ids(covered).indexOf("feb")).toBeLessThan(ids(covered).indexOf("june"));
  });

  it("undated row keeps BASE position", () => {
    const planned = plan(before) ?? handPlan;
    const original = [raw("head", 1), raw("undated", 0.9), ...Array.from({ length: 5 }, (_, i) => raw(`x-${i}`, 0.5 - i / 100))];
    const mixed = variants.mixMemoryQueryCandidates(original, [...original, month("feb", "2024-02", 0.1)], planned);
    expect(ids(mixed).indexOf("undated")).toBe(1);
    const covered = variants.coverMemoryQueryFacets([raw("head", 1), raw("undated", 0.9), raw("tail", 0.5)], planned);
    expect(ids(covered)).toEqual(["head", "undated", "tail"]);
  });

  it("declines second time expression", () => {
    for (const q of ["Which museum did Ada visit before March and after 2023?", "Which museum did Ada visit before March on 2023-10-03?",
      "Which museum did Ada visit before March yesterday?", "Which museum did Ada visit before March 3?"]) {
      expect(plan(q)?.queryTime).toBeUndefined();
    }
  });

  it("OFF golden: absent/false/'true'/inherited/accessor equal BASE plan, getter never run", () => {
    const getter = vi.fn(() => { throw new Error("accessor executed"); });
    const accessor = Object.defineProperty({ ...bounded }, "eventRangeExecute", { get: getter, enumerable: true }) as MemoryRetrievalPolicy;
    const inherited = Object.assign(Object.create({ eventRangeExecute: true }), bounded) as MemoryRetrievalPolicy;
    // The shipped layering already evaluates an unknown enumerable accessor; only the hidden form is a BASE guard there.
    const hidden = Object.defineProperty({ ...bounded }, "eventRangeExecute", { get: getter, enumerable: false }) as MemoryRetrievalPolicy;
    const offs = [bounded, { ...bounded, eventRangeExecute: false }, { ...bounded, eventRangeExecute: "true" }, inherited, accessor] as MemoryRetrievalPolicy[];
    for (const q of [before, "Which museum did Ada visit after 2023?", "How many museums did Ada visit?"]) {
      const base = plan(q, bounded);
      for (const p of offs) {
        expect(plan(q, p)).toStrictEqual(base);
        // The key itself may ride along in the effective policy; the candidate plan must not move.
        if (p === accessor) continue;
        expect(planMemoryRetrieval(q, p, "auto", now).candidates).toStrictEqual(planMemoryRetrieval(q, bounded, "auto", now).candidates);
      }
    }
    for (const q of [before, "Which museum did Ada visit after 2023?"]) {
      expect(planMemoryRetrieval(q, hidden, "auto", now).candidates).toStrictEqual(planMemoryRetrieval(q, bounded, "auto", now).candidates);
    }
    expect(getter).not.toHaveBeenCalled();
  });
});
