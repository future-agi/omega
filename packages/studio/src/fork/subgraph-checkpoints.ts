// A root checkpoint's declared-subgraph checkpoints (Python LangGraph bridge entries describing `subgraphReplay`):
// the capability gate, the read through the worker seam, and the public list. `GET .../checkpoints/{id}/subgraphs`
// and the fork planner (a fork naming `checkpointNs`) both use it. A read: it takes no thread admission, so it never
// waits for or blocks a run; the bridge answers `busy` only while a write holds its thread.

import { BRIDGE_ENTRY_KIND, bridgeReplayCheckpointId, type BridgeThreadHistoryApp } from "@omega/studio-adapter-bridge";
import {
  StudioProtocolError, STUDIO_GRAPH_NAMESPACE_SEPARATOR, STUDIO_SUBGRAPH_CHECKPOINTS_LIMIT,
  type StudioCheckpoint, type StudioSubgraphCheckpoint, type StudioSubgraphCheckpoints
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import type { StudioRunView } from "@omega/studio-protocol";
import { readRunView } from "../threads/run-views.js";

/** LangGraph's `name:task` namespace as the bridge replays it: the bare declared subgraph names (the task id is not stable). */
function replayNamespace(checkpointNs: string): string {
  return checkpointNs.split("|").map((part) => part.split(":")[0]!).join("|");
}

/** The entry's execution when it replays declared subgraph checkpoints; otherwise 409 subgraph_replay_unsupported. */
export function subgraphReplayExecution(state: StudioServerState, entryId: string | null) {
  const execution = entryId === null ? undefined : state.executions.get(entryId);
  const metadata = execution?.fixture.workflow.metadata;
  const app = execution?.fixture.app as (BridgeThreadHistoryApp | undefined);
  if (entryId === null || execution === undefined || state.entries.get(entryId)?.kind !== BRIDGE_ENTRY_KIND
      || metadata?.bridgeCheckpointReplay !== "idle-root-sdk-v1" || metadata.bridgeSubgraphReplay !== "declared-subgraph-v1"
      || app?.readBridgeSubgraphCheckpoints === undefined) {
    throw new StudioProtocolError("subgraph_replay_unsupported",
      "This bridge process is older and cannot replay subgraph checkpoints; upgrade the omega_bridge package", 409, { entryId });
  }
  return { execution, read: app.readBridgeSubgraphCheckpoints };
}

/** The Studio ROOT checkpoint with this id on the thread, newest run first, with its native id (undefined when it has none). */
export async function findRootCheckpoint(state: StudioServerState, threadId: string, entryId: string, checkpointId: string):
  Promise<{ checkpoint: StudioCheckpoint; nativeId: string | undefined } | undefined> {
  for (const runId of [...state.devStore.threads.runsOf(threadId)].reverse()) {
    const view = await readRunView(state, runId);
    const checkpoint = view.checkpoints.find((item) => item.id === checkpointId);
    if (checkpoint !== undefined) return { checkpoint, nativeId: bridgeReplayCheckpointId(checkpoint, entryId, threadId) };
  }
  return undefined;
}

/** The subgraph checkpoints of one native ROOT checkpoint, newest first, capped (the bridge's read, never values). */
export async function subgraphCheckpointsOf(state: StudioServerState, threadId: string, entryId: string, nativeRootId: string): Promise<StudioSubgraphCheckpoints> {
  const { read } = subgraphReplayExecution(state, entryId);
  const result = await read(threadId, nativeRootId);
  if (result.status === "busy") throw new StudioProtocolError("thread_busy", "A write holds the bridge thread; ask again in a moment", 409, { threadId });
  if (result.status === "unsupported") throw new StudioProtocolError("subgraph_replay_unsupported",
    "This bridge process is older and cannot replay subgraph checkpoints; upgrade the omega_bridge package", 409, { entryId });
  if (result.status !== "ok") throw new StudioProtocolError("run_failed", "The bridge could not read this checkpoint's subgraph checkpoints", 502, { threadId });
  const all: StudioSubgraphCheckpoint[] = result.items.map((item) => {
    const ns = replayNamespace(item.checkpoint_ns).split("|");
    return { checkpointId: item.checkpoint_id, checkpointNs: item.checkpoint_ns, ns, group: ns.join(STUDIO_GRAPH_NAMESPACE_SEPARATOR),
      nodeId: item.name, createdAt: item.created_at, next: [...item.next] };
  });
  return { items: all.slice(0, STUDIO_SUBGRAPH_CHECKPOINTS_LIMIT), truncated: all.length > STUDIO_SUBGRAPH_CHECKPOINTS_LIMIT };
}

/**
 * A fork's `checkpointId` + `checkpointNs` (a subgraph checkpoint's native id, from the list above) resolved to the ROOT
 * checkpoint of THIS run it belongs to: the newest mapped root checkpoint whose subgraph checkpoints include it. Unknown
 * ids and undeclared namespaces are 422 checkpoint_not_found; a thread the bridge holds for a write is 409 thread_busy.
 */
export async function resolveSubgraphFork(state: StudioServerState, parent: StudioRunView, entryId: string, bridge: boolean,
  checkpointId: string, checkpointNs: string): Promise<{ readonly rootCheckpointId: string; readonly fork: { readonly checkpointId: string; readonly checkpointNs: string } }> {
  const { read } = subgraphReplayExecution(state, bridge ? entryId : null);
  const threadId = parent.threadId;
  const missing = () => new StudioProtocolError("checkpoint_not_found", "The thread has no such subgraph checkpoint", 422, { checkpointId, checkpointNs });
  if (threadId === null) throw missing();
  for (const root of [...parent.checkpoints].reverse()) {
    const nativeId = bridgeReplayCheckpointId(root, entryId, threadId);
    if (nativeId === undefined) continue;
    const result = await read(threadId, nativeId);
    if (result.status === "busy") throw new StudioProtocolError("thread_busy", "A write holds the bridge thread; ask again in a moment", 409, { threadId });
    if (result.status !== "ok") throw new StudioProtocolError("run_failed", "The bridge could not read this run's subgraph checkpoints", 502, { threadId });
    if (result.items.some((item) => item.checkpoint_id === checkpointId && item.checkpoint_ns === checkpointNs)) {
      return { rootCheckpointId: root.id, fork: { checkpointId, checkpointNs: replayNamespace(checkpointNs) } };
    }
  }
  throw missing();
}
