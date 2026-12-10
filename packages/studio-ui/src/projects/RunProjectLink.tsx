// The tracing project a run was recorded into, as a link to that project's page. It draws nothing for a run with none, and nothing when the
// project cannot be read (a caller's scope may not cover it). The run's own answer does not carry its project; the Runs list does, by trace.

import { useEffect, useState, type ReactElement } from "react";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { DELETED_WINDOW_WORDS } from "./project-words.js";
import { deletedProjectOf } from "./was-in.js";

export function RunProjectLink({ runId, label = "Project" }: { readonly runId: string; readonly label?: string }): ReactElement | null {
  const value = useOptionalConnection();
  const connection = value?.connection, epoch = value?.epoch, ready = value?.gate.kind === "ready";
  const [shown, setShown] = useState<{ readonly runId: string; readonly id: string | null; readonly name: string } | undefined>();
  useEffect(() => {
    if (!ready || connection === undefined) return;
    let live = true;
    (async () => {
      const run = await connection.call((api) => api.getRun(runId));
      const page = await connection.call((api) => api.listRuns({ traceId: run.traceId, limit: 50 }));
      const item = page.runs.find((candidate) => candidate.id === runId);
      if (item === undefined) return undefined;
      if (item.project === null) {
        // A run of a deleted project inside its restore window: the server's deletedProject (projects/was-in.ts). Without it the run has no project.
        const was = deletedProjectOf(item);
        return was === undefined ? undefined : { runId, id: null, name: was };
      }
      const project = await connection.call((api) => api.getProject(item.project!));
      return { runId, id: project.id, name: project.name };
    })().then(
      (found) => { if (live) setShown(found); },
      () => { if (live) setShown(undefined); }
    );
    return () => { live = false; };
  }, [connection, epoch, ready, runId]);
  if (shown === undefined || shown.runId !== runId) return null;
  if (shown.id === null) return <p className="quiet run-project" data-testid="run-project-was-in">Was in {shown.name} (deleted). {DELETED_WINDOW_WORDS}</p>;
  return <p className="quiet run-project" data-testid="run-project">{label} <a href={`#/projects/${encodeURIComponent(shown.id)}`} data-testid="run-project-link">{shown.name}</a></p>;
}
