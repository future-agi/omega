// A run's drift (GET /studio/v1/runs/{id}/drift): one concern. It is read again when the code changes (a new
// worker) and when the run's status changes, so a run that just ended, or code just saved, is rated anew.

import type { StudioRunDrift } from "@omega/studio-protocol/client";
import { useLoad } from "../app/hooks.js";
import { useDevState } from "./DevEvents.js";

export function useRunDrift(runId: string | undefined, status: string | undefined): StudioRunDrift | undefined {
  const { generation } = useDevState();
  // A client without the drift read (an older page's stand-in) rates nothing, as a read that failed does.
  const loaded = useLoad(`drift:${runId ?? ""}:${generation}:${status ?? ""}`, (api) =>
    runId === undefined || status === undefined || status === "starting" || typeof api.runDrift !== "function" ? Promise.resolve(undefined) : api.runDrift(runId));
  return loaded.state === "ready" ? loaded.value : undefined;
}
