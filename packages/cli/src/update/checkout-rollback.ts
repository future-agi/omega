/**
 * `omega update rollback` for a source checkout: undo the last `omega update`, one step back.
 *
 * `omega update` records the commit it pulled from in the checkout's own git directory
 * ({@link recordCheckoutUpdate}). Rollback moves the same branch back to that commit with
 * `git reset --keep` (never a detached checkout, so the branch keeps its upstream and `omega update` can
 * pull forward again), records the reverse, and rebuilds the CLI. It refuses on changes to tracked files, on
 * an untracked file (git-ignored ones included) where the reset would write (checkout-in-the-way.ts), when
 * git cannot list where it would write, and when the branch moved after the update. It never moves a file
 * of yours aside: it names what is in the way and leaves moving it to you.
 *
 * Nothing here touches the network.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ignoredByGit, pathsInTheWay } from "./checkout-in-the-way.js";

/** The file, in the checkout's own git directory, that records the last `omega update`. */
const RECORD_FILE = "omega-update-rollback.json";
const COMMIT_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;

/** What `omega update` moved: `branch` went from commit `from` to commit `to`. */
export interface CheckoutUpdateRecord {
  readonly branch: string;
  readonly from: string;
  readonly to: string;
}

function gitRun(root: string, args: readonly string[]): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(root: string, args: readonly string[]): string | undefined {
  const result = gitRun(root, args);
  return result.ok ? result.stdout.trim() : undefined;
}

/** The branch the checkout is on and its full commit; undefined on a detached HEAD or outside git. */
export function checkoutHead(root: string): { readonly branch: string; readonly commit: string } | undefined {
  const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const commit = git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  return branch !== undefined && branch.length > 0 && commit !== undefined && COMMIT_PATTERN.test(commit) ? { branch, commit } : undefined;
}

/** The record's path: inside the checkout's git directory (per worktree), never in the working tree. */
export function checkoutUpdateRecordPath(root: string): string | undefined {
  const relative = git(root, ["rev-parse", "--git-path", RECORD_FILE]);
  return relative === undefined || relative.length === 0 ? undefined : path.resolve(root, relative);
}

function writeRecord(root: string, record: CheckoutUpdateRecord): boolean {
  const file = checkoutUpdateRecordPath(root);
  if (file === undefined) {
    return false;
  }
  try {
    writeFileSync(file, `${JSON.stringify({ ...record, recordedAt: new Date().toISOString() }, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * After `omega update` pulled, record where the branch came from so rollback can undo it. Records only a
 * real move on the same branch. Best-effort: false when nothing was recorded.
 */
export function recordCheckoutUpdate(root: string, before: { readonly branch: string; readonly commit: string } | undefined): boolean {
  const after = checkoutHead(root);
  if (before === undefined || after === undefined || after.branch !== before.branch || after.commit === before.commit) {
    return false;
  }
  return writeRecord(root, { branch: after.branch, from: before.commit, to: after.commit });
}

/** Read the last record; undefined when there is none or it is malformed. */
export function readCheckoutUpdateRecord(root: string): CheckoutUpdateRecord | undefined {
  const file = checkoutUpdateRecordPath(root);
  if (file === undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const { branch, from, to } = parsed;
    if (typeof branch === "string" && branch.length > 0 && typeof from === "string" && COMMIT_PATTERN.test(from) && typeof to === "string" && COMMIT_PATTERN.test(to)) {
      return { branch, from, to };
    }
  } catch {
    /* no record, or not ours */
  }
  return undefined;
}

export type CheckoutRollbackOutcome =
  | { readonly kind: "nothing-recorded"; readonly root: string }
  | { readonly kind: "moved"; readonly root: string; readonly record: CheckoutUpdateRecord; readonly head?: { readonly branch: string; readonly commit: string } }
  | { readonly kind: "dirty"; readonly root: string }
  | {
      readonly kind: "untracked-in-the-way";
      readonly root: string;
      /** What the reset would overwrite or remove, relative to the checkout root; a directory ends in `/`. */
      readonly paths: readonly string[];
      /** The entries of `paths` git ignores (git status does not list them; `git stash -u` does not take them). */
      readonly ignored: readonly string[];
    }
  /** git could not list what the reset would write (`detail` says why), so the check could not run: never reset unchecked. */
  | { readonly kind: "cannot-check"; readonly root: string; readonly record: CheckoutUpdateRecord; readonly detail: string }
  | { readonly kind: "reset-failed"; readonly root: string; readonly record: CheckoutUpdateRecord; readonly detail?: string }
  | { readonly kind: "rolled-back"; readonly root: string; readonly branch: string; readonly from: string; readonly to: string; readonly built: boolean };

export interface CheckoutRollbackSeams {
  /** The output limit for git's path lists in the in-the-way check (default GIT_LIST_MAX_BUFFER, 256 MiB). */
  readonly gitListMaxBuffer?: number;
}

/** Move the branch back to the commit the last `omega update` pulled from, then rebuild. */
export function rollbackCheckout(root: string, rebuild: (root: string) => boolean, seams: CheckoutRollbackSeams = {}): CheckoutRollbackOutcome {
  const record = readCheckoutUpdateRecord(root);
  if (record === undefined) {
    return { kind: "nothing-recorded", root };
  }
  const head = checkoutHead(root);
  if (head === undefined || head.branch !== record.branch || head.commit !== record.to) {
    return { kind: "moved", root, record, ...(head !== undefined ? { head } : {}) };
  }
  // A change to a tracked file could be lost: refuse, as `omega update` asks for a clean tree. Untracked files,
  // git-ignored ones included, stay where they are, unless the reset would write where one is: git refuses for
  // an untracked file but overwrites an ignored one without a word, so this check does not leave it to git.
  if (git(root, ["status", "--porcelain", "--untracked-files=no"]) !== "") {
    return { kind: "dirty", root };
  }
  const top = git(root, ["rev-parse", "--show-toplevel"]) || root;
  const inTheWay = pathsInTheWay(top, record, seams.gitListMaxBuffer);
  if (!inTheWay.ok) {
    return { kind: "cannot-check", root, record, detail: inTheWay.detail };
  }
  if (inTheWay.paths.length > 0) {
    return { kind: "untracked-in-the-way", root, paths: inTheWay.paths, ignored: ignoredByGit(top, inTheWay.paths) };
  }
  const reset = gitRun(root, ["reset", "--quiet", "--keep", record.from]);
  if (!reset.ok) {
    const detail = reset.stderr.split("\n").map((line) => line.trim()).find((line) => line.length > 0);
    return { kind: "reset-failed", root, record, ...(detail !== undefined ? { detail } : {}) };
  }
  writeRecord(root, { branch: record.branch, from: record.to, to: record.from });
  return { kind: "rolled-back", root, branch: record.branch, from: record.to, to: record.from, built: rebuild(root) };
}

/** How many paths in the way a refusal names before it says how many more there are. */
const MAX_PATHS_SHOWN = 20;

/**
 * The terminal text and exit code for a checkout rollback. Pure. `goBackHint` is the line on going back to
 * an earlier commit by hand that the command prints when `omega update` recorded nothing (update-command.ts).
 */
export function renderCheckoutRollback(outcome: CheckoutRollbackOutcome, goBackHint = ""): readonly [string, number] {
  const short = (commit: string): string => cutShaped(commit, 7, HEX_SHAPE);
  switch (outcome.kind) {
    case "rolled-back":
      return [
        `omega update rollback — ✓ rolled back ${short(outcome.from)} → ${short(outcome.to)} on ${outcome.branch} in ${outcome.root}` +
          `${outcome.built ? "." : " — rebuild had issues; run `pnpm --filter @omega/cli build`."}\n` +
          `  \`omega update\` pulls it forward again; \`omega update rollback\` again returns to ${short(outcome.from)}.\n`,
        0
      ];
    case "nothing-recorded":
      return [`omega update rollback — nothing to roll back to: \`omega update\` has not updated the checkout at ${outcome.root}.\n${goBackHint}`, 1];
    case "moved": {
      const now = outcome.head === undefined ? "a detached HEAD" : `${short(outcome.head.commit)} on ${outcome.head.branch}`;
      return [
        `omega update rollback — ✗ the checkout moved since \`omega update\` (it left ${short(outcome.record.to)} on ${outcome.record.branch}; now ${now}), so nothing was changed.\n` +
          `  The update pulled from ${outcome.record.from}; check that out yourself if you still want it.\n`,
        1
      ];
    }
    case "dirty":
      return [
        "omega update rollback — ✗ tracked files have local changes, so nothing was changed. Commit or stash them, then re-run `omega update rollback`.\n",
        1
      ];
    case "untracked-in-the-way": {
      const ignored = new Set(outcome.ignored);
      const shown = outcome.paths.slice(0, MAX_PATHS_SHOWN).map((entry) => (ignored.has(entry) ? `${entry} (ignored by git)` : entry));
      const more = outcome.paths.length - shown.length;
      return [
        `omega update rollback — ✗ untracked files are where the rollback would write, so nothing was changed: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.\n` +
          (ignored.size === 0
            ? "  Move or delete them, or stash them with `git stash -u`, then re-run `omega update rollback`.\n"
            : "  Move or delete them, then re-run `omega update rollback`. `git status` does not list ignored files, and `git stash -u` does not take them.\n"),
        1
      ];
    }
    case "cannot-check":
      return [
        `omega update rollback — ✗ could not list the paths the rollback would write (${outcome.detail}), so nothing was changed: ` +
          "without that list it cannot make sure `git reset --keep` writes over no git-ignored file.\n" +
          `  The update pulled from ${outcome.record.from}. To go back yourself, move aside the git-ignored files you keep at paths that commit tracks, ` +
          `then run git -C ${outcome.root} reset --keep ${outcome.record.from} and pnpm --filter @omega/cli build.\n`,
        1
      ];
    case "reset-failed":
      return [
        `omega update rollback — ✗ git reset --keep ${short(outcome.record.from)} failed in ${outcome.root}` +
          `${outcome.detail !== undefined ? ` (${outcome.detail})` : ""}, so nothing was changed. Check out ${outcome.record.from} yourself.\n`,
        1
      ];
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged. fw107d (fi-security
// FW107B-R32-RESUME-DISPOSITION-r1, BC-231): a rollback record's commits are file-supplied text, cut through cutShaped.
import { cutShaped, HEX_SHAPE } from "../display-cut.js";
