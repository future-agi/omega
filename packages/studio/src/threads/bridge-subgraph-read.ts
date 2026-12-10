// Subgraph checkpoints of a LangGraph bridge thread, by namespace (`checkpointNs`). The entry is a real LangGraph graph
// with its own checkpointer, so the namespace's state and history are read from that graph through the bridge's history
// channel (the one a state edit uses to read the root head), not from the children a native workflow run records.
// The answers take the shapes of the native namespace reads (routes/state.ts, routes/history.ts).
import type { JsonObject } from "@omega/core";
import {
  StudioProtocolError, type StudioCheckpoint, type StudioCheckpointState, type StudioRunState
} from "@omega/studio-protocol";
import type { BridgeCheckpoint, BridgeThreadHistoryApp } from "@omega/studio-adapter-bridge";
import type { StudioServerState } from "../routes/route.js";
import { threadFromState } from "./run-start.js";
import { readRunView } from "./run-views.js";

/** The most checkpoints one namespace read asks the graph for (the bridge's own cap); older ones are out of reach. */
export const BRIDGE_NAMESPACE_READ_LIMIT = 100;

/** A bridge thread's namespace, read from its graph: the checkpoints newest first, and the run they are reported under. */
export interface BridgeNamespaceRead {
  readonly runId: string;
  readonly threadId: string;
  readonly checkpoints: readonly StudioCheckpoint[];
}

/** The entry's app when it is a LangGraph bridge entry that can read native history; else undefined. */
function historyApp(state: StudioServerState, entryId: string | null): BridgeThreadHistoryApp | undefined {
  if (entryId === null || state.entries.get(entryId)?.kind !== "bridge") return undefined;
  return state.executions.get(entryId)?.fixture.app as BridgeThreadHistoryApp | undefined;
}

/**
 * Reads `namespace` of a bridge thread from its LangGraph graph. Undefined when this thread is not served by a bridge
 * entry that reads native history (the caller keeps its own answer for it). Refusals: a thread with no run (404, it
 * holds no subgraph state), a busy thread (409), a namespace the graph rejects (400), and a graph that cannot answer
 * (502: an unknown namespace and a failed read are the same answer from the graph's process).
 */
export async function readBridgeNamespace(state: StudioServerState, threadId: string, namespace: string): Promise<BridgeNamespaceRead | undefined> {
  const thread = threadFromState(state, threadId);
  const app = historyApp(state, thread.entryId);
  if (app?.readBridgeHistory === undefined) return undefined;
  const newest = state.devStore.threads.runsOf(threadId).at(-1);
  if (newest === undefined) {
    throw new StudioProtocolError("checkpoint_not_found", `Thread ${threadId} has no checkpoint in namespace ${namespace}`, 404, { checkpointNs: namespace });
  }
  const result = await app.readBridgeHistory(threadId, BRIDGE_NAMESPACE_READ_LIMIT, namespace);
  if (result.status === "unsupported") return undefined;
  if (result.status === "busy") throw new StudioProtocolError("thread_busy", `Thread ${threadId} has a run executing or waiting to start`, 409, { threadId });
  if (result.status === "invalid") {
    throw new StudioProtocolError("invalid_request", "checkpointNs is not a valid LangGraph checkpoint namespace", 400, { field: "checkpointNs" });
  }
  if (result.status !== "ok") {
    throw new StudioProtocolError("run_failed", `The graph could not read namespace ${namespace}: it may not exist on this thread`, 502, { threadId, checkpointNs: namespace });
  }
  // The graph does not report checkpoint times, so each checkpoint carries the newest run's last update.
  const at = (await readRunView(state, newest)).updatedAt;
  return { runId: newest, threadId, checkpoints: checkpointsOf(result.checkpoints, at) };
}

/**
 * LangGraph snapshots as Studio checkpoints, newest first. `superstep` counts from the oldest checkpoint the graph
 * returned (its parent chain), so it is the position in the namespace's history, not LangGraph's own step number.
 */
function checkpointsOf(rows: readonly BridgeCheckpoint[], createdAt: string): StudioCheckpoint[] {
  const depth = new Map<string, number>();
  for (const row of [...rows].reverse()) {
    depth.set(row.checkpoint_id, row.parent_checkpoint_id !== null && depth.has(row.parent_checkpoint_id) ? depth.get(row.parent_checkpoint_id)! + 1 : 0);
  }
  return rows.map((row) => ({
    id: row.checkpoint_id, phase: row.next.length > 0 ? "after_superstep" as const : "finished" as const, superstep: depth.get(row.checkpoint_id)!, createdAt,
    completedNodeIds: [], scheduledNodeIds: row.next, matchedEdgeIds: [], nextNodeIds: row.next, state: values(row.values)
  }));
}

function values(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : { value: value as JsonObject[string] };
}

/** A namespace checkpoint's state: waiting while the graph has a next step, succeeded when it has none. */
export function bridgeNamespaceState(read: BridgeNamespaceRead, checkpoint: StudioCheckpoint): StudioRunState {
  return {
    runId: read.runId, threadId: read.threadId, status: checkpoint.nextNodeIds.length > 0 ? "waiting" : "succeeded", checkpointId: checkpoint.id,
    phase: checkpoint.phase, superstep: checkpoint.superstep, values: checkpoint.state, next: checkpoint.nextNodeIds, completed: [], output: null
  };
}

/** A namespace checkpoint as a thread history item (the caller adds the metadata). */
export function bridgeNamespaceItem(read: BridgeNamespaceRead, checkpoint: StudioCheckpoint, namespace: string): StudioCheckpointState {
  return { runId: read.runId, threadId: read.threadId, checkpoint, checkpointNs: namespace };
}
