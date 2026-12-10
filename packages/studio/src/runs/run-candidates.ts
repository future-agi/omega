// Server-owned ListTasks candidates, not an HTTP listing or an authorization decision.
import { compareWorkflowRunKeys, listWorkflowRunsOrdered, type WorkflowRunKey } from "@omega/core";
import type { StudioRunListItem as StudioRunListEntry, StudioRunStatus } from "@omega/studio-protocol";

/** A candidate run as this store-level scan lists it: no tracing project, which belongs to the caller-scoped run list. */
type StudioRunListItem = Omit<StudioRunListEntry, "project">;
import type { StudioDevStore } from "../store/dev-store.js";
import type { LegacyStudioRuns } from "./legacy-runs.js";
import { studioRunListing } from "./run-view.js";

/** S2 shares one budget across every batch/page/total scan in a request. Never send it to clients. */
export interface StudioRunCandidateBudget { remaining: number }
export interface StudioRunCandidateQuery {
  readonly entryId: string;
  readonly contextId?: string;
  /** Already mapped Studio statuses; [] matches nothing. */
  readonly statuses?: readonly StudioRunStatus[];
  /** Inclusive persisted snapshot time, not state-transition time; fractional precision is retained. */
  readonly updatedAtGte?: string;
  readonly after?: WorkflowRunKey;
  readonly limit?: number;
  readonly budget?: StudioRunCandidateBudget;
  readonly signal?: AbortSignal;
}
/** ListTasks' one request-scoped pass: the filters only; no continuation, page size or caller budget. */
export type StudioRunCandidateFilter = Omit<StudioRunCandidateQuery, "after" | "limit" | "budget">;
export interface StudioRunCandidatePage {
  readonly runs: readonly StudioRunListItem[];
  readonly after?: WorkflowRunKey;
  readonly hasMore: boolean;
  readonly checked: number;
}

/**
 * Entry links are scanned in bounded batches; core ordering alone cannot order a merged view.
 * Reconcile each batch first, then merge its sorted summaries into a bounded global page/lookahead.
 * No backend list() or whole-entry materialization. All candidates (including misses) consume budget.
 * S2 owns search/read policy, visible totals, HMAC cursors, deadline and generic error masking.
 */
export async function listStudioRunCandidates(
  store: Pick<StudioDevStore, "sqlite" | "runs" | "runStore" | "records" | "runStoreExternal">,
  query: StudioRunCandidateQuery,
  legacy?: Pick<LegacyStudioRuns, "get">
): Promise<StudioRunCandidatePage> {
  return scanCandidates(store, query, 100, legacy);
}

/**
 * Every matching candidate of an entry in one pass: each link is read and charged once, whatever the filters, so the
 * 10,000-link ceiling (a masked capacity failure) depends only on the entry, never on a context's visibility.
 */
export async function listAllStudioRunCandidates(
  store: Pick<StudioDevStore, "sqlite" | "runs" | "runStore" | "records" | "runStoreExternal">,
  query: StudioRunCandidateFilter,
  legacy?: Pick<LegacyStudioRuns, "get">
): Promise<StudioRunCandidatePage> {
  const { entryId, contextId, statuses, updatedAtGte, signal } = query;
  return scanCandidates(store, { entryId, ...(contextId === undefined ? {} : { contextId }), ...(statuses === undefined ? {} : { statuses }),
    ...(updatedAtGte === undefined ? {} : { updatedAtGte }), ...(signal === undefined ? {} : { signal }), limit: 10000, budget: { remaining: 10000 } }, 10000, legacy);
}

async function scanCandidates(
  store: Pick<StudioDevStore, "sqlite" | "runs" | "runStore" | "records" | "runStoreExternal">,
  query: StudioRunCandidateQuery,
  maxLimit: number,
  legacy?: Pick<LegacyStudioRuns, "get">
): Promise<StudioRunCandidatePage> {
  const { entryId, contextId, updatedAtGte, signal } = query;
  const limit = query.limit ?? 50, budget = query.budget ?? { remaining: 10000 };
  const after = query.after === undefined ? undefined : { ...query.after };
  const statuses = query.statuses === undefined ? undefined : new Set(query.statuses);
  if (typeof entryId !== "string" || !entryId || !Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new RangeError("Invalid Studio candidate query");
  }
  if (!Number.isInteger(budget.remaining) || budget.remaining < 0 || budget.remaining > 10000) {
    throw new RangeError("Invalid Studio candidate budget");
  }
  if (after !== undefined) {
    if (typeof after.id !== "string" || !after.id) throw new RangeError("Invalid Studio candidate key");
    compareWorkflowRunKeys(after, after);
  }
  if (updatedAtGte !== undefined) compareWorkflowRunKeys({ id: "", updatedAt: updatedAtGte }, { id: "", updatedAt: updatedAtGte });
  signal?.throwIfAborted();
  const firstLinks = store.runStoreExternal ? undefined : store.sqlite.prepare(`SELECT run_id, thread_id FROM studio_run_links
    WHERE entry_id = ? ORDER BY run_id ASC LIMIT 100`);
  const links = store.runStoreExternal ? undefined : store.sqlite.prepare(`SELECT run_id, thread_id FROM studio_run_links
    WHERE entry_id = ? AND run_id > ? ORDER BY run_id ASC LIMIT 100`);
  // With a run store URL the links are Postgres rows (the records seam has no keyset read: one read, charged by batch below).
  const external = store.runStoreExternal
    ? (await store.records.threads.links()).filter((link) => link.entryId === entryId)
      .map((link) => ({ run_id: link.runId, thread_id: link.threadId })).sort((a, b) => (a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0))
    : undefined;
  let linkAfter: string | null = null, checked = 0;
  let page: StudioRunListItem[] = [];
  for (;;) {
    signal?.throwIfAborted();
    const batch = (external !== undefined ? external.filter((link) => linkAfter === null || link.run_id > linkAfter).slice(0, 100)
      : linkAfter === null ? firstLinks!.all(entryId) : links!.all(entryId, linkAfter)) as Array<{ run_id: unknown; thread_id: unknown }>;
    if (batch.length === 0) break;
    if (batch.length > budget.remaining) throw new Error("Studio candidate capacity exceeded");
    budget.remaining -= batch.length;
    checked += batch.length;
    const request = { runIds: batch.map((link) => String(link.run_id)), limit: 100 };
    // Do not push filters into core: a losing core snapshot may have a different status/time.
    const core = store.runs.listOrdered !== undefined ? await store.runs.listOrdered(request)
      : await listWorkflowRunsOrdered({ get: (id) => { signal?.throwIfAborted(); return store.runs.get(id); } }, request);
    signal?.throwIfAborted();
    const coreIds = new Set(core.map((row) => row.id));
    const resolved: StudioRunListItem[] = [];
    for (const link of batch) {
      signal?.throwIfAborted();
      const id = String(link.run_id), threadId = typeof link.thread_id === "string" ? link.thread_id : null;
      const record = coreIds.has(id) ? await store.runs.get(id) : undefined;
      signal?.throwIfAborted();
      let listing = await studioRunListing(store.runStore.index, id, record);
      if (listing === undefined && legacy !== undefined) {
        const old = await legacy.get(id);
        signal?.throwIfAborted();
        listing = await studioRunListing(store.runStore.index, id, undefined, old);
      }
      if (listing === undefined || (contextId !== undefined && (threadId ?? id) !== contextId)) continue;
      // The selected source's trace: this store-level scan has no live registry, so a resume executing in this process
      // may report a newer trace on GET /studio/v1/runs/{id}. ListTasks never shows the candidate's traceId.
      const { summary, traceId } = listing;
      if (statuses !== undefined && !statuses.has(summary.status)) continue;
      if (updatedAtGte !== undefined && compareWorkflowRunKeys(summary, { id, updatedAt: updatedAtGte }) > 0) continue;
      if (after !== undefined && compareWorkflowRunKeys(summary, after) <= 0) continue;
      resolved.push({ id, workflowId: summary.workflowId, traceId, status: summary.status, createdAt: summary.createdAt,
        updatedAt: summary.updatedAt, lastCheckpointId: summary.lastCheckpointId ?? null, threadId, entryId });
    }
    resolved.sort(compareWorkflowRunKeys);
    // Both inputs are bounded sorted streams; keep only the earliest limit + 1 keys.
    const merged: StudioRunListItem[] = [];
    let left = 0, right = 0;
    while (merged.length <= limit && (left < page.length || right < resolved.length)) {
      const takeLeft = right === resolved.length || (left < page.length && compareWorkflowRunKeys(page[left]!, resolved[right]!) <= 0);
      merged.push(takeLeft ? page[left++]! : resolved[right++]!);
    }
    page = merged;
    linkAfter = String(batch[batch.length - 1]!.run_id);
    if (batch.length < 100) break;
  }
  signal?.throwIfAborted();
  const runs = page.slice(0, limit), last = runs.at(-1);
  return { runs, hasMore: page.length > limit, checked,
    ...(last === undefined ? {} : { after: { id: last.id, updatedAt: last.updatedAt } }) };
}
