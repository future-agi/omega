// The last input an agent was given in this conversation: one concern. An agent that declares no input schema starts the
// conversation's JSON box from it (STUDIO-10X §6.4 Composer: "this is the last input it was given"), never from a bare
// `{}`; a fresh conversation is never filled from another one's run. Read once per newest run, only while it is wanted.

import { useEffect, useState } from "react";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { Json } from "../state/json-patch.js";

/** The newest run of an agent in one conversation (thread) the change stream knows (by its last update). */
export function newestRunOf(
  runs: Readonly<Record<string, { readonly entryId: string | null; readonly threadId: string | null; readonly updatedAt: string }>>, entryId: string,
  threadId: string | undefined
): string | undefined {
  if (threadId === undefined) return undefined;
  let newest: { readonly id: string; readonly at: string } | undefined;
  for (const [id, run] of Object.entries(runs)) {
    if (run.entryId === entryId && run.threadId === threadId && (newest === undefined || run.updatedAt > newest.at)) newest = { id, at: run.updatedAt };
  }
  return newest?.id;
}

export function useAgentLastInput(entryId: string, threadId: string | undefined, wanted: boolean): Json | undefined {
  const { connection } = useConnection();
  const { project } = useProject();
  const runId = wanted ? newestRunOf(project.runs, entryId, threadId) : undefined;
  // The read is kept with the conversation it was made for: an in-place switch to another conversation drops it, so the
  // box is never prefilled from the conversation the page left.
  const [read, setRead] = useState<{ readonly threadId: string; readonly runId: string; readonly input: Json | undefined } | undefined>();
  if (read !== undefined && read.threadId !== threadId) setRead(undefined);
  useEffect(() => {
    if (runId === undefined || threadId === undefined || (read?.runId === runId && read.threadId === threadId)) return;
    let alive = true;
    connection.call((api) => api.getRun(runId)).then(
      (view) => { if (alive) setRead({ threadId, runId, input: view.steps.find((step) => step.kind === "input")?.input as Json | undefined }); },
      () => undefined
    );
    return () => { alive = false; };
  }, [connection, runId, threadId, read?.runId, read?.threadId]);
  return wanted && read !== undefined && read.threadId === threadId && read.runId === runId ? read.input : undefined;
}
