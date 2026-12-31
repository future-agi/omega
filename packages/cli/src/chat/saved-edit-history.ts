/**
 * The /undo and /redo steps of the chat in this window, saved with that chat and there again when it is opened again.
 */
import type { DurableRunRecord, DurableRunStore } from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  CHAT_EDIT_HISTORY_METADATA_KEY,
  restoreEditHistory,
  serializeEditHistory,
  type ChatEditHistory,
} from "./edit-history-recorder.js";
import { saveEditHistoryWith } from "./session-controls.js";
import { savedUnder } from "./session-saves.js";

type EditStacks = Pick<ChatEditHistory, "undoStack" | "redoStack">;

/** Whose steps they are: a save of another chat takes none of them. */
const heldBy = new WeakMap<
  DurableRunStore,
  { readonly recordId: string; readonly stacks: EditStacks }
>();

/**
 * From now on each save of this chat also saves `stacks`, also of one that goes on under another record. `isSaved`: the
 * record holds steps, so it is told as well when there are none any more.
 */
export function keepEditHistory(
  store: DurableRunStore,
  recordId: string,
  stacks: EditStacks,
  isSaved = false,
): void {
  heldBy.set(store, { recordId, stacks });
  let wasSaved = isSaved;
  saveEditHistoryWith(store, (saving) => {
    if (savedUnder(recordId) !== savedUnder(saving)) return undefined;
    wasSaved ||= stacks.undoStack.length + stacks.redoStack.length > 0;
    return wasSaved ? serializeEditHistory(stacks) : undefined;
  });
}

/** A chat is opened: `stacks` hold its own steps then, and none of the chat before. */
export function openEditHistory(
  store: DurableRunStore,
  recordId: string,
  record: DurableRunRecord | undefined,
  stacks: EditStacks,
): void {
  const held = heldBy.get(store);
  const isOpen =
    held?.stacks.undoStack === stacks.undoStack &&
    savedUnder(held.recordId) === savedUnder(recordId);
  if (isOpen) return;
  const saved = ownField(record?.metadata ?? {}, CHAT_EDIT_HISTORY_METADATA_KEY);
  if (!restoreEditHistory(saved, stacks)) {
    stacks.undoStack.length = 0;
    stacks.redoStack.length = 0;
  }
  keepEditHistory(store, recordId, stacks, saved !== undefined && saved !== null);
}
