// Which files Studio may read and write as a node's code: one concern. Only a JavaScript or TypeScript source file of
// at most STUDIO_SOURCE_LIMIT_BYTES inside the project folder, reached without a symbolic link below the project folder
// (a link can point anywhere, so none is followed, even one that points back inside), with no second name (a hard link
// may be a file outside the project under another name), and never in a dependency, VCS or Studio folder. The project
// folder itself is compared by its real path, so a project opened through a linked folder (macOS's /var is
// /private/var) is still itself. A file that is not there throws the file system's ENOENT, whatever its name: that is
// checked before the name's extension, so a caller trying candidate names (locate.ts) can go on to the next one. A
// read-only file (no write bit in its mode) is read, never written over. Refusals name a file by its path in the
// project, never by where it is on this machine.

import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { StudioProtocolError, STUDIO_SOURCE_LIMIT_BYTES } from "@omega/studio-protocol";

const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** Folders that hold no code of the project's own (the watcher skips them too). */
const NEVER = new Set(["node_modules", ".git", ".hg", ".svn", ".omega"]);

export interface StudioGuardedSource {
  /** The file's real path (inside the project's real folder). */
  readonly real: string;
  /** The path relative to the project folder, with `/` separators (what the page shows). */
  readonly relative: string;
  readonly mode: number;
  readonly size: number;
}

/** Checks `file` (absolute, or relative to `root`) for reading or writing as code; throws a refusal in words. */
export async function guardStudioSource(root: string, file: string): Promise<StudioGuardedSource> {
  // No file has such a name; the file system's own error for it would show where the project is on this machine.
  if (file.includes("\0")) throw new StudioProtocolError("source_not_editable", "Studio opens no file whose name holds a NUL character.", 422);
  const realRoot = await realpath(root);
  const lexical = path.resolve(root, file);
  // Compare under the real root: a file named through the linked form of the project folder is the same file.
  const base = isInside(path.resolve(root), lexical) ? path.resolve(root) : isInside(realRoot, lexical) ? realRoot : undefined;
  // Outside the project: named by its file name only (where it is on this machine is not the page's to show).
  if (base === undefined) throw outside(path.basename(lexical), "it is outside the project folder");
  const relative = path.relative(base, lexical);
  const parts = relative.split(path.sep);
  if (relative === "" || parts.some((part) => part === "..")) throw outside(path.basename(lexical), "it is outside the project folder");
  const banned = parts.slice(0, -1).find((part) => NEVER.has(part));
  if (banned !== undefined) throw outside(posix(relative), `it is inside ${banned}, which is not the project's own code`);
  // Every step below the project folder, the file included: none may be a link (a missing one throws ENOENT here).
  let at = base;
  let last: Stats | undefined;
  for (const part of parts) {
    at = path.join(at, part);
    const stats = await lstat(at);
    if (stats.isSymbolicLink()) throw outside(posix(relative), `${posix(path.relative(base, at))} is a symbolic link, and Studio follows none`);
    last = stats;
  }
  if (!SOURCE.test(lexical)) {
    throw new StudioProtocolError("source_not_editable", `Studio edits JavaScript and TypeScript files only; ${posix(relative)} is neither`, 422,
      { file: posix(relative) });
  }
  if (last === undefined || !last.isFile()) {
    throw new StudioProtocolError("source_not_editable", `${posix(relative)} is not a regular file`, 422, { file: posix(relative) });
  }
  // A second name (a hard link) can be a file outside the project: Studio cannot tell where, so it opens none.
  if (last.nlink > 1) throw outside(posix(relative), "it is a hard link (the same file has another name, perhaps outside the project)");
  const real = await realpath(lexical);
  if (!isInside(realRoot, real)) throw outside(posix(relative), "its real path is outside the project folder");
  const stats = await lstat(real);
  if (stats.size > STUDIO_SOURCE_LIMIT_BYTES) {
    throw new StudioProtocolError("source_too_large", `${posix(relative)} is ${stats.size} bytes; Studio edits files of at most ${STUDIO_SOURCE_LIMIT_BYTES}`, 413,
      { file: posix(relative), size: stats.size });
  }
  return { real, relative: posix(relative), mode: stats.mode & 0o7777, size: stats.size };
}

/**
 * Throws unless the file may be written over: a file whose mode lets no one write it is read-only on purpose, and an
 * editor asks before writing over one; Studio does not, so it refuses in words (the mode is read by the guard).
 */
export function assertStudioSourceWritable(guarded: StudioGuardedSource): void {
  if ((guarded.mode & 0o222) === 0) {
    throw new StudioProtocolError("source_not_editable",
      `${guarded.relative} is read-only on this machine, so Studio does not write over it; make it writable, then save again.`, 422, { file: guarded.relative });
  }
}

/** Plain words for the file-system failures a read or write of code meets; any other is named by its code. */
const REASONS: Readonly<Record<string, string>> = {
  EACCES: "permission denied", EPERM: "permission denied", EROFS: "the disk is read-only", ENOSPC: "the disk is full", EBUSY: "the file is busy"
};
/** The temporary name a save writes before its rename (write.ts): named as the file it saves. */
const SAVING = /^\.(.+)\.omega-studio-[0-9a-f]+\.tmp$/;

/**
 * A failure while reading or writing a node's code, as the page may show it: a file-system error names its file by its
 * path in the project (by its file name when it is elsewhere), never by where it is on this machine. A refusal already
 * in words, or an error that is not the file system's, is returned as it is.
 */
export async function studioSourceFailure(root: string, error: unknown): Promise<unknown> {
  if (error instanceof StudioProtocolError) return error;
  const failure = error as { readonly code?: unknown; readonly path?: unknown } | null;
  if (typeof failure?.code !== "string") return error;
  const file = typeof failure.path === "string" ? await projectName(root, failure.path) : undefined;
  const details = file === undefined ? undefined : { file };
  if (failure.code === "ENOENT" || failure.code === "ENOTDIR") {
    return new StudioProtocolError("not_found", `${file ?? "This step's code"} is not there now; omega dev may be loading a change to it.`, 404, details);
  }
  return new StudioProtocolError("source_not_editable", `Studio could not use ${file ?? "this step's code"}: ${REASONS[failure.code] ?? failure.code}.`, 422, details);
}

async function projectName(root: string, file: string): Promise<string> {
  const saving = SAVING.exec(path.basename(file));
  const named = saving === null ? path.resolve(file) : path.join(path.dirname(path.resolve(file)), saving[1]!);
  const roots = [path.resolve(root), await realpath(root).catch(() => path.resolve(root))];
  const base = roots.find((folder) => isInside(folder, named));
  return base === undefined ? path.basename(named) : posix(path.relative(base, named));
}

function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function posix(relative: string): string {
  return relative.split(path.sep).join("/");
}

function outside(file: string, why: string): StudioProtocolError {
  return new StudioProtocolError("source_outside_project", `Studio does not open ${file}: ${why}.`, 403, { file });
}
