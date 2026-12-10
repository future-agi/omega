/**
 * Own-data opt-ins and the planner / explain key sets (OPT_IN_KEYS in strategy/plan.ts and
 * EXPLAIN_OPT_IN_KEYS in memory-explain.ts).
 *
 * The store reads `retrieval.recencyFromValidTime` and `retrieval.queryCenteredWindow` by OWN DATA
 * descriptor only: an accessor or an inherited value is off, a non-enumerable own `true` is on. The
 * planner's layer and explain's diagnostic copy must read them the same way: never run an accessor,
 * and carry a non-enumerable own value, so explain() enables exactly what search() enables.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { explainMemoryRecall, type MemoryRecallExplanation } from "./memory-explain.js";
import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { planMemoryRetrieval } from "./strategy/index.js";
import { createBitemporalEnvelope, withBitemporalEnvelope } from "./temporal/index.js";
import type { MemoryQuery, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse("2026-11-16T12:00:00.000Z");
const NOW = new Date(NOW_MS).toISOString();
const at = (daysBefore: number) => new Date(NOW_MS - daysBefore * DAY_MS).toISOString();

afterEach(() => { vi.useRealTimers(); });

const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const surfacedIds = (explanation: MemoryRecallExplanation) => explanation.surfaced.map((row) => row.recordId);
// The explanation minus its echo of the caller's query object (which holds the variant itself).
const view = ({ query: _query, explainedAt: _at, ...rest }: MemoryRecallExplanation) => JSON.stringify(rest);
const explainClock = { now: () => "2030-01-01T00:00:00.000Z" };

const throwingGetter = (key: string) => vi.fn(() => { throw new Error(`${key} getter read`); });
const accessor = (base: object, key: string, get: () => unknown, enumerable: boolean) =>
  Object.defineProperty({ ...base }, key, { get, enumerable, configurable: true });
const hidden = (base: object, key: string, value: unknown) =>
  Object.defineProperty({ ...base }, key, { value, enumerable: false, writable: true, configurable: true });

// ---------------------------------------------------------------------------------------------
// recencyFromValidTime: two records whose ingest order and valid-time order disagree.
// ---------------------------------------------------------------------------------------------

/**
 * EARLY is ingested 20 days before NOW but its fact became valid 1 day before NOW; LATE is ingested
 * 1 day before NOW and its fact became valid 400 days before NOW. Ingest-time recency ranks LATE
 * first; valid-time recency ranks EARLY first.
 */
async function recencyStore() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const store = new InMemoryMemoryStore({ embedder: null });
  const put = async (ingestDaysBefore: number, validDaysBefore: number) => {
    vi.setSystemTime(NOW_MS - ingestDaysBefore * DAY_MS);
    const envelope = createBitemporalEnvelope({ validFrom: at(validDaysBefore), recordedAt: at(ingestDaysBefore), coverage: "asserted" });
    return store.put({ scope: "user", ownerId: "u", content: "The user's manager is Morgan.", tags: [], importance: 0.5,
      metadata: withBitemporalEnvelope(undefined, envelope) });
  };
  const early = await put(20, 1);
  const late = await put(1, 400);
  vi.setSystemTime(NOW_MS);
  return { store, early, late };
}

const recencyQuery = (retrieval: object): MemoryQuery =>
  ({ text: "manager", scopes: ["user"], ownerId: "u", limit: 10, now: NOW, retrieval: retrieval as MemoryRetrievalPolicy });

// ---------------------------------------------------------------------------------------------
// queryCenteredWindow: a long record whose answer sits in its tail.
// ---------------------------------------------------------------------------------------------

const answer = "The observatory archive opens on Thursday.";
const long = `${"Routine inventory was checked. ".repeat(90)}${answer} The published schedule is current.`;

async function windowStore() {
  const seen: MemorySelectionRequest[] = [];
  const selector: MemorySelector = {
    async select(request) {
      seen.push(request);
      return { text: request.candidates.filter((item) => item.content.includes(answer)).map((item) => `[${item.id}]`).join("\n") };
    }
  };
  const store = new InMemoryMemoryStore({ selector, embedder: null });
  const target = await store.put({ scope: "workspace", workspaceId: "w", content: long, tags: [], importance: 0.5 });
  for (const text of ["The observatory archive is large.", "The observatory archive has a new roof.", "Archive staff open the observatory gate."]) {
    await store.put({ scope: "workspace", workspaceId: "w", content: text, tags: [], importance: 0.5 });
  }
  return { store, seen, target };
}

const windowQuery = (retrieval: object): MemoryQuery =>
  ({ scopes: ["workspace"], workspaceId: "w", text: "When does the observatory archive open?", now: NOW, limit: 1,
    retrieval: retrieval as MemoryRetrievalPolicy });
/** What the selector was shown: the window flag and each candidate's (possibly windowed) excerpt. */
const shown = (request: MemorySelectionRequest | undefined) => ({
  queryCenteredWindow: request === undefined ? "no request" : Object.hasOwn(request, "queryCenteredWindow") ? request.queryCenteredWindow : "absent",
  excerpts: request?.candidates.map((item) => item.content) ?? []
});

// ---------------------------------------------------------------------------------------------

describe("recencyFromValidTime: planner and explain read it as the store does (own data only)", () => {
  const KEY = "recencyFromValidTime";
  // No `strategy` key: the default auto strategy runs the planner's layer over the caller's policy.
  const base = { mode: "keyword" } as const;

  it("fixture: the envelope reorders search (valid time on) against ingest time (omitted)", async () => {
    const { store, early, late } = await recencyStore();
    expect(ids(await store.search(recencyQuery(base)))).toEqual([late.id, early.id]);
    expect(ids(await store.search(recencyQuery({ ...base, [KEY]: true })))).toEqual([early.id, late.id]);
  });

  it("(a) a throwing accessor: search and explain do not throw, never run it, and equal the omitted case", async () => {
    const { store } = await recencyStore();
    const omittedSearch = JSON.stringify(await store.search(recencyQuery(base)));
    const omitted = await explainMemoryRecall(store, recencyQuery(base), explainClock);
    for (const enumerable of [true, false]) {
      const getter = throwingGetter(KEY);
      const retrieval = accessor(base, KEY, getter, enumerable);
      expect(JSON.stringify(await store.search(recencyQuery(retrieval)))).toBe(omittedSearch);
      const explained = await explainMemoryRecall(store, recencyQuery(retrieval), explainClock);
      expect(view(explained)).toBe(view(omitted));
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("(b) a non-enumerable own true: explain applies it exactly as search does (ids and recency order)", async () => {
    const { store, early, late } = await recencyStore();
    const retrieval = hidden(base, KEY, true);
    const searched = await store.search(recencyQuery(retrieval));
    expect(ids(searched)).toEqual([early.id, late.id]);
    const explained = await explainMemoryRecall(store, recencyQuery(retrieval), explainClock);
    expect(surfacedIds(explained)).toEqual(ids(searched));
    // The same valid-time recency terms the enumerable opt-in produces.
    const enumerable = await explainMemoryRecall(store, recencyQuery({ ...base, [KEY]: true }), explainClock);
    expect(view(explained)).toBe(view(enumerable));
  });

  it("(c) the auto planner never runs the getter", () => {
    for (const enumerable of [true, false]) {
      const getter = throwingGetter(KEY);
      const policy = accessor(base, KEY, getter, enumerable) as MemoryRetrievalPolicy;
      expect(() => planMemoryRetrieval("who is the user's manager", policy, "auto")).not.toThrow();
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("(d) own enumerable true: explain equals search (positive control)", async () => {
    const { store, early, late } = await recencyStore();
    const retrieval = { ...base, [KEY]: true };
    const searched = await store.search(recencyQuery(retrieval));
    expect(ids(searched)).toEqual([early.id, late.id]);
    expect(surfacedIds(await explainMemoryRecall(store, recencyQuery(retrieval), explainClock))).toEqual(ids(searched));
  });
});

describe("queryCenteredWindow: planner and explain read it as the store does (own data only)", () => {
  const KEY = "queryCenteredWindow";
  const base = { answerTimeSelection: true, selectionPool: 10 } as const;

  it("fixture: the window lets the selector see the long record's tail answer", async () => {
    const off = await windowStore();
    expect(ids(await off.store.search(windowQuery(base)))).not.toEqual([off.target.id]);
    const on = await windowStore();
    expect(ids(await on.store.search(windowQuery({ ...base, [KEY]: true })))).toEqual([on.target.id]);
    expect(shown(on.seen[0]).queryCenteredWindow).toBe(true);
  });

  it("(a) a throwing accessor: search and explain do not throw, never run it, and equal the omitted case", async () => {
    const { store, seen } = await windowStore();
    const omittedSearch = JSON.stringify(await store.search(windowQuery(base)));
    const omitted = await explainMemoryRecall(store, windowQuery(base), explainClock);
    const omittedShown = shown(seen.at(-1));
    for (const enumerable of [true, false]) {
      const getter = throwingGetter(KEY);
      const retrieval = accessor(base, KEY, getter, enumerable);
      expect(JSON.stringify(await store.search(windowQuery(retrieval)))).toBe(omittedSearch);
      const explained = await explainMemoryRecall(store, windowQuery(retrieval), explainClock);
      expect(view(explained)).toBe(view(omitted));
      expect(shown(seen.at(-1))).toEqual(omittedShown);
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("(b) a non-enumerable own true: explain applies it exactly as search does (ids and windowed excerpt)", async () => {
    const retrieval = hidden(base, KEY, true);
    const searchRun = await windowStore();
    const searched = await searchRun.store.search(windowQuery(retrieval));
    expect(ids(searched)).toEqual([searchRun.target.id]);
    expect(shown(searchRun.seen[0]).queryCenteredWindow).toBe(true);
    const explainRun = await windowStore();
    const explained = await explainMemoryRecall(explainRun.store, windowQuery(retrieval), explainClock);
    expect(surfacedIds(explained)).toEqual([explainRun.target.id]);
    expect(shown(explainRun.seen.at(-1))).toEqual(shown(searchRun.seen[0]));
    expect(shown(explainRun.seen.at(-1)).excerpts.some((excerpt) => excerpt.includes(answer))).toBe(true);
  });

  it("(c) the auto planner never runs the getter", () => {
    for (const enumerable of [true, false]) {
      const getter = throwingGetter(KEY);
      const policy = accessor(base, KEY, getter, enumerable) as MemoryRetrievalPolicy;
      expect(() => planMemoryRetrieval("When does the observatory archive open?", policy, "auto")).not.toThrow();
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("(d) own enumerable true: explain equals search (positive control)", async () => {
    const retrieval = { ...base, [KEY]: true };
    const searchRun = await windowStore();
    const searched = await searchRun.store.search(windowQuery(retrieval));
    expect(ids(searched)).toEqual([searchRun.target.id]);
    const explainRun = await windowStore();
    const explained = await explainMemoryRecall(explainRun.store, windowQuery(retrieval), explainClock);
    expect(surfacedIds(explained)).toEqual([explainRun.target.id]);
    expect(shown(explainRun.seen.at(-1))).toEqual(shown(searchRun.seen[0]));
  });
});
