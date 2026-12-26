// What a client sees for a stored run: one concern. Core's record and Studio's index row are merged without
// ever mixing them: while the index says a run is running (elsewhere), interrupted or cancelled, its view is
// the index snapshot at the last durable checkpoint; otherwise core's record is the truth (a breakpoint pause
// projects as `paused`). Legacy JSON runs fill in what neither knows, marked `origin: "legacy"`.

import {
  workflowRunBreakpointPause, type AgentWorkflow, type AgentWorkflowCheckpoint, type JsonObject, type WorkflowRunRecord, type WorkflowRunStore
} from "@omega/core";
import {
  parseStudioCheckpoint, publishedRequestMetadata, publicRunMetadata, runFromRecord, StudioProtocolError, type StudioRun, type StudioRunListItem, type StudioRunStatus, type StudioRunSummary
} from "@omega/studio-protocol";
import { readRun, runRow, runRowSync, type StudioRunRead, type StudioRunRow } from "./run-row.js";
import type { ActiveStudioRun, StudioRunRegistry } from "../active-runs.js";
import { recoverInterruptedRun, recoverInterruptedRuns, studioRunOwnerAlive, studioRunOwnerLeaseSync } from "./interrupted-recovery.js";
import type { LegacyStudioRuns } from "./legacy-runs.js";
import { withIndexedCheckpoints } from "./completed-checkpoints.js";
import { withRecordedEvents } from "./recorded-events.js";
import type { StudioRunIndex, StudioRunIndexEntry } from "./run-index.js";
import type { StudioRunEventStore, StudioRunIndexStore } from "./run-store.js";

export interface StudioRunReadContext {
  readonly runs: WorkflowRunStore;
  readonly index: StudioRunIndexStore;
  readonly events: StudioRunEventStore;
  readonly registry: StudioRunRegistry;
  readonly legacy?: LegacyStudioRuns;
}

/** Receives the read's outcome synchronously at the decision point, so nothing can happen in between. */
export interface StudioRunSink {
  active(run: ActiveStudioRun): void;
  stored(view: StudioRun, events: readonly JsonObject[]): void;
  /** `false`: this reader uses no events, so none are read, and `stored` gets none. */
  readonly usesEvents?: boolean;
}

// A queued run has only its index row until it starts (runs/schedule.ts).
const LIVE: ReadonlySet<StudioRunStatus> = new Set<StudioRunStatus>(["running", "interrupted", "cancelled", "queued"]);

/**
 * Reads one run. While a store read is in flight this server may start or finish the run; then the read is
 * discarded and repeated, and the active projection or stored view is chosen synchronously afterwards.
 */
export async function readStudioRun(ctx: StudioRunReadContext, runId: string, sink: StudioRunSink, read: StudioRunRead = "whole"): Promise<void> {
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
      if (record !== undefined && read === "whole") record = withRecordedEvents(record);
      // The index and the event log are store reads too (awaited since the run store seam), so they sit inside the
      // observed read: the choice below still follows the last await synchronously.
      view = await studioRunView(ctx.index, runId, record, legacy, read);
      if (view !== undefined && sink.usesEvents !== false) events = await storedEvents(ctx.events, runId, view.source, record ?? legacy);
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
  if (failure !== undefined) throw new StudioProtocolError("run_failed", failure.message, 500);
  return false;
}

/** Which store a view came from: the run index while it leads, else core's record, else the legacy file. */
export type StudioRunViewSource = "index" | "record" | "legacy";

/** The merged view of one run (marking it interrupted first if its owner is gone), or undefined. */
export async function studioRunView(
  index: StudioRunIndexStore, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord, read: StudioRunRead = "whole"
): Promise<{ readonly run: StudioRun; readonly source: StudioRunViewSource } | undefined> {
  let entry = await readRun(index, runId, read);
  if (entry !== undefined && await recoverInterruptedRun(index, entry)) entry = await readRun(index, runId, read);
  if (entry !== undefined && (record === undefined || indexLeads(entry, record))) return { run: viewFromIndex(entry, record), source: "index" };
  if (record !== undefined) return { run: runFromRecord(withIndexedCheckpoints(record, entry?.checkpoints)), source: "record" };
  return legacy === undefined ? undefined : { run: { ...runFromRecord(legacy), origin: "legacy" }, source: "legacy" };
}

// A settled run replays its record's events (equal to the log for runs Studio made; a very long run's name their checkpoints
// only, runs/long-run-record.ts); an in-flight or interrupted one replays the durable log, which also holds events after its
// last checkpoint.
async function storedEvents(events: StudioRunEventStore, runId: string, source: StudioRunViewSource, record: WorkflowRunRecord | undefined): Promise<readonly JsonObject[]> {
  if (source !== "index") return record?.streamEvents ?? [];
  const logged = await events.list(runId);
  return logged.length > 0 ? logged.map((item) => item.event) : record?.streamEvents ?? [];
}

/** The listing projection for one bounded candidate; shares precedence and recovery with run views. */
export async function studioRunSummary(
  index: StudioRunIndexStore, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord
): Promise<StudioRunSummary | undefined> {
  let entry = await runRow(index, runId);
  if (entry !== undefined && await recoverInterruptedRun(index, entry)) entry = await runRow(index, runId);
  return listingOf(entry, record, legacy)?.summary;
}

/** One bounded candidate's listing projection with the trace id of the same selected source (index, record or legacy file). */
export async function studioRunListing(
  index: StudioRunIndexStore, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord
): Promise<StudioRunListing | undefined> {
  let entry = await runRow(index, runId);
  if (entry !== undefined && await recoverInterruptedRun(index, entry)) entry = await runRow(index, runId);
  return listingOf(entry, record, legacy);
}

/**
 * studioRunSummary on the SQLite core, for a caller inside one SQLite write (routes/threads.ts thread deletion).
 * sync: its recovery is interrupted-recovery's endIfOwnerGone on the SQLite core, which cannot be awaited there.
 */
export function studioRunSummarySync(
  index: StudioRunIndex, runId: string, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord
): StudioRunSummary | undefined {
  let entry = runRowSync(index, runId);
  if (entry?.status === "running") {
    const owner = Object.hasOwn(entry, "owner") ? entry.owner : undefined, at = new Date().toISOString();
    const ended = owner !== undefined && Object.hasOwn(owner, "runtime") && owner.runtime !== undefined
      ? (Object.hasOwn(entry, "id") ? index.endExpiredRevision(entry.id, owner, at) : undefined)
      : studioRunOwnerAlive(entry.owner, studioRunOwnerLeaseSync(index, owner)) ? undefined : index.endGone(entry.id, entry.owner?.attempt, at);
    if (ended !== undefined) entry = runRowSync(index, runId);
  }
  return listingOf(entry, record, legacy)?.summary;
}

type StudioRunListing = { readonly summary: StudioRunSummary; readonly traceId: string };

function listingOf(entry: StudioRunRow | undefined, record: WorkflowRunRecord | undefined, legacy?: WorkflowRunRecord): StudioRunListing | undefined {
  if (entry !== undefined) {
    return record !== undefined && !indexLeads(entry, record) ? { summary: recordSummary(record), traceId: record.traceId }
      : { summary: entrySummary(entry), traceId: entry.traceId };
  }
  if (record !== undefined) return { summary: recordSummary(record), traceId: record.traceId };
  return legacy === undefined ? undefined : { summary: { ...recordSummary(legacy), origin: "legacy" }, traceId: legacy.traceId };
}

/** Inspects only the selected source, synchronously with its summary; no full run projection or additional read. */
export type StudioRunSummaryObserver = (
  summary: StudioRunSummary, workflow: AgentWorkflow, checkpoint: AgentWorkflowCheckpoint | undefined, traceId: string
) => void;

/** Every run this Studio knows, newest first: indexed, core-only and legacy runs, one row per run id. */
export async function listStudioRuns(
  ctx: Pick<StudioRunReadContext, "runs" | "index" | "legacy">, observe?: StudioRunSummaryObserver
): Promise<StudioRunSummary[]> {
  await recoverInterruptedRuns(ctx.index);
  const records = await ctx.runs.list();
  const legacy = ctx.legacy === undefined ? [] : await ctx.legacy.list();
  const byId = new Map<string, StudioRunSummary>();
  const add = (summary: StudioRunSummary, workflow: AgentWorkflow, checkpoints: readonly AgentWorkflowCheckpoint[], traceId: string) => {
    byId.set(summary.id, summary);
    observe?.(summary, workflow, checkpoints.at(-1), traceId);
  };
  const recordById = new Map(records.map((record) => [record.id, record]));
  for (const entry of await ctx.index.list()) {
    const record = recordById.get(entry.id);
    if (record !== undefined && !indexLeads(entry, record)) add(recordSummary(record), record.workflow, record.run.checkpoints, record.traceId);
    else add(entrySummary(entry), entry.workflow, entry.checkpoints, entry.traceId);
  }
  for (const record of records) if (!byId.has(record.id)) add(recordSummary(record), record.workflow, record.run.checkpoints, record.traceId);
  for (const record of legacy) if (!byId.has(record.id)) add({ ...recordSummary(record), origin: "legacy" }, record.workflow, record.run.checkpoints, record.traceId);
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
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
function indexLeads(entry: StudioRunRow, record: WorkflowRunRecord): boolean {
  if (!LIVE.has(entry.status)) return false;
  // A cancel is Studio's decision: core's record of the same run says failed (or waiting, claimed by the cancel).
  if (entry.status === "cancelled") return true;
  const coreSettledPast = record.status !== "waiting" &&
    (entry.lastCheckpointId === undefined || record.run.checkpoints.some((checkpoint) => checkpoint.id === entry.lastCheckpointId));
  return !coreSettledPast;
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

function entrySummary(entry: StudioRunRow): StudioRunSummary {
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
