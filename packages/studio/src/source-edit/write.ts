// Writing a project file for Studio, and taking a write back: one concern. A write never leaves a half-written file: the
// new text goes to a temporary file in the same folder (a name the watcher ignores, `.tmp`), is flushed to disk, keeps
// the file's mode, and is renamed over the file in one step; the rename is the one change `omega dev` reloads on. Each
// write keeps what it replaced, so undo can put it back, but only while the file is still exactly that write: an edit
// made since (in your editor) is never overwritten. What undo can restore lives for this omega dev's life only. Studio's
// own writes to one file take turns (studioSourceTurn): the check that the file is unchanged and the write that relies
// on it happen with no other Studio write in between, so two saves read at the same hash (two tabs) are one save and
// one "changed since Studio read it", never two successes of which one is lost. A file written with CRLF only keeps CRLF
// (withFileLineEndings).

import { createHash, randomBytes } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { StudioSourceUndo } from "@omega/studio-protocol";

/** `sha256:<hex>` of a file's bytes. */
export function studioSourceHash(bytes: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** The file's text and the hash of its bytes, as they are on disk now. */
export async function readStudioSource(real: string): Promise<{ readonly content: string; readonly hash: string }> {
  const bytes = await readFile(real);
  return { content: bytes.toString("utf8"), hash: studioSourceHash(bytes) };
}

/**
 * The text a save writes over a file written with CRLF line endings only (Windows, git's autocrlf): every line break in
 * it as CRLF, so a save from an editor that gives line breaks as LF (CodeMirror, a text area) never leaves the file
 * with two kinds of line ending. Any other file is written as it was sent.
 */
export function withFileLineEndings(before: string, after: string): string {
  const crlfOnly = before.includes("\r\n") && !/(^|[^\r])\n/.test(before);
  return crlfOnly ? after.replace(/\r?\n/g, "\r\n") : after;
}

/** Writes `content` over `real` atomically, keeping `mode`; returns the new hash. */
export async function writeStudioSourceAtomically(real: string, content: string, mode: number): Promise<string> {
  const bytes = Buffer.from(content, "utf8");
  const temp = path.join(path.dirname(real), `.${path.basename(real)}.omega-studio-${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temp, "wx", mode);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  try { await rename(temp, real); } catch (error) { await rm(temp, { force: true }); throw error; }
  return studioSourceHash(bytes);
}

interface UndoStep {
  /** What the write replaced. */
  readonly before: string;
  /** The file's hash right after the write: undo applies only while the file still has it. */
  readonly hash: string;
  readonly savedAt: string;
}

/** The last writes per file (newest last), at most UNDO_DEPTH of them. */
const UNDO_DEPTH = 20;

export class StudioSourceUndoStack {
  private readonly steps = new Map<string, UndoStep[]>();

  push(real: string, step: UndoStep): void {
    const list = this.steps.get(real) ?? [];
    list.push(step);
    if (list.length > UNDO_DEPTH) list.shift();
    this.steps.set(real, list);
  }

  /** What undo would restore now, only while the file is still that write (`hash` is the file's hash now). */
  top(real: string, hash: string): UndoStep | undefined {
    const step = this.steps.get(real)?.at(-1);
    return step !== undefined && step.hash === hash ? step : undefined;
  }

  /** The newest write, whatever the file holds now (to say why undo is refused). */
  newest(real: string): UndoStep | undefined {
    return this.steps.get(real)?.at(-1);
  }

  pop(real: string): void {
    this.steps.get(real)?.pop();
  }

  /** What the page is told undo can do for a file whose hash is `hash`. */
  view(real: string, hash: string): StudioSourceUndo | null {
    const step = this.top(real, hash);
    return step === undefined ? null : { hash: step.hash, savedAt: step.savedAt };
  }
}

const stacks = new WeakMap<object, StudioSourceUndoStack>();

/** One undo stack per server (keyed by its store, which lives as long as the server). */
export function studioSourceUndo(owner: object): StudioSourceUndoStack {
  let stack = stacks.get(owner);
  if (stack === undefined) { stack = new StudioSourceUndoStack(); stacks.set(owner, stack); }
  return stack;
}

const turns = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Runs `work` when no other Studio read-check-write of the file `real` is running for this server (`owner`, its store),
 * after the ones already waiting, in order. A failed turn does not stop the next.
 */
export function studioSourceTurn<T>(owner: object, real: string, work: () => Promise<T>): Promise<T> {
  let queue = turns.get(owner);
  if (queue === undefined) { queue = new Map(); turns.set(owner, queue); }
  const before = queue.get(real) ?? Promise.resolve();
  const run = before.then(work);
  const after = run.then(() => undefined, () => undefined);
  queue.set(real, after);
  void after.then(() => { if (queue!.get(real) === after) queue!.delete(real); });
  return run;
}
