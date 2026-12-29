/**
 * `omega update` core (U2) — git-source self-update (Omega isn't published to a registry, so the real update
 * path is `git pull` + rebuild). The DECISION is pure + tested; the git/build side effects are defensive
 * shell-outs (any failure → treated as "can't", never throws).
 */
import { execFile, execFileSync } from "../own-programs.js";
import { realpathSync } from "node:fs";
import { omegaCheckoutRoot, runInCheckoutSync } from "@omega/studio";

export type UpdateAction =
  | { readonly kind: "not-git" }
  | { readonly kind: "no-upstream" }
  | { readonly kind: "up-to-date" }
  | { readonly kind: "behind"; readonly behind: number };

/** Decide what `omega update` should do from the observed repo state. Pure. */
export function decideUpdateAction(ctx: { readonly isGitRepo: boolean; readonly hasUpstream: boolean; readonly behind: number }): UpdateAction {
  if (!ctx.isGitRepo) { return { kind: "not-git" }; }
  if (!ctx.hasUpstream) { return { kind: "no-upstream" }; }
  if (ctx.behind <= 0) { return { kind: "up-to-date" }; }
  return { kind: "behind", behind: ctx.behind };
}

/** Parse a `git rev-list --count` integer (defensive: junk → 0). Pure. */
export function parseCount(out: string): number {
  const n = Number.parseInt(out.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function git(args: readonly string[], cwd: string): string | undefined {
  try {
    return execFileSync("git", args as string[], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
}

export function isGitRepo(cwd: string): boolean {
  return git(["rev-parse", "--is-inside-work-tree"], cwd)?.trim() === "true";
}
export function hasUpstream(cwd: string): boolean {
  return git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd) !== undefined;
}
export function gitFetch(cwd: string): boolean {
  return git(["fetch", "--quiet"], cwd) !== undefined;
}
export function behindCount(cwd: string): number {
  return parseCount(git(["rev-list", "--count", "HEAD..@{u}"], cwd) ?? "0");
}
export function shortSha(cwd: string): string {
  return git(["rev-parse", "--short", "HEAD"], cwd)?.trim() ?? "?";
}
export function repoToplevel(cwd: string): string | undefined {
  return git(["rev-parse", "--show-toplevel"], cwd)?.trim() || undefined;
}
/** {@link repoToplevel} of a folder inside a checkout, undefined elsewhere, without holding the event loop. */
export function checkoutAround(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile("git", ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], { cwd, encoding: "utf8" }, (error, stdout) => {
        const [isInside, root = ""] = error === null ? String(stdout).split(/\r?\n/u) : [];
        resolve(isInside === "true" && root.trim() !== "" ? root.trim() : undefined);
      });
    } catch {
      resolve(undefined);
    }
  });
}
/** Fast-forward pull only (never merges/rebases — bails if the tree diverged or is dirty). */
export function gitPullFfOnly(cwd: string): boolean {
  return git(["pull", "--ff-only"], cwd) !== undefined;
}

/**
 * Rebuild the CLI after a pull. Returns false on failure (caller surfaces a "run pnpm build" hint). pnpm
 * runs only in the Omega checkout this CLI is built in (module-scope.ts), and only when that is `repoRoot`.
 */
export function rebuildCli(repoRoot: string): boolean {
  try {
    const checkout = omegaCheckoutRoot(import.meta.url);
    if (checkout === undefined || realpathSync(checkout) !== realpathSync(repoRoot)) return false;
    runInCheckoutSync(import.meta.url, "pnpm", ["--filter", "@omega/cli", "build"], { stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

/** Read-only "how many commits behind upstream" after a fetch (undefined when not a git/upstream repo). */
export function checkBehind(cwd: string): number | undefined {
  if (!isGitRepo(cwd) || !hasUpstream(cwd)) { return undefined; }
  gitFetch(cwd);
  return behindCount(cwd);
}
