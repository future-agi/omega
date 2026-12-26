import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { AgentWorkflowCheckpoint } from "./workflow.js";

/** Marker key inside `checkpoint.state` when stored as an incremental delta from the preceding checkpoint. */
export const WORKFLOW_CHECKPOINT_DELTA_KEY = "__omegaCheckpointDelta" as const;

interface CheckpointDeltaPayload {
  readonly v: 1;
  readonly baseId?: string;
  readonly nodesDelta: JsonObject;
  readonly removedNodes?: string[];
  readonly stepsBaseCount: number;
  readonly stepsDelta: JsonValue[];
}

function isJsonObj(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Encodes `current` as an incremental delta relative to `previous` (storing only changed `nodes` entries
 * and newly appended `steps` entries). When `previous` is undefined, returns `current` unchanged as a base checkpoint.
 */
export function encodeWorkflowCheckpointDelta(
  previous: AgentWorkflowCheckpoint | undefined,
  current: AgentWorkflowCheckpoint
): AgentWorkflowCheckpoint {
  if (previous === undefined) return current;
  const prevState = previous.state;
  const currState = current.state;
  // A missing input in a v1 delta means "inherit". Start a new base when input is removed.
  if (Object.hasOwn(prevState, "input") && !Object.hasOwn(currState, "input")) return current;
  const prevNodesRaw = ownField(prevState, "nodes");
  const currNodesRaw = ownField(currState, "nodes");
  const prevStepsRaw = ownField(prevState, "steps");
  const currStepsRaw = ownField(currState, "steps");
  if (!isJsonObj(prevNodesRaw) || !isJsonObj(currNodesRaw) || !Array.isArray(prevStepsRaw) || !Array.isArray(currStepsRaw)) {
    return current;
  }

  const nodesDelta: Record<string, JsonValue> = {};
  for (const key of Object.keys(currNodesRaw)) {
    const currVal = ownField(currNodesRaw, key);
    const prevVal = ownField(prevNodesRaw, key);
    if (currVal !== undefined && !jsonEqual(prevVal, currVal)) {
      nodesDelta[key] = currVal;
    }
  }
  const removedNodes: string[] = [];
  for (const key of Object.keys(prevNodesRaw)) {
    if (!Object.hasOwn(currNodesRaw, key)) {
      removedNodes.push(key);
    }
  }

  // Compute common prefix length of steps so we only store newly added or modified tail steps.
  let prefixLen = 0;
  const maxPrefix = Math.min(prevStepsRaw.length, currStepsRaw.length);
  while (prefixLen < maxPrefix && jsonEqual(prevStepsRaw[prefixLen], currStepsRaw[prefixLen])) {
    prefixLen += 1;
  }
  const stepsDelta = currStepsRaw.slice(prefixLen);

  const delta: CheckpointDeltaPayload = {
    v: 1,
    baseId: previous.id,
    nodesDelta,
    ...(removedNodes.length > 0 ? { removedNodes } : {}),
    stepsBaseCount: prefixLen,
    stepsDelta
  };

  const nextState: Record<string, JsonValue> = {};
  for (const key of Object.keys(currState)) {
    if (key === "nodes" || key === "steps") continue;
    if (key === "input" && jsonEqual(ownField(prevState, "input"), ownField(currState, "input"))) continue;
    const val = ownField(currState, key);
    if (val !== undefined) nextState[key] = val;
  }
  nextState[WORKFLOW_CHECKPOINT_DELTA_KEY] = delta as unknown as JsonObject;

  return {
    ...current,
    state: nextState
  };
}

/**
 * Compresses a sequence of checkpoints: index 0 is kept as a full base checkpoint, and each
 * subsequent checkpoint is stored as a delta from its predecessor.
 */
export function compressWorkflowCheckpoints(
  checkpoints: readonly AgentWorkflowCheckpoint[]
): AgentWorkflowCheckpoint[] {
  if (checkpoints.length <= 1) return [...checkpoints];
  // Ensure we decode first if already partially compressed so deltas are always clean.
  const decoded = decodeWorkflowCheckpoints(checkpoints);
  const out: AgentWorkflowCheckpoint[] = [decoded[0]!];
  for (let i = 1; i < decoded.length; i += 1) {
    out.push(encodeWorkflowCheckpointDelta(decoded[i - 1], decoded[i]!));
  }
  return out;
}

/**
 * Expands any delta-encoded checkpoints back into full standard `AgentWorkflowCheckpoint` objects.
 * Legacy pre-upgrade checkpoints (which have no delta marker) pass through untouched.
 */
export function decodeWorkflowCheckpoints(
  checkpoints: readonly AgentWorkflowCheckpoint[]
): AgentWorkflowCheckpoint[] {
  let hasDelta = false;
  for (const cp of checkpoints) {
    if (isJsonObj(cp.state) && Object.hasOwn(cp.state, WORKFLOW_CHECKPOINT_DELTA_KEY)) {
      hasDelta = true;
      break;
    }
  }
  if (!hasDelta) return checkpoints as AgentWorkflowCheckpoint[];

  let accInput: JsonValue | undefined;
  let accNodes: Record<string, JsonValue> = {};
  let accSteps: JsonValue[] = [];
  const out: AgentWorkflowCheckpoint[] = [];

  for (const cp of checkpoints) {
    const state = cp.state;
    const rawDelta = isJsonObj(state) ? ownField(state, WORKFLOW_CHECKPOINT_DELTA_KEY) : undefined;
    if (!isJsonObj(rawDelta) || ownField(rawDelta, "v") !== 1) {
      if (isJsonObj(state)) {
        accInput = Object.hasOwn(state, "input") ? ownField(state, "input") : undefined;
        const nodes = ownField(state, "nodes");
        accNodes = isJsonObj(nodes) ? { ...nodes } : {};
        const steps = ownField(state, "steps");
        accSteps = Array.isArray(steps) ? [...steps] : [];
      }
      out.push(cp);
      continue;
    }

    const nodesDelta = ownField(rawDelta, "nodesDelta");
    const removedNodes = ownField(rawDelta, "removedNodes");
    const stepsBaseCount = ownField(rawDelta, "stepsBaseCount");
    const stepsDelta = ownField(rawDelta, "stepsDelta");

    const nextNodes: Record<string, JsonValue> = { ...accNodes };
    if (Array.isArray(removedNodes)) {
      for (const k of removedNodes) {
        if (typeof k === "string") delete nextNodes[k];
      }
    }
    if (isJsonObj(nodesDelta)) {
      for (const k of Object.keys(nodesDelta)) {
        const val = ownField(nodesDelta, k);
        if (val !== undefined) nextNodes[k] = val;
      }
    }

    const baseLen = typeof stepsBaseCount === "number" && Number.isFinite(stepsBaseCount) && stepsBaseCount >= 0
      ? Math.min(accSteps.length, Math.floor(stepsBaseCount))
      : accSteps.length;
    const nextSteps: JsonValue[] = [
      ...accSteps.slice(0, baseLen),
      ...(Array.isArray(stepsDelta) ? stepsDelta : [])
    ];

    const restoredState: Record<string, JsonValue> = {};
    if (Object.hasOwn(state, "input")) {
      const inp = ownField(state, "input");
      if (inp !== undefined) {
        restoredState.input = inp;
        accInput = inp;
      }
    } else if (accInput !== undefined) {
      restoredState.input = accInput;
    }
    restoredState.nodes = nextNodes;
    restoredState.steps = nextSteps;
    for (const k of Object.keys(state)) {
      if (k === WORKFLOW_CHECKPOINT_DELTA_KEY || k === "input" || k === "nodes" || k === "steps") continue;
      const val = ownField(state, k);
      if (val !== undefined) restoredState[k] = val;
    }

    accNodes = nextNodes;
    accSteps = nextSteps;
    out.push({
      ...cp,
      state: restoredState
    });
  }

  return out;
}

/**
 * Retains at most `maxCheckpoints` newest checkpoints (always keeping any resumable waiting checkpoint).
 * Returns decoded checkpoints so the oldest retained checkpoint is guaranteed to be a full base checkpoint.
 */
export function retainWorkflowCheckpoints(
  checkpoints: readonly AgentWorkflowCheckpoint[],
  maxCheckpoints: number | undefined
): AgentWorkflowCheckpoint[] {
  if (maxCheckpoints === undefined || !Number.isFinite(maxCheckpoints) || maxCheckpoints <= 0) {
    return checkpoints as AgentWorkflowCheckpoint[];
  }
  const keep = Math.max(1, Math.floor(maxCheckpoints));
  if (checkpoints.length <= keep) return checkpoints as AgentWorkflowCheckpoint[];
  const decoded = decodeWorkflowCheckpoints(checkpoints);
  const start = decoded.length - keep;
  return decoded.slice(start);
}
