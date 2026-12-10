/**
 * The few git reads the version gates make. Every call is a read; nothing here writes to a
 * repository. A failure to answer is an error, never an empty answer: a gate that cannot read the
 * base commit must not pass as if the base had no reports.
 */

import { spawnSync } from "node:child_process";

function git(root, args, { allowFailure = false } = {}) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw new Error(`git ${args.join(" ")}: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(" ")} exited ${result.status}: ${result.stderr.trim()}`);
  }
  return result;
}

/** The full commit id a ref names, or a thrown error naming the ref. */
export function resolveCommit(root, ref) {
  const result = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true });
  if (result.status !== 0) throw new Error(`cannot resolve ${JSON.stringify(ref)} to a commit in ${root}; fetch it first (actions/checkout needs fetch-depth: 0)`);
  return result.stdout.trim();
}

/** Paths (repo-relative, `/`-separated) of files under `directory` at `commit`. */
export function listFilesAt(root, commit, directory) {
  const result = git(root, ["ls-tree", "-r", "--name-only", "-z", commit, "--", directory]);
  return result.stdout.split("\0").filter(Boolean);
}

/** A file's text at `commit`, or null when the commit does not have that path. */
export function readFileAt(root, commit, file) {
  const probe = git(root, ["cat-file", "-e", `${commit}:${file}`], { allowFailure: true });
  if (probe.status !== 0) return null;
  return git(root, ["show", `${commit}:${file}`]).stdout;
}

/** The best common ancestor of two commits (what a pull request is compared against). */
export function mergeBase(root, a, b) {
  return git(root, ["merge-base", a, b]).stdout.trim();
}

/** Whether `ancestor` is `descendant` or one of its ancestors. */
export function isAncestor(root, ancestor, descendant) {
  const result = git(root, ["merge-base", "--is-ancestor", ancestor, descendant], { allowFailure: true });
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Error(`git merge-base --is-ancestor ${ancestor} ${descendant} exited ${result.status}: ${result.stderr.trim()}`);
}

/** The branch checked out at `root`, or null on a detached HEAD (a CI checkout of a pull request). */
export function checkedOutBranch(root) {
  const result = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function headCommit(root) {
  return resolveCommit(root, "HEAD");
}
