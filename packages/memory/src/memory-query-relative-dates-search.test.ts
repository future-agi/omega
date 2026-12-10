import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, searchMemoryRecords } from "./stores/memory.js";
import * as strategy from "./strategy/index.js";
import * as variants from "./strategy/query-variants.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

const NOW = "2026-11-09T12:00:00Z";
const NEXT_WEEK = "2026-11-16T12:00:00Z";
const QUESTION = "What did Mina do last week?";
const INTERVAL = {
  phrase: "last week",
  anchorDay: "2026-11-09",
  startDay: "2026-11-02",
  endDayExclusive: "2026-11-09",
  granularity: "week"
};
const directories: string[] = [];
const options = { embedder: null, selector: null, lexical: false, graph: false } as const;

// Keep this an ordinary search while disabling unrelated optional rerankers in the fixture.
const retrieval: MemoryRetrievalPolicy = {
  answerFromRecalledEvidence: true,
  boundedQueryVariants: "fast",
  includeDiagnostics: true,
  replyPromotion: false,
  joinCompletion: false,
  lexicalAssociation: false,
  rankResolution: false,
  rankFusion: false
};

function query(policy: MemoryRetrievalPolicy = retrieval): MemoryQuery {
  return { text: QUESTION, scopes: ["workspace"], workspaceId: "visible", limit: 10, now: NOW, retrieval: policy };
}

const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id).sort();

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture(kind: "memory" | "file" = "memory") {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  let store: InMemoryMemoryStore | FileMemoryStore;
  if (kind === "file") {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-query-relative-dates-"));
    directories.push(directory);
    store = new FileMemoryStore(path.join(directory, "memory.json"), options);
  } else {
    store = new InMemoryMemoryStore(options);
  }
  const event = (value: string): NonNullable<MemoryRecord["metadata"]> => ({
    fact: { eventTime: { value, granularity: "day" } }
  });
  const inside = await store.put({
    scope: "workspace", workspaceId: "visible", content: "Mina visited the museum.", tags: [], importance: 0.5,
    metadata: { ...event("2026-11-05"), expiresAt: "2026-11-10T00:00:00Z" }
  });
  const outside = await store.put({
    scope: "workspace", workspaceId: "visible", content: "Mina completed the pottery course.", tags: [], importance: 0.5,
    metadata: event("2026-10-28")
  });
  const hidden = await store.put({
    scope: "user", ownerId: "other-owner", content: "Mina visited the museum last week.", tags: [], importance: 1,
    metadata: event("2026-11-05")
  });
  const otherWorkspace = await store.put({
    scope: "workspace", workspaceId: "other-workspace", content: "Mina visited the museum last week.", tags: [], importance: 1,
    metadata: event("2026-11-05")
  });
  return { store, inside, outside, hidden, otherWorkspace };
}

describe("relative dates through ordinary store search", () => {
  it.each(["memory", "file"] as const)("%s forwards the caller clock to both plans and the actual candidate search", async (kind) => {
    const { store, inside, outside, hidden, otherWorkspace } = await fixture(kind);
    const plan = vi.spyOn(strategy, "planMemoryRetrieval");
    const mix = vi.spyOn(variants, "mixMemoryQueryCandidates");
    const request = query();
    const rows = await store.search(request);

    expect(plan).toHaveBeenCalledTimes(2);
    expect(plan.mock.calls.map((call) => call[3])).toEqual([{ now: NOW }, { now: NOW }]);
    expect(plan.mock.results[0]?.value).toEqual(plan.mock.results[1]?.value);
    expect(mix).toHaveBeenCalledTimes(1);
    const candidatePlan = mix.mock.calls[0]![2];
    expect(candidatePlan).toEqual(plan.mock.results[0]?.value.candidates);
    expect(candidatePlan.queryTime).toMatchObject(INTERVAL);
    expect(candidatePlan.original).toBe(QUESTION);
    expect(candidatePlan.facets).toEqual([{ id: "query-time:2026-11-02/2026-11-09", terms: [] }]);
    expect(variants.memoryCandidateIntervalMatch(inside, candidatePlan.queryTime!)).toBe(1);
    expect(variants.memoryCandidateIntervalMatch(outside, candidatePlan.queryTime!)).toBe(0);

    // The real mixer receives only admitted records, and time is not a visibility filter.
    expect(ids(mix.mock.calls[0]![1])).toEqual([inside.id, outside.id].sort());
    expect(ids(rows)).toEqual([inside.id, outside.id].sort());
    expect(ids(rows)).not.toContain(hidden.id);
    expect(ids(rows)).not.toContain(otherWorkspace.id);
    expect(rows.every((row) => row.temporal === undefined)).toBe(true);
    expect(request).not.toHaveProperty("asOf");
    expect(rows.every((row) => row.signals !== undefined)).toBe(true);
  });

  it.each(["memory", "file"] as const)("%s shares one fallback clock across an async week boundary, TTL and recency", async (kind) => {
    const { store, inside, outside } = await fixture(kind);
    const original = strategy.planMemoryRetrieval;
    let shifted = false;
    const plan = vi.spyOn(strategy, "planMemoryRetrieval").mockImplementation((...args) => {
      const result = original(...args);
      if (!shifted) {
        shifted = true;
        // Graph retrieval is awaited after this first planning call; scoring happens later.
        vi.setSystemTime(new Date(NEXT_WEEK));
      }
      return result;
    });
    const mix = vi.spyOn(variants, "mixMemoryQueryCandidates");
    const { now: _now, ...withoutNow } = query();
    const request = Object.freeze(withoutNow);
    const rows = await store.search(request);

    expect(plan).toHaveBeenCalledTimes(2);
    expect(plan.mock.calls.map((call) => call[3])).toEqual([
      { now: "2026-11-09T12:00:00.000Z" }, { now: "2026-11-09T12:00:00.000Z" }
    ]);
    expect(plan.mock.results[0]?.value).toEqual(plan.mock.results[1]?.value);
    expect(mix.mock.calls[0]?.[2].queryTime).toMatchObject(INTERVAL);
    expect(ids(rows)).toEqual([inside.id, outside.id].sort());
    expect(request).not.toHaveProperty("now");
    expect(request).not.toHaveProperty("asOf");

    // Even after the wall-clock jump, the captured clock yields the explicit-clock result bytes.
    // In particular the inside record is not expired, and recency still uses the first instant.
    const pinned = await store.search(query());
    expect(rows).toEqual(pinned);
  });

  it("uses the supplied now rather than a later wall clock", async () => {
    const { store } = await fixture();
    const first = await store.search(query());
    vi.setSystemTime(new Date(NEXT_WEEK));
    const mix = vi.spyOn(variants, "mixMemoryQueryCandidates");
    expect(await store.search(query())).toEqual(first);
    expect(mix.mock.calls[0]?.[2].queryTime).toMatchObject(INTERVAL);
  });

  it("also forwards the same clock when named strategies are off", async () => {
    const { store, inside, outside } = await fixture();
    const plan = vi.spyOn(strategy, "planMemoryRetrieval");
    const mix = vi.spyOn(variants, "mixMemoryQueryCandidates");
    const rows = await store.search(query({ ...retrieval, strategy: "off" }));
    expect(plan).not.toHaveBeenCalled();
    expect(mix).toHaveBeenCalledTimes(1);
    expect(mix.mock.calls[0]?.[2].queryTime).toMatchObject(INTERVAL);
    expect(ids(rows)).toEqual([inside.id, outside.id].sort());
    expect(rows.every((row) => row.strategy === undefined)).toBe(true);
  });

  it("captures the fallback clock for direct synchronous scoring too", async () => {
    const { store, inside, outside } = await fixture();
    const records = await store.list();
    const mix = vi.spyOn(variants, "mixMemoryQueryCandidates");
    const { now: _now, ...request } = query();
    const rows = searchMemoryRecords(records, request);
    expect(mix).toHaveBeenCalledTimes(1);
    expect(mix.mock.calls[0]?.[2].queryTime).toMatchObject(INTERVAL);
    expect(ids(rows)).toEqual([inside.id, outside.id].sort());
    expect(rows).toEqual(searchMemoryRecords(records, query()));
    expect(request).not.toHaveProperty("now");
  });

  it("keeps omitted and off bounded variants identical and bypasses exact lookup", async () => {
    const { store, inside, outside } = await fixture();
    const { boundedQueryVariants: _bounded, answerFromRecalledEvidence: _answer, ...defaultPolicy } = retrieval;
    const mix = vi.spyOn(variants, "mixMemoryQueryCandidates");
    const defaults = await store.search(query(defaultPolicy));
    const off = await store.search(query({ ...defaultPolicy, boundedQueryVariants: "off" }));
    expect(defaults).toEqual(off);
    expect(ids(off)).toEqual([inside.id, outside.id].sort());
    expect(mix).not.toHaveBeenCalled();

    const exact = { ...query(), text: "Mina visited", retrieval: { ...retrieval, mode: "exact" as const } };
    expect(await store.search(exact)).toEqual(await store.search({
      ...exact, retrieval: { ...exact.retrieval, boundedQueryVariants: "off" }
    }));
    expect(mix).not.toHaveBeenCalled();
  });
});
