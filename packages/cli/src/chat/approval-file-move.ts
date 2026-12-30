import type { JsonObject, LocalSandbox } from "@omega/core";
import { ownField } from "../own-fields.js";
import { stringField } from "./utils.js";

/** Largest file whose content the move-overwrite card shows. */
export const FILE_MOVE_PREVIEW_MAX_BYTES = 1024 * 1024;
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

/** Reads a file for the card: text only when it round-trips byte-for-byte and fits the cap. */
async function snapshotFile(sandbox: LocalSandbox, filePath: string): Promise<FileSnapshot> {
  if (typeof sandbox.readFileBytes !== "function") return { kind: "opaque" };
  let bytes: Uint8Array;
  try {
    bytes = await sandbox.readFileBytes(filePath, FILE_MOVE_PREVIEW_MAX_BYTES + 1);
  } catch (error) {
    // Only a path that is not a file means nothing is replaced; any other refusal (permissions,
    // anti-leak) may still be overwritten by the move, so it gets the strict card.
    return isNotAFile(error) ? { kind: "missing" } : { kind: "opaque" };
  }
  if (bytes.byteLength > FILE_MOVE_PREVIEW_MAX_BYTES) return { kind: "opaque" };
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
  return destination.kind === "text"
    ? { target, destinationPreview: clipPreview(destination.text) }
    : { target };
}

async function sameFile(sandbox: LocalSandbox, from: string, to: string): Promise<boolean> {
  if (typeof sandbox.realPath !== "function") return false;
  try {
    return (await sandbox.realPath(from)) === (await sandbox.realPath(to));
  } catch {
    return false;
  }
}

/**
 * The card body: what is replaced, its current content, and whether `/undo` can bring it back. `undoAvailable` comes
 * from the chat's edit history (edit-history-recorder.ts `undoKeeps`), which keeps the files of a move.
 */
export function fileMoveOverwriteDetail(
  plan: FileMoveOverwritePlan,
  undoAvailable: boolean,
): string {
  const { to, copy } = plan.target;
  const lines = [`${to} already exists and will be replaced.`];
  lines.push(
    plan.destinationPreview !== undefined
      ? `current content of ${to}:\n${plan.destinationPreview}`
      : `${to} is binary, unreadable or larger than ${FILE_MOVE_PREVIEW_MAX_BYTES / (1024 * 1024)} MiB; its content is not shown.`,
  );
  lines.push(
    undoAvailable
      ? copy
        ? `/undo restores ${to}.`
        : `/undo restores the source and ${to}.`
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
