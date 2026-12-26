/**
 * @module sandbox-read-only-restore
 *
 * Puts `antiLeak.readOnlyPaths` back the way they were when no kernel rule kept a command from
 * writing them.
 *
 * ## Why this module exists
 *
 * `readOnlyPaths` promises that a worker "cannot rewrite the validator before grading". Where the
 * kernel enforces it (a confined macOS command, a `:ro` bind mount in a container) the write fails.
 * Everywhere else (`confineShell: "off"`, Linux, a path a container mount could not cover) a command
 * can write the path, and the sandbox used to notice afterwards and leave the change in place. With
 * this module it keeps a copy of each read-only path before the command and restores it after,
 * so the change does not survive the command.
 *
 * ## Limits, stated
 *
 * - The copy is taken before each command, in memory, up to {@link SANDBOX_READ_ONLY_COPY_LIMIT_BYTES}
 *   of file contents per command. A larger set of read-only paths is detected, not restored.
 * - What the command started ends before the restore. On Linux a subreaper ends every process it started (under
 *   Landlock ABI 6+ confinement all at once, so a fork chain cannot outrun it), and when that cannot be confirmed the
 *   run raises a violation. Elsewhere its process group and the command's token (`SANDBOX_COMMAND_TOKEN_ENV`) find
 *   them; one that escapes both can still write, and only a kernel rule (confinement, a container) stops that.
 * - A restore never follows a link the command planted: when a directory between the root and the
 *   path was replaced by a link or a file, the restore stops and says so.
 * - The change may be another program's. The restore works in place: what is as it was is not touched, a changed file is
 *   replaced in one step once its copy is written, and what cannot be removed stays where it is and is named.
 */
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** So many characters of a path are named in an error, from its end. */
const NAME_MAX = 60;
/** The most file bytes copied before one command: 64 MiB. */
export const SANDBOX_READ_ONLY_COPY_LIMIT_BYTES = 64 * 1024 * 1024;

/** One entry of a copied tree, relative to the read-only path itself (`""` is the path). */
interface CopiedEntry {
  /** The entry's path relative to the read-only path; `""` is the path itself. */
  readonly relative: string;
  /** What it was; a socket, FIFO or device is not copied. */
  readonly kind: "file" | "directory" | "symlink";
  /** Its permission bits. */
  readonly mode: number;
  /** A file's bytes. */
  readonly content?: Buffer;
  /** A link's target, as written. */
  readonly link?: string;
}

/** An entry as the restore sees it: a copied one, or a socket, FIFO or device, which is left alone while it is there. */
type RestoredEntry = CopiedEntry | { readonly relative: string; readonly kind: "other"; readonly mode: number };

/** The sockets, FIFOs and devices of a copied tree, by its entries. They are no part of the copy. */
const notCopied = new WeakMap<readonly CopiedEntry[], readonly RestoredEntry[]>();

/** Which file on the disk an entry was, and how many names it had: with a second name it can be written from outside. */
const onDisk = new WeakMap<CopiedEntry, string>();
const placeOnDisk = (info: { readonly dev: number; readonly ino: number; readonly nlink: number }): string => `${info.dev}:${info.ino}:${info.nlink}`;

/** A read-only path as it was before a command: its entries, or `missing`, or too large to copy. */
export type SandboxReadOnlyCopy =
  /** The entries, and the file bytes they hold. */
  | { readonly kind: "copied"; readonly entries: readonly CopiedEntry[]; readonly bytes: number }
  | { readonly kind: "missing" }
  | { readonly kind: "too-large"; readonly bytes: number }
  | { readonly kind: "unreadable"; readonly error: string };

/**
 * Copies `target` (a file, a directory tree, or a link, never followed) into memory, sharing
 * `budget.remaining` bytes of file content across the calls of one command.
 */
export async function copyReadOnlyPath(target: string, budget: { remaining: number }): Promise<SandboxReadOnlyCopy> {
  const entries: CopiedEntry[] = [];
  const others: RestoredEntry[] = [];
  let bytes = 0;
  const walk = async (absolute: string, relative: string): Promise<"ok" | "too-large"> => {
    const info = await lstat(absolute);
    const mode = info.mode & 0o7777;
    if (info.isSymbolicLink()) {
      entries.push({ relative, kind: "symlink", mode, link: await readlink(absolute) });
      return "ok";
    }
    if (info.isDirectory()) {
      entries.push({ relative, kind: "directory", mode });
      const names = (await readdir(absolute)).sort();
      for (const name of names) {
        if ((await walk(path.join(absolute, name), relative === "" ? name : path.join(relative, name))) === "too-large") return "too-large";
      }
      return "ok";
    }
    if (info.isFile()) {
      bytes += info.size;
      if (info.size > budget.remaining) return "too-large";
      const content = await readFile(absolute);
      budget.remaining -= content.length;
      const entry: CopiedEntry = { relative, kind: "file", mode, content };
      onDisk.set(entry, placeOnDisk(info));
      entries.push(entry);
      return "ok";
    }
    // It is left alone while it is there; it is not recreated.
    others.push({ relative, kind: "other", mode });
    return "ok";
  };
  try {
    if ((await walk(target, "")) === "too-large") return { kind: "too-large", bytes };
    notCopied.set(entries, others);
    return { kind: "copied", entries, bytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && entries.length === 0) return { kind: "missing" };
    return { kind: "unreadable", error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Puts `target` back as `copy` recorded it: removes what was not there (a link the command planted is removed, never
 * followed), and writes back what is gone or different, with its mode. Something that cannot be removed or written back,
 * such as what belongs to another user, does not stop the rest. Throws, naming why, when anything is not as it was, when
 * the copy is not usable, or when a directory between `root` and `target` is no longer a real directory.
 */
export async function restoreReadOnlyPath(root: string, target: string, copy: SandboxReadOnlyCopy): Promise<void> {
  if (copy.kind === "too-large") {
    throw new Error(`its copy was not kept: ${copy.bytes} bytes is more than the ${SANDBOX_READ_ONLY_COPY_LIMIT_BYTES}-byte restore limit`);
  }
  if (copy.kind === "unreadable") throw new Error(`it could not be copied before the command: ${copy.error}`);
  await assertRealDirectoriesBetween(root, path.dirname(target));
  const [top, ...below]: RestoredEntry[] = copy.kind === "missing" ? [] : [...copy.entries, ...(notCopied.get(copy.entries) ?? [])];
  if (top === undefined) return await removeTree(target);
  const inside = new Map<string, RestoredEntry[]>();
  for (const entry of below) {
    const above = path.dirname(entry.relative);
    const parent = above === "." ? "" : above;
    const siblings = inside.get(parent);
    if (siblings === undefined) inside.set(parent, [entry]);
    else siblings.push(entry);
  }
  const failed: { readonly at: string; readonly error: unknown }[] = [];
  const attempt = async (at: string, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      failed.push({ at: path.relative(root, at), error });
    }
  };
  const putBack = async (entry: RestoredEntry): Promise<void> => {
    const at = path.join(target, entry.relative);
    if (entry.kind !== "directory") return await putBackEntry(at, entry);
    const now = await whatStandsAt(at);
    if (now?.isDirectory() !== true) {
      await removeTree(at);
      await mkdir(at, { mode: 0o700 });
    } else if ((now.mode & 0o700) !== 0o700) {
      // Another user's folder keeps its mode. Where something in it has to change, that step fails and is named.
      await chmod(at, 0o700).catch(() => undefined);
    }
    const children = inside.get(entry.relative) ?? [];
    const names = new Set(children.map((child) => path.basename(child.relative)));
    // What was not there goes first: on a disk that ignores case, a renamed file has both names. A name need not be text.
    for (const name of await readdir(at, { encoding: "buffer" })) {
      const extra = Buffer.concat([Buffer.from(at + path.sep), name]);
      if (!names.has(name.toString())) await attempt(extra.toString(), () => removeTree(extra));
    }
    for (const child of children) await attempt(path.join(target, child.relative), () => putBack(child));
    // Its mode last, so a read-only directory does not block its own children.
    if (((await lstat(at)).mode & 0o7777) !== entry.mode) await chmod(at, entry.mode);
  };
  await putBack(top);
  const [first] = failed;
  if (first === undefined) return;
  const more = failed.length > 1 ? ` and ${failed.length - 1} more` : "";
  const name = first.at.length > NAME_MAX ? `…${first.at.slice(-NAME_MAX)}` : first.at; // the reason comes after it
  throw new Error(`not all of ${JSON.stringify(name)}${more} could be removed or written back, the rest is as before the command (${first.error instanceof Error ? first.error.message : String(first.error)})`);
}

/**
 * What stands at `at`, or `undefined` when nothing does. Any other failure is thrown: a disk that does not answer is no
 * reason to take away what may still be there.
 */
async function whatStandsAt(at: string): Promise<Stats | undefined> {
  try {
    return await lstat(at);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Puts one file or link back, unless it is as it was. The copy is written beside it and then takes its place in one step. */
async function putBackEntry(at: string, entry: RestoredEntry): Promise<void> {
  const now = await whatStandsAt(at);
  if (entry.kind === "other") {
    if (now !== undefined && !now.isFile() && !now.isDirectory() && !now.isSymbolicLink()) return;
    await removeTree(at); // what took its place was not there before
    throw new Error("a socket, pipe or device cannot be made again");
  }
  if (entry.kind === "symlink" && now?.isSymbolicLink() === true && (await readlink(at)) === entry.link) return;
  // The same text is not enough: a file that shares its place on the disk with another name could still be changed through that.
  if (entry.kind === "file" && now?.isFile() === true && onDisk.get(entry) === placeOnDisk(now) && (now.mode & 0o7777) === entry.mode && now.size === entry.content!.length && (await readFile(at)).equals(entry.content!)) return;
  const beside = path.join(path.dirname(at), `.omega-restore-${randomUUID()}`);
  let gone = false;
  try {
    if (entry.kind === "symlink") {
      await symlink(entry.link!, beside);
    } else {
      // `wx`: create only, never written through something that is there.
      await writeFile(beside, entry.content!, { flag: "wx", mode: 0o600 });
      await chmod(beside, entry.mode);
    }
    // A file or link gives way to the rename, a folder does not.
    if (now?.isDirectory() === true) {
      await removeTree(at);
      gone = true;
    }
    await rename(beside, at).catch(async (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") throw error;
      // Windows renames over no read-only file: it has to go first.
      await removeTree(at);
      gone = true;
      await rename(beside, at);
    });
  } catch (error) {
    // Its only copy stays when what stood there is gone already.
    if (gone) throw new Error(`its copy stands beside it as ${path.basename(beside)}: ${error instanceof Error ? error.message : String(error)}`);
    await rm(beside, { force: true });
    throw error;
  }
}

/** Every directory from `root` (exclusive) down to `directory` must exist and be a directory, not a link. */
async function assertRealDirectoriesBetween(root: string, directory: string): Promise<void> {
  const relative = path.relative(root, directory);
  if (relative === "") return;
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`${directory} is outside the root`);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const info = await whatStandsAt(current);
    if (info === undefined) {
      await mkdir(current, { mode: 0o755 });
      continue;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`${path.relative(root, current)} is no longer a directory (the command replaced it)`);
    }
  }
}

/** `rm -rf` that also clears directories the command made read-only. */
async function removeTree(target: string | Buffer): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw error;
    await makeWritable(target.toString());
    await rm(target, { recursive: true, force: true });
  }
}

async function makeWritable(target: string): Promise<void> {
  const info = await lstat(target).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) return;
  await chmod(target, 0o700).catch(() => undefined);
  for (const name of await readdir(target).catch(() => [] as string[])) await makeWritable(path.join(target, name));
}
