// Past subgraph state of a Python LangGraph bridge run: `GET /studio/v1/threads/{threadId}/state?subgraphs=true` on a
// bridge entry asks the agent's own native checkpointer (get_state(subgraphs=True)) for the declared children of the
// SELECTED root checkpoint. Only a checkpoint mapped to a native root checkpoint can ask; anything else stays unavailable.

import type { AgentWorkflowCheckpoint } from "@omega/core";
import {
  bridgeReplayCheckpointId, type BridgeSubgraphState, type BridgeThreadSubgraphsApp
} from "@omega/studio-adapter-bridge";
import { StudioProtocolError, STUDIO_SUBGRAPH_STATE_DEPTH, type StudioCheckpoint, type StudioThreadSubgraphState } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";

function toStudio(child: BridgeSubgraphState, runId: string, threadId: string): StudioThreadSubgraphState {
  return {
    node: child.node,
    // The SDK checkpoint namespace: exactly what an update's `checkpointNs` takes.
    namespace: child.namespace,
    state: {
      runId, threadId, status: child.next.length > 0 ? "waiting" : "succeeded", checkpointId: child.checkpoint_id,
      phase: "after_superstep", superstep: null,
      values: child.values !== null && typeof child.values === "object" && !Array.isArray(child.values) ? child.values : {},
      next: child.next, completed: [], output: null
    },
    subgraphs: child.subgraphs.map((nested) => toStudio(nested, runId, threadId)), cut: child.cut
  };
}

/**
 * The native child states under the selected checkpoint, or undefined when this entry cannot read them (no native
 * replay, a checkpoint the agent's own history does not map, a graph created at run time) and the caller keeps
 * `subgraphsUnavailable`. A busy thread answers 409 like every other native read.
 */
export async function bridgeSubgraphStates(
  state: StudioServerState, entryId: string | null, threadId: string, runId: string, checkpoint: StudioCheckpoint | undefined,
  checkpoints: readonly StudioCheckpoint[] = []
): Promise<readonly StudioThreadSubgraphState[] | undefined> {
  const execution = entryId === null ? undefined : state.executions.get(entryId);
  if (entryId === null || checkpoint === undefined || execution === undefined
      || execution.fixture.workflow.metadata?.bridgeFramework !== "langgraph"
      || execution.fixture.workflow.metadata.bridgeState !== "native"
      || execution.fixture.workflow.metadata.bridgeCheckpointReplay !== "idle-root-sdk-v1") return undefined;
  const app = execution.fixture.app as (BridgeThreadSubgraphsApp | undefined);
  const mapped = (item: StudioCheckpoint) => bridgeReplayCheckpointId(item as AgentWorkflowCheckpoint, execution.fixture.workflow.id, threadId);
  // The run's closing checkpoint (waiting, finished, failed) is Studio's own: the agent's root checkpoint it stands for
  // is the newest one it mapped before that. A selected step checkpoint maps exactly or not at all.
  const native = mapped(checkpoint) ?? (checkpoint.phase === "after_superstep" ? undefined
    : checkpoints.slice(0, Math.max(0, checkpoints.findIndex((item) => item.id === checkpoint.id))).map(mapped).reverse().find((id) => id !== undefined));
  if (app?.readBridgeSubgraphs === undefined || native === undefined) return undefined;
  const result = await app.readBridgeSubgraphs(threadId, native, STUDIO_SUBGRAPH_STATE_DEPTH);
  if (result.status === "busy") throw new StudioProtocolError("thread_busy", `Thread ${threadId} is busy; its subgraph state was not read`, 409, { threadId });
  return result.status === "ok" ? result.subgraphs.map((child) => toStudio(child, runId, threadId)) : undefined;
}
