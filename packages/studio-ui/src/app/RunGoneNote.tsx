// What a run's page says when the run is gone: one concern. A run a rollback deleted says when (house style, a <time>)
// and links the fork that came from it, found from its thread's runs (a run whose parent is the rolled-back one). A run
// deleted with its thread, or one the server does not know, keeps its plain words. No run id is shown.

import type { ReactElement } from "react";
import type { StudioThread } from "@omega/studio-protocol/client";
import type { RunGone } from "../run/useRun.js";
import { routeHash } from "../router/routes.js";
import { When } from "./when-words.js";

/** The fork made from `runId` on `thread`, if one is listed there (the newest when there are several). */
export function forkOfGone(thread: Pick<StudioThread, "runs"> | undefined, runId: string | undefined): string | undefined {
  if (thread === undefined || runId === undefined) return undefined;
  return thread.runs.filter((run) => run.parentRunId === runId && run.relation === "fork").at(-1)?.id;
}

export function RunGoneNote({ gone, at, threadId, forkRunId, xray }: {
  readonly gone: RunGone; readonly at: string | undefined; readonly threadId: string | undefined; readonly forkRunId: string | undefined; readonly xray: number;
}): ReactElement {
  return (
    <p className="story-status quiet" data-testid="run-gone" data-gone={gone}>
      {gone === "rolled-back" ? (
        <>
          {at === undefined ? "This run was rolled back." : <>This run was rolled back at <When at={at} />.</>}
          {forkRunId !== undefined && threadId !== undefined && (
            <> <a href={routeHash({ kind: "thread", threadId, runId: forkRunId, xray })} data-testid="run-gone-fork">Open the fork that came from it</a></>
          )}
        </>
      ) : gone === "deleted" ? "This turn was deleted." : "This turn is not on this omega dev."}
    </p>
  );
}
