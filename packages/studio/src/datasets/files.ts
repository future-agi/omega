// Where local datasets and experiments are kept: one concern. In the dev store's sidecars, in a folder per
// kind (`.omega/studio/datasets/scopes/<key hash>/<name>.jsonl` for the default store; `<database>.sidecars/` otherwise), with its runs
// and never leave the machine. A dev store held only in memory keeps them in memory too: nothing is
// written anywhere. Writes that replace a file go through a temporary file and a rename, so a reader never
// sees half of one.

import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { StudioDevStore } from "../store/dev-store.js";

/** A folder of named text files (`<name><extension>`), on disk or in memory. */
export interface StudioLocalFiles {
  /** The folder, or null when the files are kept in memory only. */
  readonly location: string | null;
  /** The file a name is kept in, or null in memory. */
  fileOf(name: string): string | null;
  /** Every name, sorted. */
  names(): string[];
  read(name: string): { readonly text: string; readonly updatedAt: string | null } | undefined;
  /** Adds one line (a newline is put before it when the file does not end in one); makes the file when new. */
  appendLine(name: string, line: string): void;
  /** Adds the lines in one write, so a failure leaves none of them; as `appendLine` otherwise. */
  appendLines(name: string, lines: readonly string[]): void;
  /** Replaces the whole file. */
  write(name: string, text: string): void;
  remove(name: string): void;
  /** The files of a sub-folder (`scopes/<segment>/`), a separate namespace; in memory, a separate map. */
  scoped(segment: string): StudioLocalFiles;
  /**
   * Moves a file into another folder of files by rename, after flushing it to disk: nothing is deleted before the new file
   * exists. "exists" (and nothing moved) when the target already has that name.
   */
  moveTo(name: string, target: StudioLocalFiles): "moved" | "exists";
}

/** The folder `kind` (such as "datasets") belonging to this dev store; null for a store in memory. */
export function studioLocalFolder(devStore: Pick<StudioDevStore, "location">, kind: string): string | null {
  return devStore.location === ":memory:" ? null : path.join(studioSidecarRoot(devStore.location), kind);
}

/**
 * Custom stores each get `<database>.sidecars/`, not their parent's shared folders. Resolve directory aliases
 * even before the database exists, so opening it later does not change its sidecar identity. Only the canonical
 * default `.omega/studio/studio.sqlite` keeps the legacy folders: no copying, merging or claiming custom data.
 */
export function studioSidecarRoot(location: string): string {
  const canonical = canonicalPath(path.resolve(location));
  const directory = path.dirname(canonical);
  const isDefault = path.basename(canonical) === "studio.sqlite" && path.basename(directory) === "studio"
    && path.basename(path.dirname(directory)) === ".omega";
  return isDefault ? directory : `${canonical}.sidecars`;
}

function canonicalPath(location: string): string {
  try { return realpathSync(location); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(location);
    if (parent === location) throw error;
    return path.join(canonicalPath(parent), path.basename(location));
  }
}

export function studioLocalFiles(folder: string | null, extension: string): StudioLocalFiles {
  return folder === null ? new MemoryFiles() : new DiskFiles(folder, extension);
}

class DiskFiles implements StudioLocalFiles {
  constructor(readonly location: string, private readonly extension: string) {}

  fileOf(name: string): string { return path.join(this.location, `${name}${this.extension}`); }

  names(): string[] {
    if (!existsSync(this.location)) return [];
    return readdirSync(this.location).filter((file) => file.endsWith(this.extension) && !file.startsWith("."))
      .map((file) => file.slice(0, -this.extension.length)).sort();
  }

  read(name: string): { readonly text: string; readonly updatedAt: string | null } | undefined {
    const file = this.fileOf(name);
    if (!existsSync(file)) return undefined;
    return { text: readFileSync(file, "utf8"), updatedAt: statSync(file).mtime.toISOString() };
  }

  appendLine(name: string, line: string): void { this.appendLines(name, [line]); }

  appendLines(name: string, lines: readonly string[]): void {
    mkdirSync(this.location, { recursive: true });
    const current = this.read(name)?.text ?? "";
    appendFileSync(this.fileOf(name), `${current === "" || current.endsWith("\n") ? "" : "\n"}${lines.map((line) => `${line}\n`).join("")}`, "utf8");
  }

  write(name: string, text: string): void {
    mkdirSync(this.location, { recursive: true });
    const file = this.fileOf(name);
    const temporary = path.join(this.location, `.${name}${this.extension}.${process.pid}.tmp`);
    writeFileSync(temporary, text, "utf8");
    renameSync(temporary, file);
  }

  remove(name: string): void { rmSync(this.fileOf(name), { force: true }); }

  scoped(segment: string): StudioLocalFiles { return new DiskFiles(path.join(this.location, "scopes", segment), this.extension); }

  moveTo(name: string, target: StudioLocalFiles): "moved" | "exists" {
    const to = target.fileOf(name);
    if (to === null) throw new Error("A file moves only between folders on disk");
    if (existsSync(to)) return "exists";
    const from = this.fileOf(name);
    const descriptor = openSync(from, "r");
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    mkdirSync(path.dirname(to), { recursive: true });
    renameSync(from, to);
    try {
      const directory = openSync(path.dirname(to), "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } catch { /* a directory that cannot be flushed (some platforms) still holds the renamed file */ }
    return "moved";
  }
}

class MemoryFiles implements StudioLocalFiles {
  readonly location = null;
  private readonly files = new Map<string, { text: string; updatedAt: string }>();

  fileOf(): null { return null; }
  names(): string[] { return [...this.files.keys()].sort(); }
  read(name: string): { readonly text: string; readonly updatedAt: string | null } | undefined { return this.files.get(name); }

  appendLine(name: string, line: string): void { this.appendLines(name, [line]); }

  appendLines(name: string, lines: readonly string[]): void {
    const current = this.files.get(name)?.text ?? "";
    this.write(name, `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}${lines.map((line) => `${line}\n`).join("")}`);
  }

  write(name: string, text: string): void { this.files.set(name, { text, updatedAt: new Date().toISOString() }); }
  remove(name: string): void { this.files.delete(name); }

  private readonly children = new Map<string, MemoryFiles>();
  scoped(segment: string): StudioLocalFiles {
    let child = this.children.get(segment);
    if (child === undefined) { child = new MemoryFiles(); this.children.set(segment, child); }
    return child;
  }

  moveTo(): "moved" | "exists" { throw new Error("Files held in memory have no old layout to move"); }
}

/** A lock older than this is abandoned (its server stopped while holding it), in milliseconds. */
const FILE_LOCK_STALE_MS = 30_000;

/**
 * Runs `operation` while holding `<file>.lock`, a file made with O_EXCL, so every `omega dev` server on the same folder
 * makes its read-then-write of that file one at a time: another server's change can never land between this one's read
 * and its write. It waits by blocking this thread between polls, so `operation` must be short and synchronous. A lock
 * whose process has exited, or older than 30 s, is taken over; one still held after `timeoutMs` is an error.
 */
export function withStudioFileLock<T>(file: string, operation: () => T, timeoutMs = 10_000): T {
  const lock = `${file}.lock`;
  const owner = `${String(process.pid)} ${randomUUID()}\n`;
  mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let delay = 2; ; delay = Math.min(delay * 2, 50)) {
    try {
      writeFileSync(lock, owner, { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (studioLockIsAbandoned(lock)) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${String(timeoutMs)} ms waiting for ${lock}: another omega dev server is changing this file.`);
    }
    Atomics.wait(pause, 0, 0, delay);
  }
  try {
    return operation();
  } finally {
    // Remove only this call's lock, never one another server took over after declaring this one abandoned.
    let current: string | undefined;
    try { current = readFileSync(lock, "utf8"); } catch { current = undefined; }
    if (current === owner) rmSync(lock, { force: true });
  }
}

function studioLockIsAbandoned(lock: string): boolean {
  let content: string, modified: number;
  try {
    content = readFileSync(lock, "utf8");
    modified = statSync(lock).mtimeMs;
  } catch {
    return false; // released meanwhile: try again
  }
  if (Date.now() - modified > FILE_LOCK_STALE_MS) return true;
  const pid = Number.parseInt(content, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "EPERM";
  }
}
