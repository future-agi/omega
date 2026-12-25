// One run on the page: one concern. It reads the run, follows its stream while it executes (every frame goes
// through the registry's reducers, so a node is Running from the moment its step starts), and starts (on a
// thread, a new thread or none: `RunTarget`), cancels and continues runs. Whenever the project change stream says
// the run's status or attempt moved since the page last read it (a Continue, a decision or a cancel made here or
// elsewhere: the API, another tab, a script), it reads the run again and follows it if it executes. After an action
// here, the action stays busy until the change stream has said what it did, so the header never offers an action
// for a status the run has left. A run the change stream says was deleted (its thread was, here or elsewhere), or that
// the server does not know (404), is gone: nothing is read or followed and nothing is shown of it. "Reconnecting…" is
// said only while the run's own stream is reconnecting: a stream that ended, gave up or was closed says it no more,
// and neither does a run read again. A read's failure is said until the run is read again, or until the page leaves
// for the gate (which then says the server could not be reached, or refused the key): a failure from before a restart
// is never shown beside what the run says after it. A refused or unanswered stream sends the page to the gate, and a
// newly accepted key reads the run again.

import { useCallback, useEffect, useRef, useState } from "react";
import { StudioClientError, type StudioRerunRequest, type StudioRunView } from "@omega/studio-protocol/client";
import { reduceRunEvent } from "../app/registry.js";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { parseRunFrame } from "../stream/frames.js";
import { GraphValues, graphStepValues, ranElsewhere, withGraphSteps, withoutMarks } from "./graph-steps.js";
import { readRunTotals, servesRunTotals } from "./run-totals.js";
import { startEntryRun, type RunStartOptions, type RunTarget } from "../threads/run-target.js";
import { continueWithWords } from "./continue-words.js";
import { continuedRun, followedRun, runFromView, startingRun, type RunModel } from "./run-model.js";
import { isRunExecuting } from "./status.js";

/**
 * Why a selected run is not shown: the change stream said it was deleted, the server says a rollback deleted it (its 404
 * carries `rolledBack`), or the server does not know it.
 */
export type RunGone = "deleted" | "rolled-back" | "not-found";

export interface RunControls {
  readonly model: RunModel | undefined;
  readonly gone: RunGone | undefined;
  /** When a rolled-back run was rolled back (the server's ISO time), and the thread it was on. */
  readonly goneAt?: string | undefined;
  readonly goneThreadId?: string | undefined;
  readonly reconnecting: boolean;
  /** The last action's failure, or a failed read's, in words (a run read again, or the gate, says it no more). */
  readonly problem: string | undefined;
  readonly busy: boolean;
  /** Starts a run of the entry (`options`: the run options, the run preset and the breakpoints it is sent with). */
  start(input: unknown, target: RunTarget, options?: RunStartOptions): void;
  cancel(): void;
  continueRun(): void; isContinuing(runId: string): boolean;
  /** "Run again": a version of this run's turn, replayed from its own stored input on its thread; the page moves to it. */
  runAgain(policy?: StudioRerunRequest): void;
  /** Read the run again and follow it while it executes. */
  refresh(): void;
}

/** How long an action here waits for the change stream to say what it did before the action is offered again. */
export const ACTION_SETTLE_MS = 3_000;
/** How long after the run's stream gave up the run is read (and followed) again. */
const REFOLLOW_MS = 1_000;

export function useRun(entryId: string, runId: string | undefined, showRun: (runId: string, threadId: string | undefined) => void): RunControls {
  const { connection, epoch, gate } = useConnection();
  const [model, setModel] = useState<RunModel | undefined>();
  const [reconnecting, setReconnecting] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  // The action in flight, and the run the page showed when it began (undefined: a new conversation's first turn). The
  // page is busy with it only while it shows that run: a cancel a busy omega dev has not answered yet (it answers once
  // the attempt has ended) never holds a Run pressed in another conversation, which once did nothing at all.
  const [acting, setActing] = useState<{ readonly runId: string | undefined } | undefined>();
  const shown = useRef(runId);
  shown.current = runId;
  const [follow, setFollow] = useState(0);
  const [following, setFollowing] = useState(false);
  const [awaiting, setAwaiting] = useState<{ readonly runId: string | undefined; readonly key: string | undefined } | undefined>();
  const continuing = useRef<string | undefined>(undefined);
  const [notFound, setNotFound] = useState<string | undefined>();
  // A run the server's 404 says a rollback deleted: when, and on which thread (studio threads/run-views.ts).
  const [rolledBack, setRolledBack] = useState<RolledBack | undefined>();
  const ready = gate.kind === "ready";
  // The change stream's record of the run: its status and attempt name a change the page must read.
  const changes = useProject();
  const project = changes.project;
  const streamed = changes.ready || changes.failure !== undefined;
  const stored = runId === undefined ? undefined : project.runs[runId];
  const deleted = runId !== undefined && changes.removedRuns.has(runId);
  const stone = rolledBack?.runId === runId ? rolledBack : undefined;
  const gone: RunGone | undefined = runId === undefined ? undefined : deleted ? "deleted" : notFound === runId ? stone === undefined ? "not-found" : "rolled-back" : undefined;
  const storeKey = stored === undefined ? undefined : `${stored.status}:${stored.attempt}`;
  const latestKey = useRef(storeKey);
  latestKey.current = storeKey;
  const readKey = useRef<string | undefined>(undefined);

  // A run is read only once the change stream's snapshot is in: until then nothing could say what it shows now.
  useEffect(() => {
    if (runId === undefined || deleted || !ready || !streamed) {
      if (runId === undefined || deleted) setModel(undefined);
      if (!ready) setProblem(undefined);
      return;
    }
    // Clear any stale model from a previously shown run as soon as the routed run changes.
    setModel((current) => (current?.runId === runId ? current : undefined));
    const controller = new AbortController();
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let refollow: ReturnType<typeof setTimeout> | undefined;
    // A read the server answered says the run as it is now: an older failure or "Reconnecting…" says it no more.
    const readView = async (): Promise<StudioRunView | undefined> => {
      try {
        const view = await connection.call((api) => api.getRun(runId));
        if (!controller.signal.aborted) { setProblem(undefined); setNotFound(undefined); }
        return view;
      } catch (error) {
        if (controller.signal.aborted) return undefined;
        const is404 = (error instanceof StudioClientError && error.status === 404)
          || (typeof error === "object" && error !== null && (error as { status?: unknown }).status === 404);
        if (is404) {
          setModel(undefined);
          setNotFound(runId);
          setRolledBack(rolledBackOf(runId, error instanceof StudioClientError ? error.details : undefined));
        } else setProblem(message(error));
        return undefined;
      }
    };
    // A graph that another framework ran has its own steps in the totals, and their values in the run's events: the ones
    // this page followed (`seen`), else the stored ones, read after the steps are on the page.
    const showEnded = async (view: StudioRunView, followed?: GraphValues): Promise<void> => {
      const read = ranElsewhere(view) && servesRunTotals(connection.info?.capabilities) ? await connection.call((api) => readRunTotals(api, runId)).catch(() => undefined) : undefined;
      if (controller.signal.aborted) return;
      const shown = withGraphSteps(view, read);
      setModel(runFromView(followed === undefined ? shown : followed.into(shown)));
      if (followed !== undefined || !shown.steps.some((step) => graphStepValues(step) === "reading")) return;
      const values = new GraphValues();
      await connection.api.streamRun(runId, { lastEventId: "0", signal: controller.signal, onFrame: (frame) => values.see(frame) }).done.catch(() => undefined);
      if (!controller.signal.aborted) setModel((current) => (current?.view === shown ? runFromView(values.into(shown)) : current));
    };
    const seen = new GraphValues();
    // A checkpoint, or the end of a step of such a graph, means new outputs: read them, keeping the statuses the stream gave.
    const refreshView = () => {
      clearTimeout(refresh);
      refresh = setTimeout(() => void readView().then((view) => {
        // The record of such a graph that has ended holds one step for all of it: showEnded shows it with the graph's own.
        if (view === undefined || controller.signal.aborted || (ranElsewhere(view) && !isRunExecuting(view.status))) return;
        setModel((current) => current === undefined || current.runId !== view.id ? current : { ...current, view: seen.into(withoutMarks(view, current.executions ?? [])) });
      }), 50);
    };
    void (async () => {
      readKey.current = latestKey.current;
      const view = await readView();
      if (view === undefined || controller.signal.aborted) return;
      setReconnecting(false);
      // A queued run is followed too: its stream waits until it starts. Followed from the start of its stream, the
      // stream's replay gives its executions again, in order.
      const live = view.status === "running" || view.status === "queued";
      if (!live) { await showEnded(view); return; }
      setModel(followedRun(withoutMarks(view, [])));
      setFollowing(true);
      const stream = connection.api.streamRun(runId, {
        lastEventId: "0",
        signal: controller.signal,
        onFrame: (frame) => {
          setReconnecting(false);
          const event = parseRunFrame(frame);
          seen.see(frame);
          setModel((current) => current === undefined ? current : reduceRunEvent(current, event));
          if (event.kind === "checkpointed" || (seen.any && event.kind === "step.finished")) refreshView();
        },
        onReconnect: (_attempt, error) => {
          setReconnecting(true);
          if (error !== undefined) connection.report(error);
        }
      });
      try {
        await stream.done;
        if (controller.signal.aborted) return;
        setReconnecting(false);
        readKey.current = latestKey.current;
        const final = await readView();
        if (final !== undefined && !controller.signal.aborted) await showEnded(final, seen);
      } catch (error) {
        if (controller.signal.aborted) return;
        // The stream gave up: nothing reconnects it. The gate checks the server; the run is read and followed again.
        setReconnecting(false);
        connection.report(error);
        refollow = setTimeout(() => setFollow((count) => count + 1), REFOLLOW_MS);
      } finally {
        if (!controller.signal.aborted) setFollowing(false);
      }
    })();
    // Leaving the page (a reload, a close) ends the run's stream at once, as the page's other streams do.
    const leave = () => controller.abort();
    window.addEventListener("pagehide", leave);
    // The stream that could say "Reconnecting…" ends with this effect.
    return () => {
      window.removeEventListener("pagehide", leave); controller.abort(); clearTimeout(refresh); clearTimeout(refollow);
      setFollowing(false); setReconnecting(false);
    };
  }, [connection, runId, deleted, epoch, ready, streamed, follow]);

  // The run moved since the page read it (and its stream is not telling it): read it again.
  useEffect(() => {
    if (storeKey === undefined || following || readKey.current === storeKey) return;
    setFollow((count) => count + 1);
  }, [storeKey, following]);
  // An action here is settled once the change stream says the run moved (or after ACTION_SETTLE_MS).
  useEffect(() => {
    if (awaiting === undefined || acting?.runId === awaiting.runId) return; // held while its request is in flight; the window starts when it settles
    const timer = setTimeout(() => setAwaiting(undefined), ACTION_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [awaiting, acting]);
  useEffect(() => {
    if (awaiting !== undefined && awaiting.runId === runId && storeKey !== awaiting.key) setAwaiting(undefined);
  }, [awaiting, storeKey, runId]);

  // A start refused for the caller's role (403) is said in the words a control the caller's list turns off says (on omega dev, that the server refused it).
  const act = useCallback(async (what: () => Promise<void>, ability?: "run") => {
    const mine = { runId: shown.current };
    setActing(mine);
    setProblem(undefined);
    setAwaiting(mine.runId === undefined ? undefined : { runId: mine.runId, key: latestKey.current });
    try { await what(); } catch (error) {
      setAwaiting(undefined);
      // A stopped deployment refused the run: nothing ran; the words say so with the resume path (stop-words.ts).
      const stop = stopRefusalOf(error);
      if (stop !== undefined) setProblem(stop);
      else setProblem((ability === undefined ? undefined : refusedOnAttempt(error, ability, connection.info)) ?? message(error));
    } finally {
      setActing((current) => (current === mine ? undefined : current));
    }
  }, [connection]);

  const start = useCallback((input: unknown, target: RunTarget, options: RunStartOptions = {}) => void act(async () => {
    const started = await connection.call((api) => startEntryRun(api, entryId, input, target, options));
    setModel(startingRun(started.run.id));
    showRun(started.run.id, started.threadId);
  }, "run"), [act, connection, entryId, showRun]);

  const cancel = useCallback(() => void act(async () => {
    if (runId === undefined) return;
    const view = await connection.call((api) => api.cancel(runId));
    // Its answer can come once the page shows another run: it says the cancelled run, never the one shown now.
    // A graph another framework ran is read whole with its own steps when its stream ends, so its record alone is not shown.
    if (shown.current === runId && !ranElsewhere(view)) setModel(runFromView(view));
  }), [act, connection, runId]);

  // The checkpoint the change stream last named: a view read before a change elsewhere may name an older one.
  const checkpointId = stored?.lastCheckpointId ?? model?.view?.lastCheckpointId ?? undefined;
  const continueRun = useCallback(() => {
    if (runId === undefined || continuing.current === runId) return;
    continuing.current = runId;
    void act(async () => {
      try {
        await continueWithWords(() => connection.call((api) => api.continueRun(runId, checkpointId === undefined ? {} : { checkpointId }, { background: true })).then(() => undefined));
        // Continued: the run reads running at once, not the paused or interrupted status it left.
        setModel((current) => current === undefined || current.runId !== runId ? current : continuedRun(current));
        setFollow((count) => count + 1);
      } finally {
        if (continuing.current === runId) continuing.current = undefined;
      }
    });
  }, [act, connection, checkpointId, runId]);

  const refresh = useCallback(() => setFollow((count) => count + 1), []);

  const runAgain = useCallback((policy?: StudioRerunRequest) => void act(async () => {
    if (runId === undefined) return;
    const again = await connection.call((api) => api.rerun(runId, policy ?? {}, { background: true }));
    setModel(startingRun(again.id));
    showRun(again.id, again.threadId ?? undefined);
  }, "run"), [act, connection, runId, showRun]);

  const isContinuing = useCallback((id: string) => continuing.current === id || (awaiting !== undefined && awaiting.runId === id), [awaiting]);
  return {
    // A run moved to (from the rail, or a fork just started) shows nothing of the run it left while it is read.
    model: runId === undefined || gone !== undefined || model?.runId !== runId ? undefined : model, gone,
    ...(gone === "rolled-back" ? { goneAt: stone?.at, goneThreadId: stone?.threadId } : {}), reconnecting: reconnecting && gone === undefined,
    problem: gone === undefined ? problem : undefined, busy: (acting !== undefined && acting.runId === runId) || (awaiting !== undefined && awaiting.runId === runId), start, cancel, continueRun, isContinuing, runAgain, refresh
  };
}

interface RolledBack {
  readonly runId: string;
  readonly at: string | undefined;
  readonly threadId: string | undefined;
}

/** What a 404's details say of a rollback (`rolledBack: true`, `rolledBackAt`, `threadId`); undefined for any other 404. */
function rolledBackOf(runId: string, details: Record<string, unknown> | undefined): RolledBack | undefined {
  if (details?.["rolledBack"] !== true) return undefined;
  const at = details["rolledBackAt"];
  const threadId = details["threadId"];
  return { runId, at: typeof at === "string" ? at : undefined, threadId: typeof threadId === "string" ? threadId : undefined };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
