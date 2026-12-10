import { useEffect, useState } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { RunModel } from "../run/run-model.js";
import { isRunExecuting } from "../run/status.js";
import { applySubgraphFrame, type LiveSubgraphs } from "./live-subgraph.js";

// Follow an opened execution, including queued starts; replay from zero when opened halfway through a step.
export function useLiveSubgraphs(run: RunModel | undefined, opened: boolean): LiveSubgraphs {
  const { connection, epoch, gate } = useConnection();
  const runId = run?.runId;
  const active = opened && run !== undefined && isRunExecuting(run.status) && gate.kind === "ready";
  const [state, setState] = useState<{ runId: string; live: LiveSubgraphs }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active || runId === undefined) { setState(undefined); return; }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState({ runId, live: [] });
    const stream = connection.api.streamRun(runId, {
      lastEventId: "0", signal: controller.signal,
      onFrame: (frame) => {
        if (!controller.signal.aborted) setState((before) => ({ runId, live: applySubgraphFrame(before?.runId === runId ? before.live : [], frame) }));
      },
      onReconnect: (_attempt, error) => { if (error !== undefined) connection.report(error); }
    });
    void stream.done.catch((error: unknown) => {
      if (controller.signal.aborted) return;
      connection.report(error);
      timer = setTimeout(() => setRetry((value) => value + 1), 1_000);
    });
    const leave = () => controller.abort();
    window.addEventListener("pagehide", leave);
    return () => { controller.abort(); clearTimeout(timer); window.removeEventListener("pagehide", leave); };
  }, [connection, epoch, runId, active, retry]);
  return active && state?.runId === runId ? state?.live ?? [] : [];
}
