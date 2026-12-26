// `/studio/v1` state: a run's current state (its last durable checkpoint's), the state at one checkpoint,
// and a thread's state (its newest run's state; nulls before its first run).

import {
  StudioProtocolError, STUDIO_SUBGRAPHS_UNAVAILABLE, type StudioCheckpoint, type StudioRunView, type StudioThreadState
} from "@omega/studio-protocol";
import { runRow } from "../runs/run-row.js";
import { decodePathSegment } from "../http/body.js";
import { runCheckpoint, runCheckpointOf, runState } from "../threads/history-view.js";
import { threadFromRecords } from "../threads/thread-lookup.js";
import { priorFor } from "../threads/thread-messages.js";
import { readRunView } from "../threads/run-views.js";
import { reviewerNotesForRun, reviewerNotesForThread } from "../content-lane/reviewer-notes.js";
import { threadHead } from "../threads/thread-head.js";
import { threadCheckpointOf } from "../threads/thread-checkpoint.js";
import { bridgeSubgraphStates } from "../threads/bridge-subgraph-state.js";
import { bridgeNamespaceState, readBridgeNamespace } from "../threads/bridge-subgraph-read.js";
import { childCheckpoints, childrenIn, childState, subgraphlessRunKind, subgraphStates } from "../threads/subgraph-state.js";
import { storedChildrenIn } from "../threads/stored-subgraphs.js";
import { nativeThreadState, seededNativeThreadState } from "../threads/bridge-native-state.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";
import { runIdOf } from "./runs.js";
import { threadIdOf } from "./threads.js";

// `subgraphs=true` adds the selected checkpoint's nested child states; without it the body is unchanged.
async function reply(context: StudioRouteContext, body: StudioThreadState, subgraphs: boolean, view?: StudioRunView, checkpoint?: StudioCheckpoint): Promise<void> {
  const notes = await reviewerNotesForThread(context.state, { threadId: body.threadId });
  if (!subgraphs) { context.reply.json(200, notes?.redact(body) ?? body); return; }
  const entryId = view?.entryId ?? null;
  const entryKind = entryId === null ? undefined : context.state.entries.get(entryId)?.kind;
  const runKind = view === undefined ? undefined
    : subgraphlessRunKind((await runRow(context.state.devStore.runStore.index, view.id))?.workflow, checkpoint, entryKind);
  // A bridge run reads its children from the agent's own checkpointer, as of the selected root checkpoint.
  const native = runKind === "bridge" && view !== undefined && body.threadId !== ""
    ? await bridgeSubgraphStates(context.state, entryId, body.threadId, view.id, checkpoint, view.checkpoints) : undefined;
  const result = {
    ...body, subgraphs: native ?? (runKind !== undefined || checkpoint === undefined ? [] : subgraphStates(checkpoint, body.threadId)),
    ...(runKind === undefined || native !== undefined ? {} : { subgraphsUnavailable: { runKind, reason: STUDIO_SUBGRAPHS_UNAVAILABLE } })
  } satisfies StudioThreadState;
  context.reply.json(200, notes?.redact(result) ?? result);
}

async function threadState(context: StudioRouteContext): Promise<void> {
  const thread = await threadFromRecords(context.state, threadIdOf(context));
  const query = context.url.searchParams;
  for (const field of query.keys()) {
    const values = query.getAll(field);
    const valid = values.length === 1 && (field === "checkpointId" || field === "checkpointNs" ? values[0]!.trim() !== ""
      : field === "subgraphs" && (values[0] === "true" || values[0] === "false"));
    if (!valid) throw new StudioProtocolError("invalid_request", `Invalid thread state parameter ${field}`, 400, { field });
  }
  const subgraphs = query.get("subgraphs") === "true";
  const checkpointId = query.get("checkpointId");
  const checkpointNs = query.get("checkpointNs");
  if (checkpointNs !== null) { await namespaceState(context, thread.id, checkpointNs, checkpointId, subgraphs); return; }
  if (checkpointId !== null) {
    // The thread's persisted links are the entire search space, never the global run/checkpoint stores.
    const { runId, view, checkpoint } = await threadCheckpointOf(context.state, thread.id, checkpointId);
    const state = runState({
      ...view, checkpoints: [checkpoint], lastCheckpointId: checkpoint.id,
      status: checkpoint.phase === "finished" ? "succeeded" : checkpoint.phase === "after_superstep" ? "running" : checkpoint.phase,
      // Only a terminal finished snapshot can use this run's output; earlier snapshots must not see it.
      output: checkpoint.phase === "finished" && view.checkpoints.at(-1)?.id === checkpointId ? view.output : null
    }, await priorFor(context.state, view, checkpoint));
    const native = await nativeThreadState(context.state, thread, view, checkpoint);
    await reply(context, { threadId: thread.id, runId, state, ...(native === undefined ? {} : { native }) }, subgraphs, view, checkpoint);
    return;
  }
  // The head rule listThreads' `values` and `extract` also use (they additionally pass over a run with no records).
  const found = await threadHead(context.state, thread.id);
  const head = found?.view;
  const state: StudioThreadState = found === undefined ? { threadId: thread.id, runId: null, state: null }
    : { threadId: thread.id, runId: found.runId, state: runState(found.view, await priorFor(context.state, found.view)) };
  const checkpoint = head?.checkpoints.find((item) => item.id === head.lastCheckpointId) ?? head?.checkpoints.at(-1);
  // A thread with no run may hold native state a seed wrote.
  const native = found === undefined ? await seededNativeThreadState(context.state, thread) : await nativeThreadState(context.state, thread, head, checkpoint);
  await reply(context, native === undefined ? state : { ...state, native }, subgraphs, head, checkpoint);
}

/**
 * A subgraph's state by namespace: the child of that namespace at the thread head's selected checkpoint (one child; map
 * items need `checkpointId`), or with `checkpointId` the child checkpoint of that id under any of the thread's parent
 * checkpoints, newest run first. The body is the child's, as `subgraphs=true` reports it, with `checkpointNs`.
 * A LangGraph bridge thread's namespace is read from its graph instead (threads/bridge-subgraph-read.ts): the newest
 * checkpoint of the namespace, or the one `checkpointId` names. `subgraphs=true` is accepted and has no effect there:
 * Studio does not return nested states on a bridge namespace read (LangGraph's `get_state` forwards `subgraphs` on a
 * namespaced read; this read does not).
 */
async function namespaceState(
  context: StudioRouteContext, threadId: string, namespace: string, checkpointId: string | null, subgraphs: boolean
): Promise<void> {
  const reply = (runId: string, state: StudioThreadState["state"], checkpoint: StudioCheckpoint) => context.reply.json(200, {
    threadId, runId, checkpointNs: namespace, state, ...(subgraphs ? { subgraphs: subgraphStates(checkpoint, threadId, namespace) } : {})
  } satisfies StudioThreadState);
  const missing = () => new StudioProtocolError("checkpoint_not_found",
    `Thread ${threadId} has no checkpoint${checkpointId === null ? "" : ` ${checkpointId}`} in namespace ${namespace}`, 404,
    { checkpointNs: namespace, ...(checkpointId === null ? {} : { checkpointId }) });
  const bridge = await readBridgeNamespace(context.state, threadId, namespace);
  if (bridge !== undefined) {
    const found = checkpointId === null ? bridge.checkpoints[0] : bridge.checkpoints.find((item) => item.id === checkpointId);
    if (found === undefined) throw missing();
    const body = { threadId, runId: bridge.runId, checkpointNs: namespace, state: bridgeNamespaceState(bridge, found) } satisfies StudioThreadState;
    const notes = await reviewerNotesForThread(context.state, { threadId });
    context.reply.json(200, notes?.redact(body) ?? body);
    return;
  }
  if (checkpointId !== null) {
    for (const runId of [...context.state.devStore.threads.runsOf(threadId)].reverse()) {
      const view = await readRunView(context.state, runId);
      for (const parent of [...view.checkpoints].reverse()) {
        for (const child of childrenIn(parent, namespace)) {
          const found = childCheckpoints(child).find((item) => item.checkpoint.id === checkpointId);
          if (found !== undefined) { reply(child.runId, childState(child.runId, threadId, child.status, found.checkpoint, found.last), found.checkpoint); return; }
        }
      }
      // Below a direct child: a finished-step checkpoint of the descendant is in the child checkpoint store.
      if (namespace.includes(":")) {
        for (const child of await storedChildrenIn(context.state.devStore.childCheckpoints, view.checkpoints, namespace)) {
          const stored = child.history.find((item) => item.id === checkpointId);
          if (stored !== undefined) {
            const notes = await reviewerNotesForRun(context.state, runId);
            notes?.readResults(child.history);
            const checkpoint = notes?.redact(stored) ?? stored;
            reply(child.runId, childState(child.runId, threadId, "waiting", checkpoint, false), checkpoint);
            return;
          }
        }
      }
    }
    throw missing();
  }
  const head = (await threadHead(context.state, threadId))?.view;
  const checkpoint = head?.checkpoints.find((item) => item.id === head.lastCheckpointId) ?? head?.checkpoints.at(-1);
  const found = checkpoint === undefined ? [] : childrenIn(checkpoint, namespace);
  if (found.length === 0) throw missing();
  if (found.length > 1) {
    throw new StudioProtocolError("invalid_request",
      `Namespace ${namespace} holds ${found.length} map items at this checkpoint: name one with checkpointId`, 400,
      { field: "checkpointNs", checkpointIds: found.map((child) => child.own.id) });
  }
  const [child] = found;
  reply(child!.runId, childState(child!.runId, threadId, child!.status, child!.own), child!.own);
}

export const stateRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/runs/{runId}/state", group: "api", operationId: "getRunState",
    handle: async (context) => {
      const view = await readRunView(context.state, runIdOf(context));
      context.reply.json(200, runState(view, await priorFor(context.state, view)));
    }
  },
  {
    method: "GET", path: "/studio/v1/runs/{runId}/checkpoints/{checkpointId}", group: "api", operationId: "getRunCheckpoint",
    handle: async (context) => {
      const view = await readRunView(context.state, runIdOf(context));
      const checkpoint = runCheckpointOf(view, decodePathSegment(context.params.checkpointId ?? "", "checkpoint id"));
      context.reply.json(200, runCheckpoint(view, checkpoint, await priorFor(context.state, view, checkpoint)));
    }
  },
  { method: "GET", path: "/studio/v1/threads/{threadId}/state", group: "api", operationId: "getThreadState", handle: threadState }
];
