import type { DreamReceipt, MemoryRecord, MemoryStore } from "@omega/core";
import { chatUserMayUse, unfilteredChatMemory } from "./chat-user-memory.js";
/** Stands for a text in what a chat prints about dreams. The field stays, so that a script which reads it still works. */
export const ANOTHER_USERS_TEXT = "[not shown: this text belongs to another user]";
/** The same, when every memory the text was made from is gone and nothing says whose it was. */
export const UNKNOWN_USERS_TEXT =
  "[not shown: this text may belong to another user, its memory is gone]";
interface Chat {
  readonly memory: MemoryStore;
  readonly userId: string | undefined;
}
/** Whether this chat may use a memory, by id: the memories the undos of `receipts` hold and those that are there now. */
async function usableIn(
  chat: Chat,
  whole: MemoryStore,
  receipts: readonly DreamReceipt[],
): Promise<ReadonlyMap<string, boolean>> {
  const mayUse = new Map<string, boolean>();
  const note = (records: readonly MemoryRecord[] | undefined): void => {
    for (const record of records ?? []) mayUse.set(record.id, chatUserMayUse(record, chat.userId));
  };
  // What a dream removed is only in its undo; what is there now says it best.
  for (const { undo } of receipts) {
    note(undo?.priorBundle?.records);
    note(undo?.priorRecords);
  }
  const all = await whole.list(undefined, { allTenants: true });
  const usable = new Set(
    (await chat.memory.list(undefined, { allTenants: true })).map((record) => record.id),
  );
  for (const record of all) mayUse.set(record.id, usable.has(record.id));
  return mayUse;
}
/** Whether the dream of `receipt`, which has its undo, changed a memory of a user this chat is not of. Such a dream is not undone from the chat. */
export async function dreamChangedAnotherUsersMemory(
  receipt: DreamReceipt,
  chat: Chat,
): Promise<boolean> {
  const whole = unfilteredChatMemory(chat.memory),
    { undo } = receipt;
  if (whole === chat.memory || undo === undefined) return false;
  const mayUse = await usableIn(chat, whole, [receipt]);
  const changed = [
    undo.addedRecordIds,
    undo.updatedRecordIds,
    undo.tombstonedRecordIds,
    undo.purgedRecordIds,
    undo.erasedByDreamRecordIds ?? [],
  ];
  return changed.some((ids) => ids.some((id) => mayUse.get(id) === false));
}
/**
 * `receipts` as a chat of `userId` may show them. A dream started outside the chat reads the memories of every user, and its receipt quotes them. A text
 * is shown when a memory it is about is one this chat may use. In a store that names no other user the receipts are returned as they are.
 */
export async function dreamReceiptsForChatUser(
  receipts: readonly DreamReceipt[],
  chat: Chat,
  withUndo: () => Promise<readonly DreamReceipt[]>,
): Promise<readonly DreamReceipt[]> {
  const whole = unfilteredChatMemory(chat.memory);
  if (whole === chat.memory || receipts.length === 0) return receipts;
  const mayUse = await usableIn(chat, whole, await withUndo());
  if (![...mayUse.values()].includes(false)) return receipts;
  /** What to print in place of the texts about `ids`; undefined when they may be shown. */
  const instead = (...ids: readonly (string | undefined)[]): string | undefined => {
    const known = ids.map((id) => (id === undefined ? undefined : mayUse.get(id)));
    return known.includes(false)
      ? ANOTHER_USERS_TEXT
      : known.includes(true)
        ? undefined
        : UNKNOWN_USERS_TEXT;
  };
  return receipts.map((receipt) => ({
    ...receipt,
    abstractions: receipt.abstractions.map((made) => {
      const text = instead(made.summaryRecordId, ...made.consolidatedFrom);
      return text === undefined ? made : { ...made, content: text, tags: [] };
    }),
    resolvedConflicts: receipt.resolvedConflicts.map((conflict) => {
      const text = instead(conflict.keepId, conflict.supersededId);
      return text === undefined ? conflict : { ...conflict, subject: text, reason: text };
    }),
    flaggedConflicts: receipt.flaggedConflicts.map((conflict) => {
      const text = instead(conflict.recordAId, conflict.recordBId);
      return text === undefined
        ? conflict
        : { ...conflict, subject: text, reason: text, recordAContent: text, recordBContent: text };
    }),
    lessons: receipt.lessons.map((lesson) => {
      const text = instead(lesson.recordId, ...lesson.sourceIds);
      return text === undefined
        ? lesson
        : { ...lesson, topic: text, content: text, sessionIds: [] };
    }),
    diff: receipt.diff.map((entry) => {
      const text = instead(entry.recordId, entry.supersededBy, ...(entry.consolidatedFrom ?? []));
      return text === undefined ? entry : { ...entry, summary: text };
    }),
    // The report on an event log names scopes, not memories, so nothing says whose its texts are. A chat's own dreams have none.
    ...(receipt.eventLogConsolidation !== undefined ? { eventLogConsolidation: [] } : {}),
  }));
}
