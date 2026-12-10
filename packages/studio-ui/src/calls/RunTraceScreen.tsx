// A standalone, read-only trace, addressed by run ID even if its agent has no Studio entry.

import type { ReactElement } from "react";
import type { StudioAskedBy } from "@omega/studio-protocol/client";
import { RunGoneNote } from "../app/asked-run.js";
import { useLoad } from "../app/hooks.js";
import { isGraphRoute, parseRoute, routeHash } from "../router/routes.js";
import { humanize } from "../story/agent-name.js";
import { nodeTitle } from "../story/step-rows.js";
import { TimingBody } from "./TimingView.js";
import { useRunTrace } from "./useRunTrace.js";

// The trace-tree endpoint may supply the link even when the browser has no originating page.
function returnTo(asker: StudioAskedBy | undefined, from: string | undefined): string | undefined {
  if (asker === undefined) return from;
  if (from !== undefined) {
    const origin = parseRoute(from);
    if (isGraphRoute(origin) && origin.runId === asker.runId && (origin.kind !== "entry" || origin.entryId === asker.agentId)) return from;
  }
  return routeHash({ kind: "entry", entryId: asker.agentId, runId: asker.runId, view: "trace", xray: 0 });
}

export function RunTraceScreen({ runId, entryId, from }: {
  readonly runId: string; readonly entryId: string; readonly from: string | undefined;
}): ReactElement {
  const loaded = useRunTrace(runId, undefined, true);
  const asker = loaded.state === "ready" && Object.hasOwn(loaded.tree, "askedBy") ? loaded.tree.askedBy : undefined;
  // An asked agent can run without a registered entry. Its label is optional, not a prerequisite for the trace.
  // The heading names the agent the run itself recorded (its top agent step), not whichever entry the address names.
  const agentId = loaded.state === "ready"
    ? loaded.tree.nodes.find((node) => node.kind === "step" && node.parentId === null && node.nodeKind === "agent")?.nodeId ?? entryId
    : entryId;
  const label = useLoad(asker === undefined ? undefined : `trace-label:${agentId}`, async (api) => {
    const { entries } = await api.entries();
    return entries.find((entry) => entry.id === agentId)?.label;
  });
  const back = returnTo(asker, from);
  const askedName = (label.state === "ready" ? label.value : undefined) ?? humanize(agentId);
  const askerName = asker !== undefined && Object.hasOwn(asker, "agentName") ? asker.agentName : undefined;
  const heading = asker === undefined ? "Run trace" : `${askedName}'s run · asked by ${askerName ?? humanize(asker.agentId)} (${asker.callId})`;
  return <main className="timing-view" data-testid="run-trace-screen">
    <div className="timing-body">
      <h1>{heading}</h1>
      {loaded.state === "failed" && loaded.notFound ? <RunGoneNote gone="not-found" runId={runId} from={from} /> : <>
        {back !== undefined && <a href={back} data-testid="asked-run-back">Open the turn that asked{asker === undefined ? ""
          : ` (${asker.runId.startsWith("run_") ? "asked run" : "workflow run"} ${asker.runId})`}</a>}
        {asker !== undefined && Object.hasOwn(asker, "question") && typeof asker.question === "string" && <p>Question: “{asker.question}”</p>}
        {loaded.state === "failed" ? <>
          <p className="problem" role="alert">Couldn't read this run's timing: {loaded.message}</p>
          <button type="button" className="link-button" onClick={loaded.reload}>Retry loading this run's trace</button>
        </> : <TimingBody loaded={loaded} run={undefined} runId={runId} title={(nodeId) => nodeTitle(undefined, nodeId)} actions={{ readOnly: true }} />}
      </>}
    </div>
  </main>;
}
