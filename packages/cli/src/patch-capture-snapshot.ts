// Patch capture without git: copy the working tree into a private directory under the system temp directory (outside the
// worker's directory, which the worker can write) when the worker starts, diff it against the tree when the worker ends,
// and produce the same status / numstat / unified-diff inputs a git capture produces. Bounded in files and bytes;
// binary files are listed, never inlined. `.git`, `.omega` and `node_modules` are not part of the tree.
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runGitCapture, type GitWorkingTreePatchInputs } from "./code-worker-patch-capture-persistence.js";

export const SNAPSHOT_MAX_FILES = 20_000;
export const SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;
/** A text file longer than this many lines is diffed as one replaced block. */
const MAX_DIFF_LINES = 4_000;
const SKIPPED_DIRECTORIES = new Set([".git", ".omega", "node_modules"]);

export interface TreeSnapshot {
  readonly dir: string;
  /** The `--patch-base` value, kept as the capture's base label (`snapshot:<label>`). */
  readonly label: string;
  readonly files: number;
  readonly bytes: number;
}

export interface SnapshotPatchInputs {
  readonly statusPorcelain: string;
  readonly numstat: string;
  readonly diffText: string;
}

interface Walked { readonly relative: string; readonly size: number }

async function walk(root: string, limits: { readonly maxFiles: number; readonly maxBytes: number }): Promise<Walked[]> {
  const out: Walked[] = [];
  let bytes = 0;
  const visit = async (directory: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) await visit(full);
      } else if (entry.isFile()) {
        const size = (await lstat(full)).size;
        bytes += size;
        if (out.length + 1 > limits.maxFiles || bytes > limits.maxBytes) {
          throw new Error(`The working tree is larger than patch capture without git allows (${limits.maxFiles} files, ${limits.maxBytes} bytes); run inside a git work tree or capture a smaller directory.`);
        }
        out.push({ relative: path.relative(root, full).split(path.sep).join("/"), size });
      }
    }
  };
  await visit(root);
  return out;
}

/** Copies the tree into a new private directory (mode 0700) under the system temp directory, outside the worker's root. */
export async function takeTreeSnapshot(root: string, label: string, limits: { readonly maxFiles?: number; readonly maxBytes?: number } = {}): Promise<TreeSnapshot> {
  const files = await walk(root, { maxFiles: limits.maxFiles ?? SNAPSHOT_MAX_FILES, maxBytes: limits.maxBytes ?? SNAPSHOT_MAX_BYTES });
  const inside = path.relative(await realpath(root), await realpath(tmpdir()));
  if (inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside)) throw new Error("The system temp directory is inside --cwd, so the baseline copy would be one the worker can write; run from a directory that does not contain it, or inside a git work tree.");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-patch-snapshot-"));
  for (const file of files) {
    const target = path.join(dir, ...file.relative.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(root, ...file.relative.split("/")), target);
  }
  return { dir, label, files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) };
}

export async function removeTreeSnapshot(snapshot: TreeSnapshot): Promise<void> {
  await rm(snapshot.dir, { recursive: true, force: true });
}

const isBinary = (buffer: Buffer): boolean => buffer.subarray(0, 8192).includes(0) || buffer.toString("utf8").includes("�");

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Edit script of two line arrays as `[" ", line]`, `["-", line]`, `["+", line]`. */
function lineScript(before: string[], after: string[]): Array<[string, string]> {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore -= 1; endAfter -= 1; }
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  const middle: Array<[string, string]> = [];
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES || a.length * b.length > 4_000_000) {
    for (const line of a) middle.push(["-", line]);
    for (const line of b) middle.push(["+", line]);
  } else {
    const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { middle.push([" ", a[i]!]); i += 1; j += 1; }
      else if (table[i + 1]![j]! >= table[i]![j + 1]!) { middle.push(["-", a[i]!]); i += 1; }
      else { middle.push(["+", b[j]!]); j += 1; }
    }
    for (; i < a.length; i += 1) middle.push(["-", a[i]!]);
    for (; j < b.length; j += 1) middle.push(["+", b[j]!]);
  }
  return [...before.slice(0, start).map((line): [string, string] => [" ", line]), ...middle, ...before.slice(endBefore).map((line): [string, string] => [" ", line])];
}

function hunks(script: Array<[string, string]>, context = 3): string {
  const changed = script.flatMap(([kind], index) => (kind === " " ? [] : [index]));
  if (changed.length === 0) return "";
  const out: string[] = [];
  let index = 0;
  while (index < changed.length) {
    const first = Math.max(0, changed[index]! - context);
    let last = Math.min(script.length - 1, changed[index]! + context);
    let next = index + 1;
    while (next < changed.length && changed[next]! - context <= last + 1) { last = Math.min(script.length - 1, changed[next]! + context); next += 1; }
    index = next;
    const slice = script.slice(first, last + 1);
    const oldBefore = script.slice(0, first).filter(([kind]) => kind !== "+").length;
    const newBefore = script.slice(0, first).filter(([kind]) => kind !== "-").length;
    const oldCount = slice.filter(([kind]) => kind !== "+").length;
    const newCount = slice.filter(([kind]) => kind !== "-").length;
    out.push(`@@ -${oldCount === 0 ? oldBefore : oldBefore + 1},${oldCount} +${newCount === 0 ? newBefore : newBefore + 1},${newCount} @@`);
    for (const [kind, line] of slice) out.push(`${kind}${line}`);
  }
  return `${out.join("\n")}\n`;
}

/** The change from the snapshot to the tree now, as the inputs a git capture reads. */
export async function diffTreeAgainstSnapshot(root: string, snapshot: TreeSnapshot): Promise<SnapshotPatchInputs> {
  const limits = { maxFiles: SNAPSHOT_MAX_FILES, maxBytes: SNAPSHOT_MAX_BYTES };
  const now = await walk(root, limits);
  const then = await walk(snapshot.dir, limits);
  const nowSet = new Set(now.map((file) => file.relative));
  const thenSet = new Set(then.map((file) => file.relative));
  const paths = [...new Set([...nowSet, ...thenSet])].sort();
  const status: string[] = [];
  const numstat: string[] = [];
  const diff: string[] = [];
  for (const relative of paths) {
    const before = thenSet.has(relative) ? await readFile(path.join(snapshot.dir, ...relative.split("/"))) : undefined;
    const after = nowSet.has(relative) ? await readFile(path.join(root, ...relative.split("/"))) : undefined;
    if (before !== undefined && after !== undefined && before.equals(after)) continue;
    const code = before === undefined ? "??" : after === undefined ? " D" : " M";
    status.push(`${code} ${relative}`);
    const binary = (before !== undefined && isBinary(before)) || (after !== undefined && isBinary(after));
    const header = `diff --git a/${relative} b/${relative}\n${before === undefined ? "new file mode 100644\n" : after === undefined ? "deleted file mode 100644\n" : ""}`;
    if (binary) {
      numstat.push(`-\t-\t${relative}`);
      diff.push(`${header}Binary files ${before === undefined ? "/dev/null" : `a/${relative}`} and ${after === undefined ? "/dev/null" : `b/${relative}`} differ\n`);
      continue;
    }
    const script = lineScript(splitLines(before?.toString("utf8") ?? ""), splitLines(after?.toString("utf8") ?? ""));
    numstat.push(`${script.filter(([kind]) => kind === "+").length}\t${script.filter(([kind]) => kind === "-").length}\t${relative}`);
    diff.push(`${header}--- ${before === undefined ? "/dev/null" : `a/${relative}`}\n+++ ${after === undefined ? "/dev/null" : `b/${relative}`}\n${hunks(script)}`);
  }
  return {
    statusPorcelain: status.length === 0 ? "" : `${status.join("\n")}\n`,
    numstat: numstat.length === 0 ? "" : `${numstat.join("\n")}\n`,
    diffText: diff.join("")
  };
}

/**
 * Start of a `delegated-work run --capture-patch --patch-base <value>`. Inside a git work tree the value must name a commit
 * (`resolveBase`). Outside one, the value is a label and the tree is copied now, to be diffed when the worker ends.
 */
export async function prepareSnapshotCapture(
  cwd: string,
  patchBase: string,
  resolveBase: (base: string) => Promise<string | undefined>
): Promise<{ readonly base?: string; readonly snapshot?: TreeSnapshot }> {
  const inside = await runGitCapture(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.exitCode === 0 && inside.stdout.trim() === "true") {
    const base = await resolveBase(patchBase);
    return base === undefined ? {} : { base };
  }
  if (/[\u0000-\u001f\u007f]/u.test(patchBase) || patchBase.length > 200) throw new Error("--patch-base must be a short printable label outside a git work tree.");
  return { snapshot: await takeTreeSnapshot(cwd, patchBase) };
}

/** The capture's inputs: a snapshot diff (the copy is removed), else the git working tree against `base`. */
export async function patchInputsAtEnd(
  cwd: string,
  snapshot: TreeSnapshot | undefined,
  fromGit: () => Promise<GitWorkingTreePatchInputs>
): Promise<GitWorkingTreePatchInputs> {
  if (snapshot === undefined) return fromGit();
  try {
    return { baseRef: `snapshot:${snapshot.label}`, ...(await diffTreeAgainstSnapshot(cwd, snapshot)) };
  } finally {
    await removeTreeSnapshot(snapshot);
  }
}
