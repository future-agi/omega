// The run as its header, canvas, node panel and trace show it: one concern. Its status is the protocol's one rule
// (`studioShownRunStatus`) over the records the project change stream last told the page: the run's status and its
// tool calls waiting for a person. So the header says what the rail's row for the run says, from the same store, even
// when the run was continued, decided, cancelled or started elsewhere (the API, another tab, a script) and the page's
// own read of the run is older. Until the store has heard of a run the page just started, the page's `starting` is
// shown. The canvas's nodes come from the run's own stream and view (read again whenever the store says the run
// moved), held meanwhile to that status: a node the page last saw paused or interrupted runs again once the run does,
// a running node stops with the run, every node still under way is Done once the run succeeded and Cancelled once it
// was cancelled, and a step that asks a person (a tool call, an approval or an answer) is waiting while the run is.
// (A failed run's nodes wait for its view: which step failed is not the store's to say.) A run the store says was
// deleted (its thread was, here or elsewhere) is shown as nothing: no status word and no action, never the page's
// own last read of it.

import { useMemo } from "react";
import { isStudioToolWait, studioShownRunStatus, type StudioChangeRun, type StudioInterrupt } from "@omega/studio-protocol/client";
import { useProject } from "../changes/ProjectProvider.js";
import { toolWaitingRunIds } from "../changes/project-store.js";
import type { RunModel } from "./run-model.js";
import type { NodeStatus, RunPhase } from "./status.js";

type Pending = readonly Pick<StudioInterrupt, "runId" | "kind" | "status" | "nodeId">[];

/** What becomes of a node the page last saw with one status, once the run's status is another. */
const NODE_UNDER: Partial<Record<RunPhase, Partial<Record<NodeStatus, NodeStatus>>>> = {
  starting: { paused: "running", interrupted: "running" },
  running: { paused: "running", interrupted: "running" },
  paused: { running: "paused" },
  interrupted: { running: "interrupted" },
  // A step that failed on its own stays Failed: the step the cancel stopped is already Cancelled in the run's own events
  // and view (`isStudioCancelledStep`, run-model.ts).
  cancelled: { running: "cancelled", waiting: "cancelled", paused: "cancelled", interrupted: "cancelled" },
  // A succeeded run has nothing under way: what the page last saw running, waiting, paused or interrupted has run.
  succeeded: { running: "done", waiting: "done", paused: "done", interrupted: "done" }
};

/**
 * The run as the page shows it (pure): `stored` is the change stream's record of it, `pending` what waits now, and
 * `removed` whether the stream said it was deleted. The page's own status stands only for a run the store has not heard
 * of yet (one it just started): a deleted run is not shown at all.
 */
export function shownRun(model: RunModel | undefined, stored: StudioChangeRun | undefined, pending: Pending, removed = false): RunModel | undefined {
  if (model === undefined || removed) return undefined;
  const known: RunPhase = stored?.status ?? model.status;
  const mine = pending.filter((item) => item.runId === model.runId && item.status === "pending");
  const status = studioShownRunStatus(known, mine.some(isStudioToolWait));
  const under = NODE_UNDER[known] ?? {};
  const nodes: Record<string, NodeStatus> = { ...model.nodes };
  for (const [id, node] of Object.entries(model.nodes)) nodes[id] = under[node] ?? node;
  const asking = new Set(status === "waiting" ? mine.filter((item) => item.kind !== "breakpoint" && item.nodeId !== "").map((item) => item.nodeId) : []);
  for (const id of asking) nodes[id] = "waiting";
  // The stream's executions read the same way: the latest execution of a node that asks a person waits.
  const executions = model.executions?.map((item, index, list) => {
    const latest = !list.slice(index + 1).some((later) => later.nodeId === item.nodeId);
    const next = latest && asking.has(item.nodeId) && (item.status === "running" || item.status === "waiting") ? "waiting" : under[item.status] ?? item.status;
    return next === item.status ? item : { ...item, status: next };
  });
  const same = status === model.status && Object.keys(nodes).every((id) => nodes[id] === model.nodes[id])
    && (executions === undefined || executions.every((item, index) => item === model.executions![index]));
  return same ? model : { ...model, status, nodes, ...(executions === undefined ? {} : { executions }) };
}

/** The shown run, read from the project store. */
export function useShownRun(model: RunModel | undefined): RunModel | undefined {
  const { project, pending, removedRuns } = useProject();
  const stored = model === undefined ? undefined : project.runs[model.runId];
  const removed = model !== undefined && removedRuns.has(model.runId);
  const key = model === undefined ? "" : pending.filter((item) => item.runId === model.runId).map((item) => `${item.id}:${item.kind}:${item.nodeId}`).join(",");
  // `stored`, `removed` and `key` name exactly what the rule reads; the store itself is a new object on every change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => shownRun(model, stored, pending, removed), [model, stored, removed, key]);
}

/** The runs with a tool call waiting for a person now (by id, in order): what the rail's marks and rows read. */
export function useToolWaitingRuns(): ReadonlySet<string> {
  const { pending } = useProject();
  const key = [...toolWaitingRunIds(pending)].sort().join("\n");
  return useMemo(() => new Set(key === "" ? [] : key.split("\n")), [key]);
}
