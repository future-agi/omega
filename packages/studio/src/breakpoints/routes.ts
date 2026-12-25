// `/studio/v1/runs/{runId}/breakpoints`: a run's breakpoints now, and `PUT` to replace them. A run that executes
// here reads them from its next step on; a paused or interrupted run takes them to its Continue. An unknown node
// is refused before anything is stored (`422 breakpoint_unknown_node`); a run that ended is 409.

import type { AgentWorkflow, WorkflowBreakpoints } from "@omega/core";
import { runRow } from "../runs/run-row.js";
import { assertAdapterBreakpoints } from "../runs/breakpoint-source.js";
import { parseJsonBody, readBody } from "../http/body.js";
import { parseStudioBreakpoints, StudioProtocolError, type StudioRunBreakpoints, type StudioRunStatus } from "@omega/studio-protocol";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "../routes/route.js";
import { runIdOf } from "../routes/runs.js";
import { readRunView } from "../threads/run-views.js";
import { assertLiveBreakpoints } from "./live-breakpoints.js";

const ENDED: ReadonlySet<StudioRunStatus> = new Set<StudioRunStatus>(["succeeded", "failed", "refused", "cancelled"]);

async function workflowOf(state: StudioServerState, runId: string): Promise<AgentWorkflow> {
  const workflow = (await runRow(state.devStore.runStore.index, runId))?.workflow ?? (await state.devStore.runs.get(runId))?.workflow;
  if (workflow === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  return workflow;
}

async function current(state: StudioServerState, runId: string): Promise<StudioRunBreakpoints> {
  const breakpoints: WorkflowBreakpoints = state.controls.breakpoints.get(runId) ?? (await runRow(state.devStore.runStore.index, runId))?.breakpoints ?? {};
  return {
    runId, breakpoints: { before: [...(breakpoints.before ?? [])], after: [...(breakpoints.after ?? [])] },
    live: state.reads.registry.active.has(runId)
  };
}

async function getBreakpoints(context: StudioRouteContext): Promise<void> {
  const runId = runIdOf(context);
  await workflowOf(context.state, runId);
  context.reply.json(200, await current(context.state, runId));
}

async function putBreakpoints(context: StudioRouteContext): Promise<void> {
  const { req, reply, state } = context;
  const runId = runIdOf(context);
  const requested = parseStudioBreakpoints(parseJsonBody(await readBody(req, state.maxBodyBytes)));
  const workflow = await workflowOf(state, runId);
  const status = (await readRunView(state, runId)).status;
  if (ENDED.has(status)) {
    throw new StudioProtocolError("invalid_run", `Run ${runId} already ended (${status}); set breakpoints for the next run instead`, 409, { status });
  }
  const breakpoints: WorkflowBreakpoints = {
    ...(requested.before === undefined ? {} : { before: [...requested.before] }),
    ...(requested.after === undefined ? {} : { after: [...requested.after] })
  };
  assertAdapterBreakpoints(workflow, breakpoints);
  assertLiveBreakpoints(workflow, breakpoints);
  state.controls.breakpoints.set(runId, breakpoints, state.devStore.clock().toISOString());
  reply.json(200, await current(state, runId));
}

export const breakpointRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/runs/{runId}/breakpoints", group: "api", operationId: "getRunBreakpoints", handle: getBreakpoints },
  { method: "PUT", path: "/studio/v1/runs/{runId}/breakpoints", group: "api", operationId: "putRunBreakpoints", handle: putBreakpoints }
];
