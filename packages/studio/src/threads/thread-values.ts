// listThreads `values` and `extract` (LangGraph threads.search values= and extract=), and countThreads `values`.
//
// `values` is containment, as the metadata filter: the thread's values must contain it (a nested object matches partially, a list
// holds each wanted item).
//
// A thread's values are its current state's values, chosen by the same head rule as GET /studio/v1/threads/{threadId}/state
// (the newest run's newest checkpoint, past a refused bridge state edit), except that a run with no records is skipped
// here; a thread with no readable run, or whose run has no checkpoint yet, has values {} (and each extract path null). Bridge (LangGraph Python) threads are read the same way, through their Studio runs.
//
// `values` runs after the caller's authorization scope and every other filter, so it reads the state of the caller's own
// remaining candidates only, and at most STUDIO_THREAD_VALUES_SCAN_LIMIT of them: more candidates refuse the whole request,
// so a total is exact or refused. `extract` reads the state of the page's threads only.

import {
  StudioProtocolError, STUDIO_THREAD_VALUES_SCAN_LIMIT, type JsonObject, type JsonValue, type StudioThread, type StudioThreadExtract,
  type StudioThreadExtracted, type StudioThreadQuery, type StudioThreadState
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { runState } from "./history-view.js";
import { priorFor } from "./thread-messages.js";
import { threadHead } from "./thread-head.js";
import { jsonContains, queryThreads } from "./thread-views.js";

/** A thread's current state: its newest run's state, skipping a refused native bridge state edit; nulls before any run. */
export async function currentThreadState(state: StudioServerState, threadId: string): Promise<StudioThreadState> {
  return threadStateOf(state, threadId, false);
}

/**
 * The state walk of currentThreadState, over the shared head rule (threadHead). With `skipMissing`, a linked run that has
 * no records (a run Studio cannot read) is passed over for the next-older run, as the plain thread list drops a run without
 * a summary; without it, such a run answers not_found, as GET .../state does.
 */
async function threadStateOf(state: StudioServerState, threadId: string, skipMissing: boolean): Promise<StudioThreadState> {
  const head = await threadHead(state, threadId,
    skipMissing ? (error) => error instanceof StudioProtocolError && error.code === "not_found" : undefined);
  return head === undefined ? { threadId, runId: null, state: null } : { threadId, runId: head.runId, state: runState(head.view, await priorFor(state, head.view)) };
}

/**
 * The values `values` and `extract` read: the current state's values, or {} without one. A linked run with no records
 * is passed over, so one unreadable run does not fail a whole list or count. When the run GET .../state would use has no
 * records, GET .../state answers not_found, while `values` and `extract` use the next-older readable run.
 */
export async function threadValues(state: StudioServerState, threadId: string): Promise<JsonObject> {
  return (await threadStateOf(state, threadId, true)).state?.values ?? {};
}

/** Whether `values` contains `wanted`: the thread search's metadata containment (jsonContains), so a nested object is a subset and a list holds each wanted item. */
export function valuesMatch(values: JsonObject, wanted: JsonObject): boolean {
  return jsonContains(values, wanted);
}

/**
 * queryThreads with `values`: `threads` are already inside the caller's scope. Every cheaper filter runs first; the
 * remaining candidates' state is read (refused past the limit), then sort and page. Returns the values read, by thread id,
 * so `extract` reuses them.
 */
export async function queryThreadValues(
  state: StudioServerState, threads: readonly StudioThread[], query: StudioThreadQuery
): Promise<{ readonly total: number; readonly page: StudioThread[]; readonly values: ReadonlyMap<string, JsonObject> }> {
  const wanted = query.values;
  if (wanted === undefined) return { ...queryThreads(threads, query), values: new Map() };
  const candidates = queryThreads(threads, { ...query, offset: 0, limit: Number.MAX_SAFE_INTEGER }).page;
  const scanLimit = STUDIO_THREAD_VALUES_SCAN_LIMIT;
  if (candidates.length > scanLimit) {
    throw new StudioProtocolError("values_scan_too_large",
      `values reads the state of at most ${scanLimit} threads; narrow the list with another filter (entry, status, metadata, search or ids)`, 400,
      { parameter: "values", field: "values", limit: scanLimit });
  }
  const read = new Map<string, JsonObject>();
  const matching: StudioThread[] = [];
  for (const thread of candidates) {
    const values = await threadValues(state, thread.id);
    read.set(thread.id, values);
    if (valuesMatch(values, wanted)) matching.push(thread);
  }
  return { total: matching.length, page: matching.slice(query.offset, query.offset + query.limit), values: read };
}

/** The page's threads with `extracted` for the query's `extract`; unchanged without one. */
export async function withExtracted(
  state: StudioServerState, page: readonly StudioThread[], query: StudioThreadQuery, known: ReadonlyMap<string, JsonObject>
): Promise<StudioThread[]> {
  const extract = query.extract;
  if (extract === undefined) return [...page];
  const threads: StudioThread[] = [];
  for (const thread of page) {
    const values = known.get(thread.id) ?? await threadValues(state, thread.id);
    threads.push({ ...thread, extracted: extractValues(values, extract) });
  }
  return threads;
}

/** Each alias's value at its path: object keys by name, array items by a non-negative whole-number index; null when absent. */
export function extractValues(values: JsonObject, extract: readonly StudioThreadExtract[]): StudioThreadExtracted {
  return Object.fromEntries(extract.map(({ alias, path }) => [alias, valueAt(values, path)]));
}

function valueAt(values: JsonObject, path: readonly string[]): JsonValue | null {
  let current: JsonValue = values;
  for (const part of path) {
    if (Array.isArray(current)) {
      const index = arrayIndex(part);
      if (index === undefined || index >= current.length) return null;
      current = current[index]!;
    } else if (current !== null && typeof current === "object") {
      if (!Object.hasOwn(current, part)) return null;
      current = (current as JsonObject)[part]!;
    } else return null;
  }
  return current;
}

const DIGITS = "0123456789";

/** A non-negative whole-number index without a leading zero (`0`, `12`), checked character by character. */
function arrayIndex(part: string): number | undefined {
  if (part.length > 15 || (part.length > 1 && part[0] === "0") || !Array.from(part).every((char) => DIGITS.includes(char))) return undefined;
  return Number(part);
}
