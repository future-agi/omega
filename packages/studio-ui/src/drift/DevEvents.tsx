// The worker's events as React state: one concern. Once the page's key is accepted it follows
// `/studio/v1/dev/stream` and keeps the dev state the header, the story's reload line and every view of declared code
// read. The stream is a side channel: a dropped connection is retried quietly by the reader (with Last-Event-ID),
// and only a refusal, or a reader that gave up, is reported to the connection. Leaving the page closes it. The worker
// restarts heard on earlier streams are kept (a turn interrupted by one can still say why), and each new stream's first
// frame says whether this omega dev's whole history is replayed.

import { createContext, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { applyDevEvent, devFrameReader, initialDevState, replayIsWhole, type DevState } from "./dev-state.js";

const DevContext = createContext<DevState>(initialDevState(undefined));

export function DevEventsProvider({ children }: { readonly children: ReactNode }): ReactElement {
  const { connection, gate, epoch } = useConnection();
  const [state, setState] = useState<DevState>(() => initialDevState(connection.info?.worker));
  // A page restored from the back-forward cache follows the stream again.
  const [shown, setShown] = useState(0);
  const ready = gate.kind === "ready";
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => { if (event.persisted) setShown((count) => count + 1); };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const worker = connection.info?.worker;
    // A server whose code runs in-process has no worker and sends no dev events.
    if (worker === null || worker === undefined) return;
    setState((current) => ({
      ...initialDevState(worker), generation: Math.max(current.generation, worker.generation), notice: current.notice, restarts: current.restarts,
      unloaded: current.unloaded
    }));
    const controller = new AbortController();
    const read = devFrameReader();
    let first = true;
    const stream = connection.api.streamDev({
      signal: controller.signal,
      onFrame: (frame) => {
        if (first) {
          first = false;
          const whole = replayIsWhole(frame);
          setState((current) => ({ ...current, fullHistory: whole }));
        }
        // `next.live` was decided as this frame arrived; React runs the updater later, maybe after studio.replayed.
        const next = read(frame);
        if (next !== undefined) setState((current) => applyDevEvent(current, next.event, next.live));
      }
    });
    stream.done.catch((error: unknown) => { if (!controller.signal.aborted) connection.report(error); });
    const leave = () => controller.abort();
    window.addEventListener("pagehide", leave);
    return () => { window.removeEventListener("pagehide", leave); controller.abort(); };
  }, [connection, ready, epoch, shown]);
  // A new worker loaded the project: what omega dev can do may have changed with it (an empty project that now has
  // agents can run them, Start from a sample), so the page reads /info again. Not for the generation it opened with.
  const seen = useRef<number | undefined>(undefined);
  const { generation } = state;
  useEffect(() => {
    if (!ready || generation === 0) return;
    if (seen.current === undefined) { seen.current = generation; return; }
    if (generation > seen.current) { seen.current = generation; void connection.probe(); }
  }, [connection, ready, generation]);
  return <DevContext.Provider value={state}>{children}</DevContext.Provider>;
}

export function useDevState(): DevState {
  return useContext(DevContext);
}
