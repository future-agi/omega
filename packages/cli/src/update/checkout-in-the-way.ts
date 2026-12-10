/**
 * What a checkout rollback (`git reset --keep <from>`) would overwrite or remove that is not a clean tracked
 * file, so that `omega update rollback` can refuse before git runs. git itself refuses to overwrite an
 * untracked file, but it replaces a git-ignored one without a word; this module looks at the disk instead.
 * It fails closed: when git cannot list the paths (an error, a signal, or more output than the limit), it says
 * why instead of reporting nothing in the way, and the caller refuses.
 *
 * Nothing here changes the checkout or touches the network.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { lstatSync, readdirSync, type Dirent, type Stats } from "node:fs";
import path from "node:path";

/** The most output a git path list may have (spawnSync's default, 1 MiB, cut off long lists and killed git). */
export const GIT_LIST_MAX_BUFFER = 256 * 1024 * 1024;

/** A list of paths git gave in full, or why git could not give it. */
export type PathList = { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly detail: string };

function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;
}

/** NUL-separated git output as a list. Any failure (an error, a signal, a non-zero exit) is reported, never an empty list. */
function gitPaths(top: string, args: readonly string[], maxBuffer: number): PathList {
  const command = `git ${args[0] ?? ""}`;
  let result: SpawnSyncReturns<string>;
  try {
    result = spawnSync("git", [...args], { cwd: top, encoding: "utf8", maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return { ok: false, detail: maskCaughtErrorText(error, `${command}: ${(error as Error).message}`) };
  }
  if (result.error !== undefined) {
    const tooLong = (result.error as NodeJS.ErrnoException).code === "ENOBUFS";
    return { ok: false, detail: tooLong ? `${command} printed more than ${sizeText(maxBuffer)}` : `${command}: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const said = (result.stderr ?? "").split("\n").map((line) => line.trim()).find((line) => line.length > 0);
    const why = result.signal !== null ? ` was stopped by ${result.signal}` : said !== undefined ? `: ${said}` : ` exited ${String(result.status)}`;
    return { ok: false, detail: `${command}${why}` };
  }
  return { ok: true, paths: (result.stdout ?? "").split("\0").filter((entry) => entry.length > 0) };
}

function lstatOrUndefined(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch {
    return undefined;
  }
}

/**
 * What `git reset --keep <from>` would overwrite or remove that the update's commit (`to`) does not track.
 * The reset creates every path `from` has and `to` does not; for each, this looks on disk for something
 * there (a file, a symlink, or a directory holding one) or for a file or symlink where the path needs a
 * directory. It looks at the disk, not at `git status`, because git refuses to overwrite an untracked file
 * but replaces an ignored one without a word (and on a case-insensitive disk `Cfg.txt` is `cfg.txt`).
 * Not listed: clean files `to` tracks (the reset replaces them, and the dirty check ran first), directories
 * that hold no file (git removes them; nothing is lost), and everything at any other path. Paths are relative
 * to the checkout root; a directory ends in `/`. `ok: false` when git could not list the paths (`maxBuffer` is
 * the output limit for each list; a test seam).
 */
export function pathsInTheWay(
  top: string,
  record: { readonly from: string; readonly to: string },
  maxBuffer: number = GIT_LIST_MAX_BUFFER
): PathList {
  const created = gitPaths(top, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", record.to, record.from], maxBuffer);
  if (!created.ok || created.paths.length === 0) {
    return created;
  }
  // The files `to` tracks and `from` does not: the only tracked files that can sit where the reset creates a path.
  const removedList = gitPaths(top, ["diff", "--name-only", "--no-renames", "--diff-filter=D", "-z", record.to, record.from], maxBuffer);
  if (!removedList.ok) {
    return removedList;
  }
  const removed = removedList.paths;
  const removedSet = new Set(removed);
  const removedByFoldedCase = new Map<string, string[]>();
  for (const file of removed) {
    const folded = file.toLowerCase();
    removedByFoldedCase.set(folded, [...(removedByFoldedCase.get(folded) ?? []), file]);
  }
  // Tracked at `to`: that path, or (on a case-insensitive disk) the same file under a tracked name differing in case.
  const trackedAtTo = (relative: string, stat: Stats): boolean =>
    removedSet.has(relative) ||
    (removedByFoldedCase.get(relative.toLowerCase()) ?? []).some((twin) => {
      const twinStat = lstatOrUndefined(path.join(top, twin));
      return twinStat !== undefined && twinStat.ino === stat.ino && twinStat.dev === stat.dev;
    });
  const holdsUntrackedFile = (relative: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(path.join(top, relative), { withFileTypes: true });
    } catch {
      return true; // cannot look inside: do not assume it is empty
    }
    return entries.some((entry) => {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        return holdsUntrackedFile(child);
      }
      const stat = lstatOrUndefined(path.join(top, child));
      return stat !== undefined && !trackedAtTo(child, stat);
    });
  };

  const found: string[] = [];
  const seen = new Map<string, "directory" | "done">(); // leading paths already looked at
  for (const file of created.paths) {
    const parts = file.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const relative = parts.slice(0, depth).join("/");
      const last = depth === parts.length;
      const known = seen.get(relative);
      if (known === "done") {
        break;
      }
      if (known === "directory" && !last) {
        continue;
      }
      const stat = lstatOrUndefined(path.join(top, relative));
      if (stat !== undefined && stat.isDirectory() && !last) {
        seen.set(relative, "directory"); // the reset writes into it: look further down
        continue;
      }
      seen.set(relative, "done");
      if (stat === undefined) {
        break; // nothing here, so nothing below it either
      }
      if (stat.isDirectory() ? holdsUntrackedFile(relative) : !trackedAtTo(relative, stat)) {
        const named = onDiskSpelling(top, relative, stat);
        found.push(stat.isDirectory() ? `${named}/` : named);
      }
      break;
    }
  }
  return { ok: true, paths: found };
}

/** `relative` as the disk spells it: on a case-insensitive disk `Cfg.txt` may be your `cfg.txt`. */
function onDiskSpelling(top: string, relative: string, stat: Stats): string {
  const slash = relative.lastIndexOf("/");
  const parent = slash === -1 ? "" : relative.slice(0, slash);
  const base = relative.slice(slash + 1);
  try {
    const names = readdirSync(path.join(top, parent));
    if (names.includes(base)) {
      return relative;
    }
    const twin = names.find((name) => {
      if (name.toLowerCase() !== base.toLowerCase()) {
        return false;
      }
      const twinStat = lstatOrUndefined(path.join(top, parent, name));
      return twinStat !== undefined && twinStat.ino === stat.ino && twinStat.dev === stat.dev;
    });
    return twin === undefined ? relative : parent === "" ? twin : `${parent}/${twin}`;
  } catch {
    return relative;
  }
}

/** Which of `paths` (relative to the checkout root `top`) git ignores (`.gitignore`, `.git/info/exclude`, core.excludesFile). */
export function ignoredByGit(top: string, paths: readonly string[]): readonly string[] {
  if (paths.length === 0) {
    return [];
  }
  const result = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd: top,
    encoding: "utf8",
    input: `${paths.map((entry) => entry.replace(/\/$/u, "")).join("\0")}\0`,
    maxBuffer: GIT_LIST_MAX_BUFFER,
    stdio: ["pipe", "pipe", "pipe"]
  });
  // Exit 0: some are ignored; 1: none are; anything else: git could not tell, so claim nothing.
  if (result.status !== 0) {
    return [];
  }
  const ignored = new Set((result.stdout ?? "").split("\0").filter((entry) => entry.length > 0));
  return paths.filter((entry) => ignored.has(entry.replace(/\/$/u, "")));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";
