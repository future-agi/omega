import { types } from "node:util";
import { WORKFLOW_STATE_UPDATE_METADATA_KEY } from "./workflow-state-update.js";
import { planWorkflowFork, WorkflowForkError, type WorkflowForkPlan } from "./workflow-fork.js"; import { readGraphChangeSwitch } from "./workflow-fork-graph-guard.js";
import type { WorkflowRunRecord, WorkflowRunStore } from "./workflow-runs.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunStatus } from "./workflow.js";
import type { JsonObject, JsonValue } from "./types.js";

/** A copied checkpoint view; status describes its phase, not the stored run's eventual outcome. */
export interface WorkflowStateSnapshot {
  /** Checkpoint identifier, usable as `checkpointId` or `before`. */
  readonly checkpointId: string;
  /** Superstep index at which the checkpoint was recorded. */
  readonly superstep: number;
  /** `after_superstep` is `running` (even at a breakpoint), `finished` is `succeeded`; other phases retain their names. */
  readonly status: AgentWorkflowRunStatus | "running";
  /** Nodes scheduled to run next from this checkpoint. */
  readonly nextNodeIds: readonly string[];
  /** Checkpoint creation time, when recorded. */
  readonly createdAt?: string;
  /** Copy of the checkpointed workflow state. */
  readonly state: JsonObject;
  /** `update` on the checkpoint a `commitWorkflowStateUpdate` saved; absent on every other snapshot. */
  readonly source?: "update";
  /** For a snapshot with `source: "update"`, the checkpoint it was applied to; it resolves in the run named by the record's `fromRunId`. */
  readonly parentCheckpointId?: string;
}

/** Pagination over a run's stored checkpoint sequence, newest first; inherited options are ignored. */
export interface WorkflowStateHistoryOptions {
  /** Positive safe integer; omitted means all matching checkpoints. Invalid values throw `RangeError`. */
  readonly limit?: number;
  /** Exclusive checkpoint ID cursor: return only checkpoints recorded before this checkpoint. */
  readonly before?: string;
}

/** Replace one node's entire JSON output at a checkpoint; required fields must be own properties. */
export interface WorkflowStateUpdateOptions {
  /** Exact checkpoint ID; omitted means the last stored checkpoint, not the last editable checkpoint. */
  readonly checkpointId?: string;
  /** Node whose recorded output is replaced. */
  readonly nodeId: string;
  /** Replacement JSON output; non-JSON values throw `TypeError`. */
  readonly output: JsonValue;
}

/** An unpersisted fork ready for the existing resume API; `checkpoint` is exactly `plan.checkpoint`. */
export interface WorkflowStateUpdateResult {
  /** Forked checkpoint to pass to resume. */
  readonly checkpoint: AgentWorkflowCheckpoint;
  /** Fork plan, including the downstream frontier. */
  readonly plan: WorkflowForkPlan;
}

/**
 * Read deep-copied checkpoint snapshots in reverse stored order (not timestamp order).
 * A known run without checkpoints returns `[]`; an unknown run throws `Error`, and an
 * unknown `before` cursor throws `WorkflowForkError` with code `checkpoint_not_found`.
 * Only own option properties are read. No records are written or workflows executed.
 */
export async function workflowStateHistory(
  store: Pick<WorkflowRunStore, "get">,
  runId: string,
  options: WorkflowStateHistoryOptions = {}
): Promise<WorkflowStateSnapshot[]> {
  const limit = Object.hasOwn(options, "limit") ? options.limit : undefined;
  const before = Object.hasOwn(options, "before") ? options.before : undefined;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError("Workflow state history limit must be a positive safe integer.");
  }
  const record = await requireRun(store, runId);
  const checkpoints = record.run.checkpoints;
  const end = before === undefined ? checkpoints.length : checkpoints.findIndex((checkpoint) => checkpoint.id === before);
  if (end < 0) {
    throw new WorkflowForkError("checkpoint_not_found", `The run has no checkpoint ${before}.`, { checkpointId: before! });
  }
  const marker = ownUpdateMarker(record);
  return checkpoints.slice(limit === undefined ? 0 : Math.max(0, end - limit), end).reverse().map((checkpoint) => ({
    checkpointId: checkpoint.id,
    superstep: checkpoint.superstep,
    status: checkpoint.phase === "finished" ? "succeeded" : checkpoint.phase === "after_superstep" ? "running" : checkpoint.phase,
    nextNodeIds: [...checkpoint.nextNodeIds],
    ...(checkpoint.createdAt === undefined ? {} : { createdAt: checkpoint.createdAt }),
    state: structuredClone(checkpoint.state),
    ...(marker?.checkpointId === checkpoint.id ? { source: "update" as const, parentCheckpointId: marker.parentCheckpointId } : {})
  }));
}

/**
 * Plan a whole-output replacement using `planWorkflowFork`; never mutate or save the parent run.
 * Resume with the returned checkpoint plus `plan.input`, `plan.previousSteps` and
 * `plan.previousCheckpoints`. No workflow is executed by this helper.
 *
 * Omitted checkpoint IDs select the last stored checkpoint, even if its phase cannot be
 * edited; planner refusals propagate unchanged, including child-level and decision-node
 * refusals. An unknown run throws `Error`; no checkpoints throws `WorkflowForkError`
 * (`checkpoint_not_found`). Missing own `nodeId`/`output` fields or non-JSON output data
 * throw `TypeError`. Output copies only own enumerable fields (own indices for arrays),
 * without invoking inherited serializers; sparse arrays and cycles are refused.
 */
export async function updateWorkflowState(
  store: Pick<WorkflowRunStore, "get">,
  workflow: AgentWorkflow,
  runId: string,
  options: WorkflowStateUpdateOptions
): Promise<WorkflowStateUpdateResult> {
  const checkpointId = Object.hasOwn(options, "checkpointId") ? options.checkpointId : undefined;
  const nodeId = Object.hasOwn(options, "nodeId") ? options.nodeId : undefined;
  const output = Object.hasOwn(options, "output") ? options.output : undefined;
  const allowGraphChange = readGraphChangeSwitch(options, "updateWorkflowState");
  if (typeof nodeId !== "string" || output === undefined) {
    throw new TypeError("Workflow state updates require own nodeId and output properties.");
  }
  const record = await requireRun(store, runId);
  const selected = checkpointId ?? record.run.checkpoints.at(-1)?.id;
  if (selected === undefined) {
    throw new WorkflowForkError("checkpoint_not_found", `Workflow run has no checkpoints: ${runId}`, { runId });
  }
  const plan = planWorkflowFork({
    source: { workflow: record.workflow, input: record.input, steps: record.run.steps, checkpoints: record.run.checkpoints },
    workflow,
    checkpointId: selected,
    patch: [{ nodeId, op: "replace", path: "", value: copyOwnJson(output) }],
    ...(allowGraphChange ? { allowGraphChange: true } : {})
  });
  return { checkpoint: plan.checkpoint, plan };
}

// Null prototypes keep the planner's JSON cloning from finding inherited toJSON,
// and make an own __proto__ key ordinary data. Repeated references are not cycles.
function copyOwnJson(value: unknown, ancestors = new Set<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || value === null || ancestors.has(value)) {
    throw new TypeError("Workflow state output must contain only finite, acyclic JSON data.");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const copy: JsonValue[] = [];
      Object.setPrototypeOf(copy, null);
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new TypeError("Workflow state output arrays must have own values at every index.");
        copy[index] = copyOwnJson(value[index], ancestors);
      }
      return copy;
    }
    // Check brands across realms without reading inherited constructors, tags or serializers.
    if (types.isDate(value) || types.isMap(value) || types.isSet(value) || types.isRegExp(value)
      || types.isAnyArrayBuffer(value) || types.isArrayBufferView(value) || types.isPromise(value)
      || types.isMapIterator(value) || types.isSetIterator(value) || types.isGeneratorObject(value)
      || types.isWeakMap(value) || types.isWeakSet(value) || types.isBoxedPrimitive(value) || types.isNativeError(value)) {
      throw new TypeError("Workflow state output must contain only finite, acyclic JSON data.");
    }
    const copy = Object.create(null) as JsonObject;
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(value, key)) copy[key] = copyOwnJson((value as Record<string, unknown>)[key], ancestors);
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

// The marker `commitWorkflowStateUpdate` stores: only own string fields count.
function ownUpdateMarker(record: WorkflowRunRecord): { readonly checkpointId: string; readonly parentCheckpointId: string } | undefined {
  const metadata = record.metadata;
  if (metadata === undefined || !Object.hasOwn(metadata, WORKFLOW_STATE_UPDATE_METADATA_KEY)) return undefined;
  const entry = metadata[WORKFLOW_STATE_UPDATE_METADATA_KEY];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const checkpointId = Object.hasOwn(entry, "checkpointId") ? entry.checkpointId : undefined;
  const parentCheckpointId = Object.hasOwn(entry, "parentCheckpointId") ? entry.parentCheckpointId : undefined;
  return typeof checkpointId === "string" && typeof parentCheckpointId === "string" ? { checkpointId, parentCheckpointId } : undefined;
}

async function requireRun(store: Pick<WorkflowRunStore, "get">, runId: string): Promise<WorkflowRunRecord> {
  const record = await store.get(runId);
  if (record === undefined) throw new Error(`Workflow run not found: ${runId}`);
  return record;
}

/** The switch that lets a state update run under a changed graph. */
export interface WorkflowStateUpdateOptions {
  /**
   * Plan the update under a graph that differs from the one the checkpoint was written under. Without it a changed
   * graph throws `WorkflowGraphChangedError`. `true` logs one warning and gives the plan the new graph's fingerprint.
   * Omitted or `false` is off; any other value throws `TypeError`.
   */
  readonly allowGraphChange?: boolean;
}
