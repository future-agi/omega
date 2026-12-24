import type { JsonObject, LocalSandbox, RuntimeMiddleware } from "@omega/core";
import { ownField } from "../own-fields.js";
import type { ChatEditDelta } from "./types.js";
import { stringField } from "./utils.js";

/** Largest file the move-overwrite undo snapshot keeps in memory. */
export const FILE_MOVE_UNDO_MAX_BYTES = 1024 * 1024;
const PREVIEW_MAX_LINES = 12;
const PREVIEW_MAX_CHARS = 1200;

export interface FileMoveOverwriteTarget {
  readonly from: string;
  readonly to: string;
  readonly copy: boolean;
}

/** A `file_move` call that asks to replace its destination, else undefined. */
export function fileMoveOverwriteTarget(args: JsonObject): FileMoveOverwriteTarget | undefined {
  if (ownField(args, "overwrite") !== true) return undefined;
  const from = stringField(args, "from");
  const to = stringField(args, "to");
  if (from === undefined || to === undefined || from.length === 0 || to.length === 0)
    return undefined;
  return { from, to, copy: ownField(args, "copy") === true };
}

type FileSnapshot =
  | { readonly kind: "missing" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "opaque" };

/** Reads a file for an undo snapshot: text only when it round-trips byte-for-byte and fits the cap. */
async function snapshotFile(sandbox: LocalSandbox, filePath: string): Promise<FileSnapshot> {
  if (typeof sandbox.readFileBytes !== "function") return { kind: "opaque" };
  let bytes: Uint8Array;
  try {
    bytes = await sandbox.readFileBytes(filePath, FILE_MOVE_UNDO_MAX_BYTES + 1);
  } catch (error) {
    // Only a path that is not a file means nothing is replaced; any other refusal (permissions,
    // anti-leak) may still be overwritten by the move, so it gets the strict card.
    return isNotAFile(error) ? { kind: "missing" } : { kind: "opaque" };
  }
  if (bytes.byteLength > FILE_MOVE_UNDO_MAX_BYTES) return { kind: "opaque" };
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return Buffer.from(text, "utf8").equals(Buffer.from(bytes))
      ? { kind: "text", text }
      : { kind: "opaque" };
  } catch {
    return { kind: "opaque" };
  }
}

function isNotAFile(error: unknown): boolean {
  const code = error instanceof Error ? ownField(error, "code") : undefined;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return true;
  return error instanceof Error && error.message.startsWith("No such file or directory");
}

export interface FileMoveOverwritePlan {
  readonly target: FileMoveOverwriteTarget;
  /** Clipped text of the file that will be replaced, or undefined when it is not text. */
  readonly destinationPreview?: string;
  /** The undo deltas, oldest first, when both files can be snapshotted; undefined when they cannot. */
  readonly deltas?: readonly ChatEditDelta[];
}

/**
 * Inspects an overwriting move before it runs. Undefined when the destination does not exist (nothing
 * is replaced, so the ordinary move card applies).
 */
export async function planFileMoveOverwrite(
  sandbox: LocalSandbox,
  target: FileMoveOverwriteTarget,
): Promise<FileMoveOverwritePlan | undefined> {
  const destination = await snapshotFile(sandbox, target.to);
  if (destination.kind === "missing") return undefined;
  // `a.txt` -> `./a.txt`, or `A.TXT` -> `a.txt` on a case-insensitive disk: nothing else is replaced.
  if (await sameFile(sandbox, target.from, target.to)) return undefined;
  const source = await snapshotFile(sandbox, target.from);
  const preview =
    destination.kind === "text" ? { destinationPreview: clipPreview(destination.text) } : {};
  if (destination.kind !== "text" || source.kind !== "text") return { target, ...preview };
  // `/undo` pops newest first: the source comes back before the replaced destination, so no step loses data.
  const deltas: ChatEditDelta[] = [
    { path: target.to, before: destination.text, after: source.text },
  ];
  if (!target.copy) deltas.push({ path: target.from, before: source.text, after: null });
  return { target, ...preview, deltas };
}

async function sameFile(sandbox: LocalSandbox, from: string, to: string): Promise<boolean> {
  if (typeof sandbox.realPath !== "function") return false;
  try {
    return (await sandbox.realPath(from)) === (await sandbox.realPath(to));
  } catch {
    return false;
  }
}

export interface PendingFileMoveUndo {
  readonly plan: FileMoveOverwritePlan;
  readonly sandbox: LocalSandbox;
  readonly record: (path: string, before: string | null, after: string | null) => void;
}

const PENDING_FILE_MOVE_UNDO_MAX = 32;
const pendingFileMoveUndo = new Map<string, PendingFileMoveUndo>();

/**
 * Holds an approved overwrite's undo deltas until its call settles: they reach the undo stack only
 * once `file_move` succeeded and the files show the move happened, so a refused or failed move
 * leaves no entry for `/undo` or `/redo`.
 */
export function holdFileMoveUndo(callId: string, pending: PendingFileMoveUndo): void {
  pendingFileMoveUndo.delete(callId);
  pendingFileMoveUndo.set(callId, pending);
  while (pendingFileMoveUndo.size > PENDING_FILE_MOVE_UNDO_MAX) {
    const oldest = pendingFileMoveUndo.keys().next().value;
    if (oldest === undefined) break;
    pendingFileMoveUndo.delete(oldest);
  }
}

/** Settles a held overwrite: records its undo deltas when the call succeeded and the move is on disk. */
export async function settleFileMoveUndo(callId: string, ok: boolean): Promise<void> {
  const pending = pendingFileMoveUndo.get(callId);
  if (pending === undefined) return;
  pendingFileMoveUndo.delete(callId);
  const deltas = pending.plan.deltas;
  if (
    !ok ||
    deltas === undefined ||
    !(await moveLanded(pending.sandbox, pending.plan.target, deltas))
  )
    return;
  for (const delta of deltas) pending.record(delta.path, delta.before, delta.after);
}

async function moveLanded(
  sandbox: LocalSandbox,
  target: FileMoveOverwriteTarget,
  deltas: readonly ChatEditDelta[],
): Promise<boolean> {
  const destination = await snapshotFile(sandbox, target.to);
  if (destination.kind !== "text" || destination.text !== deltas[0]?.after) return false;
  return target.copy || (await snapshotFile(sandbox, target.from)).kind === "missing";
}

/** Runtime middleware that settles held overwrite undo snapshots when their `file_move` call returns. */
export function createFileMoveUndoMiddleware(): RuntimeMiddleware {
  return {
    name: "file-move-overwrite-undo",
    async afterTool(result, context) {
      try {
        await settleFileMoveUndo(context.call.id, result.ok);
      } catch {
        // Undo bookkeeping must never fail the tool call.
      }
      return undefined;
    },
  };
}

/** The card body: what is replaced, its current content, and whether `/undo` can bring it back. */
export function fileMoveOverwriteDetail(
  plan: FileMoveOverwritePlan,
  undoAvailable: boolean,
): string {
  const { to, copy } = plan.target;
  const lines = [`${to} already exists and will be replaced.`];
  lines.push(
    plan.destinationPreview !== undefined
      ? `current content of ${to}:\n${plan.destinationPreview}`
      : `${to} is binary, unreadable or larger than ${FILE_MOVE_UNDO_MAX_BYTES / (1024 * 1024)} MiB; its content is not shown.`,
  );
  lines.push(
    undoAvailable && plan.deltas !== undefined
      ? copy
        ? `/undo restores ${to}.`
        : `/undo restores the source, then /undo again restores ${to}.`
      : `This cannot be undone: the replaced content of ${to} is lost.`,
  );
  return lines.join("\n");
}

function clipPreview(text: string): string {
  if (text.length === 0) return "(empty file)";
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  let shown = lines.slice(0, PREVIEW_MAX_LINES).join("\n");
  let clipped = lines.length > PREVIEW_MAX_LINES;
  if (shown.length > PREVIEW_MAX_CHARS) {
    shown = shown.slice(0, PREVIEW_MAX_CHARS);
    clipped = true;
  }
  return clipped ? `${shown}\n… (clipped)` : shown;
}
