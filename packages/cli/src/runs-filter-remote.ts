import { evaluateFilter, filterOutcome, filterUsesLatency, type FilterNode, type FilterRow } from "./runs-filter.js";
import { ownField } from "./own-fields.js";

/**
 * The scan behind `omega runs list --filter`: pages the Studio run list newest first, evaluates the expression on each
 * run, and stops at `limit` matches or `maxScan` runs read. A latency term needs a run's wall time, which the list does not
 * carry, so it is read from the run's totals: only for a run that has ended (a queued, running, paused or waiting run has
 * no latency), only when the list row alone does not decide the answer, at most `concurrency` at a time, and only for the
 * runs this scan reaches.
 *
 * Fail closed: a run whose latency was needed but could not be read is never matched and is reported, so the caller cannot
 * take its absence for a "no".
 */
export const FILTER_PAGE_MAX = 1000;
/** The statuses of a run that has ended. Only these runs have a latency. */
export const LATENCY_STATUSES: readonly string[] = ["succeeded", "failed", "cancelled", "interrupted"];
/** How far, in list rows, latency reads may run ahead of the row being decided, per allowed concurrent read. */
const READ_AHEAD_PER_SLOT = 4;

/** One page of the run list: its raw rows (already validated) and the server's cursor. */
export interface FilterPage { readonly rows: readonly Record<string, unknown>[]; readonly nextOffset: number | null }
export interface FilterScanIo {
  /** The run list at `offset`, newest first, at most `limit` rows, with the server-side status filter the caller chose. */
  readonly page: (offset: number, limit: number) => Promise<FilterPage>;
  /** An ended run's latency in milliseconds, or null when it never started or has no end; rejects when it cannot be read. */
  readonly latency: (id: string) => Promise<number | null>;
}
export interface FilterScanOptions { readonly filter: FilterNode; readonly limit: number; readonly maxScan: number; readonly concurrency: number }
/** A match. `latencyMs` is undefined when the run's latency was not read because the list row alone decided it. */
export interface FilterRun { readonly item: Record<string, unknown>; readonly latencyMs: number | null | undefined }
export interface FilterScan {
  readonly found: readonly FilterRun[];
  /** Runs examined, each once; a run the list shifted onto a later page is not counted again. */
  readonly scanned: number;
  /** Ids of runs whose latency could not be read: never matched. */
  readonly unreadable: readonly string[];
  readonly stoppedBy: "limit" | "max-scan" | null;
}

/** A row's answer without a read, or "read" when it depends on the run's latency. */
type Plan = { readonly matches: boolean; readonly latencyMs: number | null | undefined } | "read";
/** A settled latency read: never a rejected promise, so reads still in flight when the scan ends cannot go unhandled. */
interface Settled { readonly latencyMs: number | null | undefined; readonly abort: Error | undefined }

function text(value: unknown): string | null { return typeof value === "string" ? value : null; }
/** The evaluator's view of a validated list row. */
function rowOf(item: Record<string, unknown>, latencyMs: number | null): FilterRow {
  return { id: text(ownField(item, "id")) ?? "", status: text(ownField(item, "status")) ?? "", entryId: text(ownField(item, "entryId")),
    workflowId: text(ownField(item, "workflowId")) ?? "", threadId: text(ownField(item, "threadId")), traceId: text(ownField(item, "traceId")) ?? "",
    createdAt: text(ownField(item, "createdAt")) ?? "", updatedAt: text(ownField(item, "updatedAt")) ?? "", latencyMs };
}
/** An id that is a dot segment, or holds a slash, would address another path once a URL is built: never asked for. */
function safeId(id: string): boolean { return id !== "." && id !== ".." && !id.includes("/"); }

function planOf(filter: FilterNode, item: Record<string, unknown>, needsLatency: boolean): Plan {
  const row = rowOf(item, null), ended = LATENCY_STATUSES.includes(text(ownField(item, "status")) ?? "");
  // No latency term, or a run that has not ended (no latency at all): the list row is the whole answer.
  if (!needsLatency || !ended) return { matches: evaluateFilter(filter, row), latencyMs: needsLatency ? null : undefined };
  const outcome = filterOutcome(filter, row);
  return outcome === undefined ? "read" : { matches: outcome, latencyMs: undefined };
}

export async function scanFilteredRuns(options: FilterScanOptions, io: FilterScanIo): Promise<FilterScan> {
  const found: FilterRun[] = [], unreadable: string[] = [], seen = new Set<string>();
  const needsLatency = filterUsesLatency(options.filter);
  const slots = Math.max(1, options.concurrency), ahead = slots * READ_AHEAD_PER_SLOT;
  let offset = 0, scanned = 0;
  for (;;) {
    const want = Math.min(FILTER_PAGE_MAX, options.maxScan - scanned);
    const { rows: listed, nextOffset } = await io.page(offset, want);
    // Runs created during the scan shift later pages; a run already examined is not examined or counted again.
    const rows = listed.filter((item) => {
      const id = text(ownField(item, "id")) ?? "";
      if (seen.has(id)) return false;
      seen.add(id); return true;
    });
    const base = scanned;
    /** Called with the number of this page's rows examined so far; the scan is over once `limit` runs matched. */
    const done = (examined: number): FilterScan | undefined => {
      scanned = base + examined;
      if (found.length < options.limit) return undefined;
      return { found, scanned, unreadable, stoppedBy: examined === rows.length && nextOffset === null ? null : "limit" };
    };
    const plans = rows.map((item) => planOf(options.filter, item, needsLatency));
    // A small pool: up to `slots` reads in flight, started in list order and a bounded distance ahead of the row being
    // decided, so one slow read does not hold the others back, and a scan that ends at --limit stops starting reads.
    const readRows = plans.flatMap((plan, index) => plan === "read" ? [index] : []);
    const reads = new Map<number, Promise<Settled>>();
    let started = 0, inFlight = 0, deciding = 0, stopped = false;
    const pump = (): void => {
      while (!stopped && inFlight < slots && started < readRows.length && readRows[started]! < deciding + ahead) {
        const index = readRows[started]!;
        started += 1; inFlight += 1;
        reads.set(index, readLatency(rows[index]!, io).then((settled) => { inFlight -= 1; pump(); return settled; }));
      }
    };
    for (let index = 0; index < rows.length; index++) {
      deciding = index;
      const item = rows[index]!, plan = plans[index]!;
      let matches: boolean, latencyMs: number | null | undefined;
      if (plan === "read") {
        pump();
        // Every read before this row has settled, so this row's read has started.
        const settled = await reads.get(index)!;
        reads.delete(index);
        if (settled.abort !== undefined) { stopped = true; throw settled.abort; }
        latencyMs = settled.latencyMs;
        if (latencyMs === undefined) { unreadable.push(text(ownField(item, "id")) ?? ""); matches = false; }
        else matches = evaluateFilter(options.filter, rowOf(item, latencyMs));
      } else ({ matches, latencyMs } = plan);
      if (matches) found.push({ item, latencyMs });
      const finished = done(index + 1);
      if (finished !== undefined) { stopped = true; return finished; }
    }
    scanned = base + rows.length;
    if (nextOffset === null) return { found, scanned, unreadable, stoppedBy: null };
    if (scanned >= options.maxScan) return { found, scanned, unreadable, stoppedBy: "max-scan" };
    offset = nextOffset;
  }
}

/** A run's latency; null when it has none; undefined when it could not be read. Ctrl-C (AbortError) is handed back to end the scan. */
async function readLatency(item: Record<string, unknown>, io: FilterScanIo): Promise<Settled> {
  const id = text(ownField(item, "id")) ?? "";
  if (!safeId(id)) return { latencyMs: undefined, abort: undefined };
  try { return { latencyMs: await io.latency(id), abort: undefined }; } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return { latencyMs: undefined, abort: error };
    return { latencyMs: undefined, abort: undefined };
  }
}
