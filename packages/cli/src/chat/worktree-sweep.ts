import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * W2-00 — orphaned background-worktree sweep.
 *
 * Background lanes check out isolated git worktrees under `$TMPDIR/omega-chat-worktrees/…` (one
 * ~136MB checkout per lane). Crashed processes and interrupted tests leak them — observed: 83GB /
 * 307 abandoned checkouts. This module decides, PURELY (directory list + durable lane records in,
 * delete-list out), which checkouts are safe to reclaim; a thin runner applies the decision through
 * injected fs effects so the logic stays unit-testable without touching disk.
 *
 * A directory is ORPHANED only when BOTH hold:
 *   (a) no durable lane record references it, or every record that does is settled
 *       (done / failed / cancelled) — records still `running` or resumable (`stale`) always protect;
 *   (b) its mtime is older than the age threshold (default 24h, env `OMEGA_WORKTREE_SWEEP_MAX_AGE_H`).
 * Conservative by construction: other live sessions sharing the durable store surface as
 * running/stale records, and nothing younger than the threshold is ever touched. Only checkouts the
 * durable store can speak for are listed at all: this repository's, from sessions in that store. A
 * chat in another repository, or in another folder of this one, keeps its records elsewhere.
 */

export const WORKTREE_SWEEP_MAX_AGE_ENV = "OMEGA_WORKTREE_SWEEP_MAX_AGE_H";
export const DEFAULT_WORKTREE_SWEEP_MAX_AGE_HOURS = 24;

/** One enumerated checkout directory under the worktree root. */
export interface WorktreeSweepCandidate {
  readonly path: string;
  readonly mtimeMs: number;
}

export type WorktreeSweepLaneStatus = "running" | "done" | "failed" | "stale" | "cancelled";

/** The sweep-relevant projection of a durable background-lane record. */
export interface WorktreeSweepLaneRecord {
  readonly status: WorktreeSweepLaneStatus;
  readonly worktreePath?: string;
  /** Set after the lane's checkout diff was durably exported (or proven clean). */
  readonly recoveryPatchPath?: string;
}

/** Resolve the orphan age threshold: `OMEGA_WORKTREE_SWEEP_MAX_AGE_H` (positive hours, fractions ok), default 24h. */
export function resolveWorktreeSweepMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[WORKTREE_SWEEP_MAX_AGE_ENV];
  if (raw !== undefined && raw.trim().length > 0) {
    const hours = Number(raw);
    if (Number.isFinite(hours) && hours > 0) {
      return hours * 60 * 60 * 1000;
    }
  }
  return DEFAULT_WORKTREE_SWEEP_MAX_AGE_HOURS * 60 * 60 * 1000;
}

/**
 * Pure decision: which candidates are orphaned and safe to delete. A candidate survives when it is
 * younger than `maxAgeMs` OR any running/stale lane record references it (path-equal, or one path
 * contains the other, so a protected checkout also protects its parent session directory).
 */
export function selectOrphanedWorktrees(input: {
  readonly candidates: readonly WorktreeSweepCandidate[];
  readonly records: readonly WorktreeSweepLaneRecord[];
  readonly nowMs: number;
  readonly maxAgeMs: number;
}): WorktreeSweepCandidate[] {
  const heldPaths: string[] = [];
  for (const record of input.records) {
    if (record.worktreePath === undefined) {
      continue;
    }
    if (record.status !== "running" && record.status !== "stale" && record.recoveryPatchPath !== undefined) {
      continue; // terminal lanes release only after their diff was exported (or proven clean)
    }
    heldPaths.push(path.resolve(record.worktreePath));
  }
  return input.candidates.filter((candidate) => {
    if (input.nowMs - candidate.mtimeMs < input.maxAgeMs) {
      return false; // too young — a live lane we cannot see may still be inside
    }
    const resolved = path.resolve(candidate.path);
    return !heldPaths.some((held) => pathsOverlap(held, resolved));
  });
}

/** True when the paths are equal or one contains the other (separator-boundary safe). */
function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

/** Injected fs effects — the runner never touches the filesystem directly. */
export interface WorktreeSweepFsIo {
  /** Enumerate checkout directories under the worktree root (may throw; the caller treats that as a failed sweep). */
  readonly listCandidates: () => readonly WorktreeSweepCandidate[];
  /** Recursive size of a directory in bytes (for the receipt line). */
  readonly directorySizeBytes: (dirPath: string) => number;
  /** Delete one checkout directory; MUST throw on failure so the runner can count it and retry next sweep. */
  readonly removeDirectory: (dirPath: string) => void;
  /** Optional one-shot cleanup after any removal (e.g. `git worktree prune`); best-effort. */
  readonly finalize?: () => void;
}

export interface WorktreeSweepOutcome {
  readonly removedCount: number;
  readonly removedBytes: number;
  /** Orphans whose deletion failed this pass (still on disk; the next sweep retries them). */
  readonly failedCount: number;
}

/**
 * Apply the pure decision through injected fs effects. Individual delete failures are counted, never
 * thrown — a checkout held open by a live process simply waits for the next sweep. `listCandidates`
 * failures DO propagate: the caller reports one non-fatal note and moves on.
 */
export function runWorktreeSweep(input: {
  readonly records: readonly WorktreeSweepLaneRecord[];
  readonly maxAgeMs: number;
  readonly nowMs?: number;
  readonly fs: WorktreeSweepFsIo;
}): WorktreeSweepOutcome {
  const nowMs = input.nowMs ?? Date.now();
  const orphans = selectOrphanedWorktrees({
    candidates: input.fs.listCandidates(),
    records: input.records,
    nowMs,
    maxAgeMs: input.maxAgeMs
  });
  let removedCount = 0;
  let removedBytes = 0;
  let failedCount = 0;
  for (const orphan of orphans) {
    let sizeBytes = 0;
    try {
      sizeBytes = input.fs.directorySizeBytes(orphan.path);
    } catch {
      // Size is receipt garnish — an unreadable subtree must not block the reclaim.
    }
    try {
      input.fs.removeDirectory(orphan.path);
      removedCount += 1;
      removedBytes += sizeBytes;
    } catch {
      failedCount += 1;
    }
  }
  if (removedCount > 0) {
    try {
      input.fs.finalize?.();
    } catch {
      // Metadata cleanup is best-effort.
    }
  }
  return { removedCount, removedBytes, failedCount };
}

/** The folder that holds the lane checkouts of every repository. */
export function worktreeBucket(): string {
  return path.join(tmpdir(), "omega-chat-worktrees");
}

/**
 * Whether `candidate` could be a checkout that Omega made: an absolute path, spelled without `.` or
 * `..` segments, strictly inside the worktree area. A path read back from a session record can say
 * anything, so it must pass this before git runs in it or a removal reaches it.
 */
export function isBackgroundWorktreePath(candidate: string): boolean {
  return path.isAbsolute(candidate) && path.resolve(candidate) === candidate && isStrictlyInside(worktreeBucket(), candidate);
}

export function isStrictlyInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** In the folder of a session: the names of the checkouts that Omega made there, one on each line. */
export const MADE_CHECKOUTS = ".omega-checkouts";

/** Whether Omega made this checkout: it is in the worktree area with no link on the way, and Omega wrote its name down when it made it. */
export function isMadeByOmega(checkout: string): boolean {
  if (!isBackgroundWorktreePath(checkout)) return false;
  const area = worktreeBucket();
  const names = path.join(path.dirname(checkout), MADE_CHECKOUTS);
  try {
    return realpathSync(checkout) === path.join(realpathSync(area), path.relative(area, checkout)) &&
      lstatSync(names).isFile() && readFileSync(names, "utf8").split("\n").includes(path.basename(checkout));
  } catch {
    return false;
  }
}

/** Ends the name of a checkout that is being removed. Its work is saved or not wanted: whoever finds one deletes it. */
export const LEAVING_CHECKOUT = ".omega-leaving";

/**
 * Real fs effects for the sweep. Layout under the root is `<repo-hash>/<session>/<taskId>`; the
 * candidates are the task directories of the given repository bucket and sessions. After deleting a
 * checkout, now-empty session/bucket parents are pruned; `finalize` runs `git worktree prune` on
 * the current workspace so this repo's stale registrations go too.
 */
export function createWorktreeSweepFsIo(options: {
  /** This repository's directory under the worktree root (`backgroundWorktreeBucket`). */
  readonly bucketDir: string;
  /** Session directory names whose lane records the caller holds; other sessions are left alone. */
  readonly sessions: ReadonlySet<string>;
  readonly workspaceRoot?: string;
}): WorktreeSweepFsIo {
  const bucketDir = path.resolve(options.bucketDir);
  return {
    listCandidates: () => {
      const candidates: WorktreeSweepCandidate[] = [];
      for (const session of listSubdirectories(bucketDir)) {
        if (!options.sessions.has(path.basename(session))) continue;
        for (const checkout of listSubdirectories(session)) {
          try {
            candidates.push({ path: checkout, mtimeMs: statSync(checkout).mtimeMs });
          } catch {
            // Raced away between readdir and stat — skip.
          }
        }
      }
      return candidates;
    },
    directorySizeBytes: (dirPath) => directorySizeBytes(dirPath),
    removeDirectory: (dirPath) => {
      const resolved = path.resolve(dirPath);
      if (!resolved.startsWith(bucketDir + path.sep)) {
        throw new Error(`refusing to delete outside this repository's worktrees: ${resolved}`);
      }
      const leaving = resolved.endsWith(LEAVING_CHECKOUT) ? resolved : `${resolved}${LEAVING_CHECKOUT}`;
      if (leaving !== resolved) renameSync(resolved, leaving); // all of it or nothing, also when the process ends now
      rmSync(leaving, { recursive: true, force: true });
      removeEmptyParents(resolved, path.dirname(bucketDir));
    },
    finalize: () => {
      if (options.workspaceRoot === undefined) {
        return;
      }
      try {
        execFileSync("git", [...NO_GIT_PROGRAMS, "-C", options.workspaceRoot, "worktree", "prune"], {
          encoding: "utf8",
          env: { ...process.env, ...NO_GIT_FETCH },
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch {
        // Not a git workspace / git unavailable — nothing to prune.
      }
    }
  };
}

function listSubdirectories(dirPath: string): string[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dirPath, entry.name));
  } catch {
    return []; // missing root or unreadable level — nothing to enumerate
  }
}

function directorySizeBytes(dirPath: string): number {
  let total = 0;
  let entries: readonly Dirent[];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return total;
  }
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += directorySizeBytes(entryPath);
    } else if (entry.isFile()) {
      try {
        total += statSync(entryPath).size;
      } catch {
        // Raced away — skip.
      }
    }
  }
  return total;
}

/** Prune now-empty session/bucket directories after a checkout is deleted (never the root itself). */
function removeEmptyParents(deletedPath: string, rootDir: string): void {
  let parent = path.dirname(deletedPath);
  while (parent !== rootDir && parent.startsWith(rootDir + path.sep)) {
    try {
      if (readdirSync(parent).join() === MADE_CHECKOUTS) rmSync(path.join(parent, MADE_CHECKOUTS));
      rmdirSync(parent); // non-recursive: only succeeds when empty
    } catch {
      return; // non-empty or busy — stop climbing
    }
    parent = path.dirname(parent);
  }
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";
