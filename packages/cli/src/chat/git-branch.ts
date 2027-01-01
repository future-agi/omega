import { execFile, execFileSync } from "../own-programs.js";
import { repositoryByText } from "./other-computer.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";

/**
 * Resolve the current git branch for the workspace, for the live HUD/statusline.
 *
 * Every reference terminal coding agent (Claude Code, Codex, Hermes, claw-code) surfaces the working
 * branch in its persistent status surface — it is one of the facts a developer checks constantly. Omega's
 * statusline rendered model/session/tokens/cost but not the branch; this closes that gap.
 *
 * Contract: fail-soft and cheap. Outside a git repo, when git is absent, or on any error we return
 * `undefined` so the caller simply omits the chip (never throws, never blocks the turn). Results are
 * memoized per workspace with a short TTL so the four per-turn statusline renders spawn `git` at most
 * once, while a mid-session branch switch (`/branch`, an external `git checkout`) is reflected on the
 * next turn rather than being pinned for the whole session.
 */

const BRANCH_CACHE_TTL_MS = 2_000;

interface BranchCacheEntry {
  readonly value: string | undefined;
  readonly at: number;
}

const branchCache = new Map<string, BranchCacheEntry>();

/** Default monotonic-ish clock; injectable for deterministic tests. */
function defaultNow(): number {
  return Date.now();
}

function readBranch(workspaceRoot: string): string | undefined {
  const byText = repositoryByText(workspaceRoot);
  if (byText !== undefined) return byText.branch;
  try {
    const out = execFileSync("git", [...NO_GIT_PROGRAMS, "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_000,
    }).trim();
    if (out.length === 0) {
      return undefined;
    }
    // `--abbrev-ref HEAD` reports the literal "HEAD" when detached; surface that as a readable label.
    if (out === "HEAD") {
      try {
        const sha = execFileSync("git", [...NO_GIT_PROGRAMS, "rev-parse", "--short", "HEAD"], {
          cwd: workspaceRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1_000,
        }).trim();
        return sha.length > 0 ? `detached@${sha}` : "detached";
      } catch {
        return "detached";
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

function runGitAsync(workspaceRoot: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...NO_GIT_PROGRAMS, ...args],
      {
        cwd: workspaceRoot,
        env: { ...process.env, ...NO_GIT_FETCH },
        encoding: "utf8",
        timeout: 1_000,
      },
      (error, stdout) =>
        resolve(error === null && typeof stdout === "string" ? stdout.trim() : undefined),
    );
  });
}

async function readBranchAsync(workspaceRoot: string): Promise<string | undefined> {
  const byText = repositoryByText(workspaceRoot);
  if (byText !== undefined) return byText.branch;
  try {
    const out = await runGitAsync(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (out === undefined || out.length === 0) return undefined;
    // `--abbrev-ref HEAD` reports the literal "HEAD" when detached; surface that as a readable label.
    if (out === "HEAD") {
      const sha = await runGitAsync(workspaceRoot, ["rev-parse", "--short", "HEAD"]);
      return sha === undefined || sha.length === 0 ? "detached" : `detached@${sha}`;
    }
    return out;
  } catch {
    return undefined;
  }
}

/** The branch and the last commit of the project in `workspaceRoot`, to see whether it has moved on; undefined without one. */
export async function projectState(workspaceRoot: string): Promise<string | undefined> {
  const [branch, commit] = await Promise.all([
    readBranchAsync(workspaceRoot),
    runGitAsync(workspaceRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]),
  ]);
  return branch === undefined && commit === undefined
    ? undefined
    : `${branch ?? ""} ${commit ?? ""}`;
}

/** What {@link currentGitBranchAsync} found last in each folder. */
const readLast = new Map<string, BranchCacheEntry>();

/**
 * The branch that {@link currentGitBranchAsync} found last in `workspaceRoot`: a chat's launch has just asked for it, and asking git once more
 * at once would hold the event loop. `isOld` says that it is worth another look, which nobody has to wait for. Git is asked at once only
 * when nobody has asked for this folder.
 */
export function branchReadBefore(
  workspaceRoot: string,
  now: () => number = defaultNow,
): { readonly branch: string | undefined; readonly isOld: boolean } {
  const last = readLast.get(workspaceRoot);
  return last === undefined
    ? // The first branch lookup belongs behind the launch. `currentGitBranch` is
      // synchronous and can hold the event loop on a cold repository.
      { branch: undefined, isOld: true }
    : { branch: last.value, isOld: now() - last.at >= BRANCH_CACHE_TTL_MS };
}

/**
 * Current branch label for `workspaceRoot`, or `undefined` when not determinable. Memoized with a short
 * TTL. `now`/`read` are injectable so tests can drive the cache without spawning a real process.
 */
export function currentGitBranch(
  workspaceRoot: string,
  now: () => number = defaultNow,
  read: (root: string) => string | undefined = readBranch,
): string | undefined {
  const at = now();
  const cached = branchCache.get(workspaceRoot);
  if (cached !== undefined && at - cached.at < BRANCH_CACHE_TTL_MS) {
    return cached.value;
  }
  const value = read(workspaceRoot);
  branchCache.set(workspaceRoot, { value, at });
  return value;
}

/** Resolve the branch without blocking the TUI launch on a synchronous child-process wait. */
export async function currentGitBranchAsync(
  workspaceRoot: string,
  read: (root: string) => Promise<string | undefined> = readBranchAsync,
): Promise<string | undefined> {
  const at = defaultNow();
  let value: string | undefined;
  try {
    value = await read(workspaceRoot);
  } catch {
    // no branch to show
  }
  if (at >= (readLast.get(workspaceRoot)?.at ?? 0)) readLast.set(workspaceRoot, { value, at }); // an older look can end later
  return value;
}

/** Clear the branch cache. Test-only seam. */
export function resetGitBranchCacheForTests(): void {
  branchCache.clear();
  readLast.clear();
}
