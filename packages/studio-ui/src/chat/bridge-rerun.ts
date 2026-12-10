// "Rerun from here" on a message of a LangGraph run (LangGraph Studio's chat mode, a replay of the thread from that
// message): one concern, pure. Which checkpoint of the shown run each message replays from, and a refusal in the graph
// view's words. A message maps to the FIRST replayable checkpoint of the run whose state's messages end with it (the
// checkpoint at which it was the newest), matched by id when both have one, else by content; a transcript item that folds
// tool answers into their call is the message that opened it. A checkpoint is replayable only as the server's own signal
// says (studio fork/bridge-fork-plan.ts, bridgeReplayCheckpointId): the entry's own SDK checkpoint, of this thread, at the
// root namespace. Every field read is the value's own (Object.hasOwn). Replays only: an edit of a bridge fork is refused.

import { StudioClientError, type StudioCheckpoint, type StudioInfo, type StudioRunView } from "@omega/studio-protocol/client";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { own } from "../deployment/stop-words.js";
import { refusalWords } from "../fork/fork-words.js";
import { bridgeRunMessages, messagesIn, type LangChainChatItem } from "./langchain-messages.js";

const SDK_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** Whether the checkpoint holds a native SDK checkpoint of this entry and thread that a replay can start from. */
export function replayable(checkpoint: StudioCheckpoint, entryId: string, threadId: string): boolean {
  const bridge = own(checkpoint.state, "bridge");
  const sdk = own(bridge, "sdkCheckpoint");
  const id = own(sdk, "checkpointId");
  return threadId !== "" && own(bridge, "entryId") === entryId && own(sdk, "threadId") === threadId && own(sdk, "checkpointNs") === "" && typeof id === "string" && SDK_ID.test(id);
}

export function sameMessage(a: unknown, b: unknown): boolean {
  const idA = own(a, "id");
  const idB = own(b, "id");
  if (typeof idA === "string" && typeof idB === "string") return idA === idB;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The shown run's messages by position, each with the checkpoint it replays from; a message with none is left out, and so
 * is one whose only checkpoint has no next step to run (a turn's closing reply).
 */
export function replayCheckpoints(view: StudioRunView | undefined, entryId: string): ReadonlyMap<number, string> {
  const found = new Map<number, string>();
  const shown = bridgeRunMessages(view);
  if (view === undefined || shown === undefined || typeof view.threadId !== "string") return found;
  for (const checkpoint of view.checkpoints) {
    if (checkpoint.phase === "finished" || !replayable(checkpoint, entryId, view.threadId)) continue;
    // A checkpoint with nothing left to run (the end of a turn, after its last reply) would replay nothing: not offered.
    const next = own(checkpoint, "nextNodeIds");
    if (!Array.isArray(next) || next.length === 0) continue;
    const messages = messagesIn(own(checkpoint.state, "values"));
    if (messages === undefined || messages.length === 0) continue;
    const at = messages.length - 1;
    if (!found.has(at) && at < shown.length && sameMessage(messages[at], shown[at])) found.set(at, checkpoint.id);
  }
  return found;
}

/** A transcript item's place in the run's messages (its key starts with it). */
export function messageIndexOf(item: LangChainChatItem): number {
  return Number.parseInt(item.key, 10);
}

export interface RerunRefusal {
  readonly text: string;
  /** Changed code: "Run with the current code" is the way on. */
  readonly drift: boolean;
}

/** A refused rerun, in the words the graph view uses (fork/fork-words.ts, ForkPreview); a 403 in the role's words (caller-may.ts). */
export function rerunRefusal(error: unknown, info?: StudioInfo): RerunRefusal {
  const role = refusedOnAttempt(error, "run", info);
  if (role !== undefined) return { text: role, drift: false };
  if (error instanceof StudioClientError && error.code === "drift_not_acknowledged") {
    const ids = Array.isArray(error.details?.nodeIds) ? error.details.nodeIds.filter((id): id is string => typeof id === "string") : [];
    return { text: ids.length === 0 ? error.message : `${ids.join(", ")} changed since this turn`, drift: true };
  }
  const stop = stopRefusalOf(error);
  if (stop !== undefined) return { text: stop, drift: false };
  if (error instanceof StudioClientError) return { text: refusalWords(error.code, error.message, error.details).text, drift: false };
  return { text: `Something went wrong: ${error instanceof Error ? error.message : String(error)}`, drift: false };
}
