import type { MergeNotComplete } from "./background-merge-check.js";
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
  /** The task's checkout, which the file tools may read until the merge turn ends. */
  readonly readRoot?: string;
}

export interface ChatBackgroundMergeReceiptRecordInput {
  readonly runtime: Pick<ChatBackgroundRuntime, "recordMergeReceipt"> | undefined;
  readonly merge: ChatPendingBackgroundMerge | undefined;
  readonly turn: number;
  readonly deltas: readonly ChatBackgroundMergeEditDelta[];
}

/** What a merge wrote, for its receipt: the changes of `file_write` in the folder since it began. A receipt with any lets the checkout of the task go. */
export function mergedEdits(undoStack: readonly ChatEditDelta[], start: number): readonly ChatBackgroundMergeEditDelta[] {
  return undoStack.slice(start).filter((edit) => edit.written === true && edit.outside !== true).map(({ path, before, after }) => ({ path, before, after: after ?? "" }));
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

/** What `--json` and the exit code of a script say of a merge that left files of the task out; undefined when it left none. */
export function mergeNotCompleteRecord(artifact: ChatBackgroundArtifact | undefined): { readonly taskId: string; readonly files: MergeNotComplete["files"]; readonly keptIn?: string } | undefined {
  const { notComplete } = artifact?.mergeReceipts?.at(-1) ?? {};
  if (artifact === undefined || notComplete === undefined || notComplete.files.length === 0) return undefined;
  return { taskId: artifact.taskId, files: notComplete.files, ...(notComplete.keptIn !== undefined ? { keptIn: notComplete.keptIn } : {}) };
}

export function formatChatBackgroundMergeReceiptNotice(
  artifact: ChatBackgroundArtifact | undefined
): string | undefined {
  const latestReceipt = artifact?.mergeReceipts?.at(-1);
  if (latestReceipt === undefined) {
    return undefined;
  }
  const editCount = latestReceipt.edits.length;
  const { notComplete, status } = latestReceipt;
  const said = status === "applied" && (notComplete?.files.length ?? 0) > 0 ? "not complete" : status;
  return [`merge receipt: ${latestReceipt.id} · ${said} · ${editCount} file edit${editCount === 1 ? "" : "s"}`, ...(notComplete?.text ?? [])].join("\n");
}
