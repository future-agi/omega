// `GET /studio/v1/threads/{threadId}/checkpoints/{checkpointId}/subgraphs`: the declared subgraphs' own checkpoints that
// belong to one ROOT checkpoint's step (fork/subgraph-checkpoints.ts), newest first, at most 64.

import { StudioProtocolError } from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import { findRootCheckpoint, subgraphCheckpointsOf, subgraphReplayExecution } from "../fork/subgraph-checkpoints.js";
import { threadFromState } from "../threads/run-start.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";
import { threadIdOf } from "./threads.js";

async function listSubgraphCheckpoints(context: StudioRouteContext): Promise<void> {
  const { state, reply } = context;
  const thread = threadFromState(state, threadIdOf(context));
  const checkpointId = decodePathSegment(context.params.checkpointId ?? "", "checkpoint id");
  subgraphReplayExecution(state, thread.entryId);
  const found = thread.entryId === null ? undefined : await findRootCheckpoint(state, thread.id, thread.entryId, checkpointId);
  if (found === undefined) throw new StudioProtocolError("checkpoint_not_found", `Thread ${thread.id} has no checkpoint ${checkpointId}`, 404, { threadId: thread.id, checkpointId });
  // A checkpoint with no native root id (nothing the SDK checkpointed) has no subgraph checkpoints.
  reply.json(200, found.nativeId === undefined ? { items: [], truncated: false } : await subgraphCheckpointsOf(state, thread.id, thread.entryId!, found.nativeId));
}

export const subgraphCheckpointRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/threads/{threadId}/checkpoints/{checkpointId}/subgraphs", group: "api", operationId: "listThreadSubgraphCheckpoints", handle: listSubgraphCheckpoints }
];
