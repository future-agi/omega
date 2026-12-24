import { readFileSync } from "node:fs";
import { ownField } from "../own-fields.js";
import type { ChatEditDelta } from "./types.js";

/** A file's content for an `/undo` or `/redo` check: null when there is no file. */
export type EditHistoryFileState = string | null;

/** Why `/undo` or `/redo` left a file alone, or undefined when the file is as the entry expects. */
export function editHistoryConflict(
  command: "undo" | "redo",
  delta: ChatEditDelta,
  current: EditHistoryFileState,
): string | undefined {
  const expected = command === "undo" ? delta.after : delta.before;
  if (current === expected) return undefined;
  return command === "undo"
    ? "file changed since this edit, not undoing"
    : "file changed since the undo, not redoing";
}

/** True when a read failed because the path is not a file (so the file is missing, not unreadable). */
export function isMissingFileError(error: unknown): boolean {
  const code = error instanceof Error ? ownField(error, "code") : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  return error instanceof Error && /^(?:ENOENT\b|No such file or directory)/u.test(error.message);
}

/** Reads a file for an `/undo` or `/redo` check; a missing file is null, any other failure throws. */
export async function readEditHistoryFile(
  read: (path: string) => Promise<string> | string,
  path: string,
): Promise<EditHistoryFileState> {
  try {
    return await read(path);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

/** {@link readEditHistoryFile} for an absolute path on the local disk. */
export function readEditHistoryFileSync(absolutePath: string): EditHistoryFileState {
  try {
    return readFileSync(absolutePath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

/** One of the TUI's two edit histories: structured file writes, or a turn's diffs. */
export type EditHistoryStack = "structured" | "turn";

/**
 * Which history `/undo` or `/redo` tries first, then second, given the order number of each history's top entry
 * (undefined: that history is empty). Undo takes the newest edit, redo the one undone last (the oldest top).
 */
export function editHistoryStackOrder(
  command: "undo" | "redo",
  structuredTopSeq: number | undefined,
  turnTopSeq: number | undefined,
): readonly EditHistoryStack[] {
  if (structuredTopSeq === undefined) return turnTopSeq === undefined ? [] : ["turn"];
  if (turnTopSeq === undefined) return ["structured"];
  const structuredFirst =
    command === "undo" ? structuredTopSeq > turnTopSeq : structuredTopSeq < turnTopSeq;
  return structuredFirst ? ["structured", "turn"] : ["turn", "structured"];
}
