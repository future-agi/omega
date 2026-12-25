import type { ChatBackgroundRuntime } from "./background-runtime.js";
import type {
  ChatBackgroundArtifact,
  ChatBackgroundMergeEditDelta
} from "./background-tasks.js";
import type { ChatEditDelta } from "./types.js";

export interface ChatPendingBackgroundMerge {
  readonly taskId: string;
  readonly artifactId: string;
  readonly editStackStart: number;
}

export interface ChatBackgroundMergeReceiptRecordInput {
  readonly runtime: Pick<ChatBackgroundRuntime, "recordMergeReceipt"> | undefined;
  readonly merge: ChatPendingBackgroundMerge | undefined;
  readonly turn: number;
  readonly deltas: readonly ChatBackgroundMergeEditDelta[];
}

/** What a merge wrote, for its receipt: the changes of `file_write` since it began. A receipt with any lets the checkout of the task go. */
export function mergedEdits(undoStack: readonly ChatEditDelta[], start: number): readonly ChatBackgroundMergeEditDelta[] {
  return undoStack.slice(start).filter((edit) => edit.written === true).map(({ path, before, after }) => ({ path, before, after: after ?? "" }));
}

export async function recordChatBackgroundMergeReceipt(
  input: ChatBackgroundMergeReceiptRecordInput
): Promise<ChatBackgroundArtifact | undefined> {
  if (input.runtime === undefined || input.merge === undefined) {
    return undefined;
  }
  return input.runtime.recordMergeReceipt({
    taskId: input.merge.taskId,
    artifactId: input.merge.artifactId,
    turn: input.turn,
    deltas: input.deltas
  });
}

export function formatChatBackgroundMergeReceiptNotice(
  artifact: ChatBackgroundArtifact | undefined
): string | undefined {
  const latestReceipt = artifact?.mergeReceipts?.at(-1);
  if (latestReceipt === undefined) {
    return undefined;
  }
  const editCount = latestReceipt.edits.length;
  return `merge receipt: ${latestReceipt.id} · ${latestReceipt.status} · ${editCount} file edit${editCount === 1 ? "" : "s"}`;
}
