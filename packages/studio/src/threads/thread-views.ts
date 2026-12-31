// What a thread reports: one concern. Status, runs, last run and recency are derived on every read and never stored,
// so a thread cannot disagree with its runs. Its status is the one every view shows (`studioShownThread`): from its
// runs' statuses in the run index and their tool calls waiting for a person (calls/tool-waits.ts), so a run waiting
// on a tool call makes it waiting, though the index says running. Lists are filtered, searched and sorted on those
// derived values, so the status filter lists exactly the threads whose status says it.

import { canonicalJson } from "@omega/core";
import {
  studioShownThread, studioThreadRunStates, type StudioRunLineage, type StudioRunSummary, type StudioThread, type StudioThreadQuery, type StudioThreadSelected
} from "@omega/studio-protocol";
import type { ThreadRunEvidence } from "./run-views.js";
import type { StudioThreadRow } from "./thread-store.js";

/** Shared recency rule for API views and the synchronous expiry precondition. */
export function effectiveThreadUpdatedAt(row: Pick<StudioThreadRow, "updatedAt">, last: Pick<StudioRunSummary, "updatedAt"> | undefined): string {
  return last !== undefined && last.updatedAt > row.updatedAt ? last.updatedAt : row.updatedAt;
}

/**
 * A thread as `/studio/v1/threads` reports it. `toolWaits` holds the runs with a tool call waiting for a person now;
 * a run whose summary no store can read (its records are gone) is left out of `runs`. A run forked, replayed or copied
 * from another names it (`parentRunId`, `relation`), from `lineage`: the rail's run tree.
 */
export function threadView(
  row: StudioThreadRow, runIds: readonly string[],
  summaries: ReadonlyMap<string, StudioRunSummary & ThreadRunEvidence>, toolWaits: ReadonlySet<string>,
  lineage: ReadonlyMap<string, StudioRunLineage> = new Map()
): StudioThread {
  const known = runIds.flatMap((id) => {
    const summary = summaries.get(id);
    const from = lineage.get(id);
    if (summary === undefined) return [];
    return [{ id, status: summary.status, ...(summary.nativeInterrupt === undefined ? {} : { nativeInterrupt: summary.nativeInterrupt }),
      ...(summary.bridgeCheckpointAt === undefined ? {} : { bridgeCheckpointAt: summary.bridgeCheckpointAt }),
      ...(from === undefined ? {} : { parentRunId: from.parentRunId, relation: from.relation }),
      ...(summary.chat === undefined ? {} : { chat: summary.chat }) }];
  });
  const runs = studioThreadRunStates(known, toolWaits);
  const lastId = runIds.at(-1);
  const last = lastId === undefined ? undefined : summaries.get(lastId);
  const updatedAt = effectiveThreadUpdatedAt(row, last);
  return {
    ...(Object.hasOwn(row, "ttl") && row.ttl !== undefined ? { ttl: row.ttl } : {}),
    id: row.id, entryId: row.entryId, name: row.name, metadata: row.metadata, model: row.model ?? null, status: studioShownThread(runs).status, runs,
    runCount: runIds.length, lastRunId: lastId ?? null, lastRunStatus: last?.status ?? null, createdAt: row.createdAt, updatedAt
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A filter list's items with the repeated primitives dropped: one scan of the stored list answers each distinct primitive once. */
function uniqueWanted(filter: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  return filter.filter((wanted) => {
    if (wanted !== null && typeof wanted === "object") return true;
    const key = `${typeof wanted}:${canonicalJson(wanted as never)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Whether `stored` contains `filter` as LangGraph's thread search reads a metadata filter (Postgres `metadata @> filter`):
 * an object filter matches an object that has every one of its own keys with a value that contains the filter's (extra stored
 * keys are allowed, and `{}` matches any object); an array filter matches an array when every filter element is contained by
 * some stored element (order and repeats do not matter); any other value matches an equal value (compared as canonical JSON).
 * Only own keys are read. The walk is bounded by the filter and the stored value, which the request limits already bound.
 */
export function jsonContains(stored: unknown, filter: unknown): boolean {
  if (Array.isArray(filter)) return Array.isArray(stored) && uniqueWanted(filter).every((wanted) => stored.some((item) => jsonContains(item, wanted)));
  if (isPlainObject(filter)) {
    return isPlainObject(stored) && Object.keys(filter).every((key) => Object.hasOwn(stored, key) && jsonContains(stored[key], filter[key]));
  }
  if (Array.isArray(stored) || isPlainObject(stored)) return false;
  return canonicalJson(stored) === canonicalJson(filter);
}

/** Filters (ids included), searches and sorts derived thread views; returns the matching total and the page. `select` is the caller's. */
export function queryThreads(threads: readonly StudioThread[], query: StudioThreadQuery): { readonly total: number; readonly page: StudioThread[] } {
  const needle = query.search?.toLowerCase(), ids = query.ids === undefined ? undefined : new Set(query.ids);
  const matching = threads.filter((thread) =>
    (ids === undefined || ids.has(thread.id)) &&
    (query.entryId === undefined || thread.entryId === query.entryId) &&
    (query.status === undefined || thread.status === query.status) &&
    (query.statuses === undefined || query.statuses.includes(thread.status)) &&
    // The caller's metadata filter is containment; the authorization scope (threadScopeCovers, run before this) stays an exact check.
    (query.metadata === undefined || Object.entries(query.metadata).every(([key, value]) =>
      Object.hasOwn(thread.metadata, key) && jsonContains(thread.metadata[key], value))) &&
    (needle === undefined || [thread.id, thread.name, JSON.stringify(thread.metadata)].some((text) => text.toLowerCase().includes(needle))));
  const direction = query.order === "asc" ? 1 : -1;
  const key = (thread: StudioThread) => query.sort === "name" ? thread.name.toLowerCase()
    : query.sort === "id" ? thread.id : query.sort === "status" ? thread.status : query.sort === "createdAt" ? thread.createdAt : thread.updatedAt;
  matching.sort((a, b) => direction * (key(a).localeCompare(key(b)) || a.id.localeCompare(b.id)));
  return { total: matching.length, page: matching.slice(query.offset, query.offset + query.limit) };
}

/** A thread with only the `select`ed top-level fields, always with `id`; the thread itself without a selection. */
export function selectThreadFields(thread: StudioThread, select: StudioThreadQuery["select"]): StudioThreadSelected {
  if (select === undefined) return thread;
  return Object.fromEntries(Object.entries(thread).filter(([field]) => field === "id" || (select as readonly string[]).includes(field))) as StudioThreadSelected;
}
