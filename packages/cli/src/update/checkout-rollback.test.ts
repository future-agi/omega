// checkout-rollback.ts and checkout-in-the-way.ts on real git repositories the tests create in temp dirs (no
// network). The end-to-end runs through `omega update` are in update-rollback.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkoutUpdateRecordPath,
  readCheckoutUpdateRecord,
  recordCheckoutUpdate,
  renderCheckoutRollback,
  rollbackCheckout
} from "./checkout-rollback.js";
import { GIT_LIST_MAX_BUFFER, pathsInTheWay } from "./checkout-in-the-way.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

/** A clone one commit behind its upstream; the second commit deletes `deletedBySecond` and runs `second` on the seed first. */
function checkoutOneBehind(deletedBySecond?: string, second?: (seed: string) => void): { clone: string; first: string; second: string; branch: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-checkout-rollback-")));
  roots.push(root);
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const clone = path.join(root, "clone");
  git(root, ["init", "--bare", remote]);
  git(root, ["init", seed]);
  writeFileSync(path.join(seed, "release.txt"), "first\n");
  if (deletedBySecond !== undefined) writeFileSync(path.join(seed, deletedBySecond), "tracked in first\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "first"]);
  const first = git(seed, ["rev-parse", "HEAD"]);
  writeFileSync(path.join(seed, "release.txt"), "second\n");
  if (deletedBySecond !== undefined) git(seed, ["rm", "--quiet", deletedBySecond]);
  second?.(seed);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "second"]);
  const secondCommit = git(seed, ["rev-parse", "HEAD"]);
  const branch = git(seed, ["branch", "--show-current"]);
  git(seed, ["push", remote, branch]);
  git(root, ["clone", "--quiet", remote, clone]);
  git(clone, ["reset", "--quiet", "--hard", first]);
  return { clone, first, second: secondCommit, branch };
}

describe("the in-the-way check fails closed: a list git cannot give in full is a refusal, never an empty list", { timeout: 60_000 }, () => {
  it("refuses, changing nothing, when git's list of what the rollback writes cannot be read in full", () => {
    // The output limit is a seam: 4 bytes stands in for a list longer than the real limit, so git is stopped.
    const repo = checkoutOneBehind("cfg.txt", (seed) => writeFileSync(path.join(seed, ".gitignore"), "cfg.txt\n"));
    const rebuilt: string[] = [];
    const cfg = path.join(repo.clone, "cfg.txt");
    git(repo.clone, ["merge", "--quiet", "--ff-only", `origin/${repo.branch}`]);
    expect(recordCheckoutUpdate(repo.clone, { branch: repo.branch, commit: repo.first })).toBe(true);
    writeFileSync(cfg, "MY LOCAL CONFIG\n");

    const outcome = rollbackCheckout(repo.clone, (root) => { rebuilt.push(root); return true; }, { gitListMaxBuffer: 4 });
    expect(outcome).toMatchObject({ kind: "cannot-check", root: repo.clone, detail: "git diff printed more than 4 bytes" });
    const [text, code] = renderCheckoutRollback(outcome);
    expect(code).toBe(1);
    expect(text).toContain("could not list the paths the rollback would write (git diff printed more than 4 bytes), so nothing was changed:");
    expect(text).toContain("`git reset --keep` writes over no git-ignored file.");
    expect(text).toContain(`The update pulled from ${repo.first}.`);
    // 10 bytes: the list of created paths (`cfg.txt\0`) fits, the list of files the update added (`.gitignore\0`) does not.
    expect(rollbackCheckout(repo.clone, () => true, { gitListMaxBuffer: 10 })).toMatchObject({
      kind: "cannot-check",
      detail: "git diff printed more than 10 bytes"
    });
    expect(readFileSync(cfg, "utf8")).toBe("MY LOCAL CONFIG\n");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    expect(readCheckoutUpdateRecord(repo.clone)).toEqual({ branch: repo.branch, from: repo.first, to: repo.second });
    expect(rebuilt).toEqual([]);
  });

  it("reads git's lists with a 256 MiB limit, and names a non-zero exit with git's first error line", () => {
    expect(GIT_LIST_MAX_BUFFER).toBe(256 * 1024 * 1024);
    const repo = checkoutOneBehind();
    expect(pathsInTheWay(repo.clone, { from: "1".repeat(40), to: repo.first })).toEqual({ ok: false, detail: `git diff: fatal: bad object ${"1".repeat(40)}` });
    expect(pathsInTheWay(repo.clone, { from: repo.first, to: repo.second })).toEqual({ ok: true, paths: [] });
  });
});

describe("the checkout record lives in the git directory and names only a real move", { timeout: 60_000 }, () => {
  it("is written inside .git (never the working tree), and not for a detached HEAD", () => {
    const repo = checkoutOneBehind();
    const head = { branch: repo.branch, commit: repo.first };
    git(repo.clone, ["merge", "--quiet", "--ff-only", `origin/${repo.branch}`]);
    expect(recordCheckoutUpdate(repo.clone, head)).toBe(true);
    expect(checkoutUpdateRecordPath(repo.clone)).toBe(path.join(repo.clone, ".git", "omega-update-rollback.json"));
    expect(readCheckoutUpdateRecord(repo.clone)).toEqual({ branch: repo.branch, from: repo.first, to: repo.second });
    expect(git(repo.clone, ["status", "--porcelain"])).toBe("");
    // Nothing moved: nothing to record.
    expect(recordCheckoutUpdate(repo.clone, { branch: repo.branch, commit: repo.second })).toBe(false);
    git(repo.clone, ["checkout", "--quiet", "--detach", repo.first]);
    expect(recordCheckoutUpdate(repo.clone, head)).toBe(false);
  });

  it("in a linked worktree it is that worktree's own, and the main checkout sees none", () => {
    const repo = checkoutOneBehind();
    const linked = path.join(path.dirname(repo.clone), "linked");
    git(repo.clone, ["worktree", "add", "--quiet", "-b", "side", linked, repo.first]);
    git(linked, ["merge", "--quiet", "--ff-only", repo.second]);
    expect(recordCheckoutUpdate(linked, { branch: "side", commit: repo.first })).toBe(true);
    expect(checkoutUpdateRecordPath(linked)).toBe(path.join(repo.clone, ".git", "worktrees", "linked", "omega-update-rollback.json"));
    expect(readCheckoutUpdateRecord(linked)).toEqual({ branch: "side", from: repo.first, to: repo.second });
    expect(readCheckoutUpdateRecord(repo.clone)).toBeUndefined();
  });

  it("a malformed record is no record", () => {
    const repo = checkoutOneBehind();
    writeFileSync(checkoutUpdateRecordPath(repo.clone)!, JSON.stringify({ branch: repo.branch, from: "HEAD~1", to: repo.first }));
    expect(readCheckoutUpdateRecord(repo.clone)).toBeUndefined();
    expect(rollbackCheckout(repo.clone, () => true)).toEqual({ kind: "nothing-recorded", root: repo.clone });
  });
});

describe("renderCheckoutRollback says what happened and never claims a change it did not make (pure)", () => {
  const record = { branch: "main", from: "a".repeat(40), to: "b".repeat(40) };

  it("renders a failed reset and a detached HEAD without claiming a change", () => {
    const [failed, failedCode] = renderCheckoutRollback({ kind: "reset-failed", root: "/repo", record });
    expect(failedCode).toBe(1);
    expect(failed).toContain("nothing was changed");
    const [moved, movedCode] = renderCheckoutRollback({ kind: "moved", root: "/repo", record });
    expect(movedCode).toBe(1);
    expect(moved).toContain("now a detached HEAD");
  });

  it("names at most 20 paths in the way and says how many more", () => {
    const paths = Array.from({ length: 23 }, (_, index) => `f${index}`);
    const [text, code] = renderCheckoutRollback({ kind: "untracked-in-the-way", root: "/repo", paths, ignored: ["f0"] });
    expect(code).toBe(1);
    expect(text).toContain("so nothing was changed: f0 (ignored by git), f1, ");
    expect(text).toContain(", f19, and 3 more.");
    expect(text).not.toContain("f20");
  });

  it("nothing recorded is exit 1, followed by the command's hint", () => {
    const [text, code] = renderCheckoutRollback({ kind: "nothing-recorded", root: "/repo" }, "  HINT\n");
    expect(code).toBe(1);
    expect(text).toBe("omega update rollback — nothing to roll back to: `omega update` has not updated the checkout at /repo.\n  HINT\n");
  });
});
