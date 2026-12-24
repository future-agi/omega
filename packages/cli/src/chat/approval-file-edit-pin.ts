import { createHash } from "node:crypto";
import type { FileMutationGuard, FileMutationGuardCall, RuntimeMiddleware } from "@omega/core";
import { ownField } from "../own-fields.js";

/**
 * Binds an approved `file_write` / `edit_file` to the file content its card was built from. The tool
 * re-reads the file under its mutation lock (`fileMutationGuard`) and refuses when it changed since,
 * so the operator never approves one diff and gets another. The `/undo` snapshot of an approved
 * edit is taken in that same locked read and recorded only once the write landed.
 */

/** Reads a file the way the approval card read it. */
export type ApprovedFileReader = (path: string) => Promise<string>;

export interface ApprovedFileEditUndo {
  /** The file before the edit, as read at approval (replaced by the locked read when the tool runs). */
  readonly before: string | null;
  /** The content the write leaves; absent for an `edit_file`, whose result is read once it landed. */
  readonly after?: string;
  readonly record: (
    path: string,
    before: string | null,
    after: string | null,
    callId?: string,
  ) => void;
}

export interface ApprovedFileEdit {
  readonly path: string;
  readonly read: ApprovedFileReader;
  /** The content the card showed (null: the file was missing); absent when no card showed it. */
  readonly shown?: string | null;
  readonly undo?: ApprovedFileEditUndo;
}

interface HeldFileEdit {
  readonly edit: ApprovedFileEdit;
  readonly shownSha256?: string | null;
  before: string | null | undefined;
}

const HELD_MAX = 32;
const held = new Map<string, HeldFileEdit>();

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The refusal a tool returns when the file changed after its card was shown. */
export const fileChangedSinceApprovalReason = (path: string): string =>
  `Not applied: ${path} changed since you approved this edit (file changed since you approved), so nothing was written. Read it again and propose the edit again.`;

/** Holds an approved edit until its tool call runs and settles. */
export function holdApprovedFileEdit(callId: string, edit: ApprovedFileEdit): void {
  if (callId.length === 0 || edit.path.length === 0) return;
  held.delete(callId);
  held.set(callId, {
    edit,
    ...(edit.shown !== undefined
      ? { shownSha256: edit.shown === null ? null : sha256(edit.shown) }
      : {}),
    before: edit.undo?.before,
  });
  while (held.size > HELD_MAX) {
    const oldest = held.keys().next().value;
    if (oldest === undefined) break;
    held.delete(oldest);
  }
}

/** Drops any edit held for `callId`, so a reused call id never meets another call's approval. */
export function releaseApprovedFileEdit(callId: string): void {
  held.delete(callId);
}

async function readOrMissing(read: ApprovedFileReader, path: string): Promise<string | null> {
  try {
    return await read(path);
  } catch {
    return null;
  }
}

/** The `fileMutationGuard` for chat's file tools: runs under the file's lock, just before the write. */
export const approvedFileEditGuard: FileMutationGuard = async (call: FileMutationGuardCall) => {
  const callId = ownField(call, "toolCallId");
  const entry = typeof callId === "string" ? held.get(callId) : undefined;
  if (entry === undefined) return undefined;
  if (entry.edit.path !== call.path) {
    // The approved call names another file than the one that is about to change: nothing was shown for it.
    held.delete(callId as string);
    return fileChangedSinceApprovalReason(call.path);
  }
  if (entry.shownSha256 === undefined && entry.edit.undo === undefined) return undefined;
  const current = await readOrMissing(entry.edit.read, call.path);
  if (
    entry.shownSha256 !== undefined &&
    (current === null ? null : sha256(current)) !== entry.shownSha256
  ) {
    held.delete(callId as string);
    return fileChangedSinceApprovalReason(call.path);
  }
  if (entry.edit.undo === undefined) {
    // Nothing left to settle: drop it here, since not every runtime installs the settling middleware.
    held.delete(callId as string);
    return undefined;
  }
  entry.before = current;
  return undefined;
};

/** Settles a held edit: records its `/undo` entry when the call succeeded and the file holds the write. */
export async function settleApprovedFileEdit(callId: string, ok: boolean): Promise<void> {
  const entry = held.get(callId);
  if (entry === undefined) return;
  held.delete(callId);
  const undo = entry.edit.undo;
  if (!ok || undo === undefined || entry.before === undefined) return;
  const landed = await readOrMissing(entry.edit.read, entry.edit.path);
  if (landed === null || landed === entry.before) return;
  if (undo.after !== undefined && landed !== undo.after) return;
  undo.record(entry.edit.path, entry.before, landed, callId);
}

/** Runtime middleware that settles held approved edits when their call returns. */
export function createApprovedFileEditMiddleware(): RuntimeMiddleware {
  return {
    name: "approved-file-edit",
    async afterTool(result, context) {
      try {
        await settleApprovedFileEdit(context.call.id, result.ok);
      } catch {
        // Undo bookkeeping must never fail the tool call.
      }
      return undefined;
    },
  };
}
