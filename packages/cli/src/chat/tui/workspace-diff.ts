/**
 * The workspace diff the interactive skeptic reviews — one concern: what the workspace's files look
 * like now against the last commit, as git reports it, bounded and redacted for a model prompt.
 *
 * Also provides bounded 4-scope unified diffs for the interactive `/diff` viewer (`all` vs base,
 * `committed`, `uncommitted`, and `turn` / last turn) so huge diffs never stall the event loop.
 *
 * Read-only toward the repository: `git diff`, `git ls-files` and `git rev-parse` with optional
 * locks disabled, so it never rewrites the index. Against the commit HEAD named when the turn was
 * SUBMITTED ({@link readWorkspaceBaseRevision}), not the current HEAD: an agent told to "fix it and
 * commit" would otherwise empty the diff while its red→green still held. Commit objects survive an
 * amend or a reset, so the base stays readable. Uncommitted edits that predate the turn can still
 * appear, and the text says so. Best effort — a failure yields a one-line account, never a throw.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { chatSandboxPolicy } from "../sandbox-policy.js";
import {
  CHANGED_NAMES_OPTIONS,
  CHAT_DIFF_LEFT_OUT,
  chatDiffExclusions,
  chatDiffPathspecs,
  hasChatForbiddenName,
} from "../diff-exclusions.js";
import { execGit } from "../git-exec.js";
import { safeTuiText } from "./error-safety.js";
import { isTestVerdictPath } from "./red-green-mutation.js";

export const WORKSPACE_DIFF_MAX_CHARS = 16_000;
const FILE_DIFF_MAX_CHARS = 6_000;
const FILE_DIFF_MIN_EXCERPT_CHARS = 400;
const UNTRACKED_MAX_FILES = 20;
const UNTRACKED_FILE_MAX_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 5_000;
/** The base revision is awaited before a turn's first run, so it gets a shorter leash. */
const BASE_REVISION_TIMEOUT_MS = 2_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const LISTED_PATHS_MAX = 60;

/** Bounded caps for interactive `/diff` scope queries to avoid event-loop stalls on huge diffs. */
export const SCOPED_DIFF_MAX_BYTES = 512 * 1024;
export const SCOPED_DIFF_MAX_LINES = 8_000;

/** The 4 scopes supported by the interactive `/diff` viewer. */
export type DiffScope = "all" | "committed" | "uncommitted" | "turn";

export interface DiffScopeDescriptor {
  readonly id: DiffScope;
  readonly key: "1" | "2" | "3" | "4";
  readonly label: string;
  readonly shortLabel: string;
}

export const DIFF_SCOPES: readonly DiffScopeDescriptor[] = [
  { id: "all", key: "1", label: "All (vs base)", shortLabel: "All" },
  { id: "committed", key: "2", label: "Committed", shortLabel: "Committed" },
  { id: "uncommitted", key: "3", label: "Uncommitted", shortLabel: "Uncommitted" },
  { id: "turn", key: "4", label: "Last turn", shortLabel: "Last turn" },
];

export interface ScopedDiffOptions {
  /** Base branch/ref for `all` and `committed` scopes; auto-resolved (`origin/HEAD`, `main`, `master`) when omitted. */
  readonly baseRef?: string | undefined;
  /** Commit SHA captured when the latest turn started (from {@link readWorkspaceBaseRevision}). */
  readonly turnBaseRevision?: string | undefined;
  /** Precomputed diff for the `turn` scope when already held in memory by the caller. */
  readonly turnDiff?: string | undefined;
  /** Maximum UTF-8 bytes returned before truncating cleanly at a line boundary. */
  readonly maxBytes?: number | undefined;
  /** Maximum lines returned before truncating cleanly. */
  readonly maxLines?: number | undefined;
}

export interface ScopedDiffResult {
  readonly scope: DiffScope;
  readonly label: string;
  readonly diff: string;
  readonly truncated: boolean;
  readonly truncatedReason?: string;
  readonly error?: string;
}

/**
 * Omega's own workspace state (`.omega/`: chat memory, session records, diagnostics) is never the
 * turn's work, and it and the other protected paths (`.env`, `.ssh`, `secrets`) must not be shipped into a prompt.
 */
const pathspec = (root: string): string[] => [".", ...chatDiffExclusions(root)];
const diffPathspec = async (root: string, base: string): Promise<string[]> => [
  ".",
  ...(await chatDiffPathspecs(root, (matching) =>
    git(root, ["diff", base, ...CHANGED_NAMES_OPTIONS, ...matching]),
  )),
];

export interface WorkspaceDiffOptions {
  readonly maxChars?: number;
  /** Workspace-relative paths the turn's own tools wrote, so the skeptic can tell them from older edits. */
  readonly touchedPaths?: readonly string[];
  /**
   * The object to diff against — the commit (or, in a repository with no commit yet, the empty tree)
   * that {@link readWorkspaceBaseRevision} read when the turn was submitted. Absent ⇒ the current HEAD.
   */
  readonly baseRevision?: string;
}

interface FileDiff {
  readonly path: string;
  readonly status: "M" | "A" | "D" | "R" | "?";
  readonly text: string;
}

function git(root: string, args: readonly string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  return execGit(["--no-optional-locks", "-c", "core.quotepath=off", ...args], {
    cwd: root,
    timeoutMs: timeout,
    maxBufferBytes: GIT_MAX_BUFFER,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", LC_ALL: "C" },
  });
}

/** A hard bound that keeps both ends and says exactly how much was cut. */
function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = `\n[… ${text.length - limit} chars of this file's diff omitted …]\n`;
  const head = Math.ceil((limit - marker.length) * 0.7);
  const tail = Math.max(0, limit - marker.length - head);
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`;
}

function trackedFileDiffs(patch: string): FileDiff[] {
  return patch
    .split(/^(?=diff --git )/mu)
    .filter((chunk) => chunk.startsWith("diff --git "))
    .map((chunk) => {
      const header = /^diff --git a\/(.+?) b\/(.+)$/mu.exec(chunk);
      const status = /^deleted file mode/mu.test(chunk)
        ? "D"
        : /^new file mode/mu.test(chunk)
          ? "A"
          : /^rename from/mu.test(chunk)
            ? "R"
            : "M";
      return { path: header?.[2] ?? header?.[1] ?? "?", status, text: chunk.trimEnd() };
    });
}

const untrackedDiff = (file: string, body: string): FileDiff => ({
  path: file,
  status: "?",
  text: `diff --git a/${file} b/${file}\nuntracked file\n--- /dev/null\n+++ b/${file}\n${body}`,
});

/** Format an untracked file as a valid unified diff hunk for the interactive `/diff` viewer. */
function untrackedUnifiedDiff(file: string, body: string): string {
  if (body === "(binary file)") {
    return `diff --git a/${file} b/${file}\nnew file mode 100644\nBinary files /dev/null and b/${file} differ`;
  }
  const addedLines = body.length === 0 ? [] : body.split("\n");
  const count = addedLines.length;
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${file}`,
    ...(count > 0 ? [`@@ -0,0 +1,${count} @@`, ...addedLines] : []),
  ].join("\n");
}

/** A new file as the last diff showed it, by its path, with what the disk said of the file then. */
let shownBefore: ReadonlyMap<string, { readonly entry: string; readonly body: string }> = new Map();
/** A file changed less than this before it was read is read again: a second change can leave its times as they are. */
const SETTLED_AFTER_MS = 2_000;

/**
 * A regular file as the disk knows it; undefined for a link and for anything else. Its change time is part of it: a program
 * that puts the old file time back cannot put that one back. FAT and exFAT drives keep no change time of their own, so there
 * the later of the two times counts as the last change.
 */
async function entryOf(
  absolute: string,
): Promise<{ readonly entry: string; readonly changedAt: number } | undefined> {
  try {
    const info = await lstat(absolute, { bigint: true });
    return info.isFile()
      ? {
          entry: [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":"),
          changedAt: Number(info.ctimeMs > info.mtimeMs ? info.ctimeMs : info.mtimeMs),
        }
      : undefined;
  } catch {
    return undefined;
  }
}

async function untrackedFileDiffs(
  root: string,
  rank: (file: string) => number,
): Promise<{ readonly diffs: FileDiff[]; readonly unshown: number }> {
  const listed = (
    await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspec(root)])
  )
    .split("\0")
    .filter((entry) => entry.length > 0 && !hasChatForbiddenName(entry))
    // Ranked BEFORE the cap, so a new conftest.py or snapshot is never the 21st file left unread.
    .map((file, index) => ({ file, index }))
    .sort((left, right) => rank(left.file) - rank(right.file) || left.index - right.index)
    .map(({ file }) => file);
  const diffs: FileDiff[] = [];
  // Read as `file_read` reads, so an untracked link to a protected path or out of the workspace shows no contents.
  const policy = chatSandboxPolicy(root);
  const sandbox = new LocalSandbox(policy);
  // What was shown under other rules, or while a protected path led elsewhere, is not shown again without a new check.
  const leadTo = (policy.antiLeak?.forbiddenPaths ?? []).map((entry) =>
    realpath(path.resolve(root, entry)).catch(() => ""),
  );
  const rules = JSON.stringify([root, policy.antiLeak, await Promise.all(leadTo)]);
  const shown = new Map<string, { readonly entry: string; readonly body: string }>();
  for (const file of listed.slice(0, UNTRACKED_MAX_FILES)) {
    let body: string;
    // Checking a read against every protected path costs about 10 ms, and most new files are the same as a turn ago.
    const key = `${rules}\0${file}`,
      startedAt = Date.now();
    const before = await entryOf(path.join(root, file)),
      known = shownBefore.get(key);
    try {
      if (before !== undefined && known?.entry === before.entry) {
        shown.set(key, known);
        diffs.push(untrackedDiff(file, known.body));
        continue;
      }
      const bytes = Buffer.from(await sandbox.readFileBytes(file));
      body = bytes.includes(0)
        ? "(binary file)"
        : bytes
            .subarray(0, UNTRACKED_FILE_MAX_BYTES)
            .toString("utf8")
            .split("\n")
            .map((line) => `+${line}`)
            .join("\n") +
          (bytes.length > UNTRACKED_FILE_MAX_BYTES
            ? `\n[… ${bytes.length - UNTRACKED_FILE_MAX_BYTES} bytes omitted …]`
            : "");
      if (
        before !== undefined &&
        startedAt - before.changedAt > SETTLED_AFTER_MS &&
        (await entryOf(path.join(root, file)))?.entry === before.entry
      ) {
        shown.set(key, { entry: before.entry, body });
      }
    } catch {
      body = "(unreadable)";
    }
    diffs.push(untrackedDiff(file, body));
  }
  shownBefore = shown;
  return { diffs, unshown: Math.max(0, listed.length - UNTRACKED_MAX_FILES) };
}

/**
 * What the skeptic's diff is anchored to: the commit HEAD names now, read when a turn is submitted.
 * In a repository with no commit yet it is the empty tree, so a first commit made during the turn
 * still shows every file it added. `undefined` outside a repository or when git does not answer —
 * the diff then falls back to the current HEAD.
 */
export async function readWorkspaceBaseRevision(
  root: string | undefined,
): Promise<string | undefined> {
  if (root === undefined || root.length === 0) return undefined;
  try {
    if (
      (await git(root, ["rev-parse", "--is-inside-work-tree"], BASE_REVISION_TIMEOUT_MS)).trim() !==
      "true"
    )
      return undefined;
  } catch {
    return undefined;
  }
  try {
    const head = (
      await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], BASE_REVISION_TIMEOUT_MS)
    ).trim();
    if (head.length > 0) return head;
  } catch {
    // No commit yet (an unborn branch): fall through to the empty tree.
  }
  try {
    const emptyTree = (
      await git(
        root,
        ["hash-object", "-t", "tree", "--no-filters", "/dev/null"],
        BASE_REVISION_TIMEOUT_MS,
      )
    ).trim();
    return emptyTree.length > 0 ? emptyTree : undefined;
  } catch {
    return undefined;
  }
}

async function currentHead(root: string): Promise<string | undefined> {
  try {
    const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).trim();
    return head.length > 0 ? head : undefined;
  } catch {
    return undefined;
  }
}

async function emptyTreeHash(root: string): Promise<string> {
  try {
    const hash = (
      await git(root, ["hash-object", "-t", "tree", "--no-filters", "/dev/null"])
    ).trim();
    if (hash.length > 0) return hash;
  } catch {
    // Standard git empty tree SHA-1 fallback
  }
  return "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
}

async function resolveDefaultBaseBranch(
  root: string,
  explicit?: string,
): Promise<string | undefined> {
  const candidates =
    explicit !== undefined && explicit.trim().length > 0
      ? [explicit.trim()]
      : ["origin/HEAD", "main", "master", "origin/main", "origin/master"];
  for (const ref of candidates) {
    try {
      await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

/**
 * Bound a unified diff cleanly by byte and line caps at line boundaries so huge diffs never stall
 * parsing or rendering in `/diff`. Pure + deterministic.
 */
export function boundUnifiedDiff(
  diff: string,
  maxBytes = SCOPED_DIFF_MAX_BYTES,
  maxLines = SCOPED_DIFF_MAX_LINES,
): { readonly diff: string; readonly truncated: boolean; readonly truncatedReason?: string } {
  const byteCap = Math.max(1, Math.floor(maxBytes));
  const lineCap = Math.max(1, Math.floor(maxLines));
  const totalBytes = Buffer.byteLength(diff, "utf8");
  const lines = diff.split("\n");
  if (totalBytes <= byteCap && lines.length <= lineCap) {
    return { diff, truncated: false };
  }
  const kept: string[] = [];
  let bytes = 0;
  let hitReason: string | undefined;
  for (const line of lines) {
    if (kept.length >= lineCap) {
      hitReason = `Diff capped at ${lineCap.toLocaleString("en-US")} lines (${lines.length.toLocaleString("en-US")} total)`;
      break;
    }
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + lineBytes > byteCap && kept.length > 0) {
      hitReason = `Diff capped at ${Math.round(byteCap / 1024)} KiB (${Math.round(totalBytes / 1024)} KiB total)`;
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  return {
    diff: kept.join("\n"),
    truncated: true,
    truncatedReason: hitReason ?? `Diff capped at ${lineCap.toLocaleString("en-US")} lines`,
  };
}

/**
 * Read a bounded unified diff for one of the 4 interactive `/diff` scopes:
 *  - `all`: all branch + working-tree changes against merge-base (falls back to HEAD)
 *  - `committed`: commits on the current branch since base (`base...HEAD`, fallback `HEAD~1..HEAD`)
 *  - `uncommitted`: working tree + staged + untracked files against HEAD (or empty tree)
 *  - `turn`: changes since `options.turnBaseRevision` (or precomputed `options.turnDiff`)
 */
export async function readScopedWorkspaceDiff(
  root: string | undefined,
  scope: DiffScope,
  options: ScopedDiffOptions = {},
): Promise<ScopedDiffResult> {
  const descriptor = DIFF_SCOPES.find((item) => item.id === scope) ?? DIFF_SCOPES[2]!;
  const maxBytes = options.maxBytes ?? SCOPED_DIFF_MAX_BYTES;
  const maxLines = options.maxLines ?? SCOPED_DIFF_MAX_LINES;

  if (scope === "turn" && options.turnDiff !== undefined) {
    const bounded = boundUnifiedDiff(options.turnDiff, maxBytes, maxLines);
    return { scope, label: descriptor.label, ...bounded };
  }
  if (root === undefined || root.length === 0) {
    return {
      scope,
      label: descriptor.label,
      diff: "",
      truncated: false,
      error: "No workspace root",
    };
  }
  try {
    if ((await git(root, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") {
      return {
        scope,
        label: descriptor.label,
        diff: "",
        truncated: false,
        error: "Not a git repository",
      };
    }
  } catch {
    return {
      scope,
      label: descriptor.label,
      diff: "",
      truncated: false,
      error: "Not a git repository",
    };
  }

  const head = await currentHead(root);
  const diffBaseFlags = ["--no-color", "--no-ext-diff", "--no-textconv", "--relative", "-M"];
  const withUntracked = async (trackedPatch: string): Promise<string> => {
    const untracked = await untrackedFileDiffs(root, () => 0);
    const untrackedPatches = untracked.diffs.map((entry) => {
      const bodyStart = entry.text.indexOf(`+++ b/${entry.path}\n`);
      const body = bodyStart >= 0 ? entry.text.slice(bodyStart + `+++ b/${entry.path}\n`.length) : "";
      return untrackedUnifiedDiff(entry.path, body);
    });
    return [trackedPatch.trimEnd(), ...untrackedPatches].filter((part) => part.length > 0).join("\n");
  };

  try {
    let rawDiff = "";
    let label = descriptor.label;

    if (scope === "uncommitted") {
      const base = head ?? (await emptyTreeHash(root));
      const tracked = await git(root, [
        "diff",
        base,
        ...diffBaseFlags,
        "--",
        ...(await diffPathspec(root, base)),
      ]);
      rawDiff = await withUntracked(tracked);
    } else if (scope === "committed") {
      if (head === undefined) {
        return { scope, label, diff: "", truncated: false };
      }
      const baseRef = await resolveDefaultBaseBranch(root, options.baseRef);
      if (baseRef !== undefined) {
        try {
          const mergeBase = (await git(root, ["merge-base", baseRef, "HEAD"])).trim();
          const base = mergeBase.length > 0 ? mergeBase : baseRef;
          rawDiff = await git(root, [
            "diff",
            `${base}..HEAD`,
            ...diffBaseFlags,
            "--",
            ...pathspec(root),
          ]);
          label = `Committed (${baseRef})`;
        } catch {
          rawDiff = "";
        }
      }
      if (rawDiff.trim().length === 0 && baseRef === undefined) {
        try {
          rawDiff = await git(root, [
            "diff",
            "HEAD~1..HEAD",
            ...diffBaseFlags,
            "--",
            ...pathspec(root),
          ]);
        } catch {
          rawDiff = "";
        }
      }
    } else if (scope === "all") {
      const baseRef = await resolveDefaultBaseBranch(root, options.baseRef);
      let base = head ?? (await emptyTreeHash(root));
      if (baseRef !== undefined && head !== undefined) {
        try {
          const mergeBase = (await git(root, ["merge-base", baseRef, "HEAD"])).trim();
          if (mergeBase.length > 0) {
            base = mergeBase;
            label = `All (vs ${baseRef})`;
          }
        } catch {
          // Fall back to HEAD
        }
      }
      const tracked = await git(root, [
        "diff",
        base,
        ...diffBaseFlags,
        "--",
        ...(await diffPathspec(root, base)),
      ]);
      rawDiff = await withUntracked(tracked);
    } else {
      // scope === "turn"
      const base = options.turnBaseRevision ?? head ?? (await emptyTreeHash(root));
      const tracked = await git(root, [
        "diff",
        base,
        ...diffBaseFlags,
        "--",
        ...(await diffPathspec(root, base)),
      ]);
      rawDiff = await withUntracked(tracked);
      if (rawDiff.trim().length === 0 && options.turnBaseRevision === undefined && head !== undefined) {
        try {
          rawDiff = await git(root, [
            "diff",
            "HEAD~1..HEAD",
            ...diffBaseFlags,
            "--",
            ...pathspec(root),
          ]);
        } catch {
          rawDiff = "";
        }
      }
    }

    const bounded = boundUnifiedDiff(rawDiff, maxBytes, maxLines);
    return { scope, label, ...bounded };
  } catch {
    return {
      scope,
      label: descriptor.label,
      diff: "",
      truncated: false,
      error: "Git could not compute this diff scope",
    };
  }
}

/** How {@link readWorkspaceDiff} starts its placeholder when git cannot produce a diff. */
const WORKSPACE_DIFF_UNAVAILABLE_PREFIX = "(No workspace diff:";

/**
 * True when {@link readWorkspaceDiff} produced an actual diff (possibly an empty one) for the skeptic.
 * False for no workspace root or a placeholder: then the skeptic judged from transcript excerpts only,
 * which is not enough for red→green to waive the fresh-context critic.
 */
export function workspaceDiffReviewable(diff: string | undefined): boolean {
  return diff !== undefined && !diff.startsWith(WORKSPACE_DIFF_UNAVAILABLE_PREFIX);
}

/**
 * The redacted workspace diff for the skeptic, or `undefined` without a workspace root. Test, snapshot
 * and runner-config files come first, then the files the turn wrote, then the rest; every changed
 * path is listed even when its hunks do not fit.
 */
export async function readWorkspaceDiff(
  root: string | undefined,
  options: WorkspaceDiffOptions = {},
): Promise<string | undefined> {
  if (root === undefined || root.length === 0) return undefined;
  const maxChars = options.maxChars ?? WORKSPACE_DIFF_MAX_CHARS;
  const unavailable = (reason: string): string =>
    `${WORKSPACE_DIFF_UNAVAILABLE_PREFIX} ${reason}. Review the recorded tool calls and observations instead.)`;
  try {
    // Outside a repository `git diff` silently switches to comparing paths, so ask first.
    if ((await git(root, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true")
      return unavailable("the workspace is not a git work tree");
  } catch {
    return unavailable("the workspace is not a git repository");
  }
  const base = options.baseRevision ?? "HEAD";
  const touched = new Set(options.touchedPaths ?? []);
  const rankPath = (file: string): number =>
    isTestVerdictPath(file) ? 0 : touched.has(file) ? 1 : 2;
  let tracked: FileDiff[];
  let untracked: { readonly diffs: FileDiff[]; readonly unshown: number };
  try {
    tracked = trackedFileDiffs(
      await git(root, [
        "diff",
        base,
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--relative",
        "-M",
        "--",
        ...(await diffPathspec(root, base)),
      ]),
    );
    untracked = await untrackedFileDiffs(root, rankPath);
  } catch {
    return unavailable("git could not produce it (no commit yet, or the diff is too large)");
  }
  const head = options.baseRevision !== undefined ? await currentHead(root) : undefined;
  const headMoved =
    options.baseRevision !== undefined && head !== undefined && head !== options.baseRevision;
  const baseLabel =
    options.baseRevision === undefined ? "the last commit" : "the commit the turn started from";
  const files = [...tracked, ...untracked.diffs]
    .map((file, index) => ({ file, index }))
    .sort((left, right) => rankPath(left.file.path) - rankPath(right.file.path) || left.index - right.index)
    .map(({ file }) => file);
  const headMovedLine = headMoved
    ? `HEAD moved during the turn (${shortRevision(options.baseRevision)} → ${shortRevision(head)}): work committed during the turn still appears in this diff.`
    : undefined;
  if (files.length === 0) {
    return [
      `(No changes against ${baseLabel}, and no untracked files.)`,
      ...(headMovedLine !== undefined ? [headMovedLine] : []),
    ].join("\n");
  }

  const listing =
    files
      .slice(0, LISTED_PATHS_MAX)
      .map((file) => `${file.status} ${file.path}`)
      .join(", ") +
    (files.length > LISTED_PATHS_MAX ? `, … ${files.length - LISTED_PATHS_MAX} more` : "") +
    (untracked.unshown > 0 ? ` (+${untracked.unshown} untracked files not shown)` : "");
  const shown = new Set(files.map((file) => file.path));
  const writtenButAbsent = [...touched].filter((file) => !shown.has(file));
  const lines = [
    options.baseRevision === undefined
      ? "Changes against the last commit (HEAD); edits made before this turn can appear here too."
      : `Changes against the commit the turn started from (${shortRevision(options.baseRevision)}); uncommitted edits made before this turn can appear here too.`,
    ...(headMovedLine !== undefined ? [headMovedLine] : []),
    `Changes under protected paths are left out: ${CHAT_DIFF_LEFT_OUT}.`,
    `Changed paths (M modified, A added, D deleted, R renamed, ? untracked): ${listing}`,
    ...(touched.size > 0
      ? [`Paths this turn's tools wrote: ${[...touched].slice(0, LISTED_PATHS_MAX).join(", ")}`]
      : []),
    ...(writtenButAbsent.length > 0
      ? [
          `Written this turn but absent from this diff (unchanged, gitignored or outside the repository; check them in the tool record): ${writtenButAbsent.slice(0, LISTED_PATHS_MAX).join(", ")}`,
        ]
      : []),
  ];
  let used = lines.join("\n").length;
  const omitted: string[] = [];
  for (const file of files) {
    // A file that does not fit whole is shown in part while a useful excerpt still fits.
    const room = Math.min(FILE_DIFF_MAX_CHARS, maxChars - used - 1);
    if (room < FILE_DIFF_MIN_EXCERPT_CHARS && file.text.length > room) {
      omitted.push(file.path);
      continue;
    }
    const text = excerpt(file.text, room);
    lines.push(text);
    used += text.length + 1;
  }
  if (omitted.length > 0)
    lines.push(
      `[diff not shown for ${omitted.length} file(s), over the budget: ${omitted.slice(0, LISTED_PATHS_MAX).join(", ")}]`,
    );
  return safeTuiText(lines.join("\n"));
}

function shortRevision(revision: string | undefined): string {
  return revision === undefined ? "?" : revision.slice(0, 12);
}
