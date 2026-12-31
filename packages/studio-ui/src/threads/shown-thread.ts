// What the rail shows of a thread: one concern, pure. The list read from the server decides which threads are listed
// and in what order; each listed thread is shown as the project change stream last told it (newer than the list: a run
// started, continued, decided or cancelled anywhere is there at once), and a thread the stream says was deleted is not
// shown (the rail lists nothing before the stream's first snapshot, unless the stream cannot be opened). Its mark, its
// run rows and whether its status filter keeps it are read from that one thread view (its runs' statuses, oldest
// first) and the tool calls waiting now, the set the run's header reads, through the protocol's one rule
// (`studioShownThread`). Each row says what its run's header says; a native LangGraph pause marks the thread
// Interrupted while its run row stays Waiting for you, so its mark agrees with the thread filter.

import type { ChatPlace } from "../story/turn-model.js";
import {
  studioShownRunStatus, studioShownThread, studioThreadRunStates, type StudioProjectState, type StudioThread, type StudioThreadStatus
} from "@omega/studio-protocol/client";
import { runStatusLook, type RunPhase, type StatusLook } from "../run/status.js";

export interface RailRun {
  readonly id: string;
  /** "run 1" is the first run on the thread. */
  readonly number: number;
  /** The status the run's header shows: its index status, `waiting` while a tool call of it waits for a person. */
  readonly status: RunPhase;
  /** The run it was forked, replayed or copied from: the rail shows it as a tree (run-tree/run-tree.ts). */
  readonly parentRunId?: string;
  readonly relation?: "fork" | "replay" | "copy";
  /** Where its message stands in the chat (story/turn-model.ts). */
  readonly chat?: ChatPlace;
}

export interface RailThread {
  readonly thread: StudioThread;
  readonly status: StudioThreadStatus;
  /** The run that decides the thread's status (null before its first run); the mark is its row's word. */
  readonly decidingRunId: string | null;
  readonly look: StatusLook | undefined;
  readonly runs: readonly RailRun[];
}

/** One thread as the rail shows it, with the tool calls the page sees waiting now (they replace what the server saw). */
export function railThread(thread: StudioThread, toolCallsWaiting: ReadonlySet<string>): RailThread {
  const states = studioThreadRunStates(thread.runs, toolCallsWaiting);
  const shown = studioShownThread(states);
  return {
    thread, status: shown.status, decidingRunId: shown.run?.id ?? null,
    look: shown.run === null ? undefined : runStatusLook(shown.status === "interrupted" ? "interrupted" : shown.run.status),
    runs: states.map((run, index) => ({
      id: run.id, number: index + 1, status: studioShownRunStatus(run.status, run.toolCallWaiting),
      ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }), ...(run.relation === undefined ? {} : { relation: run.relation }),
      ...(run.chat === undefined ? {} : { chat: run.chat })
    }))
  };
}

/**
 * The threads the rail lists: as the server filtered them, then held to the status filter by what each shows now, so a
 * thread whose run was decided a moment ago leaves the filter at once (the list is read again when waits change, and
 * the server's filter brings in those that now match).
 */
export function railThreads(threads: readonly StudioThread[], toolCallsWaiting: ReadonlySet<string>, status: StudioThreadStatus | ""): RailThread[] {
  return threads.map((thread) => railThread(thread, toolCallsWaiting)).filter((item) => status === "" || item.status === status);
}

/**
 * The listed threads as the change stream last told them: a thread a change said was deleted is not listed, and one
 * the stream has not told of yet (made a moment ago) is shown as listed.
 */
export function currentThreads(listed: readonly StudioThread[], project: StudioProjectState, removed: ReadonlySet<string>): StudioThread[] {
  return listed.flatMap((thread) => {
    if (removed.has(thread.id)) return [];
    const live = project.threads[thread.id];
    // The change stream's copy has no `extracted`; the listed row's is kept (never set to undefined).
    return [live === undefined ? thread : Object.hasOwn(thread, "extracted") ? { ...live, extracted: thread.extracted! } : live];
  });
}

/**
 * What makes the rail read its list again: a thread made, renamed, given a run or deleted, anywhere; with a status
 * filter on, any thread's status too (so a thread that now says it is listed).
 */
export function railListKey(project: StudioProjectState, status: StudioThreadStatus | ""): string {
  return Object.values(project.threads).map((thread) => `${thread.id}:${thread.name}:${thread.runCount}${status === "" ? "" : `:${thread.status}`}`)
    .sort().join(",");
}
