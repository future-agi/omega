/**
 * Which files of the workspace's Git diff were already changed when a turn began, and what they looked like then, so the
 * verify gate (verify-tree.ts) can leave out the user's own changes that the turn did not touch.
 *
 * Compares a file with itself, never two clocks. Whatever is not known for sure counts as the turn's: a warning too many
 * is better than a change nobody hears of.
 */
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { execGit } from "./git-exec.js";

export interface GitChangedFile {
  /** Relative to the workspace; `../` when it is in another folder of the repository. */
  readonly path: string;
  readonly absolute: string;
  readonly added: number;
  readonly removed: number;
}

/** More files than this are not looked at one by one. */
const MAX_FILES = 5_000;

/** The files that differ from the last commit. Rejects outside Git and before the first commit. */
export async function gitChangedFiles(workspaceRoot: string): Promise<readonly GitChangedFile[]> {
  const run = (args: readonly string[]): Promise<string> =>
    execGit(args, { cwd: workspaceRoot, timeoutMs: 4_000, env: { GIT_OPTIONAL_LOCKS: "0" } });
  // Plain names: `-z` quotes none, and without renames every name is a path.
  const [numstat, shownPrefix] = await Promise.all([
    run(["diff", "--numstat", "-z", "--no-renames", "HEAD"]),
    run(["rev-parse", "--show-prefix"]),
  ]);
  const prefix = shownPrefix.replace(/\r?\n$/u, "");
  const root = realpathSync(workspaceRoot); // `../` goes up from the folder itself, not from a link to it
  const count = (text: string): number => Math.max(0, Number.parseInt(text, 10) || 0);
  return numstat.split("\0").flatMap((entry) => {
    const [added, removed, ...rest] = entry.split("\t");
    const name = rest.join("\t");
    if (added === undefined || removed === undefined || name === "") return [];
    const relative = path.posix.relative(prefix, name);
    return [
      {
        path: relative,
        absolute: path.resolve(root, relative),
        added: count(added),
        removed: count(removed),
      },
    ];
  });
}

/** What tells one state of a file from another without reading it, or undefined when that cannot be known. */
function stateOf(absolute: string): string | undefined {
  try {
    const found = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
    if (found === undefined) return "absent";
    if (found.isDirectory()) return undefined; // a submodule
    return `${found.dev}:${found.ino}:${found.size}:${found.mtimeNs}:${found.ctimeNs}`;
  } catch {
    return undefined;
  }
}

export interface ChangesBeforeTurn {
  /** Call before each tool runs. Files not read by the time of the first one are not known. */
  toolStarts(): void;
  /** Whether the file was changed before the turn's first tool and is still the same. */
  stillAsBefore(absolute: string): boolean;
  /** Settles once Git has answered. No turn waits for it. */
  readonly read: Promise<void>;
}

/** Starts to read the changed files and returns at once: a turn does not wait for Git. */
export function readChangesBeforeTurn(workspaceRoot: string): ChangesBeforeTurn {
  let states: ReadonlyMap<string, string> | undefined;
  let started = false;
  const read = gitChangedFiles(workspaceRoot).then(
    (files) => {
      if (started || files.length > MAX_FILES) return;
      const found = files.map(({ absolute }) => [absolute, stateOf(absolute)] as const);
      states = new Map(
        found.filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
      );
    },
    () => {}, // no Git, or no commit yet: nothing is known
  );
  return {
    read,
    toolStarts: () => {
      started = true;
    },
    stillAsBefore: (absolute) => {
      const before = started ? states?.get(absolute) : undefined;
      return before !== undefined && before === stateOf(absolute);
    },
  };
}
