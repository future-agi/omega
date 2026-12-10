import type { AgentWorkflowCheckpoint } from "@omega/core/workflow";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, type JsonObject } from "./json.js";

export interface StudioCheckpoint {
  readonly id: string;
  readonly phase: AgentWorkflowCheckpoint["phase"];
  /** -1 only for the initial after_superstep boundary: no work recorded, nonempty entry frontier. */
  readonly superstep: number;
  readonly createdAt: string;
  readonly completedNodeIds: readonly string[];
  readonly scheduledNodeIds: readonly string[];
  readonly matchedEdgeIds: readonly string[];
  readonly nextNodeIds: readonly string[];
  readonly state: JsonObject;
  /** The core checkpoint's graph fingerprint (64 lowercase hex characters), kept so a resume can check it. Absent on older checkpoints. */
  readonly graphFingerprint?: string;
}

export function checkpointFromCore(checkpoint: AgentWorkflowCheckpoint): StudioCheckpoint {
  return { ...checkpoint };
}

export function parseStudioCheckpoint(value: unknown): StudioCheckpoint {
  if (!isJsonObject(value)) {
    throw new StudioProtocolError("invalid_run", "checkpoint must be a JSON object");
  }
  assertKeys(value, [
    "id", "phase", "superstep", "createdAt", "completedNodeIds", "scheduledNodeIds",
    "matchedEdgeIds", "nextNodeIds", "state", "graphFingerprint"
  ], "checkpoint");
  if (!nonEmptyString(value.id)) {
    throw new StudioProtocolError("invalid_run", "checkpoint id must be a non-empty string");
  }
  if (value.phase !== "after_superstep" && value.phase !== "waiting" && value.phase !== "failed" && value.phase !== "finished") {
    throw new StudioProtocolError("invalid_run", "checkpoint phase is invalid");
  }
  if (typeof value.superstep !== "number" || !Number.isInteger(value.superstep) || value.superstep < -1) {
    throw new StudioProtocolError("invalid_run", "checkpoint superstep must be a non-negative integer or the initial sentinel -1");
  }
  if (!validTimestamp(value.createdAt)) {
    throw new StudioProtocolError("invalid_run", "checkpoint createdAt must be a valid ISO timestamp");
  }
  for (const key of ["completedNodeIds", "scheduledNodeIds", "matchedEdgeIds", "nextNodeIds"] as const) {
    if (!Array.isArray(value[key]) || !value[key].every(nonEmptyString)) {
      throw new StudioProtocolError("invalid_run", `checkpoint ${key} must be an array of non-empty strings`);
    }
  }
  if (value.superstep === -1 && (value.phase !== "after_superstep" ||
    (value.completedNodeIds as unknown[]).length !== 0 || (value.scheduledNodeIds as unknown[]).length !== 0 ||
    (value.matchedEdgeIds as unknown[]).length !== 0 || (value.nextNodeIds as unknown[]).length === 0)) {
    throw new StudioProtocolError("invalid_run", "checkpoint superstep -1 requires an initial after_superstep boundary with no recorded work and a nonempty entry frontier");
  }
  if (!isJsonObject(value.state)) {
    throw new StudioProtocolError("invalid_run", "checkpoint state must be a JSON object");
  }
  if (Object.hasOwn(value, "graphFingerprint") && !graphFingerprint(value.graphFingerprint)) {
    throw new StudioProtocolError("invalid_run", "checkpoint graphFingerprint must be 64 lowercase hex characters");
  }
  return value as unknown as StudioCheckpoint;
}

function assertKeys(value: JsonObject, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown !== undefined) throw new StudioProtocolError("invalid_run", `${label} contains unknown field ${unknown}`);
}

// Tested only on a string already known to be 64 characters long.
const HEX_64 = /^[0-9a-f]{64}$/;

function graphFingerprint(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && HEX_64.test(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}
