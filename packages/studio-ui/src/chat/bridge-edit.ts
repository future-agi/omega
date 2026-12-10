// "Edit" on an earlier message of a LangGraph chat: one concern, pure. Whether the entry view carries the state-edit flag
// (`bridgeStateEdit`, which the server sends only where its thread-state route would take an edit), which checkpoint each
// person's message is the last message of (the root checkpoint before the next node ran: the newest replayable one whose
// state's messages are exactly the ones shown up to and including it), the node that wrote it, and the thread-state
// request that writes the message again with its own id (add_messages replaces by id, so a new id would append) and the
// edited content. Every read is the value's own (Object.hasOwn).

import { STUDIO_BRIDGE_STATE_EDIT_FIELD, STUDIO_BRIDGE_STATE_EDIT_VALUE, StudioClientError, type StudioInfo, type StudioRunView, type StudioThreadStateUpdate } from "@omega/studio-protocol/client";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { checkpointWriter } from "../run/checkpoint-writer.js";
import { own } from "../deployment/stop-words.js";
import { replayable, sameMessage } from "./bridge-rerun.js";
import { bridgeRunMessages, messagesIn, plainUserMessage } from "./langchain-messages.js";

/** The entry's own field that says its thread-state route takes an edit, and the value that does (the protocol's own). */
export const STATE_EDIT_FIELD = STUDIO_BRIDGE_STATE_EDIT_FIELD;
export const STATE_EDIT_VALUE = STUDIO_BRIDGE_STATE_EDIT_VALUE;
/** The state channel an edited message is written to. */
export const EDIT_CHANNEL = "messages";

/** Whether the entry, as the server reads it out, takes a native state edit. */
export function takesStateEdit(entry: unknown): boolean {
  return own(entry, STATE_EDIT_FIELD) === STATE_EDIT_VALUE;
}

/** Where an edit of one message writes: the checkpoint it is the last message of, the node that wrote that checkpoint, the message. */
export interface EditPoint {
  readonly checkpointId: string;
  /** The node that wrote the checkpoint; undefined when the run's data cannot say which of several steps wrote it. */
  readonly asNode: string | undefined;
  readonly message: unknown;
}

/**
 * The shown run's person's messages by position, each with its edit point: the earliest replayable root checkpoint whose
 * state's messages are exactly the ones shown up to and including it. A message with none is left out, and so is one whose
 * content is not plain text (an edit sends text only, so it would drop an image or another block).
 */
export function editPoints(view: StudioRunView | undefined, entryId: string): ReadonlyMap<number, EditPoint> {
  const found = new Map<number, EditPoint>();
  const shown = bridgeRunMessages(view);
  if (view === undefined || shown === undefined || typeof view.threadId !== "string") return found;
  for (const [index, checkpoint] of view.checkpoints.entries()) {
    if (checkpoint.phase === "finished" || !replayable(checkpoint, entryId, view.threadId)) continue;
    const values = own(checkpoint.state, "values");
    if (typeof values !== "object" || values === null) continue;
    const upTo = messagesIn(values) ?? [];
    const at = upTo.length - 1;
    // Only a message with its own string id: add_messages replaces by id, and appends one without.
    if (at < 0 || at >= shown.length || found.has(at) || !plainUserMessage(shown[at]) || typeof own(shown[at], "id") !== "string") continue;
    if (!upTo.every((message, index) => sameMessage(message, shown[index]))) continue;
    found.set(at, { checkpointId: checkpoint.id, asNode: checkpointWriter(view, index, EDIT_CHANNEL), message: shown[at] });
  }
  return found;
}

/** The thread-state request that sends `text` in place of the message: the message itself, with its id kept. */
export function editedStateRequest(point: EditPoint, text: string): StudioThreadStateUpdate {
  const message = typeof point.message === "object" && point.message !== null ? point.message as Record<string, unknown> : {};
  return { checkpointId: point.checkpointId, asNode: point.asNode as string, values: { [EDIT_CHANNEL]: [{ ...message, content: text }] } } as StudioThreadStateUpdate;
}

/**
 * A refused edit, in words: a 403 in the role's (caller-may.ts), a busy thread and a vanished checkpoint in the page's own, a
 * stopped deployment's refusal as the stop words (noted, so the notice shows); any other the server's.
 */
export function editRefusal(error: unknown, info?: StudioInfo): string {
  const role = refusedOnAttempt(error, "run", info);
  if (role !== undefined) return role;
  const stop = stopRefusalOf(error);
  if (stop !== undefined) return stop;
  if (error instanceof StudioClientError) {
    if (error.code === "thread_busy") return "The agent is busy; edit when it finishes.";
    if (error.code === "checkpoint_not_found") return "That point is no longer on this thread.";
    return error.message;
  }
  return `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
}
