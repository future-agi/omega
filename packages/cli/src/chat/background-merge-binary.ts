/** Brings the binary files of a background task into the project after its merge turn. */
import { existsSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isBackgroundWorktreePath, type ChatBackgroundWorktree } from "./background-worktrees.js";
import { execGit } from "./git-exec.js";
import { chatForbiddenPaths } from "./sandbox-policy.js";

const GIT_TIMEOUT_MS = 30_000;

/** A place that a copy never writes: what is protected here, and every hidden folder or file, because programs read those by themselves (git hooks, editors, CI). */
const isHeldBack = (name: string, top: string, forbidden: readonly string[]): boolean => {
  const file = path.join(top, name);
  return (
    name.split("/").some((part) => part.startsWith(".")) ||
    forbidden.some((entry) => {
      const below = path.relative(path.resolve(top, entry), file);
      return (
        below === "" ||
        (below !== ".." && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below))
      );
    })
  );
};

/**
 * Brings the binary files of a merged task over: a model can write text only. A file goes where the project still has what the
 * task began with, byte for byte; one that the project changed too is a conflict and stays as it is. `hasMerged`: the merge
 * turn wrote something of the task. Without that the task was perhaps refused, so its files come over only when it has nothing
 * but binary ones. What does not come over is named by `leftOutOfMerge`, with the command that brings it.
 */
export async function mergeBinaryFiles(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "baseRef" | "baseCommit">;
  readonly hasMerged: boolean;
}): Promise<{ readonly copied: readonly string[]; readonly conflicts: readonly string[] }> {
  const copied: string[] = [];
  const conflicts: string[] = [];
  const checkout = input.worktree.path;
  const base = input.worktree.baseCommit ?? input.worktree.baseRef;
  if (base.startsWith("-") || !existsSync(checkout) || !isBackgroundWorktreePath(checkout))
    return { copied, conflicts };
  const git = async (
    cwd: string,
    args: readonly string[],
    encoding: "utf8" | "latin1" = "utf8",
  ): Promise<string> =>
    execGit(["-C", cwd, ...args], {
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      maxBufferBytes: 64 * 1024 * 1024,
      encoding,
    });
  const bytesOf = async (file: string): Promise<Buffer | undefined> => {
    const own = await lstat(file).catch(() => undefined);
    return own?.isFile() === true ? readFile(file) : undefined;
  };
  try {
    const top = (await git(input.workspaceRoot, ["rev-parse", "--show-toplevel"])).trim();
    const root = realpathSync(input.workspaceRoot);
    const forbidden = chatForbiddenPaths(root);
    const names = new Set(
      [
        await git(checkout, [
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          "--no-ext-diff",
          `${base}^{tree}`,
          "--",
        ]),
        await git(checkout, ["ls-files", "--others", "--exclude-standard", "-z"]),
      ].flatMap((text) => text.split("\0").filter((name) => name !== "")),
    );
    const binary: {
      readonly name: string;
      readonly before: Buffer | undefined;
      readonly after: Buffer | undefined;
    }[] = [];
    for (const name of names) {
      const before = await git(checkout, ["cat-file", "blob", `${base}:${name}`], "latin1").then(
        (text) => Buffer.from(text, "latin1"),
        () => undefined,
      );
      const after = await bytesOf(path.join(checkout, name));
      if (before?.includes(0) === true || after?.includes(0) === true)
        binary.push({ name, before, after });
    }
    if (!input.hasMerged && binary.length < names.size) return { copied, conflicts };
    for (const { name, before, after } of binary) {
      const target = path.join(top, name);
      const inFolder = path.relative(root, target);
      if (
        inFolder === ".." ||
        inFolder.startsWith(`..${path.sep}`) ||
        path.isAbsolute(inFolder) ||
        isHeldBack(name, top, forbidden)
      )
        continue;
      const there = await lstat(target).catch(() => undefined);
      const now = await bytesOf(target);
      if (after !== undefined && now?.equals(after) === true) continue;
      const isAsBefore =
        there === undefined
          ? before === undefined
          : before !== undefined && now?.equals(before) === true;
      const made = await lstat(path.join(checkout, name)).catch(() => undefined);
      // Something else in the place of the task's file, a link or a folder, is no deletion.
      if (
        !isAsBefore ||
        (after === undefined && made !== undefined) ||
        !(await hasOwnFolders(top, name))
      ) {
        conflicts.push(name);
        continue;
      }
      if (after === undefined) await rm(target);
      else {
        await mkdir(path.dirname(target), { recursive: true });
        // A new file is made, never written through something that came there in the meantime.
        if (there !== undefined) await rm(target);
        await writeFile(target, after, { flag: "wx" });
        // As git keeps it: a file can be started or not, and nothing more of its mode comes along.
        await chmod(target, ((made?.mode ?? 0) & 0o100) === 0 ? 0o644 : 0o755);
      }
      copied.push(name);
    }
  } catch {
    // What is copied by now is said. The rest is named as left out, with the command that brings it.
  }
  return { copied, conflicts };
}

/** Whether every folder on the way to `name` is one of the project itself, or not there yet: a link leads elsewhere. */
async function hasOwnFolders(top: string, name: string): Promise<boolean> {
  const parts = name.split("/").slice(0, -1);
  for (let count = 1; count <= parts.length; count += 1) {
    const folder = await lstat(path.join(top, ...parts.slice(0, count))).catch(() => undefined);
    if (folder === undefined) return true;
    if (!folder.isDirectory()) return false;
  }
  return true;
}
