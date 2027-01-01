/** What a merge turn may see of a background task's checkout. The check after that turn is `background-merge-check.ts`. */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { printableName } from "../consent-text.js";
import { ownField } from "../own-fields.js";
import type { ChatBackgroundTask, ChatBackgroundWorktreeArtifact } from "./background-tasks.js";
import { taskTreeUntrackedPaths } from "./background-worktree-base.js";
import { isBackgroundWorktreePath } from "./background-worktrees.js";

/** The path of a task's saved patch, when it holds changes and lies where this project keeps them: a path read back from a session record can name any file. */
export function savedPatchPath(
  workspaceRoot: string,
  patch: ChatBackgroundTask["recoveryPatch"],
): string | undefined {
  const inPlace =
    patch !== undefined &&
    path.dirname(patch.path) ===
      path.join(path.resolve(workspaceRoot), ".omega", "background-recovery");
  return inPlace && patch.files > 0 && existsSync(patch.path) ? patch.path : undefined;
}

/** More new files than this are not named one by one in the prompt of a merge turn. */
const MOST_NEW_FILES = 200;

/** What the turn of a `/merge-task` learns of the checkout of the task. */
export interface BackgroundMergeCheckout {
  /** False once the checkout is gone: then the prompt names neither its folder nor its branch. */
  readonly isThere: boolean;
  /** The folder that the file tools may read while the merge turn runs, and never write. Undefined where a record names one that is no checkout of this repository. */
  readonly readRoot?: string;
  /** For the prompt: the new files by name, which no diff holds, and how each one comes over as it is. */
  readonly lines: readonly string[];
}

export function backgroundMergeCheckout(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<
    ChatBackgroundWorktreeArtifact,
    "path" | "status" | "changedPaths" | "diffSummary"
  >;
  readonly recoveryPatch?: ChatBackgroundTask["recoveryPatch"];
}): BackgroundMergeCheckout {
  const { workspaceRoot, worktree } = input;
  const names = newFilesOf(worktree);
  const list = [
    ...names.slice(0, MOST_NEW_FILES).map((name) => `- ${printableName(name)}`),
    ...(names.length > MOST_NEW_FILES
      ? [`- and ${names.length - MOST_NEW_FILES} more: list the folder to see them`]
      : []),
  ];
  const readRoot = checkoutOfThisRepository(workspaceRoot, worktree.path);
  if (readRoot !== undefined) {
    return {
      isThere: true,
      readRoot,
      lines: [
        "This turn can read the files under that path. Leave them as they are.",
        ...(names.length === 0
          ? []
          : [
              `New files of the task (${names.length}), from the top of the repository. The diff below does not hold them:`,
              ...list,
              "Bring over each one that belongs to the change. Read a text file there to its last line and write the same text; never write it from its name alone.",
              // The shell of a chat can have a temporary folder of its own, without the checkout: no command that copies works everywhere.
              "Leave out a binary file, and one that is too long to write whole, and say so: when this turn ends, Omega names each file that is missing and says how the person puts it in place byte for byte.",
            ]),
      ],
    };
  }
  if (existsSync(worktree.path))
    return { isThere: true, lines: names.length === 0 ? [] : ["New files of the task:", ...list] };
  const patch = savedPatchPath(workspaceRoot, input.recoveryPatch);
  return {
    isThere: false,
    lines: [
      `The task's checkout no longer exists. ${patch === undefined ? "The record below is all that is left of its work." : `Its whole change is saved as a patch: ${printableName(patch)}`}`,
      ...(worktree.diffSummary?.endsWith("\n... truncated ...") === true
        ? ["The diff is cut, so some changes are not in it."]
        : []),
      ...(names.length === 0
        ? []
        : [
            "The diff below does not hold these new files of the task. Do not make them up from their names:",
            ...list,
          ]),
      patch === undefined
        ? "Say in your answer which files could not be brought over."
        : "Name that patch in your answer for each file that the diff does not hold: `git apply` puts them in place as the task left them.",
    ],
  };
}

/** The folders of the merges that run now, for the file tools to read. Nothing once they are over. */
export function mergeReadDirs(
  ...merges: readonly ({ readonly readRoot?: string } | undefined)[]
): readonly string[] {
  return [
    ...new Set(merges.flatMap((merge) => (merge?.readRoot === undefined ? [] : [merge.readRoot]))),
  ];
}

/** Every new file by its own name: the recorded status names a new folder alone, and `changedPaths` each file in it. */
function newFilesOf(
  worktree: Pick<ChatBackgroundWorktreeArtifact, "status" | "changedPaths">,
): readonly string[] {
  const listed = taskTreeUntrackedPaths(ownField(worktree, "status"));
  const changed = taskTreeUntrackedPaths(
    (worktree.changedPaths ?? []).map((name) => `?? ${name}`).join("\n"),
  );
  const isNew = (name: string): boolean =>
    listed.some((entry) => entry === name || (entry.endsWith("/") && name.startsWith(entry)));
  const named = changed.filter(isNew);
  // An older record has no `changedPaths`: its folders are named as they are.
  return [
    ...new Set([
      ...named,
      ...listed.filter(
        (entry) =>
          !named.some((name) => name === entry || (entry.endsWith("/") && name.startsWith(entry))),
      ),
    ]),
  ];
}

/**
 * The real path of a task's checkout. A path read back from the record of a chat can name any folder, so it has to be where
 * the checkouts are made, reached through no link, and a worktree of the repository that the workspace is in.
 */
function checkoutOfThisRepository(workspaceRoot: string, checkout: string): string | undefined {
  if (!isBackgroundWorktreePath(checkout)) return undefined;
  try {
    const real = realpathSync(checkout);
    if (real !== path.join(realpathSync(tmpdir()), path.relative(tmpdir(), checkout)))
      return undefined;
    const own = repositoryOf(real);
    let folder = realpathSync(workspaceRoot);
    while (!existsSync(path.join(folder, ".git"))) {
      if (path.dirname(folder) === folder) return undefined;
      folder = path.dirname(folder);
    }
    return own === repositoryOf(folder) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** The folder that all worktrees of a repository share. `top` holds a `.git`: that folder, or in a worktree a file that leads to it. */
function repositoryOf(top: string): string {
  const git = path.join(top, ".git");
  if (statSync(git).isDirectory()) return realpathSync(git);
  const own = path.resolve(
    top,
    readFileSync(git, "utf8")
      .replace(/^gitdir:\s*/u, "")
      .trim(),
  );
  const shared = path.join(own, "commondir");
  return realpathSync(
    existsSync(shared) ? path.resolve(own, readFileSync(shared, "utf8").trim()) : own,
  );
}
