/**
 * Which files of the workspace's Git diff were already changed when a turn began, and what they looked like then, so the
 * verify gate (verify-tree.ts) can leave out the user's own changes that the turn did not touch.
 *
 * Compares a file with itself, never two clocks. Whatever is not known for sure counts as the turn's: a warning too many
 * is better than a change nobody hears of.
 */
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { countsAsReadOnlyTool } from "./approval-tool-source.js";
import { execGit, GitExecError } from "./git-exec.js";
import { checkoutRoot } from "./live-sessions.js";

export interface GitChangedFile {
  /** Relative to the workspace; `../` when it is in another folder of the repository. */
  readonly path: string;
  readonly absolute: string;
  readonly added: number;
  readonly removed: number;
}

/** More files than this are not looked at one by one. */
const MAX_FILES = 5_000;
/** The first tool that can change files waits this long for Git, once in a turn. */
const FIRST_WRITE_WAIT_MS = 1_000;

const NO_ANSWER = "Git could not say whether some were changed before it";
const TOO_MANY_FILES = `more than ${MAX_FILES.toLocaleString("en-US")} files were changed already, so some may have been changed before it`;

class NoRepositoryError extends Error {}

type RunGit = (args: readonly string[]) => Promise<string>;

/** Where the last workspace lies in its repository. Asked again when another `.git` is the nearest one. */
let lastPrefix: { readonly of: string; readonly prefix: Promise<string> } | undefined;

function prefixInRepository(root: string, run: RunGit): Promise<string> {
  const ask = (): Promise<string> => run(["rev-parse", "--show-prefix"]);
  if (process.env["GIT_DIR"] !== undefined) return ask(); // then Git looks for no `.git`
  const checkout = checkoutRoot(root);
  if (checkout === undefined) throw new NoRepositoryError(`not in a Git repository: ${root}`);
  const of = `${root}\0${checkout}`;
  if (lastPrefix?.of !== of) {
    const prefix = ask();
    lastPrefix = { of, prefix };
    prefix.catch(() => {
      if (lastPrefix?.prefix === prefix) lastPrefix = undefined;
    });
  }
  return lastPrefix.prefix;
}

/**
 * The files that differ from the last commit. Rejects outside Git and before the first commit. Starts no process
 * outside a repository. Inside it is one diff, after the look at the project's settings that `execGit` takes each time.
 */
export async function gitChangedFiles(workspaceRoot: string): Promise<readonly GitChangedFile[]> {
  const root = realpathSync(workspaceRoot); // `../` goes up from the folder itself, not from a link to it
  const run: RunGit = (args) =>
    execGit(args, { cwd: workspaceRoot, timeoutMs: 4_000, env: { GIT_OPTIONAL_LOCKS: "0" } });
  // Plain names: `-z` quotes none, and without renames every name is a path.
  const [shownPrefix, numstat] = await Promise.all([
    prefixInRepository(root, run),
    run(["diff", "--numstat", "-z", "--no-renames", "HEAD"]),
  ]);
  const prefix = shownPrefix.replace(/\r?\n$/u, "");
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
  /**
   * Call before each tool runs, and wait for it. A tool that can change files is held until Git has answered, for
   * {@link FIRST_WRITE_WAIT_MS} at most; one that only reads goes on at once.
   */
  toolStarts(tool: Parameters<typeof countsAsReadOnlyTool>[0] | undefined): Promise<void>;
  /** Whether the file was changed before the turn's first tool and is still the same. */
  stillAsBefore(absolute: string): boolean;
  /** Why it is not known which files were changed before the turn, in words for the user. */
  whyUnknown(): string | undefined;
  /** Settles once Git has answered. */
  readonly read: Promise<void>;
}

/** Starts to read the changed files and returns at once: the request to the model does not wait for Git. */
export function readChangesBeforeTurn(workspaceRoot: string): ChangesBeforeTurn {
  let states: ReadonlyMap<string, string> | undefined;
  let toolSeen = false;
  let mayHaveWritten = false;
  let whyUnknown: string | undefined;
  let firstWrite: Promise<void> | undefined;
  const read = gitChangedFiles(workspaceRoot).then(
    (files) => {
      if (mayHaveWritten) return;
      if (files.length > MAX_FILES) {
        whyUnknown = TOO_MANY_FILES;
        return;
      }
      const found = files.map(({ absolute }) => [absolute, stateOf(absolute)] as const);
      states = new Map(
        found.filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
      );
    },
    (error: unknown) => {
      // No Git, or no commit yet: the check after the turn has no Git diff to compare either.
      const hasNoDiff =
        error instanceof NoRepositoryError ||
        (error instanceof GitExecError && error.exitCode === 128);
      whyUnknown = hasNoDiff ? undefined : NO_ANSWER;
    },
  );
  const waitForRead = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), FIRST_WRITE_WAIT_MS);
    });
    if ((await Promise.race([read, late])) === true) whyUnknown = NO_ANSWER;
    clearTimeout(timer);
    mayHaveWritten = true;
  };
  return {
    read,
    toolStarts: async (tool) => {
      toolSeen = true;
      if (tool === undefined || !countsAsReadOnlyTool(tool)) await (firstWrite ??= waitForRead());
    },
    stillAsBefore: (absolute) => {
      const before = toolSeen ? states?.get(absolute) : undefined;
      return before !== undefined && before === stateOf(absolute);
    },
    whyUnknown: () => whyUnknown,
  };
}
