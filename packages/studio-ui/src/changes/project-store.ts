// What the page knows about the project, as one store: one concern, pure. It is fed by one server-pushed source, the
// project change stream: a snapshot replaces it, each change is applied whole. Every surface that shows a status (the
// run's header, its canvas and node panel, the threads rail's marks and rows, the "N waiting for you" count) reads it
// through the protocol's rule, so none can show a moment another does not, whoever caused the change. A decision the
// page just made is kept for the decision panel's record of how it was decided (`withDecided`); what waits and every
// status still change only when the stream says so.

import {
  applyStudioChangeFrame, EMPTY_STUDIO_PROJECT_STATE, isStudioToolWait, studioShownThread, type StudioChangeFrame, type StudioInterrupt,
  type StudioProjectState, type StudioRunStatus, type StudioThread
} from "@omega/studio-protocol/client";

export interface ProjectStore {
  readonly project: StudioProjectState;
  /** A snapshot has arrived: the store holds the project, not nothing. */
  readonly ready: boolean;
  /** The stream is connected (false while it reconnects; a reconnect's snapshot replaces what was held). */
  readonly live: boolean;
  /** Why the stream could not be opened, while it is tried again (views then read what they can, said to be unfollowed). */
  readonly failure: string | undefined;
  /** Pending interrupts across runs (breakpoint pauses too), oldest first. */
  readonly pending: readonly StudioInterrupt[];
  /** The pending ones that wait for a person's decision: what "N waiting for you" counts. */
  readonly decisions: readonly StudioInterrupt[];
  /** The latest copy of every interrupt seen (decided ones too, for the decision panel), by id. */
  readonly known: Readonly<Record<string, StudioInterrupt>>;
  /**
   * Threads that were deleted: a change said so, or a reconnect's snapshot no longer lists one the store held. A thread
   * the store has not heard of is new (made a moment ago), never deleted.
   */
  readonly removedThreads: ReadonlySet<string>;
  /** Runs that were deleted (with their thread), by the same rule: a run the store has not heard of is not removed. */
  readonly removedRuns: ReadonlySet<string>;
  /**
   * For each deleted thread, the runs it had that are still listed after it went: a workflow module that brings its own
   * run store keeps them (Studio cannot delete from it). Empty or absent: its runs went with it.
   */
  readonly keptRuns: ReadonlyMap<string, readonly string[]>;
  /** Bumped by every change. */
  readonly version: number;
}

export const EMPTY_PROJECT_STORE: ProjectStore = {
  project: EMPTY_STUDIO_PROJECT_STATE, ready: false, live: false, failure: undefined, pending: [], decisions: [], known: {}, removedThreads: new Set(),
  removedRuns: new Set(), keptRuns: new Map(), version: 0
};

/** The store after one frame of the change stream. */
export function withFrame(store: ProjectStore, frame: StudioChangeFrame): ProjectStore {
  const project = applyStudioChangeFrame(store.project, frame);
  const known: Record<string, StudioInterrupt> = { ...store.known };
  // A snapshot lists only what is pending: one the page held pending that it does not list no longer waits.
  if (frame.kind === "studio.snapshot") for (const [id, item] of Object.entries(known)) if (item.status === "pending") delete known[id];
  for (const item of frame.interrupts) {
    const seen = known[item.id];
    // An older copy never replaces a newer one (a decision made here, then the stream's copy from before it).
    if (seen === undefined || seen.updatedAt <= item.updatedAt || item.status !== "pending") known[item.id] = item;
  }
  if (frame.kind === "studio.changes") for (const id of frame.removedInterruptIds) delete known[id];
  const snapshot = frame.kind === "studio.snapshot";
  const removedThreads = removedSince(store.removedThreads, store.project.threads, project.threads, snapshot ? [] : frame.removedThreadIds, snapshot);
  const removedRuns = removedSince(store.removedRuns, store.project.runs, project.runs, snapshot ? [] : frame.removedRunIds, snapshot);
  const keptRuns = keptSince(store, removedThreads, project);
  return derive({ ...store, project, known, removedThreads, removedRuns, keptRuns, ready: true, live: true, failure: undefined, version: store.version + 1 });
}

/**
 * What is deleted after a frame: what was, plus what a change names, plus (on a snapshot: a reconnect's) what the store
 * held that the snapshot no longer lists; never what the project lists now.
 */
function removedSince(
  removed: ReadonlySet<string>, held: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>, named: readonly string[], snapshot: boolean
): ReadonlySet<string> {
  const gone = [...named, ...(snapshot ? Object.keys(held).filter((id) => !Object.hasOwn(now, id)) : [])];
  if (gone.length === 0 && ![...removed].some((id) => Object.hasOwn(now, id))) return removed;
  return new Set([...removed, ...gone].filter((id) => !Object.hasOwn(now, id)));
}

/** The runs each thread deleted by this frame had that the project still lists (kept by the workflow's own store). */
function keptSince(store: ProjectStore, removedThreads: ReadonlySet<string>, project: ProjectStore["project"]): ReadonlyMap<string, readonly string[]> {
  const fresh = [...removedThreads].filter((id) => !store.removedThreads.has(id) && store.project.threads[id] !== undefined);
  if (fresh.length === 0) return store.keptRuns;
  const kept = new Map(store.keptRuns);
  for (const id of fresh) kept.set(id, store.project.threads[id]!.runs.map((run) => run.id).filter((runId) => Object.hasOwn(project.runs, runId)));
  return kept;
}

/** The stream dropped (it reconnects by itself) or came back; `failure` says why it could not be opened at all. */
export function withLive(store: ProjectStore, live: boolean, failure?: string): ProjectStore {
  return store.live === live && store.failure === failure ? store : { ...store, live, failure, version: store.version + 1 };
}

/** The runs a reconnect reads again: every one the store shows as running or waiting. */
export function runsToRecheck(store: ProjectStore): string[] {
  return Object.values(store.project.runs).filter((run) => RECHECKED.has(run.status)).map((run) => run.id);
}

const RECHECKED: ReadonlySet<StudioRunStatus> = new Set(["running", "waiting"]);
/** A run that ended: nothing of it waits for a person any more. */
const ENDED: ReadonlySet<StudioRunStatus> = new Set(["succeeded", "failed", "cancelled"]);

/** A run as its own read (`GET /studio/v1/runs/{runId}`) says it is now: its own fields only. */
export interface RunRead {
  readonly id: string;
  readonly status: StudioRunStatus;
  readonly updatedAt: string;
}

/**
 * The store after runs were read again (a reconnect that may have missed their final events): each read whose status
 * differs from the one held, and is not older than it, is applied to the run, its thread's row and status, and, for a run
 * that ended, what of it was pending (so "N waiting for you" drops). A run the store does not hold is left alone.
 */
export function withRunsRead(store: ProjectStore, reads: readonly RunRead[]): ProjectStore {
  const runs = { ...store.project.runs };
  const threads: Record<string, StudioThread> = { ...store.project.threads };
  const interrupts = { ...store.project.interrupts };
  const known = { ...store.known };
  let changed = false;
  for (const read of reads) {
    const held = Object.hasOwn(runs, read.id) ? runs[read.id]! : undefined;
    if (held === undefined || held.status === read.status || read.updatedAt < held.updatedAt) continue;
    changed = true;
    const ended = ENDED.has(read.status);
    runs[read.id] = { ...held, status: read.status, updatedAt: read.updatedAt, toolCallWaiting: ended ? false : held.toolCallWaiting };
    if (ended) {
      for (const [id, item] of Object.entries(interrupts)) {
        if (item.runId !== read.id) continue;
        delete interrupts[id];
        if (Object.hasOwn(known, id) && known[id]!.status === "pending") delete known[id];
      }
    }
    const threadId = held.threadId;
    const thread = threadId !== null && Object.hasOwn(threads, threadId) ? threads[threadId]! : undefined;
    if (thread === undefined || threadId === null) continue;
    const rows = thread.runs.map((row) => row.id !== read.id ? row : { ...row, status: read.status, toolCallWaiting: ended ? false : row.toolCallWaiting });
    threads[threadId] = {
      ...thread, runs: rows, status: studioShownThread(rows).status, lastRunStatus: thread.lastRunId === read.id ? read.status : thread.lastRunStatus
    };
  }
  if (!changed) return store;
  return derive({ ...store, project: { runs, threads, interrupts }, known, version: store.version + 1 });
}

/** A decision the page made, as the server answered it: how it was decided (what waits changes when the stream says so). */
export function withDecided(store: ProjectStore, interrupt: StudioInterrupt): ProjectStore {
  const seen = store.known[interrupt.id];
  if (seen !== undefined && seen.updatedAt > interrupt.updatedAt) return store;
  return { ...store, known: { ...store.known, [interrupt.id]: interrupt }, version: store.version + 1 };
}

/** The runs with a tool call waiting for a person now, by id: what the rail's marks and rows and the header read. */
export function toolWaitingRunIds(pending: readonly Pick<StudioInterrupt, "runId" | "kind" | "status">[]): Set<string> {
  return new Set(pending.filter(isStudioToolWait).map((item) => item.runId));
}

function derive(store: ProjectStore): ProjectStore {
  const pending = Object.values(store.project.interrupts).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return { ...store, pending, decisions: pending.filter((item) => item.kind !== "breakpoint") };
}
