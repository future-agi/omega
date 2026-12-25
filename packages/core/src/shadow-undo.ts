/**
 * Non-Polluting Git-Shadow Checkpoint & 1-Keystroke `/undo` Engine.
 *
 * Captures working-tree + untracked file snapshots into `refs/omega/shadow/<turnId>` using an
 * isolated temporary `GIT_INDEX_FILE` + `git write-tree` + `git commit-tree` + `git update-ref`.
 * NEVER mutates user `HEAD`, real `.git/index`, `git stash`, or branch commit history.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Metadata for a single non-polluting git-shadow checkpoint. */
export interface ShadowCheckpoint {
  readonly turnId: string;
  readonly refName: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly createdAtIso: string;
  readonly label?: string;
}

/** Result of restoring a workspace from a git-shadow checkpoint. */
export interface ShadowUndoResult {
  readonly ok: boolean;
  readonly turnId: string;
  readonly refName: string;
  readonly restoredFiles: number;
  readonly removedUntrackedFiles: number;
  readonly durationMs: number;
}

/** Configuration for `createShadowUndoManager`. */
export interface ShadowUndoManagerOptions {
  /** Git ref namespace for shadow snapshots (default: `"refs/omega/shadow"`). */
  readonly refPrefix?: string;
  /** Default number of recent shadow checkpoints kept by `pruneOldShadows` (default: 50). */
  readonly maxCheckpoints?: number;
  /** Path to the `git` executable (default: `"git"`). */
  readonly gitBin?: string;
}

/** Non-polluting git-shadow checkpoint and instant `/undo` manager. */
export interface ShadowUndoManager {
  /** Snapshot working tree + untracked files into `refs/omega/shadow/<turnId>`. */
  checkpoint(options?: {
    readonly turnId?: string;
    readonly label?: string;
  }): Promise<ShadowCheckpoint>;
  /** List existing shadow checkpoints, newest first. */
  listCheckpoints(): Promise<readonly ShadowCheckpoint[]>;
  /** Return unified diff between the shadow checkpoint and the current working tree. */
  diffFromCheckpoint(turnId: string): Promise<string>;
  /** Restore working tree to the exact state captured in `turnId` without touching `HEAD` or `.git/index`. */
  undo(turnId: string): Promise<ShadowUndoResult>;
  /** Delete oldest shadow refs beyond `keepCount`. */
  pruneOldShadows(keepCount?: number): Promise<number>;
}

function isValidTurnId(value: string): boolean {
  if (value.length === 0 || value.includes("..")) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ok =
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) || // a-z
      code === 45 || // -
      code === 46 || // .
      code === 95; // _
    if (!ok) return false;
  }
  return true;
}

function sanitizeTurnId(raw?: string): string {
  if (raw === undefined || raw.trim().length === 0) {
    return randomUUID();
  }
  const trimmed = raw.trim();
  if (!isValidTurnId(trimmed)) {
    throw new TypeError(`Invalid shadow checkpoint turnId: "${raw}".`);
  }
  return trimmed;
}

/**
 * Create a `ShadowUndoManager` bound to a git repository root.
 * All operations use an isolated temporary `GIT_INDEX_FILE` so `.git/index`, `HEAD`, and `git stash`
 * are never modified.
 */
export function createShadowUndoManager(
  repoRoot: string,
  options: ShadowUndoManagerOptions = {},
): ShadowUndoManager {
  const cwd = resolve(repoRoot);
  const gitBin = options.gitBin ?? "git";
  let refPrefix = options.refPrefix ?? "refs/omega/shadow";
  while (refPrefix.endsWith("/")) {
    refPrefix = refPrefix.slice(0, -1);
  }
  const defaultKeepCount = Math.max(1, Math.floor(options.maxCheckpoints ?? 50));

  async function runGit(
    args: readonly string[],
    extraEnv?: Readonly<Record<string, string>>,
  ): Promise<string> {
    const env = extraEnv !== undefined ? { ...process.env, ...extraEnv } : process.env;
    const { stdout } = await execFileAsync(gitBin, [...args], {
      cwd,
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }

  async function withTempIndex<T>(fn: (indexFile: string) => Promise<T>): Promise<T> {
    const indexFile = join(tmpdir(), `omega-shadow-idx-${randomUUID()}`);
    try {
      return await fn(indexFile);
    } finally {
      await unlink(indexFile).catch(() => undefined);
    }
  }

  async function resolveRefCommit(
    turnId: string,
  ): Promise<{ readonly refName: string; readonly commitSha: string; readonly treeSha: string }> {
    const safeId = sanitizeTurnId(turnId);
    const refName = `${refPrefix}/${safeId}`;
    const commitSha = (await runGit(["rev-parse", "--verify", refName])).trim();
    const treeSha = (await runGit(["rev-parse", "--verify", `${commitSha}^{tree}`])).trim();
    return { refName, commitSha, treeSha };
  }

  return {
    async checkpoint(checkpointOptions?: {
      readonly turnId?: string;
      readonly label?: string;
    }): Promise<ShadowCheckpoint> {
      const turnId = sanitizeTurnId(checkpointOptions?.turnId);
      const refName = `${refPrefix}/${turnId}`;
      const label = checkpointOptions?.label;
      const createdAtIso = new Date().toISOString();

      return withTempIndex(async (indexFile) => {
        const idxEnv = { GIT_INDEX_FILE: indexFile };
        await runGit(["add", "-A"], idxEnv);
        const treeSha = (await runGit(["write-tree"], idxEnv)).trim();
        const message =
          label !== undefined && label.length > 0
            ? `omega-shadow:${turnId}:${label}`
            : `omega-shadow:${turnId}`;
        const commitSha = (
          await runGit(["commit-tree", treeSha, "-m", message], {
            ...idxEnv,
            GIT_AUTHOR_NAME: "Omega Shadow",
            GIT_AUTHOR_EMAIL: "shadow@omega.local",
            GIT_COMMITTER_NAME: "Omega Shadow",
            GIT_COMMITTER_EMAIL: "shadow@omega.local",
          })
        ).trim();
        await runGit(["update-ref", refName, commitSha]);
        return {
          turnId,
          refName,
          commitSha,
          treeSha,
          createdAtIso,
          ...(label !== undefined ? { label } : {}),
        };
      });
    },

    async listCheckpoints(): Promise<readonly ShadowCheckpoint[]> {
      const out = await runGit([
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)\t%(objectname)\t%(tree)\t%(committerdate:iso-strict)\t%(contents:subject)",
        `${refPrefix}/`,
      ]);
      const checkpoints: ShadowCheckpoint[] = [];
      for (const rawLine of out.split("\n")) {
        const line = rawLine.trim();
        if (line.length === 0) continue;
        const parts = line.split("\t");
        if (parts.length < 4) continue;
        const refName = parts[0]!;
        const commitSha = parts[1]!;
        const treeSha = parts[2]!;
        const createdAtIso = parts[3]!;
        const subject = parts[4] ?? "";
        const prefixWithSlash = `${refPrefix}/`;
        const turnId = refName.startsWith(prefixWithSlash)
          ? refName.slice(prefixWithSlash.length)
          : refName;
        const labelPrefix = `omega-shadow:${turnId}:`;
        const label = subject.startsWith(labelPrefix)
          ? subject.slice(labelPrefix.length)
          : undefined;
        checkpoints.push({
          turnId,
          refName,
          commitSha,
          treeSha,
          createdAtIso,
          ...(label !== undefined ? { label } : {}),
        });
      }
      return checkpoints;
    },

    async diffFromCheckpoint(turnId: string): Promise<string> {
      const { treeSha } = await resolveRefCommit(turnId);
      return withTempIndex(async (indexFile) => {
        const idxEnv = { GIT_INDEX_FILE: indexFile };
        await runGit(["add", "-A"], idxEnv);
        const currentTreeSha = (await runGit(["write-tree"], idxEnv)).trim();
        if (currentTreeSha === treeSha) return "";
        return runGit(["diff-tree", "-p", treeSha, currentTreeSha]);
      });
    },

    async undo(turnId: string): Promise<ShadowUndoResult> {
      const start = performance.now();
      const { refName, treeSha } = await resolveRefCommit(turnId);

      return withTempIndex(async (indexFile) => {
        const idxEnv = { GIT_INDEX_FILE: indexFile };
        await runGit(["add", "-A"], idxEnv);
        const currentFilesRaw = await runGit(["ls-files", "-z"], idxEnv);
        const currentFiles = currentFilesRaw.split("\0").filter((p) => p.length > 0);

        const shadowFilesRaw = await runGit(["ls-tree", "-r", "--name-only", "-z", treeSha]);
        const shadowFiles = shadowFilesRaw.split("\0").filter((p) => p.length > 0);
        const shadowFileSet = new Set(shadowFiles);

        let removedUntrackedFiles = 0;
        for (const relPath of currentFiles) {
          if (!shadowFileSet.has(relPath)) {
            await rm(resolve(cwd, relPath), { force: true });
            removedUntrackedFiles += 1;
          }
        }

        await runGit(["read-tree", "--empty"], idxEnv);
        await runGit(["read-tree", treeSha], idxEnv);
        if (shadowFiles.length > 0) {
          await runGit(["checkout-index", "-a", "-f"], idxEnv);
        }

        const durationMs = Number(Math.max(0, performance.now() - start).toFixed(3));
        return {
          ok: true,
          turnId,
          refName,
          restoredFiles: shadowFiles.length,
          removedUntrackedFiles,
          durationMs,
        };
      });
    },

    async pruneOldShadows(keepCount: number = defaultKeepCount): Promise<number> {
      const keep = Math.max(0, Math.floor(keepCount));
      const all = await this.listCheckpoints();
      if (all.length <= keep) return 0;
      const toDelete = all.slice(keep);
      for (const cp of toDelete) {
        await runGit(["update-ref", "-d", cp.refName]);
      }
      return toDelete.length;
    },
  };
}
