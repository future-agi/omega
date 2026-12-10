// Run ownership redirects for the entry workspace, and recovery copy for missing runs.

import type { ReactElement } from "react";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { routeHash, type GraphRoute } from "../router/routes.js";
import type { RunGone } from "../run/useRun.js";

/**
 * Where the route's run belongs when it is not `entryId`'s: its conversation, else its entry, keeping the run and the
 * xray depth (the selection was this page's). Undefined when the run is this entry's, names no entry, or is another run.
 */
export function runOwnerRoute(route: GraphRoute, entryId: string, view: Pick<StudioRunView, "id" | "entryId" | "threadId">): GraphRoute | undefined {
  if (view.id !== route.runId || view.entryId === null || view.entryId === entryId) return undefined;
  return view.threadId === null
    ? { kind: "entry", entryId: view.entryId, runId: view.id, xray: route.xray }
    : { kind: "thread", threadId: view.threadId, runId: view.id, xray: route.xray };
}

/** Why the selected run is not shown, with ways to find ask evidence and a separately recorded trace. */
export function RunGoneNote({ gone, runId, from }: {
  readonly gone: RunGone; readonly runId?: string | undefined; readonly from: string | undefined;
}): ReactElement {
  if (gone === "deleted") return <p className="story-status quiet" data-testid="run-gone" data-gone={gone}>This turn was deleted.</p>;
  return (
    <div className="story-status quiet" data-testid="run-gone" data-gone={gone} data-asked={from === undefined ? undefined : "true"}>
      <p>
        {runId === undefined ? "This run" : `Run ${runId}`} was not found on this server (HTTP 404).{" "}
        If you copied an internal agent run ID from a trace file, use the enclosing workflow run ID instead.{" "}
        If you know which conversation made the ask, reopen it in Studio and check the asking turn&apos;s tool row.
      </p>
      <p>
        {from !== undefined && <><a href={from} data-testid="asked-run-back">Open the turn that asked</a>{" · "}</>}
        <a href={routeHash({ kind: "home" })}>Find conversations in Studio</a>
      </p>
      <details className="failure-state">
        <summary>Technical details</summary>
        <p>
          Studio opens the enclosing workflow run by its workflow run ID.
        </p>
        <p>
          Find the asking workflow run ID with <code>omega runs list --json</code> on this server.{" "}
          Use the run&apos;s <code>id</code>, not <code>workflowId</code>. To see its recorded agent run IDs, check <code>run.agentRuns</code> in <code>omega runs get &lt;workflow-run-id&gt; --json</code>.{" "}
          To see the ask and its outcome, run <code>omega trace get --run &lt;asking workflow run id&gt; --tree</code>.
        </p>
        <p>
          If the project writes a trace file, run <code>omega trace list --trace-file &lt;path&gt;</code>, then <code>omega trace get &lt;trace-id&gt; --trace-file &lt;path&gt;</code>.
        </p>
      </details>
    </div>
  );
}
