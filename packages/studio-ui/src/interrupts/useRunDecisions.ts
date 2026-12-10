// A run's decisions on its screen: one concern. The first time a run is seen waiting for a decision, its DECISION
// panel opens (unless something else is selected). What a decision starts, here or elsewhere, reaches the run's
// canvas through the project change stream (useRun reads the run again when the stream says it moved).

import { useEffect, useRef } from "react";
import { useWaiting } from "../changes/ProjectProvider.js";
import type { GraphRoute } from "../router/routes.js";
import type { Navigate } from "../router/useRoute.js";
import type { RunPhase } from "../run/status.js";

export function useRunDecisions(route: GraphRoute, status: RunPhase | undefined, navigate: Navigate): number {
  const waiting = useWaiting();
  const runId = route.runId;
  const pending = waiting.pending.filter((item) => item.runId === runId);
  const opened = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (runId === undefined || status !== "waiting" || pending.length === 0 || opened.current === runId) return;
    opened.current = runId;
    if (route.nodeId !== undefined || route.tab !== undefined || route.step !== undefined) return;
    navigate({ ...route, tab: "decision" }, { replace: true });
  }, [runId, status, pending.length, route, navigate]);
  return pending.length;
}
