/** Looks after the turn of a `/merge-task` for what the task made and the project does not hold as the task left it. */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { printableName } from "../consent-text.js";
import { argumentToCopy, quotedToCopy } from "../copy-line.js";
import { ownField } from "../own-fields.js";
import type { ChatBackgroundTask, ChatBackgroundWorktreeArtifact } from "./background-tasks.js";
import { taskTreeUntrackedPaths } from "./background-worktree-base.js";
import { isBackgroundWorktreePath, type ChatBackgroundWorktree } from "./background-worktrees.js";
import { eachWithGit, execGit } from "./git-exec.js";

const GIT_TIMEOUT_MS = 30_000;
/** With more files than this the command that brings them back is not printed: the patch is named alone. */
const MAX_IN_COMMAND = 10;

/** A file of the task that is not in the project as the task left it. `path`: from the top of the repository. */
export interface MergeGap {
  readonly path: string;
  readonly is: "missing" | "different" | "not executable" | "still there";
  /** The task made the file. Otherwise it changed or deleted one. */
  readonly isNew: boolean;
  /** The task committed it on its branch, so its patch does not hold all of the change. */
  readonly isCommitted?: true;
}

/** Undefined where git cannot say, or nothing of the task is left to compare with. Git compares, so a file counts as git sees it on this system. */
export async function mergeGaps(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "branch" | "baseRef" | "baseCommit">;
  /** The task's saved patch, when it holds all that its checkout does. */
  readonly patch: string | undefined;
  /** When the merge was first asked for: a conflict in a file that was written since then is settled. */
  readonly askedAt: number;
}): Promise<{ readonly gaps: readonly MergeGap[]; readonly top: string } | undefined> {
  const { path: checkout, branch } = input.worktree;
  let made: string | undefined;
  try {
    const scratch = (made = await mkdtemp(path.join(tmpdir(), "omega-merge-check-")));
    const git = async (
      cwd: string,
      args: readonly string[],
      more: {
        readonly env?: Record<string, string>;
        readonly input?: string;
        readonly encoding?: "latin1";
      } = {},
    ): Promise<string> =>
      execGit(["-C", cwd, ...args], {
        cwd,
        timeoutMs: GIT_TIMEOUT_MS,
        maxBufferBytes: 64 * 1024 * 1024,
        ...more,
      });
    const top = (await git(input.workspaceRoot, ["rev-parse", "--show-toplevel"])).trim();
    const objects = path.resolve(
      top,
      (await git(top, ["rev-parse", "--git-path", "objects"])).trim(),
    );
    await mkdir(path.join(scratch, "objects"));
    // The index and the objects of the project stay as they are.
    const using = (index: string): Record<string, string> => ({
      GIT_OBJECT_DIRECTORY: path.join(scratch, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
      GIT_INDEX_FILE: path.join(scratch, index),
    });
    const start = `${input.worktree.baseCommit ?? input.worktree.baseRef}^{tree}`;
    const task = { env: using("task") };
    if (start.startsWith("-")) return undefined;
    const hasCheckout = existsSync(checkout) && isBackgroundWorktreePath(checkout);
    // The patch first: something can have cleaned the temporary folder with the checkout since it was saved.
    let patched: string | undefined; // the tree that the patch was made for
    const fromPatch = async (): Promise<boolean> => {
      if (input.patch === undefined || !existsSync(input.patch)) return false;
      const tip = `refs/heads/${branch}`;
      const head = hasCheckout
        ? await git(checkout, ["rev-parse", "HEAD^{tree}"]).catch(() => tip)
        : tip;
      patched = await git(top, ["read-tree", head.trim()], task).then(
        () => head.trim(),
        async () => {
          await git(top, ["read-tree", start], task);
          return start;
        },
      );
      return git(top, ["apply", "--cached", "--whitespace=nowarn", input.patch], task).then(
        () => true,
        () => false,
      );
    };
    if (!(await fromPatch())) {
      patched = undefined;
      if (!hasCheckout) return undefined;
      const index = path.resolve(
        checkout,
        (await git(checkout, ["rev-parse", "--git-path", "index"])).trim(),
      );
      const writtenAt = Math.floor((await stat(index)).mtimeMs / 1000);
      await copyFile(index, task.env["GIT_INDEX_FILE"]!);
      await utimes(task.env["GIT_INDEX_FILE"]!, writtenAt, writtenAt); // so git reads again what was written with the index
      await git(checkout, ["add", "--all"], task);
    }
    const held = (await git(top, ["write-tree"], task)).trim();
    const changes = rawEntries(
      await git(top, ["diff-tree", "-r", "-z", "--raw", "--no-renames", start, held], task),
    );
    if (changes.some(({ file }) => file.includes("\ufffd"))) return undefined; // a name that is not UTF-8

    const inPatch = new Map(
      patched === undefined
        ? []
        : rawEntries(
            await git(top, ["diff-tree", "-r", "-z", "--raw", "--no-renames", patched, held], task),
          ).map((change) => [change.file, change]),
    );
    const committed = new Set(
      changes
        .filter(({ file, before }) => {
          const own = inPatch.get(file);
          return patched !== undefined && (own === undefined || own.before !== before);
        })
        .map(({ file }) => file),
    );
    const gaps: MergeGap[] = [];
    const wanted = new Map(
      changes.filter(({ status }) => status !== "D").map((change) => [change.file, change]),
    );
    const sameName = new Map([...wanted.keys()].map((file) => [file.toLowerCase(), file]));
    for (const { file, status } of changes) {
      if (status !== "D") continue;
      const own = await fileAt(path.join(top, file));
      if (own === undefined || own.isDirectory()) continue; // the task can have made a folder of it
      // Where letter case does not count, a file renamed from `a` to `A` is there under both names.
      const twin = sameName.get(file.toLowerCase());
      if (twin !== undefined && (await fileAt(path.join(top, twin)))?.ino === own.ino) continue;
      gaps.push({ path: file, is: "still there", isNew: false });
    }
    // The task's files as an index: git says which of them the project has in another way.
    const want = { env: using("want") };
    await git(top, ["update-index", "-z", "--index-info"], {
      ...want,
      input: [...wanted].map(([file, { mode, id }]) => `${mode} ${id}\t${file}\0`).join(""),
    });
    const compare = [
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
    ];
    const found = rawEntries(await git(top, compare, want));
    const inContent =
      found.length === 0
        ? new Set<string>()
        : new Set(
            rawEntries(await git(top, ["-c", "core.fileMode=false", ...compare], want)).map(
              ({ file }) => file,
            ),
          );
    await eachWithGit([...found.entries()], async ([at, seen]) => {
      const { file } = seen,
        status = ownField(seen, "status");
      const change = wanted.get(file)!;
      const isNew = change.before === undefined;
      if (status === "D") gaps.push({ path: file, is: "missing", isNew });
      else if (!inContent.has(file)) {
        if (change.mode === "100755") gaps.push({ path: file, is: "not executable", isNew });
      } else if (isNew || status !== "M" || !change.isText || !(await holdsChange(change, at)))
        gaps.push({ path: file, is: "different", isNew });
    });
    const named = gaps.map(
      (gap): MergeGap => (committed.has(gap.path) ? { ...gap, isCommitted: true } : gap),
    );
    return { gaps: named.sort((a, b) => (a.path < b.path ? -1 : 1)), top };

    /** Whether the project has the task's change to a file that both have: merged in, it would change nothing. */
    async function holdsChange({ file, before, id }: RawEntry, at: number): Promise<boolean> {
      const own = (
        await git(top, ["hash-object", "-w", "--path", file, "--", path.join(top, file)], task)
      ).trim();
      const texts: string[] = [];
      for (const blob of [own, before!, id])
        texts.push(await git(top, ["cat-file", "blob", blob], { ...task, encoding: "latin1" }));
      if (texts.some((text) => text.includes("\0"))) return false;
      const [mine, base, theirs] = ["mine", "base", "theirs"].map((name) =>
        path.join(scratch, `${name}-${at}`),
      ) as [string, string, string];
      for (const [index, name] of [mine, base, theirs].entries())
        await writeFile(name, texts[index]!, "latin1");
      const changesNothing = async (...options: string[]): Promise<boolean> =>
        (await git(top, ["merge-file", "-p", ...options, mine, base, theirs], {
          encoding: "latin1",
        })) === texts[0];
      return changesNothing().catch(async () => {
        const { mtimeMs } = await stat(path.join(top, file));
        // Settled is only the place in conflict: the task's other changes to the file have to be in.
        return (
          mtimeMs >= Math.floor(input.askedAt / 1000) * 1000 &&
          (await changesNothing("--ours").catch(() => false))
        );
      });
    }
  } catch {
    return undefined;
  } finally {
    if (made !== undefined) await rm(made, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The numbers of a file as they are: Windows has some that no `number` holds. */
const fileAt = (file: string) => lstat(file, { bigint: true }).catch(() => undefined);

interface RawEntry {
  readonly file: string;
  readonly status: string;
  readonly mode: string;
  readonly id: string;
  /** A file before and after, no link and no repository of its own. */
  readonly isText: boolean;
  /** What the file held before; undefined for a new one. */
  readonly before: string | undefined;
}

/** `git diff --raw -z`: `:<mode> <new mode> <id> <new id> <status>`, then the path. */
function rawEntries(raw: string): RawEntry[] {
  const parts = raw.split("\0");
  return parts.flatMap((part, at) => {
    const [, oldMode, mode, before, id, status] = /^:(\d+) (\d+) (\w+) (\w+) (\w)/.exec(part) ?? [];
    return at % 2 === 1 || status === undefined
      ? []
      : [
          {
            file: parts[at + 1]!,
            status,
            mode: mode!,
            id: id!,
            isText: /^100/.test(oldMode!) && /^100/.test(mode!),
            before: /^0+$/.test(before!) ? undefined : before,
          },
        ];
  });
}

/** What a merge receipt keeps of a merge that is not complete, or that git could not check (no `files`). */
export interface MergeNotComplete {
  readonly files: readonly Pick<MergeGap, "path" | "is">[];
  /** The task's saved patch, or its checkout. */
  readonly keptIn?: string;
  readonly text: readonly string[];
}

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

/** Compares the task's files with the project once its merge turn is over. Undefined when the project has them all, or the task had none. */
export async function leftOutOfMerge(input: {
  readonly workspaceRoot: string;
  readonly task: Pick<ChatBackgroundTask, "id" | "worktree" | "recoveryPatch">;
  readonly recorded: ChatBackgroundWorktreeArtifact | undefined;
  readonly askedAt: number;
  /** Saves the task's checkout as a patch, in `task.recoveryPatch`: whether that holds all of it now. */
  readonly savePatch: () => Promise<boolean>;
}): Promise<MergeNotComplete | undefined> {
  const { task, workspaceRoot } = input;
  const worktree = task.worktree ?? input.recorded;
  if (worktree === undefined) return undefined;
  const isSaved = await input.savePatch().catch(() => false);
  const patch = savedPatchPath(workspaceRoot, isSaved ? task.recoveryPatch : undefined);
  const checked = await mergeGaps({ workspaceRoot, worktree, patch, askedAt: input.askedAt });
  if (checked?.gaps.length === 0) return undefined;
  const checkout = existsSync(worktree.path) ? worktree.path : undefined;
  const keptIn = patch ?? checkout;
  if (checked === undefined) {
    const changed = [ownField(worktree, "status"), worktree.diffStat, worktree.diffSummary].some(
      (value) => value !== undefined && value.trim() !== "",
    );
    return keptIn === undefined && !changed
      ? undefined
      : {
          files: [],
          ...(keptIn === undefined ? {} : { keptIn }),
          text: [
            `Omega could not compare your project with the files of ${task.id}.${keptIn === undefined ? "" : ` They are kept in ${printableName(keptIn)}.`}`,
          ],
        };
  }
  const { gaps, top } = checked;
  const text = describeMergeGaps({
    taskId: task.id,
    gaps,
    patch,
    checkout,
    branch: worktree.branch,
    ...(path.resolve(workspaceRoot) === path.resolve(top) ? {} : { top }),
  });
  return {
    files: gaps.map((gap) => ({ path: gap.path, is: gap.is })),
    ...(keptIn === undefined ? {} : { keptIn }),
    text,
  };
}

/** What a person reads of the gaps: the files, where the task's own version is, and one command that brings it back. */
export function describeMergeGaps(input: {
  readonly taskId: string;
  readonly gaps: readonly MergeGap[];
  /** Where the task's own version is: the saved patch, or its checkout where no patch could be made. */
  readonly patch?: string | undefined;
  readonly checkout?: string | undefined;
  /** The task's branch, for what it committed itself. */
  readonly branch?: string;
  /** The folder that git runs in, where it is not the project's own. */
  readonly top?: string | undefined;
  readonly platform?: NodeJS.Platform;
}): readonly string[] {
  const { taskId, gaps, patch } = input;
  const kinds = (["missing", "different", "not executable", "still there"] as const).flatMap(
    (is) => {
      const names = gaps.filter((gap) => gap.is === is).map((gap) => printableName(gap.path));
      return names.length === 0 ? [] : [`${is}: ${listOf(names)}`];
    },
  );
  const committed = gaps.filter((gap) => gap.isCommitted).map((gap) => printableName(gap.path));
  const place =
    patch !== undefined && committed.length === gaps.length
      ? undefined
      : patch !== undefined
        ? `saved in ${printableName(patch)}`
        : input.checkout !== undefined
          ? `in its checkout, ${printableName(input.checkout)}`
          : undefined;
  const command = patch === undefined ? undefined : bringBack({ ...input, patch });
  return [
    `Not complete: ${gaps.length === 1 ? "1 file" : `${gaps.length} files`} of ${taskId} ${gaps.length === 1 ? "is" : "are"} not in your project as the task left ${gaps.length === 1 ? "it" : "them"}.`,
    ...kinds.map((line) => `  ${line}`),
    ...(committed.length === 0
      ? []
      : [
          `The task committed ${listOf(committed)} itself, on its branch ${printableName(input.branch ?? "")}.${input.checkout === undefined ? "" : ` What it left last is in its checkout, ${printableName(input.checkout)}.`}`,
        ]),
    ...(place === undefined
      ? []
      : [
          `The task's own version${committed.length > 0 && patch !== undefined ? " of the others" : ""} is ${place}.`,
        ]),
    ...(command === undefined ? [] : [command]),
  ];
}

const listOf = (names: readonly string[]): string =>
  `${names.slice(0, 20).join(", ")}${names.length > 20 ? `, and ${names.length - 20} more` : ""}`;

function bringBack({
  taskId,
  gaps,
  patch,
  top,
  platform,
}: Parameters<typeof describeMergeGaps>[0] & { readonly patch: string }): string | undefined {
  const own = gaps.filter((gap) => gap.isCommitted !== true);
  if (own.length === 0) return undefined;
  // Git writes over no file that is there: the task's version of such a file goes into a folder of its own.
  const beside = own.some((gap) => gap.isNew && gap.is !== "missing");
  const folder = `${taskId}-files`;
  // One change that is in already, in part, would make git refuse all: new files go without the changes to others.
  const fresh = own.filter((gap) => gap.isNew);
  const files = (fresh.length > 0 ? fresh : own).map((gap) =>
    beside ? `${folder}/${gap.path}` : gap.path,
  );
  // Git would read these as a pattern.
  if (files.length > MAX_IN_COMMAND || files.some((file) => /[*?[\]\\]/u.test(file)))
    return undefined;
  const words = [
    ...(top === undefined ? [] : ["-C", quotedToCopy(top, platform)]),
    "apply",
    ...(beside ? [`--directory=${folder}`] : []),
    ...files.map((file) => argumentToCopy(`--include=${file}`, platform)),
    quotedToCopy(patch, platform),
  ];
  if (words.includes(undefined)) return undefined; // no quotes keep all of it
  return beside
    ? `To get its new files into the folder ${folder}, beside yours: git ${words.join(" ")}`
    : `To put its ${fresh.length > 0 ? "missing files" : "changes"} in place: git ${words.join(" ")}`;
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
  readonly worktree: Pick<ChatBackgroundWorktreeArtifact, "path" | "status" | "changedPaths" | "diffSummary">;
  readonly recoveryPatch?: ChatBackgroundTask["recoveryPatch"];
}): BackgroundMergeCheckout {
  const { workspaceRoot, worktree } = input;
  const names = newFilesOf(worktree);
  const list = [
    ...names.slice(0, MOST_NEW_FILES).map((name) => `- ${printableName(name)}`),
    ...(names.length > MOST_NEW_FILES ? [`- and ${names.length - MOST_NEW_FILES} more: list the folder to see them`] : []),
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
  if (existsSync(worktree.path)) return { isThere: true, lines: names.length === 0 ? [] : ["New files of the task:", ...list] };
  const patch = savedPatchPath(workspaceRoot, input.recoveryPatch);
  return {
    isThere: false,
    lines: [
      `The task's checkout no longer exists. ${patch === undefined ? "The record below is all that is left of its work." : `Its whole change is saved as a patch: ${printableName(patch)}`}`,
      ...(worktree.diffSummary?.endsWith("\n... truncated ...") === true ? ["The diff is cut, so some changes are not in it."] : []),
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
export function mergeReadDirs(...merges: readonly ({ readonly readRoot?: string } | undefined)[]): readonly string[] {
  return [...new Set(merges.flatMap((merge) => (merge?.readRoot === undefined ? [] : [merge.readRoot])))];
}

/** Every new file by its own name: the recorded status names a new folder alone, and `changedPaths` each file in it. */
function newFilesOf(worktree: Pick<ChatBackgroundWorktreeArtifact, "status" | "changedPaths">): readonly string[] {
  const listed = taskTreeUntrackedPaths(ownField(worktree, "status"));
  const changed = taskTreeUntrackedPaths((worktree.changedPaths ?? []).map((name) => `?? ${name}`).join("\n"));
  const isNew = (name: string): boolean => listed.some((entry) => entry === name || (entry.endsWith("/") && name.startsWith(entry)));
  const named = changed.filter(isNew);
  // An older record has no `changedPaths`: its folders are named as they are.
  return [...new Set([...named, ...listed.filter((entry) => !named.some((name) => name === entry || (entry.endsWith("/") && name.startsWith(entry))))])];
}

/**
 * The real path of a task's checkout. A path read back from the record of a chat can name any folder, so it has to be where
 * the checkouts are made, reached through no link, and a worktree of the repository that the workspace is in.
 */
function checkoutOfThisRepository(workspaceRoot: string, checkout: string): string | undefined {
  if (!isBackgroundWorktreePath(checkout)) return undefined;
  try {
    const real = realpathSync(checkout);
    if (real !== path.join(realpathSync(tmpdir()), path.relative(tmpdir(), checkout))) return undefined;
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
  const own = path.resolve(top, readFileSync(git, "utf8").replace(/^gitdir:\s*/u, "").trim());
  const shared = path.join(own, "commondir");
  return realpathSync(existsSync(shared) ? path.resolve(own, readFileSync(shared, "utf8").trim()) : own);
}
