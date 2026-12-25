// `GET /studio/v1/runs/{runId}/drift`: whether a run ran on the graph its entry declares now, which nodes
// changed since, and for each checkpoint whether a run could still be forked from it (reads only).

import type { AgentWorkflow } from "@omega/core";
import { runRow } from "../runs/run-row.js";
import { decodePathSegment } from "../http/body.js";
import type { StudioRoute, StudioServerState } from "../routes/route.js";
import { readRunView } from "../threads/run-views.js";
import { computeRunDrift } from "./compare.js";

async function storedGraph(state: StudioServerState, runId: string): Promise<AgentWorkflow | undefined> {
  return (await runRow(state.devStore.runStore.index, runId))?.workflow ?? (await state.devStore.runs.get(runId))?.workflow ?? (await state.reads.legacy?.get(runId))?.workflow;
}

/** The run's entry: the one it was started on, else (an older or imported run) the one declaring its workflow id. */
function entryOf(state: StudioServerState, linked: string | null, workflowId: string): string | null {
  if (linked !== null) return linked;
  return state.project.entries.find((entry) => entry.body?.workflow?.id === workflowId)?.id ?? null;
}

export const driftRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/runs/{runId}/drift", group: "api", operationId: "getRunDrift",
    handle: async (context) => {
      const { state } = context;
      const runId = decodePathSegment(context.params.runId ?? "", "run id");
      const view = await readRunView(state, runId);
      const entryId = entryOf(state, view.entryId, view.workflowId);
      context.reply.json(200, computeRunDrift({
        runId, entryId, ranOn: await storedGraph(state, runId), recorded: await state.devStore.graphRecords.get(runId),
        current: entryId === null ? undefined : state.entries.get(entryId), checkpoints: view.checkpoints
      }));
    }
  }
];
