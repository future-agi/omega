// What the chat's thread holds besides chat turns: one concern. It reads the thread's run list and, for each run's input,
// whether it is Chat's own turn, one message started in Graph (shown as a turn, marked as started there), or anything else
// (shown as a row of its own, graph-runs.ts). A run the chat's transcript shows is known from it and is not read; any other
// run is read once, and again only when its state in the list has changed (so a live run's result is read when it ends).
// A failed read shows no row.

import { useEffect, useRef, useState } from "react";
import type { StudioChatMessage, StudioRunStarter } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { inputKind, inputSummary, runOver, runResult, type GraphRun } from "./graph-runs.js";

export interface GraphRuns {
  /** Runs that are no chat message, oldest first. */
  readonly graphRuns: readonly GraphRun[];
  /** The chat replies whose turn was started in Graph with one message. */
  readonly startedInGraph: ReadonlySet<string>;
  /** Who started each of the thread's runs that has a stamp (the run list's startedBy). */
  readonly startedBy?: ReadonlyMap<string, StudioRunStarter>;
  /** When each of the thread's runs was made. */
  readonly runTimes: ReadonlyMap<string, string>;
  /** The thread's run list left older runs out: the rows above are the newest runs only. */
  readonly older?: boolean;
}

/** How many unread runs are read in one pass. */
const MAX_READ = 40;
/** How many runs are read at once. */
const MAX_READING = 4;
/** How long before a run still going is read again. */
const RECHECK_MS = 2000;
/** How many times in a row (a minute): after that a run still going is read again only when the chat itself changes. */
const MAX_RECHECKS = 30;
const NONE: GraphRuns = { graphRuns: [], startedInGraph: new Set(), runTimes: new Map() };

/** A run as read: a chat turn, or a Graph run with what it was started with, what came of it, and its listed state then. */
type Known = "chat" | "message" | { readonly summary: string; readonly result: string; readonly status: string };

/** A listed run's state as far as its result goes: a run going on reads "Still running" whatever it does; one stopped can stop again elsewhere. */
const listedState = (run: { readonly status: string; readonly updatedAt: string }): string =>
  run.status === "running" || run.status === "queued" ? run.status : `${run.status}@${run.updatedAt}`;

/** Each item through `read`, at most `limit` at once. */
async function eachAtMost<T>(items: readonly T[], limit: number, read: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => { while (next < items.length) await read(items[next++]!); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/**
 * `refresh` changes when the chat's own view does, so a run started since is read. `transcript` is that view's messages
 * (undefined until it is read): each reply in it is a chat turn, one whose turn is its own run started in Graph.
 */
export function useGraphRuns(threadId: string | undefined, refresh: string, transcript: readonly StudioChatMessage[] | undefined): GraphRuns {
  const { connection, epoch, gate } = useConnection();
  const [found, setFound] = useState<{ readonly thread: string | undefined; readonly runs: GraphRuns }>({ thread: undefined, runs: NONE });
  const ready = gate?.kind === "ready";
  const seen = useRef(new Map<string, Known>());
  // A run that could not be read, with its listed status then: tried again when that changes or the chat does.
  const failed = useRef(new Map<string, string>());
  const replies = useRef(transcript);
  replies.current = transcript;
  const haveChat = transcript !== undefined;
  const rechecks = useRef(0);
  const [pulse, setPulse] = useState(0);
  useEffect(() => { seen.current = new Map(); failed.current = new Map(); rechecks.current = 0; setFound({ thread: undefined, runs: NONE }); }, [threadId]);
  // The chat changing (a turn sent, a reply done) starts the count again.
  useEffect(() => { failed.current = new Map(); rechecks.current = 0; }, [refresh, epoch]);
  useEffect(() => {
    if (threadId === undefined || !ready || !haveChat) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      const page = await connection.call((api) => api.threadRuns(threadId));
      if (!current) return;
      const runTimes = new Map(page.runs.map((run) => [run.id, run.createdAt] as const));
      for (const message of replies.current ?? []) {
        if (message.role === "agent" && !seen.current.has(message.runId)) seen.current.set(message.runId, message.turn === `graph:${message.runId}` ? "message" : "chat");
      }
      // Newest first; a thread with more unread runs than MAX_READ catches up over the next passes.
      const unread = page.runs.filter((run) => {
        const known = seen.current.get(run.id);
        if (known === undefined) return failed.current.get(run.id) !== listedState(run);
        return typeof known === "object" && known.status !== listedState(run);
      }).slice(0, MAX_READ);
      // A run that cannot be read, or has no input step yet, is left unread; the rest still show.
      await eachAtMost(unread, MAX_READING, async (run) => {
        if (!current) return;
        try {
          const view = await connection.call((api) => api.getRun(run.id));
          const step = view.steps.find((item) => item.kind === "input");
          if (!current) return;
          if (step === undefined) { failed.current.set(run.id, listedState(run)); return; }
          const kind = inputKind(step.input);
          seen.current.set(run.id, kind === "other" ? { summary: inputSummary(step.input), result: runResult(view), status: listedState(run) } : kind);
        } catch { if (current) failed.current.set(run.id, listedState(run)); /* shown as a turn or not at all */ }
      });
      if (!current) return;
      const graphRuns: GraphRun[] = [];
      const startedInGraph = new Set<string>();
      const startedBy = new Map<string, StudioRunStarter>();
      let live = false;
      for (const run of page.runs) {
        const kind = seen.current.get(run.id);
        const starter = Object.hasOwn(run, "startedBy") ? run.startedBy : undefined;
        if (starter !== undefined) startedBy.set(run.id, starter);
        if (kind === "message") startedInGraph.add(run.id);
        else if (typeof kind === "object") {
          graphRuns.push({ id: run.id, createdAt: run.createdAt, summary: kind.summary, result: kind.result, ...(starter === undefined ? {} : { startedBy: starter }) });
          if (!runOver(run.status)) live = true;
        }
      }
      setFound({ thread: threadId, runs: { graphRuns, startedInGraph, startedBy, runTimes, ...(page.nextOffset === null ? {} : { older: true }) } });
      // A run still going shows "Still running" now and its result once its listed state changes: list again in a moment.
      if (rechecks.current < MAX_RECHECKS && live) {
        timer = setTimeout(() => { rechecks.current += 1; setPulse((count) => count + 1); }, RECHECK_MS);
      }
    })().catch(() => undefined);
    return () => { current = false; if (timer !== undefined) clearTimeout(timer); };
  }, [connection, threadId, epoch, ready, haveChat, refresh, pulse]);
  return threadId !== undefined && found.thread === threadId ? found.runs : NONE;
}
