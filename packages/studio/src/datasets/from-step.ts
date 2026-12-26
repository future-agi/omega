// "Keep as a test" on a step: one concern. A test runs the whole agent again on what the turn was given (experiments/
// runner.ts gives each row's input to the entry), so the row is the TURN the step belongs to: the input the run was
// started with (a later turn's carries its earlier messages) and the answer it gave, the reference. Where it came from
// is the step it was kept from: the run, the node and its superstep (its newest record there), and the entry. Keeping
// the step's own input instead (a prompt string, or a record with runtime ids) made a test the agent fails at its
// first step (verdict S1-r9 #2). A step that is not in the run is a 422 naming what was asked for.

import { runRow } from "../runs/run-row.js";
import { reviewerNotesForRun } from "../content-lane/reviewer-notes.js";
import { StudioProtocolError, type JsonValue, type StudioDatasetStepRef } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { readRunView, runInThreadScope, runInThreadScopeOnSeam } from "../threads/run-views.js";
import type { StudioDatasetRowInput } from "./store.js";

/** The row a step of a stored (or running) run makes; 404 when no store knows the run or it is outside `scope`. */
export async function datasetRowFromStep(
  state: StudioServerState,
  ref: StudioDatasetStepRef,
  scope?: Readonly<Record<string, string>>
): Promise<StudioDatasetRowInput> {
  if (scope !== undefined) {
    const allowed = state.devStore.runStoreExternal
      ? await runInThreadScopeOnSeam(state, ref.runId, scope)
      : runInThreadScope(state, ref.runId, scope);
    if (!allowed) throw new StudioProtocolError("not_found", `run ${ref.runId} was not found`, 404);
  }
  const run = await readRunView(state, ref.runId);
  const records = run.steps.filter((step) => step.nodeId === ref.nodeId && (ref.superstep === undefined || step.superstep === ref.superstep));
  const step = records.at(-1);
  if (step === undefined) {
    const at = ref.superstep === undefined ? "" : ` at superstep ${ref.superstep}`;
    throw new StudioProtocolError("invalid_dataset", `Run ${ref.runId} has no step of node ${JSON.stringify(ref.nodeId)}${at}`, 422,
      { path: "$.step", runId: ref.runId, nodeId: ref.nodeId });
  }
  // The input the run was started with, as a rerun reads it (runs/retry.ts): a resume never replaces it.
  const started = (await runRow(state.devStore.runStore.index, run.id))?.input ?? (await state.devStore.runs.get(run.id))?.input;
  if (started === undefined) {
    throw new StudioProtocolError("invalid_dataset", `Run ${ref.runId} has no stored input to keep as a test`, 422, { path: "$.step", runId: ref.runId });
  }
  const notes = await reviewerNotesForRun(state, run.id);
  const input = (started.input ?? null) as JsonValue;
  return {
    input: notes === undefined ? input : notes.redactContent(input),
    output: run.output === undefined ? null : run.output as JsonValue,
    source: { runId: run.id, nodeId: step.nodeId, superstep: step.superstep, entryId: run.entryId }
  };
}
