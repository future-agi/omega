// A bridge's graph is an execution envelope, not its native graph. Only the SDK can replay its native frontier.
import { type AgentWorkflowRunInput, type JsonObject, type WorkflowForkPlan } from "@omega/core";
import { bridgeReplayCheckpointId } from "@omega/studio-adapter-bridge";
import { StudioProtocolError, type StudioForkPatch, type StudioForkRequest, type StudioRunView } from "@omega/studio-protocol";
import { ownField } from "../own-fields.js";

export function planBridgeFork(parent: StudioRunView, input: AgentWorkflowRunInput, request: StudioForkRequest, stateEditContinue = false,
  subgraph?: { readonly checkpointId: string; readonly checkpointNs: string }): WorkflowForkPlan {
  const index = parent.checkpoints.findIndex((item) => item.id === request.checkpointId);
  if (index < 0) throw new StudioProtocolError("checkpoint_not_found", "The run has no such checkpoint", 422, { checkpointId: request.checkpointId });
  const at = parent.checkpoints[index]!;
  const nativeId = bridgeReplayCheckpointId(at, parent.entryId!, parent.threadId);
  if (nativeId === undefined) {
    throw new StudioProtocolError("checkpoint_not_forkable", "Studio does not hold a native SDK checkpoint for this checkpoint", 409, { checkpointId: at.id });
  }
  const patch = ownField(request, "patch");
  const nodeEdits = patch === undefined ? 0 : Array.isArray(patch) ? patch.length : (ownField(patch as StudioForkPatch, "nodes")?.length ?? 0);
  const stateEdits = patch === undefined || Array.isArray(patch) ? [] : (ownField(patch as StudioForkPatch, "state") ?? []);
  if (nodeEdits > 0) {
    throw new StudioProtocolError("checkpoint_not_forkable", "A bridge graph's nodes are its own Python code; edit state instead", 409, { checkpointId: at.id });
  }
  // A subgraph checkpoint is forked as a replay only: refuse its edit here, so a preview answers as the run would. The refusal
  // names the checkpoint as the caller did (its `name:task` namespace), not the bare namespace the replay sends the bridge.
  if (subgraph !== undefined && stateEdits.length > 0) {
    throw new StudioProtocolError("checkpoint_not_forkable",
      "A fork at a subgraph checkpoint replays it unedited; edit the subgraph's namespace instead", 409,
      { checkpointId: subgraph.checkpointId, checkpointNs: ownField(request, "checkpointNs") ?? subgraph.checkpointNs });
  }
  if (stateEdits.length > 0 && !stateEditContinue) {
    throw new StudioProtocolError("checkpoint_not_forkable",
      "This bridge process is older and cannot apply state edits; upgrade the omega_bridge package", 409, { checkpointId: at.id });
  }
  // The same mapping the core planner reads: each entry is one channel's contribution. A native update is a map of
  // channel to contribution, so one channel cannot carry two contributions.
  const values: JsonObject = {};
  for (const edit of stateEdits) {
    const channel = ownField(edit, "channel")!;
    if (Object.hasOwn(values, channel)) {
      throw new StudioProtocolError("invalid_request", `Channel ${JSON.stringify(channel)} is edited twice; send one contribution per channel`, 422, { channel });
    }
    values[channel] = ownField(edit, "update") as JsonObject[string];
  }
  const asNode = ownField(request, "asNode");
  const edited = stateEdits.length > 0;
  const checkpoint = { ...at, state: { ...at.state, bridge: { ...(at.state.bridge as JsonObject), studioFork: edited ? "state-edit-continue" : "replay",
    ...(edited ? { studioForkEdit: { values, ...(asNode === undefined ? {} : { asNode }) } } : {}),
    ...(subgraph === undefined ? {} : { studioSubgraphFork: { checkpointId: subgraph.checkpointId, checkpointNs: subgraph.checkpointNs } }) } } };
  // The edit rides the source checkpoint only; the recorded history keeps the marker without the values.
  const { studioForkEdit: _values, ...recordedBridge } = checkpoint.state.bridge as JsonObject;
  const recorded = edited ? { ...checkpoint, state: { ...checkpoint.state, bridge: recordedBridge } } : checkpoint;
  // Studio's stepCheckpoints displays every checkpoint except the finished copy. Native checkpoints may share
  // one envelope superstep: keep the displayed position separate from that unchanged execution/resume origin.
  const step = parent.checkpoints.slice(0, index + 1).filter((item) => item.phase !== "finished").length;
  let replayInput = input;
  if (input.metadata?.studioBridgeStateEdit !== undefined) {
    // A NEW checkpoint replay is not recovery of the parent's mutation. Neither its operation marker nor
    // its executable update envelope may become the new run's durable continuation input.
    const { studioBridgeStateEdit: _operation, ...metadata } = input.metadata;
    replayInput = { ...input, input: at.state.input ?? null, metadata };
  }
  // The one envelope step has not finished at a native checkpoint. Do not inherit its later observations/output.
  return {
    kind: "replay", fromCheckpointId: at.id, step, checkpoint, previousSteps: [],
    previousCheckpoints: [...parent.checkpoints.slice(0, index), recorded], input: { ...replayInput, sessionId: parent.threadId! },
    editedNodeIds: edited && asNode !== undefined ? [asNode] : [], inheritedNodeIds: [], reroute: { removedEdgeIds: [], addedEdgeIds: [] },
    frontier: [...at.nextNodeIds], wasFrontier: [...at.nextNodeIds],
    // Only the SDK knows the rest of the native route.
    willRun: [...at.nextNodeIds], nowUnreachable: [], inheritedDecisions: [], droppedDecisions: [], changedNodeIds: []
  };
}
