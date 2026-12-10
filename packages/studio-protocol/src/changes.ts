// The project change stream's records: one concern, pure. `GET /studio/v1/changes/stream` tells a client every change
// to a run's status, to a thread and to what waits for a person, for every run of the project, whoever made it (this
// page, another tab, the API, a script, another omega dev on the same store). It sends the whole project once as one
// `studio.snapshot` frame, then `studio.replayed`, then one `studio.changes` frame per change the server saw. A client
// applies each frame whole, so every view reading its copy shows the same moment. A reconnect gets a fresh snapshot
// (no cursor is needed: the snapshot replaces what the client held). Nothing here imports Node or core at runtime.

import type { StudioInterrupt } from "./interrupt.js";
import type { StudioRunStatus } from "./run.js";
import type { StudioThread } from "./thread.js";

/** SSE event name for the complete project state sent on connection. */
export const STUDIO_CHANGE_SNAPSHOT = "studio.snapshot";
/** SSE event name for one atomic update to the client's project state. */
export const STUDIO_CHANGE_DELTA = "studio.changes";

/** One run as the change stream tells it: the records every view's status is read from (`studioShownRunStatus`). */
export interface StudioChangeRun {
  readonly id: string;
  readonly threadId: string | null;
  readonly entryId: string | null;
  /** Its status as `GET /studio/v1/runs/{runId}` reports it (Studio's run index while it leads). */
  readonly status: StudioRunStatus;
  /** Whether a tool call of it waits for a person (a pending `tool` interrupt, as clients see it). */
  readonly toolCallWaiting: boolean;
  /** Its execution attempts so far: a Continue begins a new one. 0 for a run Studio's index does not hold. */
  readonly attempt: number;
  /** The checkpoint a Continue resumes from. */
  readonly lastCheckpointId: string | null;
  readonly updatedAt: string;
}

/** The whole project as a client holds it: runs and threads by id, and the interrupts that are pending now. */
export interface StudioProjectState {
  readonly runs: Readonly<Record<string, StudioChangeRun>>;
  /** Every thread as `GET /studio/v1/threads` reports it. */
  readonly threads: Readonly<Record<string, StudioThread>>;
  /** Pending interrupts (breakpoint pauses too; a decision being taken is still pending), by id. */
  readonly interrupts: Readonly<Record<string, StudioInterrupt>>;
}

/** Initial project state before any run, thread or pending-interrupt snapshot has arrived. */
export const EMPTY_STUDIO_PROJECT_STATE: StudioProjectState = { runs: {}, threads: {}, interrupts: {} };

interface StudioChangePosition {
  /** This server's stream: a new omega dev (or a store reopened) has another one. */
  readonly epoch: string;
  /** The change's number on this epoch; a snapshot carries the number of the last change it includes. */
  readonly seq: number;
}

/** The whole project, once per connection. */
export interface StudioChangeSnapshot extends StudioChangePosition {
  readonly kind: typeof STUDIO_CHANGE_SNAPSHOT;
  readonly runs: readonly StudioChangeRun[];
  readonly threads: readonly StudioThread[];
  readonly interrupts: readonly StudioInterrupt[];
}

/** What one change did: applied whole. */
export interface StudioChangeBody {
  /** Runs that are new or changed, as they are now. */
  readonly runs: readonly StudioChangeRun[];
  readonly removedRunIds: readonly string[];
  readonly threads: readonly StudioThread[];
  readonly removedThreadIds: readonly string[];
  /** Interrupts that became pending, changed, or stopped being pending, each as it is now (its status says which). */
  readonly interrupts: readonly StudioInterrupt[];
  /** Interrupts that stopped being pending and whose record is gone (their run was deleted). */
  readonly removedInterruptIds: readonly string[];
}

/** One project-state change with its stream epoch and sequence number. */
export interface StudioChangeDelta extends StudioChangePosition, StudioChangeBody {
  readonly kind: typeof STUDIO_CHANGE_DELTA;
}

/** A complete snapshot or one atomic project-state update carried by the change stream. */
export type StudioChangeFrame = StudioChangeSnapshot | StudioChangeDelta;

/** A project state from lists (the server's reads, a snapshot); interrupts that are not pending are left out. */
export function studioProjectState(parts: {
  readonly runs: readonly StudioChangeRun[]; readonly threads: readonly StudioThread[]; readonly interrupts: readonly StudioInterrupt[];
}): StudioProjectState {
  return {
    runs: byId(parts.runs), threads: byId(parts.threads), interrupts: byId(parts.interrupts.filter((item) => item.status === "pending"))
  };
}

/** Serialize the complete client project state at the supplied stream epoch and sequence. */
export function studioChangeSnapshot(state: StudioProjectState, epoch: string, seq: number): StudioChangeSnapshot {
  return {
    kind: STUDIO_CHANGE_SNAPSHOT, epoch, seq, runs: Object.values(state.runs), threads: Object.values(state.threads),
    interrupts: Object.values(state.interrupts)
  };
}

/**
 * What changed from `before` to `after`, or undefined when nothing did. `settled` gives an interrupt that stopped being
 * pending as it is now (resolved or withdrawn); one it cannot give is listed in `removedInterruptIds`.
 */
export function diffStudioProjectState(
  before: StudioProjectState, after: StudioProjectState, settled: (id: string) => StudioInterrupt | undefined = () => undefined
): StudioChangeBody | undefined {
  const runs = changed(before.runs, after.runs);
  const threads = changed(before.threads, after.threads);
  const interrupts: StudioInterrupt[] = changed(before.interrupts, after.interrupts);
  const removedInterruptIds: string[] = [];
  for (const id of removed(before.interrupts, after.interrupts)) {
    const now = settled(id);
    if (now !== undefined && now.status !== "pending") interrupts.push(now); else removedInterruptIds.push(id);
  }
  const body: StudioChangeBody = {
    runs, removedRunIds: removed(before.runs, after.runs), threads, removedThreadIds: removed(before.threads, after.threads),
    interrupts, removedInterruptIds
  };
  return Object.values(body).every((items: readonly unknown[]) => items.length === 0) ? undefined : body;
}

/** The project after a frame: a snapshot replaces it, a change is applied whole. */
export function applyStudioChangeFrame(state: StudioProjectState, frame: StudioChangeFrame): StudioProjectState {
  if (frame.kind === STUDIO_CHANGE_SNAPSHOT) return studioProjectState(frame);
  const runs = { ...state.runs };
  for (const run of frame.runs) runs[run.id] = run;
  for (const id of frame.removedRunIds) delete runs[id];
  const threads = { ...state.threads };
  for (const thread of frame.threads) threads[thread.id] = thread;
  for (const id of frame.removedThreadIds) delete threads[id];
  const interrupts = { ...state.interrupts };
  for (const item of frame.interrupts) { if (item.status === "pending") interrupts[item.id] = item; else delete interrupts[item.id]; }
  for (const id of frame.removedInterruptIds) delete interrupts[id];
  return { runs, threads, interrupts };
}

/** The change frame an SSE frame carries, or undefined (a `studio.replayed` frame, a heartbeat, something else). */
export function parseStudioChangeFrame(frame: { readonly event: string; readonly data: string }): StudioChangeFrame | undefined {
  if (frame.event !== STUDIO_CHANGE_SNAPSHOT && frame.event !== STUDIO_CHANGE_DELTA) return undefined;
  let value: unknown;
  try { value = JSON.parse(frame.data); } catch { return undefined; }
  if (typeof value !== "object" || value === null) return undefined;
  const data = value as Record<string, unknown>;
  if (data.kind !== frame.event || typeof data.epoch !== "string" || typeof data.seq !== "number") return undefined;
  const lists = frame.event === STUDIO_CHANGE_SNAPSHOT
    ? [data.runs, data.threads, data.interrupts]
    : [data.runs, data.removedRunIds, data.threads, data.removedThreadIds, data.interrupts, data.removedInterruptIds];
  return lists.every(Array.isArray) ? data as unknown as StudioChangeFrame : undefined;
}

function byId<T extends { readonly id: string }>(items: readonly T[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const item of items) out[item.id] = item;
  return out;
}

function changed<T>(before: Readonly<Record<string, T>>, after: Readonly<Record<string, T>>): T[] {
  return Object.keys(after).filter((id) => !Object.hasOwn(before, id) || !sameJson(before[id], after[id])).map((id) => after[id]!);
}

function removed(before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(before).filter((id) => !Object.hasOwn(after, id));
}

/** Equal as JSON, whatever the key order. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]));
}
