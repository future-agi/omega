/**
 * Takes the messages of a chat out of the store for `/delete confirm`, also where the disk is full: what is deleted then goes
 * first, and what is noted of it goes into the room that this makes.
 */
import type { DurableRunRecord, DurableRunStore } from "@omega/core";
import {
  type ChatUsageAccounting,
  noteDeletedMessages,
  noteEmptiedHere,
  persistTranscript,
} from "./session-controls.js";
import { resolveLiveChatSessionRecordId } from "./session-switch.js";

/** A store of files, which can delete without room for a new one (session-store-v2.ts). */
type FileStore = DurableRunStore & {
  clearWithoutRoom(id: string, deletedAt: string): Promise<DurableRunRecord | undefined>;
  chatFile(id: string): { readonly file: string };
};
const isFileStore = (store: DurableRunStore): store is FileStore =>
  typeof (store as Partial<FileStore>).clearWithoutRoom === "function";

export type TranscriptDeletion =
  /** `isNoted`: the store says that the chat was deleted, so another window that has it open learns of it. */
  | { readonly isGone: true; readonly isNoted: boolean }
  /** Nothing of it was deleted. `file` is where the messages still are. */
  | { readonly isGone: false; readonly why: string; readonly file?: string };

export async function deleteTranscript(
  store: DurableRunStore,
  startRecordId: string,
  history: readonly Parameters<typeof noteDeletedMessages>[0][number][],
  usage: ChatUsageAccounting | undefined,
  deletedAt: string,
): Promise<TranscriptDeletion> {
  const recordId = resolveLiveChatSessionRecordId(store, startRecordId);
  // Before the write: a save that is already on its way does not bring them back.
  noteDeletedMessages(history);
  const write = () => persistTranscript(store, recordId, [], usage, { replace: true, deletedAt });
  const first = await write();
  if (first.saved) return { isGone: true, isNoted: true };
  let why = first.code ?? "the store is busy";
  if (first.isDiskFull === true && isFileStore(store)) {
    try {
      const emptied = await store.clearWithoutRoom(recordId, deletedAt);
      if (emptied !== undefined) noteEmptiedHere(store, recordId, emptied);
      return { isGone: true, isNoted: (await write()).saved };
    } catch (error) {
      why = codeOf(error);
    }
  }
  noteDeletedMessages(history, false);
  return {
    isGone: false,
    why,
    ...(isFileStore(store) ? { file: store.chatFile(recordId).file } : {}),
  };
}

const codeOf = (error: unknown): string =>
  (error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined) ?? "unknown error";
