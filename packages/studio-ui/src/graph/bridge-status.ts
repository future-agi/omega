// A bridged framework's subgraph (a LangGraph node that wraps a compiled graph, drawn with kind "node" and a subgraph)
// and the statuses the bridge saves for it: the run's final checkpoint carries `state.bridge.subgraphStatus`
// ("langgraph-subgraph-status/1"), the newest child run per namespace with its steps. Read with own-field reads and a
// strict guard: an unknown schema or a malformed row is ignored, never thrown.
import type { StudioCheckpoint, StudioGraphNode } from "@omega/studio-protocol/client";

export const BRIDGE_STATUS_SCHEMA = "langgraph-subgraph-status/1";
/** What an opened bridge subgraph says when the bridge kept only part of the run's child statuses. */
export const BRIDGE_TRUNCATED_NOTE = "Some subgraph steps were not saved: the run had more than Studio keeps";

export type BridgeSavedStatus = "succeeded" | "failed" | "waiting" | "cancelled";
export interface BridgeSavedStep { readonly nodeId: string; readonly status: BridgeSavedStatus; readonly superstep: number }
export interface BridgeSavedRun {
  /** Segments `name[k]`; k is LangGraph's task path index, never arrival order. */
  readonly ns: readonly string[];
  readonly status: BridgeSavedStatus;
  readonly steps: readonly BridgeSavedStep[];
  readonly pauseCheckpointId?: string;
}
export interface BridgeSaved { readonly truncated: boolean; readonly runs: readonly BridgeSavedRun[] }

/** A bridged framework's subgraph: a plain node that has a nested graph. */
export function isBridgeGroup(node: StudioGraphNode): boolean {
  return node.kind === "node" && Object.hasOwn(node, "subgraph") && node.subgraph !== null;
}

const STATUSES: readonly string[] = ["succeeded", "failed", "waiting", "cancelled"];
const own = (value: unknown, key: string): unknown => typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
  ? (value as Record<string, unknown>)[key] : undefined;
const status = (value: unknown): value is BridgeSavedStatus => typeof value === "string" && STATUSES.includes(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string";

function savedStep(value: unknown): BridgeSavedStep | undefined {
  const nodeId = own(value, "nodeId"), state = own(value, "status"), superstep = own(value, "superstep");
  return text(nodeId) && status(state) && count(superstep) ? { nodeId, status: state, superstep } : undefined;
}

function savedRun(value: unknown, shownRunId: string): BridgeSavedRun | undefined {
  const ns = own(value, "ns"), state = own(value, "status"), steps = own(value, "steps"), runId = own(value, "runId");
  if (!Array.isArray(ns) || ns.length === 0 || !ns.every(text) || !status(state) || !Array.isArray(steps)) return undefined;
  if (!text(own(value, "group")) || !text(own(value, "checkpointNs")) || !text(runId) || !text(own(value, "parentNodeId")) || !count(own(value, "index"))) return undefined;
  // A row is a child of the shown run: its id is that run's id, ":lg:", then the adapter's hash of the namespace.
  if (!runId.startsWith(`${shownRunId}:lg:`)) return undefined;
  const read: BridgeSavedStep[] = [];
  for (let index = 0; index < steps.length; index++) {
    const step = Object.hasOwn(steps, index) ? savedStep(steps[index]) : undefined;
    if (step === undefined) return undefined;
    read.push(step);
  }
  const pause = typeof value === "object" && value !== null && Object.hasOwn(value, "pauseCheckpointId") ? own(value, "pauseCheckpointId") : undefined;
  if (pause !== undefined && !text(pause)) return undefined;
  return { ns: [...ns], status: state, steps: read, ...(pause === undefined ? {} : { pauseCheckpointId: pause }) };
}

/**
 * The bridge's saved child statuses of the shown run in one checkpoint (the one the view is at), or undefined when there
 * are none it can read. Rows of another run are left out.
 */
export function savedBridgeStatus(checkpoint: StudioCheckpoint | undefined, shownRunId: string): BridgeSaved | undefined {
  try {
    const saved = own(own(own(checkpoint, "state"), "bridge"), "subgraphStatus");
    const truncated = own(saved, "truncated"), runs = own(saved, "runs");
    if (own(saved, "schema") !== BRIDGE_STATUS_SCHEMA || typeof truncated !== "boolean" || !Array.isArray(runs)) return undefined;
    const read: BridgeSavedRun[] = [];
    for (let index = 0; index < runs.length; index++) {
      const row = Object.hasOwn(runs, index) ? savedRun(runs[index], shownRunId) : undefined;
      if (row !== undefined) read.push(row);
    }
    return { truncated, runs: read };
  } catch {
    // A getter that throws is a malformed value: no saved statuses.
    return undefined;
  }
}
