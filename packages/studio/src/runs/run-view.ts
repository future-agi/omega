// What a client sees for a stored run: one concern. Core's record and Studio's index row are merged without
// ever mixing them: while the index says a run is running (elsewhere), interrupted or cancelled, its view is
// the index snapshot at the last durable checkpoint; otherwise core's record is the truth (a breakpoint pause
// projects as `paused`). Legacy JSON runs fill in what neither knows, marked `origin: "legacy"`.

import {
  workflowRunBreakpointPause, type AgentWorkflow, type AgentWorkflowCheckpoint, type JsonObject, type WorkflowRunRecord, type WorkflowRunStore
} from "@omega/core";
import {
  parseStudioCheckpoint, publishedRequestMetadata, publicRunMetadata, runFromRecord, studioChatTurnOf, StudioProtocolError, type StudioChatPosition, type StudioRun, type StudioRunListItem, type StudioRunStatus, type StudioRunSummary
} from "@omega/studio-protocol";
import type { ActiveStudioRun, StudioRunRegistry } from "../active-runs.js";
import { recoverInterruptedRun, recoverInterruptedRuns, studioRunOwnerAlive, studioRunOwnerLeaseSync } from "./interrupted-recovery.js";
import type { LegacyStudioRuns } from "./legacy-runs.js";
import type { StudioRunIndex, StudioRunIndexEntry, StudioRunIndexHead } from "./run-index.js";
import type { StudioRunEventStore, StudioRunIndexStore } from "./run-store.js";

export interface StudioRunReadContext {
  readonly runs: WorkflowRunStore;
  readonly index: StudioRunIndexStore;
  readonly events: StudioRunEventStore;
  readonly registry: StudioRunRegistry;
  readonly legacy?: LegacyStudioRuns;
  /** Light rows of `runs`, when Studio can read them (StudioDevStore.coreRuns): a list then reads no record whole. */
  readonly coreRuns?: StudioCoreRuns;
}

/** Receives the read's outcome synchronously at the decision point, so nothing can happen in between. */
export interface StudioRunSink {
  active(run: ActiveStudioRun): void;
  stored(view: StudioRun, events: readonly JsonObject[]): void;
}

// A queued run has only its index row until it starts (runs/schedule.ts).
const LIVE: ReadonlySet<StudioRunStatus> = new Set<StudioRunStatus>(["running", "interrupted", "cancelled", "queued"]);

/**
 * Reads one run. While a store read is in flight this server may start or finish the run; then the read is
 * discarded and repeated, and the active projection or stored view is chosen synchronously afterwards. With `kinds`, only
 * those of a run's logged events are read (a record's own come with the record, all of them).
 */
export async function readStudioRun(ctx: Omit<StudioRunReadContext, "runs"> & { readonly runs: Pick<WorkflowRunStore, "get"> }, runId: string, sink: StudioRunSink, kinds?: readonly string[]): Promise<void> {
  for (;;) {
    if (deliverActive(ctx.registry, runId, sink)) return;
    const observation = ctx.registry.observeRead(runId);
    let record: WorkflowRunRecord | undefined;
    let legacy: WorkflowRunRecord | undefined;
    let view: Awaited<ReturnType<typeof studioRunView>>;
    let events: readonly JsonObject[] = [];
    try {
      record = await ctx.runs.get(runId);
      if (record === undefined && ctx.legacy !== undefined) legacy = await ctx.legacy.get(runId);
      // The index and the event log are store reads too (awaited since the run store seam), so they sit inside the
      // observed read: the choice below still follows the last await synchronously.
      view = await studioRunView(ctx.index, runId, record, legacy);
      if (view !== undefined) events = await storedEvents(ctx.events, runId, view.source, record ?? legacy, kinds);
    } finally { observation.close(); }
    if (deliverActive(ctx.registry, runId, sink)) return;
    if (observation.changed) continue;
    if (view === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
    sink.stored(view.run, events);
    return;
  }
}

function deliverActive(registry: StudioRunRegistry, runId: string, sink: StudioRunSink): boolean {
  const active = registry.active.get(runId);
  if (active !== undefined) { sink.active(active); return true; }
  const failure = registry.failures.get(runId);
  if (failure !== undefined) throw failure instanceof HeldStoreRunError ? failure : new StudioProtocolError("run_failed", failure.message, 500);
  return false;
}

/** Which store a view came from: the run index while it leads, else core's record, else the legacy file. */
export type StudioRunViewSource = "index" | "record" | "legacy";

/** The merged view of one run (marking it interrupted first if its owner is gone), or undefined. */
export async function studioRunView(
  index: StudioRunIndexStore, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord
): Promise<{ readonly run: StudioRun; readonly source: StudioRunViewSource } | undefined> {
  let entry = await index.get(runId);
  if (entry !== undefined && await recoverInterruptedRun(index, entry)) entry = await index.get(runId);
  if (entry !== undefined && (record === undefined || indexLeads(entry, record))) return { run: viewFromIndex(entry, record), source: "index" };
  if (record !== undefined) return { run: runFromRecord(record), source: "record" };
  return legacy === undefined ? undefined : { run: { ...runFromRecord(legacy), origin: "legacy" }, source: "legacy" };
}

// A settled run replays its record's events (equal to the log for runs Studio made); an in-flight or
// interrupted one replays the durable log, which also holds events after its last checkpoint.
async function storedEvents(events: StudioRunEventStore, runId: string, source: StudioRunViewSource, record: WorkflowRunRecord | undefined, kinds?: readonly string[]): Promise<readonly JsonObject[]> {
  if (source !== "index") return record?.streamEvents ?? [];
  const logged = await events.list(runId, 0, kinds);
  return logged.length > 0 ? logged.map((item) => item.event) : record?.streamEvents ?? [];
}

/** The listing projection for one bounded candidate; shares precedence and recovery with run views. */
export async function studioRunSummary(
  index: StudioRunIndexStore, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord
): Promise<StudioRunSummary | undefined> {
  let entry = await index.get(runId);
  if (entry !== undefined && await recoverInterruptedRun(index, entry)) entry = await index.get(runId);
  return listingOf(entry, record, legacy)?.summary;
}

/** One bounded candidate's listing projection with the trace id of the same selected source (index, record or legacy file). */
export async function studioRunListing(
  index: StudioRunIndexStore, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord
): Promise<StudioRunListing | undefined> {
  let entry = await index.get(runId);
  if (entry !== undefined && await recoverInterruptedRun(index, entry)) entry = await index.get(runId);
  return listingOf(entry, record, legacy);
}

/**
 * studioRunSummary on the SQLite core, for a caller inside one SQLite write (routes/threads.ts thread deletion).
 * sync: its recovery is interrupted-recovery's endIfOwnerGone on the SQLite core, which cannot be awaited there.
 */
export function studioRunSummarySync(
  index: StudioRunIndex, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord
): StudioRunSummary | undefined {
  let entry = index.get(runId);
  if (entry?.status === "running") {
    const owner = Object.hasOwn(entry, "owner") ? entry.owner : undefined, at = new Date().toISOString();
    const ended = owner !== undefined && Object.hasOwn(owner, "runtime") && owner.runtime !== undefined
      ? (Object.hasOwn(entry, "id") ? index.endExpiredRevision(entry.id, owner, at) : undefined)
      : studioRunOwnerAlive(entry.owner, studioRunOwnerLeaseSync(index, owner)) ? undefined : index.endGone(entry.id, entry.owner?.attempt, at);
    if (ended !== undefined) entry = index.get(runId);
  }
  return listingOf(entry, record, legacy)?.summary;
}

type StudioRunListing = { readonly summary: StudioRunSummary; readonly traceId: string };

function listingOf(entry: StudioRunIndexEntry | undefined, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord): StudioRunListing | undefined {
  if (entry !== undefined) {
    return record !== undefined && !indexLeads(entry, record) ? { summary: recordSummary(record), traceId: record.traceId }
      : { summary: entrySummary(entry), traceId: entry.traceId };
  }
  if (record !== undefined) return { summary: recordSummary(record), traceId: record.traceId };
  return legacy === undefined ? undefined : { summary: { ...recordSummary(legacy), origin: "legacy" }, traceId: legacy.traceId };
}

/** Inspects only the selected source: no full run projection. `lastCheckpoint` reads the run's last checkpoint from that source, when asked. */
export type StudioRunSummaryObserver = (
  summary: StudioRunSummary, workflow: AgentWorkflow, lastCheckpoint: () => Promise<AgentWorkflowCheckpoint | undefined>, traceId: string, chat: StudioChatPosition | undefined
) => void;

/** Every run this Studio knows, newest first: indexed, core-only and legacy runs, one row per run id. */
export async function listStudioRuns(
  ctx: Pick<StudioRunReadContext, "runs" | "index" | "legacy" | "coreRuns">, observe?: StudioRunSummaryObserver
): Promise<StudioRunSummary[]> {
  await recoverInterruptedRuns(ctx.index);
  const { coreRuns } = ctx;
  // Without light rows (a run store Studio does not own) every record is read, as it lists them.
  const records = new Map(coreRuns === undefined ? (await ctx.runs.list()).map((record) => [record.id, record] as const) : []);
  const rows: ReadonlyMap<string, StudioCoreRunRow> = coreRuns === undefined
    ? new Map([...records.values()].map((record) => [record.id, { id: record.id, status: record.status, version: "" }] as const)) : await coreRuns.all();
  const legacy = ctx.legacy === undefined ? [] : await ctx.legacy.list();
  const entries = await ctx.index.heads();
  const indexed = new Set(entries.map((entry) => entry.id));
  // Which records the choice below, or the row itself, needs more of than their light row.
  const asked = entries.flatMap((entry) => { const row = rows.get(entry.id); return row === undefined || leadsAnyRecord(entry, row.status) || sameEnd(entry, row) ? [] : [row]; });
  for (const row of rows.values()) if (!indexed.has(row.id)) asked.push(row);
  const facts = coreRuns === undefined ? new Map([...records.values()].map((record) => [record.id, coreRunFacts(record)] as const)) : await coreRuns.facts(asked);
  const byId = new Map<string, StudioRunSummary>();
  const add = (summary: StudioRunSummary, workflow: AgentWorkflow, lastCheckpoint: () => Promise<AgentWorkflowCheckpoint | undefined>, traceId: string, chat: StudioChatPosition | undefined) => {
    byId.set(summary.id, summary);
    observe?.(summary, workflow, lastCheckpoint, traceId, chat);
  };
  const ofCore = (id: string) => async () => coreRuns === undefined ? records.get(id)?.run.checkpoints.at(-1) : await coreRuns.lastCheckpoint(id);
  for (const entry of entries) {
    const row = rows.get(entry.id), fact = facts.get(entry.id), chat = studioChatTurnOf(entry.input.input)?.chat;
    if (fact !== undefined && !indexLeads(entry, fact)) add(factsSummary(fact), fact.workflow, ofCore(entry.id), fact.traceId, fact.chat ?? chat);
    else if (fact === undefined && row?.columns !== undefined && !leadsAnyRecord(entry, row.status) && sameEnd(entry, row)) {
      const { traceId, ...columns } = row.columns;
      add({ ...entrySummary(entry), ...columns }, entry.workflow, ofCore(entry.id), traceId, chat);
    } else add(entrySummary(entry), entry.workflow, async () => (await ctx.index.get(entry.id))?.checkpoints.at(-1), entry.traceId, chat);
  }
  for (const id of rows.keys()) {
    const fact = facts.get(id);
    if (fact !== undefined && !byId.has(id)) add(factsSummary(fact), fact.workflow, ofCore(id), fact.traceId, fact.chat);
  }
  for (const record of legacy) {
    if (!byId.has(record.id)) add({ ...recordSummary(record), origin: "legacy" }, record.workflow, async () => record.run.checkpoints.at(-1), record.traceId, studioChatTurnOf(record.input.input)?.chat);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

/** Whether the run's index row leads whatever checkpoints core's record holds (indexLeads). */
function leadsAnyRecord(entry: Pick<StudioRunIndexEntry, "status">, core: WorkflowRunRecord["status"]): boolean {
  return entry.status === "cancelled" || (LIVE.has(entry.status) && core === "waiting");
}

/**
 * Whether the index row says how core's record ended: Studio settles the row from the record it has just saved, so a row of
 * the same end written after the record names the record's last checkpoint and its pause. A record another tool saved later
 * is newer than the row, and is asked itself.
 */
function sameEnd(entry: StudioRunIndexHead, row: StudioCoreRunRow): boolean {
  return row.columns !== undefined && entry.updatedAt >= row.columns.updatedAt && (entry.status === row.status || (entry.status === "paused" && row.status === "waiting"));
}

/**
 * `ctx.runs` for a reader that asks nothing about a run's checkpoints or events: an ended run's record comes without them. A
 * run that waits, or whose index row may lead (indexLeads), is told apart by its checkpoints, and is read whole.
 */
export function studioRunsWithoutCheckpoints(ctx: Pick<StudioRunReadContext, "runs" | "index" | "coreRuns">): Pick<WorkflowRunStore, "get"> {
  const { coreRuns } = ctx;
  if (coreRuns === undefined) return ctx.runs;
  return { get: async (id) => {
    const row = (await coreRuns.some([id])).get(id), entry = (await ctx.index.heads([id]))[0];
    return row === undefined || row.status === "waiting" || (entry !== undefined && LIVE.has(entry.status)) ? await ctx.runs.get(id) : await coreRuns.withoutCheckpoints(id);
  } };
}

/**
 * What tells these runs' stored forms apart from earlier ones, by id: equal means neither the index row nor core's record was
 * written in between. A run without one (a legacy run, or any run of a store with no light rows) is left out.
 */
export async function studioRunVersions(ctx: Pick<StudioRunReadContext, "index" | "coreRuns">, ids: readonly string[]): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  if (ctx.coreRuns === undefined || ids.length === 0) return versions;
  const rows = await ctx.coreRuns.some(ids);
  for (const [id, row] of rows) versions.set(id, row.version);
  for (const { id, status, updatedAt, lastCheckpointId, attempt } of await ctx.index.heads(ids)) {
    versions.set(id, JSON.stringify([versions.get(id) ?? null, status, updatedAt, lastCheckpointId ?? null, attempt]));
  }
  return versions;
}

// A native agent entry generates one agent step between the input and output. Use the recorded graph's step
// rather than the project entry's display label or its current definition.
export function runAgentIdentity(workflow: AgentWorkflow): StudioRunListItem["agent"] {
  const steps = workflow.nodes.filter((node) => node.kind !== "input" && node.kind !== "output");
  const step = steps[0];
  if (steps.length !== 1 || step?.kind !== "agent") return undefined;
  const config = step.config, id = config !== undefined && Object.hasOwn(config, "agentId") ? config.agentId : undefined, name = step.label;
  return typeof id === "string" && id.length > 0 && typeof name === "string" && name.length > 0 ? { id, name } : undefined;
}

// The index leads while the run is live in Studio's terms, unless core's record has settled past the index's
// last checkpoint (a process that died between saving the record and settling the index).
function indexLeads(entry: Pick<StudioRunIndexEntry, "status" | "lastCheckpointId">, core: WorkflowRunRecord | StudioCoreRunFacts): boolean {
  if (!LIVE.has(entry.status)) return false;
  // A cancel is Studio's decision: core's record of the same run says failed (or waiting, claimed by the cancel).
  if (leadsAnyRecord(entry, core.status)) return true;
  const last = entry.lastCheckpointId;
  return last !== undefined && !("run" in core ? core.run.checkpoints.some((checkpoint) => checkpoint.id === last) : core.checkpointIds.includes(last));
}

function viewFromIndex(entry: StudioRunIndexEntry, record: WorkflowRunRecord | undefined): StudioRun {
  const metadata = publicRunMetadata(record !== undefined && Object.hasOwn(record, "metadata") ? record.metadata : undefined, entry.status)
    ?? publishedRequestMetadata(Object.hasOwn(entry, "publishedMetadata") ? entry.publishedMetadata : undefined);
  return {
    id: entry.id,
    workflowId: entry.workflowId,
    traceId: entry.traceId,
    status: entry.status,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    startedAt: entry.startedAt,
    endedAt: LIVE.has(entry.status) && entry.status !== "cancelled" ? null : entry.updatedAt,
    output: null,
    supersteps: Math.max(0, ...entry.checkpoints.map((checkpoint) => checkpoint.superstep + 1)),
    steps: [...entry.steps],
    checkpoints: entry.checkpoints.map((checkpoint) => parseStudioCheckpoint(checkpoint)),
    ...(metadata === undefined ? {} : { metadata }),
    ...(entry.lastCheckpointId === undefined ? {} : { lastCheckpointId: entry.lastCheckpointId }),
    ...(entry.interruptedAt === undefined ? {} : { interruptedAt: entry.interruptedAt })
  };
}

function entrySummary(entry: StudioRunIndexHead): StudioRunSummary {
  return {
    id: entry.id, workflowId: entry.workflowId, status: entry.status, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    ...(entry.lastCheckpointId === undefined ? {} : { lastCheckpointId: entry.lastCheckpointId })
  };
}

// A summary straight from a record, without validating every checkpoint, so one odd record cannot hide the list.
function recordSummary(record: WorkflowRunRecord): StudioRunSummary {
  const lastCheckpointId = record.run.checkpoints.at(-1)?.id;
  return {
    id: record.id, workflowId: record.workflowId, createdAt: record.createdAt, updatedAt: record.updatedAt,
    status: workflowRunBreakpointPause(record.run) === undefined ? record.status : "paused",
    ...(lastCheckpointId === undefined ? {} : { lastCheckpointId })
  };
}

function factsSummary(core: StudioCoreRunFacts): StudioRunSummary {
  const lastCheckpointId = core.checkpointIds.at(-1);
  return {
    id: core.id, workflowId: core.workflowId, createdAt: core.createdAt, updatedAt: core.updatedAt, status: core.paused ? "paused" : core.status,
    ...(lastCheckpointId === undefined ? {} : { lastCheckpointId })
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { coreRunFacts, type StudioCoreRunFacts, type StudioCoreRunRow, type StudioCoreRuns } from "./core-run-rows.js";
import { HeldStoreRunError } from "../store/held-store.js";
