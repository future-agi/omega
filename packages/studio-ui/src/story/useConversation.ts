// A conversation as the story reads it: one concern. Its runs come from the project change stream (the thread's runs,
// with where each was forked or replayed from), so a turn started, decided or retried anywhere (this page, another
// tab, the API) shows here. Each run is read whole (its steps and outputs), with its totals when the server serves
// them and its decisions; a run is read again whenever the change stream says its status or attempt moved. The run the
// page follows live (`live`, from its own stream) stands in for that run's last read, so its steps appear as they run.
// A stateless run (no thread) is a conversation of one turn.

import { useEffect, useMemo, useRef, useState } from "react";
import { listInterrupts, StudioClientError, type StudioInterrupt, type StudioRunView, type StudioThreadRun } from "@omega/studio-protocol/client";
import type { ProjectStore } from "../changes/project-store.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { RunModel } from "../run/run-model.js";
import { askingNode } from "../run/graph-steps.js";
import { readGraphRun, type GraphRun } from "../run/read-graph.js";
import { readRunTotals, readThreadTotals, servesRunTotals, servesThreadTotals, type ThreadTotals, type TurnTotals } from "../run/run-totals.js";
import { isRunExecuting } from "../run/status.js";
import type { RunPhase } from "../run/status.js";
import { forkEdits, forkUnchanged } from "../fork/fork-edits.js";
import { chatPlace } from "../chat/chat-turn.js";
import { shownInput } from "./shown-input.js";
import { turnsOf, type ConversationRun, type Turn } from "./turn-model.js";

export interface ConversationRunRecord {
  readonly runId: string;
  readonly status: RunPhase;
  readonly view: StudioRunView | undefined;
  readonly totals: TurnTotals | undefined;
  /** The run's decisions, pending and decided, oldest first. */
  readonly decisions: readonly StudioInterrupt[];
  /** The run itself is being read for the first time, so the order of its steps is not known yet. */
  readonly unread?: boolean | undefined;
  /** The live model, when this run is the one the page follows. */
  readonly live: RunModel | undefined;
}

export interface Conversation {
  readonly turns: readonly Turn[];
  readonly runs: ReadonlyMap<string, ConversationRunRecord>;
  /** The thread's runs were read (an empty conversation is then truly empty). */
  readonly ready: boolean;
  /** Whether the server serves run totals: without them the story shows no numbers. */
  readonly totals: boolean;
  /** The conversation's totals, when the server serves them and no turn is under way (undefined otherwise: no line). */
  readonly threadTotals?: ThreadTotals | undefined;
}

interface Cached {
  readonly key: string;
  readonly view: StudioRunView | undefined;
  readonly totals: TurnTotals | undefined;
}

/** So long an open question waits for its run to be read; then what is known is shown. */
const UNREAD_MS = 2_000;

const TERMINAL: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled", "waiting", "paused", "interrupted"]);

/**
 * The decisions of these runs, each as it was last told. What waits is the change stream's word while it is followed: the list
 * is read beside it and can be ahead, and a question shown before the stream knows it would open without what the person had
 * typed for the one it asks again (interrupts/kept-drafts.ts follows the stream).
 */
export function decisionsOf(runIds: readonly string[], listed: readonly StudioInterrupt[],
  { known, pending, live }: Pick<ProjectStore, "known" | "pending" | "live">): readonly StudioInterrupt[] {
  const waits = new Set(pending.map((item) => item.id));
  const read = live ? listed.filter((item) => item.status !== "pending" && !waits.has(item.id)) : listed;
  const decisions = new Map<string, StudioInterrupt>();
  for (const item of [...read, ...Object.values(known), ...pending]) {
    if (!runIds.includes(item.runId)) continue;
    const before = decisions.get(item.id);
    if (before === undefined || before.updatedAt <= item.updatedAt) decisions.set(item.id, item);
  }
  return [...decisions.values()];
}

export function useConversation(threadId: string | undefined, routeRunId: string | undefined, live: RunModel | undefined): Conversation {
  const { connection, epoch, gate } = useConnection();
  const { project, known, pending, ready: streamed, live: followed, failure, removedRuns } = useProject();
  const ready = gate.kind === "ready";
  const withTotals = servesRunTotals(connection.info?.capabilities);
  const thread = threadId === undefined ? undefined : project.threads[threadId];
  // The thread's runs: the change stream's, else one read of the thread (the stream may be reconnecting).
  const [readRuns, setReadRuns] = useState<{ readonly id: string; readonly runs: readonly StudioThreadRun[] } | undefined>();
  useEffect(() => {
    if (threadId === undefined || !ready || thread !== undefined) return;
    let alive = true;
    connection.call((api) => api.getThread(threadId)).then((read) => { if (alive) setReadRuns({ id: threadId, runs: read.runs }); }, () => undefined);
    return () => { alive = false; };
  }, [connection, epoch, ready, threadId, thread]);
  const threadRuns: readonly StudioThreadRun[] = thread?.runs ?? (readRuns !== undefined && readRuns.id === threadId ? readRuns.runs : []);
  // A run deleted (with its thread, here or elsewhere) or that this server does not know is never shown.
  const [unknown, setUnknown] = useState<ReadonlySet<string>>(new Set());
  const ids = useMemo(() => {
    const list = threadId === undefined ? [] : threadRuns.map((run) => run.id);
    if (routeRunId !== undefined && !list.includes(routeRunId)) list.push(routeRunId);
    return list.filter((runId) => !removedRuns.has(runId) && !unknown.has(runId));
  }, [threadId, threadRuns, routeRunId, removedRuns, unknown]);

  // What each run is now, by the change stream: a new key means read it again.
  const keyOf = (runId: string) => {
    const stored = project.runs[runId];
    return stored === undefined ? "unknown" : `${stored.status}:${stored.attempt}:${stored.lastCheckpointId ?? ""}`;
  };
  const keys = ids.map((runId) => `${runId}=${keyOf(runId)}`).join("|");
  const cache = useRef(new Map<string, Cached>());
  /** Runs whose read failed or takes long: what is known of them is shown as it is. */
  const notRead = useRef(new Set<string>());
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!ready || (!streamed && failure === undefined)) return;
    let alive = true;
    const due = ids.filter((runId) => cache.current.get(runId)?.key !== keyOf(runId));
    void Promise.all(due.map(async (runId) => {
      const key = keyOf(runId);
      try {
        const view = await connection.call((api) => api.getRun(runId));
        const settled = TERMINAL.has(view.status);
        const totals = withTotals && settled ? await connection.call((api) => readRunTotals(api, runId)).catch(() => undefined) : undefined;
        const early = (first: GraphRun) => { if (alive) { cache.current.set(runId, { key, ...first }); setVersion((count) => count + 1); } };
        const shown = settled ? await readGraphRun(connection, view, totals, early) : { view, totals };
        if (alive) cache.current.set(runId, { key, ...shown });
      } catch (error) {
        // Not on this server (404): never shown. Otherwise (the server is away) it is read again on the next change.
        if (alive && error instanceof StudioClientError && error.status === 404) setUnknown((set) => new Set([...set, runId]));
        notRead.current.add(runId);
      }
    })).then(() => { if (alive && due.length > 0) setVersion((count) => count + 1); });
    return () => { alive = false; };
    // `keys` names every run and its state; `keyOf` reads the same store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, epoch, ready, streamed, failure, keys, withTotals]);

  // A read that hangs holds no question back for long.
  const shownRuns = ids.join("|");
  useEffect(() => {
    if (!ready || shownRuns === "") return;
    const timer = setTimeout(() => {
      const late = shownRuns.split("|").filter((runId) => cache.current.get(runId) === undefined && !notRead.current.has(runId));
      if (late.length === 0) return;
      for (const runId of late) notRead.current.add(runId);
      setVersion((count) => count + 1);
    }, UNREAD_MS);
    return () => clearTimeout(timer);
  }, [ready, shownRuns]);

  // The conversation's totals: read when the server advertises them, again whenever a turn settles (or the thread's runs
  // change). While a turn runs its time grows and its calls are not all in, so the last settled reading is not shown.
  const withThreadTotals = servesThreadTotals(connection.info?.capabilities);
  const settled = ids.every((runId) => { const stored = project.runs[runId]; return stored === undefined || !isRunExecuting(stored.status); });
  const [threadTotals, setThreadTotals] = useState<{ readonly id: string; readonly keys: string; readonly totals: ThreadTotals } | undefined>();
  useEffect(() => {
    if (threadId === undefined || !ready || !withThreadTotals || !settled || (!streamed && failure === undefined)) return;
    let alive = true;
    connection.call((api) => readThreadTotals(api, threadId)).then((totals) => { if (alive) setThreadTotals({ id: threadId, keys, totals }); }, () => undefined);
    return () => { alive = false; };
  }, [connection, epoch, ready, streamed, failure, threadId, keys, withThreadTotals, settled]);

  // Every decision of the conversation: listed once per change of its runs, then kept current by the change stream.
  const [listed, setListed] = useState<readonly StudioInterrupt[]>([]);
  useEffect(() => {
    if (!ready || ids.length === 0) { setListed([]); return; }
    let alive = true;
    const filter = threadId === undefined ? { runId: ids[0]!, status: "all" as const } : { threadId, status: "all" as const };
    connection.call((api) => listInterrupts(api, filter)).then((list) => { if (alive) setListed(list.interrupts); }, () => undefined);
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, epoch, ready, threadId, keys]);

  return useMemo(() => {
    const decisions = decisionsOf(ids, listed, { known, pending, live: followed });
    const runs = new Map<string, ConversationRunRecord>();
    const conversationRuns: ConversationRun[] = [];
    // Keep server start order while an earlier run is unread; sorting a loaded latest run ahead of unread runs turns it into Turn 1.
    let timed = true;
    for (const runId of ids) {
      const cached = cache.current.get(runId);
      const mine = live !== undefined && live.runId === runId ? live : undefined;
      const view = mine?.view ?? cached?.view;
      const stored = project.runs[runId];
      const status: RunPhase = mine?.status ?? stored?.status ?? view?.status ?? "starting";
      runs.set(runId, {
        runId, status, view, live: mine,
        // Totals of an older attempt are not this one's: shown only while the run is where they were read.
        totals: cached !== undefined && cached.key === keyOf(runId) ? cached.totals : undefined,
        decisions: decisions.filter((item) => item.runId === runId).map((item) => { const nodeId = askingNode(view, item.nodeId, item.createdAt, item.key); return nodeId === item.nodeId ? item : { ...item, nodeId }; })
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
        unread: view === undefined && !notRead.current.has(runId)
      });
      const threadRun = threadRuns.find((item) => item.id === runId);
      const lineage = view?.lineage;
      const at: number = timed && view !== undefined ? Date.parse(view.createdAt) : Number.NaN;
      timed = !Number.isNaN(at);
      conversationRuns.push({
        id: runId, createdMs: at,
        parentRunId: threadRun?.parentRunId ?? lineage?.parentRunId, relation: threadRun?.relation ?? lineage?.relation,
        // An older server does not list a message's place: the run's own input has it.
        chat: threadRun?.chat ?? chatPlace(shownInput(view)),
        ...(lineage === undefined ? {} : { editedNodeIds: lineage.editedNodeIds, parentStep: lineage.parentStep,
          edits: forkEdits(view, cache.current.get(lineage.parentRunId)?.view),
          unchanged: forkUnchanged(view, cache.current.get(lineage.parentRunId)?.view) })
      });
    }
    return { turns: turnsOf(conversationRuns), runs, ready: threadId === undefined || thread !== undefined || (readRuns !== undefined && readRuns.id === threadId), totals: withTotals,
      threadTotals: withThreadTotals && settled && threadTotals !== undefined && threadTotals.id === threadId && threadTotals.keys === keys ? threadTotals.totals : undefined };
    // `version` marks new reads in the cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, version, live, listed, known, pending, followed, project.runs, threadRuns, thread, readRuns, threadId, withTotals, withThreadTotals, settled, threadTotals, keys]);
}
