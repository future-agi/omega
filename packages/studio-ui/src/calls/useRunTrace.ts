// Reading a turn's trace tree (`GET /runs/{id}/trace-tree`) and following the page: one concern (the Timing pane and
// the trace drawer both read it).
// It reads the trace again whenever the header's status or a node's status changes, and, while the run is live, a
// moment after each read (a call that starts or ends changes neither). Reads are applied in the order they were asked
// for, so a slow read never replaces a newer one, and none is dropped for being slow. The server settles the statuses
// by the rule the header uses (`studioShownRunStatus`), so the turn's row says what the header says.
// A tree with a decided wait is followed by a read of the run's interrupts, for who made each decision (a wait in the tree
// names no one): Timing then says "Declined with an instruction by the access token" as Chat does. The trace shows as
// soon as it is read, with the decision alone, and the actor is added when the interrupts read lands; that read holds
// back neither the panel nor the next read of a live run's trace, and when it fails the decision shows alone.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getRunTraceTree, listInterrupts, StudioClientError, type StudioTraceTree } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { RunModel } from "../run/run-model.js";
import { waitActor, type DecisionActors } from "./trace-rows.js";

export type LoadedTrace = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string; readonly notFound?: true } |
  { readonly state: "ready"; readonly tree: StudioTraceTree; readonly actors?: DecisionActors | undefined };

/** How soon a live run's trace is read again after the last read. */
export const TRACE_FOLLOW_MS = 1000;
const LIVE: ReadonlySet<RunModel["status"]> = new Set(["starting", "running", "waiting"]);

/** What the page shows of a run: the header's status and every node's. The trace is read again when it changes. */
export function pageStateOf(run: Pick<RunModel, "status" | "nodes"> | undefined): string {
  if (run === undefined) return "";
  return `${run.status}|${Object.keys(run.nodes).sort().map((id) => `${id}=${run.nodes[id]}`).join(",")}`;
}

/** A trace as read, and a way to read it again now (after a change the page made, such as a price set). */
export type ReloadableTrace = LoadedTrace & { readonly reload: () => void };

/**
 * The trace tree of `runId`, read again as the page moves; `run` is the run the page shows (followed only when it is
 * this one). A standalone view can follow the tree’s live flag instead. `reload` reads it again at once.
 */
export function useRunTrace(runId: string | undefined, run: RunModel | undefined, followTree = false): ReloadableTrace {
  const { connection, epoch, gate } = useConnection();
  const [loaded, setLoaded] = useState<LoadedTrace>({ state: "loading" });
  const [tick, setTick] = useState(0);
  const asked = useRef(0);
  const shown = useRef(0);
  const open = useRef(true);
  // The actors last read for a run, so a later read of its trace shows them at once.
  const known = useRef<{ readonly runId: string; readonly actors: DecisionActors } | undefined>(undefined);
  // Set on every mount, not only the first: React's StrictMode (development) mounts, unmounts and mounts again.
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const ours = run !== undefined && run.runId === runId ? run : undefined;
  const page = pageStateOf(ours);
  const ready = !followTree || gate.kind === "ready";
  const traceEpoch = followTree ? epoch : 0;
  const live = ours !== undefined ? LIVE.has(ours.status) : followTree && loaded.state === "ready" && loaded.tree.runId === runId && loaded.tree.live;
  useEffect(() => {
    if (!ready) return;
    if (runId === undefined) { setLoaded({ state: "failed", message: "No turn is selected." }); return; }
    const ask = (asked.current += 1);
    const apply = (next: LoadedTrace) => { if (open.current && ask > shown.current) { shown.current = ask; setLoaded(next); } };
    const kept = known.current?.runId === runId ? known.current.actors : undefined;
    // Who decided: each decided interrupt's record actor, by interrupt id. Read beside the trace, when the tree has a
    // decision whose actor is not known; it fills in the trace this read showed, if that is still the one shown.
    const readActors = (tree: StudioTraceTree) => {
      const decided = Array.isArray(tree.nodes) ? tree.nodes.filter((node) => node.kind === "wait" && node.decision !== null) : [];
      if (decided.every((node) => waitActor(node, kept) !== undefined)) return;
      Promise.resolve().then(() => connection.call((api) => listInterrupts(api, { runId, status: "all" }))).then((list) => {
        const actors: DecisionActors = new Map(list.interrupts.flatMap((item) => (item.resolution == null ? [] : [[item.id, item.resolution.actor] as const])));
        known.current = { runId, actors };
        if (open.current && shown.current === ask) setLoaded({ state: "ready", tree, actors });
      }, () => undefined);
    };
    connection.call((api) => getRunTraceTree(api, runId)).then(
      (tree) => { apply(kept === undefined ? { state: "ready", tree } : { state: "ready", tree, actors: kept }); readActors(tree); },
      (error: unknown) => apply({ state: "failed", message: error instanceof Error ? error.message : String(error),
        ...(error instanceof StudioClientError && error.status === 404 ? { notFound: true } : {}) })
    );
    // `page` and `tick` are why it reads again: the page moved on, a live run's trace was read a moment ago, or reload.
  }, [connection, runId, page, tick, ready, traceEpoch]);
  useEffect(() => {
    if (!ready || !live || loaded.state === "loading") return;
    const timer = window.setTimeout(() => setTick((count) => count + 1), TRACE_FOLLOW_MS);
    return () => window.clearTimeout(timer);
  }, [ready, live, loaded]);
  const reload = useCallback(() => setTick((count) => count + 1), []);
  return useMemo(() => ({ ...loaded, reload }), [loaded, reload]);
}
