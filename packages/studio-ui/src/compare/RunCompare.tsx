import { useEffect, useState, type ReactElement } from "react";
import { StudioClientError, type StudioGraphDocument, type StudioRunView } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useProject } from "../changes/ProjectProvider.js";
import type { ParentRun } from "../fork/lineage.js";
import { forkEdits, forkUnchanged } from "../fork/fork-edits.js";
import { mapStepName } from "../fork/StepNames.js";
import { ComparePanel } from "./ComparePanel.js";
import { compareRuns, comparedValues, forkName, ORIGINAL_NAME, rowNames, type RunComparison } from "./run-compare.js";
import { graphFor, stepName } from "./step-names.js";

type CompareState = { readonly kind: "loading" | "gone" | "error" } | { readonly kind: "ready"; readonly view: StudioRunView };
/** `parentNumber`: the branch of the turn it came from, named as the turn's switcher names it ("Branch 2"); "Original" when absent. */
export function RunCompare({ child, parent, parentNumber }: { readonly child: StudioRunView; readonly parent: ParentRun; readonly parentNumber?: number | undefined }): ReactElement {
  const { connection, epoch, gate } = useConnection();
  const { removedRuns } = useProject();
  const gone = removedRuns.has(parent.runId) || (parent.kind === "gone" && child.lineage?.relation !== "copy");
  const ready = gate.kind === "ready";
  const [state, setState] = useState<CompareState>({ kind: "loading" });
  useEffect(() => {
    let active = true;
    setState({ kind: "loading" });
    if (!gone && ready) void connection.call((api) => api.getRun(parent.runId)).then(
      (view) => { if (active) setState({ kind: "ready", view }); },
      (error: unknown) => { if (active) setState({ kind: error instanceof StudioClientError && (Object.hasOwn(error, "status") ? error.status : undefined) === 404 ? "gone" : "error" }); }
    );
    return () => { active = false; };
  }, [connection, epoch, parent.runId, gone, ready]);
  return <RunCompareView child={child} state={gone ? { kind: "gone" } : state} parentNumber={parentNumber} graph={graphFor(connection, epoch, child.entryId)} />;
}
const outcome: Readonly<Record<RunComparison["kind"], string>> = {
  unchanged: "Same in both", changed: "Changed", "only-child": "New in this run", "only-parent": "Not in this run"
};
/** Each step is named as the map names it (`graph`, the entry's as the page read it), its node id while none is known. */
export function RunCompareView({ child, state, rawOpen = false, parentNumber, graph }: {
  readonly child: StudioRunView; readonly state: CompareState; readonly rawOpen?: boolean; readonly parentNumber?: number | undefined;
  readonly graph?: StudioGraphDocument | undefined;
}): ReactElement {
  if (state.kind !== "ready") return <p className="quiet" role="status">{state.kind === "loading" ? "Reading the run it came from…"
    : state.kind === "gone" ? "The run it came from is gone." : "The run it came from could not be read."}</p>;
  const rows = compareRuns(state.view, child);
  if (rows.length === 0) return <p>Neither run has recorded steps.</p>;
  const name = graph === undefined ? undefined : (nodeId: string) => stepName(graph, nodeId);
  const { before, after } = comparedValues(rows, name);
  // One line per step, by the name the changes below use for it, so each step of either run is said once.
  const names = rowNames(rows, name);
  const steps = <ol className="change-words-list run-compare-steps" aria-label="Steps">{rows.map((row, index) =>
    <li key={JSON.stringify([row.nodeId, row.occurrence])} data-testid="run-compare-step" data-node-id={row.nodeId} data-kind={row.kind}>{names[index]} · {outcome[row.kind]}</li>)}</ol>;
  return <ComparePanel className="run-compare" label="Comparison with the run it came from" testPrefix="run-compare" from={{ label: parentNumber === undefined ? ORIGINAL_NAME : `Branch ${parentNumber}` }}
    to={{ label: forkName(child.lineage, forkEdits(child, state.view), forkUnchanged(child, state.view), parentNumber, graph === undefined ? undefined : (id) => mapStepName(graph, id)) }} before={before} after={after} words="runs" rawOpen={rawOpen} steps={steps}
    changedSteps={rows.filter((row) => row.kind !== "unchanged").length} />;
}
