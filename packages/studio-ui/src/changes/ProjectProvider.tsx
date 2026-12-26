// The project store as React state: one concern. Once the page's key is accepted it follows the project change stream
// (`/studio/v1/changes/stream`), the one source every status on the page comes from: the run's header, canvas, node
// panel and trace, the threads rail and the "N waiting for you" count all read this store, whoever made the change
// (this page, another tab, the API, a script). The reader reconnects by itself, and each reconnect's snapshot replaces
// what was held. A stream the key opens no more (401, 403) sends the page to the gate; one that gives up or is answered
// with an error is opened again a moment later, and the header says why meanwhile; a drop where nothing answered asks
// the server at once, so a stopped omega dev is said within a second. Leaving the page closes it. The tabs of one browser
// share one server stream (shared-stream.ts): a browser has six connections to omega dev, and each tab holding its own
// left a third tab none for its reads. A reconnect may resume after the last id the tabs saw and miss a run's final
// events (seen in Safari, possible in any browser): so on every reconnect, on the browser's `online` and when the page is
// shown again, every run the store shows as running or waiting is read again and its status applied (withRunsRead).

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { followQuestions } from "../interrupts/kept-drafts.js";
import { parseStudioChangeFrame, StudioStreamRefused, type StudioInterrupt } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { openSharedStream } from "../connection/shared-stream.js";
import { changesCatchUp } from "./changes-catch-up.js";
import { EMPTY_PROJECT_STORE, runsToRecheck, withDecided, withFrame, withLive, withRunsRead, type ProjectStore, type RunRead } from "./project-store.js";

/** How long after a stream gave up it is opened again. */
const REOPEN_MS = 1_000;
const CHANGES_PATH = "/studio/v1/changes/stream";

interface ProjectValue extends ProjectStore {
  /** A decision answered here, as the server answered it: kept for the decision panel's record. */
  readonly record: (interrupt: StudioInterrupt) => void;
  /** Threads this page is deleting now (sent, not yet answered): the screen leaves for the entry, never says "deleted". */
  readonly leaving: ReadonlySet<string>;
  readonly setLeaving: (threadId: string, on: boolean) => void;
}

const ProjectContext = createContext<ProjectValue>({ ...EMPTY_PROJECT_STORE, record: () => undefined, leaving: new Set(), setLeaving: () => undefined });

export function ProjectProvider({ children }: { readonly children: ReactNode }): ReactElement {
  const { connection, gate, epoch } = useConnection();
  const [store, setStore] = useState<ProjectStore>(EMPTY_PROJECT_STORE);
  const ready = gate.kind === "ready";
  const latest = useRef(store); latest.current = store;
  // Bumped when the connection came back (a reconnect, `online`, the page shown again): the effect below reads again.
  const [recheck, setRecheck] = useState(0);
  const again = useCallback(() => setRecheck((count) => count + 1), []);
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    // The stream dropped (or was opened again): its next frame is a reconnect. A stream opened again after the gate came
    // back (the store already held the project) is one too.
    let dropped = latest.current.ready;
    void (async () => {
      while (!controller.signal.aborted) {
        let failure: string | undefined;
        const stream = openSharedStream({
          name: connection.streamGroup(CHANGES_PATH),
          open: (handlers) => connection.api.openStream(CHANGES_PATH, handlers, true),
          catchUp: changesCatchUp,
          handlers: {
            signal: controller.signal,
            onFrame: (frame) => {
              // The server could not read the project: it says why and ends the stream, which is opened again below.
              if (frame.event === "studio.error") { failure = studioErrorOf(frame.data); stream.close(); return; }
              if (dropped) { dropped = false; again(); }
              const change = parseStudioChangeFrame(frame);
              if (change !== undefined) setStore((current) => withFrame(current, change));
            },
            onReconnect: (_attempt, error) => {
              dropped = true;
              setStore((current) => withLive(current, false));
              // Nothing answered: ask the server now (the gate says "stopped" within a second if it is), rather than after
              // the reader's last retry.
              if (error instanceof TypeError) connection.report(error);
            }
          }
        });
        try { await stream.done; } catch (error) {
          if (controller.signal.aborted) return;
          connection.report(error); // A refusal or a server that stopped answering: the gate asks again.
          if (error instanceof StudioStreamRefused && (error.status === 401 || error.status === 403)) return;
          failure = error instanceof StudioStreamRefused ? `the server answered ${error.status}` : error instanceof Error ? error.message : String(error);
        }
        if (controller.signal.aborted) return;
        dropped = true;
        setStore((current) => withLive(current, false, failure));
        await new Promise((resolve) => setTimeout(resolve, REOPEN_MS));
      }
    })();
    const leave = () => controller.abort();
    const shown = () => { if (document.visibilityState === "visible") again(); };
    window.addEventListener("pagehide", leave);
    window.addEventListener("online", again);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.removeEventListener("pagehide", leave); window.removeEventListener("online", again); document.removeEventListener("visibilitychange", shown);
      controller.abort();
    };
  }, [connection, ready, epoch, again]);
  useEffect(() => {
    if (recheck === 0 || !ready) return;
    const ids = runsToRecheck(latest.current);
    if (ids.length === 0) return;
    let gone = false;
    void Promise.allSettled(ids.map((id) => connection.call((api) => api.getRun(id)))).then((answers) => {
      if (gone) return;
      const reads = answers.flatMap((answer): RunRead[] => answer.status === "fulfilled" ? runRead(answer.value) : []);
      if (reads.length > 0) setStore((current) => withRunsRead(current, reads));
    });
    return () => { gone = true; };
  }, [recheck, ready, connection]);
  const record = useCallback((interrupt: StudioInterrupt) => setStore((current) => withDecided(current, interrupt)), []);
  const [leaving, setLeavingSet] = useState<ReadonlySet<string>>(new Set());
  const setLeaving = useCallback((threadId: string, on: boolean) => setLeavingSet((current) => {
    if (current.has(threadId) === on) return current;
    const next = new Set(current);
    if (on) next.add(threadId); else next.delete(threadId);
    return next;
  }), []);
  // What was typed for a question that is asked again goes along to it, before the page shows it (interrupts/kept-drafts.ts).
  useLayoutEffect(() => { if (store.ready) followQuestions(store.pending, store.known); }, [store.ready, store.pending, store.known]);
  return <ProjectContext.Provider value={{ ...store, record, leaving, setLeaving }}>{children}</ProjectContext.Provider>;
}

/** A run read's id, status and time, as its own fields (an answer without them is not applied). */
function runRead(view: unknown): RunRead[] {
  if (typeof view !== "object" || view === null) return [];
  const own = (key: string): unknown => Object.hasOwn(view, key) ? (view as Record<string, unknown>)[key] : undefined;
  const id = own("id"), status = own("status"), updatedAt = own("updatedAt");
  return typeof id === "string" && typeof status === "string" && typeof updatedAt === "string" ? [{ id, status: status as RunRead["status"], updatedAt }] : [];
}

/** The words of a `studio.error` frame. */
export function studioErrorOf(data: string): string {
  try {
    const value = JSON.parse(data) as { error?: unknown };
    if (typeof value.error === "string" && value.error !== "") return value.error;
  } catch { /* not JSON: said below */ }
  return "the server could not read the project";
}

/** The project as the change stream last told it. */
export function useProject(): ProjectValue {
  return useContext(ProjectContext);
}

/** What waits for a person (the same store): pending interrupts, the decisions among them, every one seen. */
export function useWaiting(): ProjectValue {
  return useContext(ProjectContext);
}
