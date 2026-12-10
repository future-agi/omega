// State and history read models: one concern. A run's state is its last durable checkpoint's; history is
// checkpoints NEWEST FIRST (a thread's: its newest run's checkpoints first), paged with `before` = the last
// checkpoint id of the previous page, so a page never shifts when newer checkpoints arrive.

import {
  pageNumber, StudioProtocolError, STUDIO_HISTORY_ORDER,
  type JsonValue, type StudioCheckpoint, type StudioCheckpointState, type StudioHistoryPage, type StudioRunState, type StudioRunView
} from "@omega/studio-protocol";

import { publicCheckpointState } from "../checkpoint-public-state.js";
import { withChatMessages } from "../chat-messages-state.js";
import type { ChatPrior } from "./thread-messages.js";

const DEFAULT_PAGE = 20;
const MAX_PAGE = 200;

export function runState(view: StudioRunView, prior?: ChatPrior): StudioRunState {
  const checkpoint = view.checkpoints.find((item) => item.id === view.lastCheckpointId) ?? view.checkpoints.at(-1);
  return {
    runId: view.id,
    threadId: view.threadId,
    status: view.status,
    checkpointId: checkpoint?.id ?? null,
    phase: checkpoint?.phase ?? null,
    superstep: checkpoint?.superstep ?? null,
    values: withChatMessages(publicCheckpointState(checkpoint?.state), prior?.messages, prior?.scope ?? view.id) ?? null,
    next: checkpoint?.nextNodeIds ?? [],
    completed: checkpoint?.completedNodeIds ?? [],
    output: (view.output ?? null) as JsonValue | null
  };
}

/** A run's checkpoints, newest first. */
export function runCheckpoints(view: StudioRunView, prior?: ChatPrior): StudioCheckpointState[] {
  return [...view.checkpoints].reverse().map((checkpoint) => ({ runId: view.id, threadId: view.threadId, checkpoint: withMessages(checkpoint, prior, view.id) }));
}

/** One checkpoint of a run, or 404. */
export function runCheckpointOf(view: StudioRunView, checkpointId: string): StudioCheckpoint {
  const checkpoint = view.checkpoints.find((item) => item.id === checkpointId);
  if (checkpoint === undefined) {
    throw new StudioProtocolError("not_found", `Run ${view.id} has no checkpoint ${checkpointId}`, 404, { runId: view.id, checkpointId });
  }
  return checkpoint;
}

export function runCheckpoint(view: StudioRunView, checkpoint: StudioCheckpoint, prior?: ChatPrior): StudioCheckpointState {
  return { runId: view.id, threadId: view.threadId, checkpoint: withMessages(checkpoint, prior, view.id) };
}

/** A checkpoint as callers read it: its state also carries the chat `messages` of an agent run (chat-messages-state.ts). */
function withMessages<T extends StudioCheckpointState["checkpoint"]>(checkpoint: T, prior: ChatPrior | undefined, runId: string): T {
  const state = withChatMessages(checkpoint.state, prior?.messages, prior?.scope ?? runId);
  return state === checkpoint.state ? checkpoint : { ...checkpoint, state };
}

/** One page of newest-first history after the checkpoint `before` names. */
export function historyPage(items: readonly StudioCheckpointState[], params: URLSearchParams): StudioHistoryPage {
  for (const key of params.keys()) {
    if (key !== "limit" && key !== "before") throw new StudioProtocolError("invalid_request", `unknown history parameter ${key}`, 400, { parameter: key });
  }
  const limit = pageNumber(params.get("limit"), "limit", DEFAULT_PAGE, 1, MAX_PAGE);
  const before = params.get("before");
  let start = 0;
  if (before !== null) {
    const index = items.findIndex((item) => item.checkpoint.id === before);
    if (index < 0) throw new StudioProtocolError("invalid_request", `before names no checkpoint in this history: ${before}`, 400, { parameter: "before" });
    start = index + 1;
  }
  const page = items.slice(start, start + limit);
  return { order: STUDIO_HISTORY_ORDER, items: page, before: start + limit < items.length ? page.at(-1)!.checkpoint.id : null };
}
