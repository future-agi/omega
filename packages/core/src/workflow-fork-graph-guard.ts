/**
 * The graph check shared by every fork plan, `updateWorkflowState` and `commitWorkflowStateUpdate`. It is internal: a
 * plan under a graph that differs from the checkpoint's own fingerprint refuses unless the caller passes
 * `allowGraphChange: true`. A patch edits state; it is not consent to a new graph. The logic lives here, not in
 * workflow-fork.ts, which the docs cite by line number.
 */
import { ownField } from "./own-fields.js";
import { restampGraphFingerprint, workflowGraphFingerprint, WorkflowGraphChangedError } from "./workflow-graph-fingerprint.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "./workflow.js";

/** Logged once per call that runs a checkpoint under a changed graph; fixed text, no ids or values. */
export const GRAPH_CHANGE_WARNING = "A workflow checkpoint was used under a changed graph because allowGraphChange is true; finished steps keep the outputs of the graph they ran under.";

const checked = new WeakSet<object>();

/** The caller's own `allowGraphChange`: off unless `true`. Anything else but `undefined` or `false` is a `TypeError` naming `caller`. */
export function readGraphChangeSwitch(options: object, caller: string): boolean {
  const value: unknown = ownField(options, "allowGraphChange");
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  throw new TypeError(`${caller}: allowGraphChange must be true or false.`);
}

/** Marks a request the planner built itself, whose graph was already checked one level up. */
export function markForkGraphChecked(request: object): void {
  checked.add(request);
}

/**
 * Refuses a plan of `checkpoint` under `workflow` when the checkpoint's own fingerprint differs from the graph's. A
 * checkpoint without a fingerprint, a graph that cannot be fingerprinted and a marked request pass: the resume rules
 * decide the first two. With `allowGraphChange` the plan goes ahead and logs one warning.
 */
export function assertForkGraph(request: object, checkpoint: AgentWorkflowCheckpoint, workflow: AgentWorkflow, allowGraphChange: boolean): void {
  if (checked.has(request)) return;
  const stored: unknown = ownField(checkpoint, "graphFingerprint");
  if (typeof stored !== "string") return;
  const live = workflowGraphFingerprint(workflow);
  if (live === undefined || live === stored) return;
  if (!allowGraphChange) throw new WorkflowGraphChangedError("workflow_graph_changed", checkpoint.id, stored, live);
  console.warn(GRAPH_CHANGE_WARNING);
}

/** `checkpoint` carrying `workflow`'s fingerprint when the caller allowed a graph change; otherwise it as it is. */
export function restampWhenAllowed(allow: boolean, checkpoint: AgentWorkflowCheckpoint, workflow: AgentWorkflow): AgentWorkflowCheckpoint {
  return allow ? restampGraphFingerprint(checkpoint, workflow) : checkpoint;
}
