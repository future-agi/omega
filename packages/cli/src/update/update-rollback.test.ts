// `omega update`, then `omega update rollback`, end to end with no network (component map C:P14, P0):
//  - a source checkout: real git repositories the tests create in temp dirs (a bare upstream, and a clone one
//    commit behind it), through runUpdateCommand with the rebuild as a seam;
//  - install.sh's bundle: install.sh's layout in a temp dir (node_modules/@omega/cli beside its receipt), a
//    fetch stub serving latest.json and the tarball, and the real swap helper, packages/cli/scripts/apply-bundle-swap.sh.
// This file imports only update-command.js and the notice cache, so it runs against code that has no rollback.
// Each test spawns tens of git, tar, sh and node processes, so each block allows 60 s (the 5 s default is tight on a busy runner).
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runUpdateCommand } from "./update-command.js";
import { persistUpdateCheckState, readUpdateCheckState } from "./start-notice.js";

const SWAP_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "apply-bundle-swap.sh");
const HELD = /@omega\/[a-z0-9-]+/u; // a third party holds the @omega scope on npm: no output names a package there
const NPM_COMMAND = /\bnpm\s+(?:i|install)\b/u;
const roots: string[] = [];

function scratch(prefix: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28, // a commit of thousands of files prints more than the 1 MiB default
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function captureIo(env: NodeJS.ProcessEnv): { io: { env: NodeJS.ProcessEnv; stdout: { write(value: string): boolean } }; text: () => string } {
  let out = "";
  return {
    io: { env, stdout: { write: (value: string) => { out += value; return true; } } },
    text: () => out
  };
}

function versionOf(dir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

function recordPath(clone: string): string {
  return path.resolve(clone, git(clone, ["rev-parse", "--git-path", "omega-update-rollback.json"]));
}

function readRecord(clone: string): unknown {
  try {
    const { branch, from, to } = JSON.parse(readFileSync(recordPath(clone), "utf8")) as Record<string, unknown>;
    return { branch, from, to };
  } catch {
    return undefined;
  }
}

/**
 * A clone one commit behind its upstream: the shape `omega update` pulls forward. The second commit changes
 * release.txt and deletes `deletedBySecond` when given (a file the first commit has). `edit.first` and
 * `edit.second` change the seed's working tree before each commit (everything in it is committed).
 */
function checkoutOneBehind(
  deletedBySecond?: string,
  edit: { readonly first?: (seed: string) => void; readonly second?: (seed: string) => void } = {}
): { root: string; clone: string; first: string; second: string; branch: string } {
  const root = scratch("omega-rollback-checkout-");
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const clone = path.join(root, "clone");
  git(root, ["init", "--bare", remote]);
  git(root, ["init", seed]);
  writeFileSync(path.join(seed, "release.txt"), "first\n");
  if (deletedBySecond !== undefined) {
    writeFileSync(path.join(seed, deletedBySecond), "tracked in first\n");
  }
  edit.first?.(seed);
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "first"]);
  const first = git(seed, ["rev-parse", "HEAD"]);
  writeFileSync(path.join(seed, "release.txt"), "second\n");
  if (deletedBySecond !== undefined) {
    git(seed, ["rm", "--quiet", deletedBySecond]);
  }
  edit.second?.(seed);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "second"]);
  const second = git(seed, ["rev-parse", "HEAD"]);
  const branch = git(seed, ["branch", "--show-current"]);
  git(seed, ["push", remote, branch]);
  git(root, ["clone", "--quiet", remote, clone]);
  git(clone, ["reset", "--quiet", "--hard", first]);
  return { root, clone, first, second, branch };
}

/**
 * The move `omega update` makes, and the record it writes (omega-update-rollback.json in the git directory), with a
 * fast-forward merge for its `git pull`: a pull that deletes thousands of files prints a line for each.
 */
function updateByMerge(repo: { clone: string; branch: string }): void {
  const from = git(repo.clone, ["rev-parse", "HEAD"]);
  git(repo.clone, ["merge", "--quiet", "--ff-only", `origin/${repo.branch}`]);
  const to = git(repo.clone, ["rev-parse", "HEAD"]);
  writeFileSync(recordPath(repo.clone), `${JSON.stringify({ branch: repo.branch, from, to, recordedAt: new Date().toISOString() }, null, 2)}\n`);
}

describe("omega update rollback on a source checkout undoes the last `omega update` (local git, no network)", { timeout: 60_000 }, () => {
  const checkout = (clone: string) => ({ kind: "git-checkout", root: clone }) as const;

  it("update pulls the branch forward and records it; rollback moves the same branch back, keeps its upstream, and rebuilds; again returns", async () => {
    const repo = checkoutOneBehind();
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const rebuilt: string[] = [];
    const seams = { rebuildCli: (root: string) => { rebuilt.push(root); return true; } };
    const update = captureIo(env);
    expect(await runUpdateCommand([], update.io, checkout(repo.clone), seams)).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    expect(update.text()).toContain(`\`omega update rollback\` moves it back to ${repo.first.slice(0, 7)}.`);
    expect(readRecord(repo.clone)).toEqual({ branch: repo.branch, from: repo.first, to: repo.second });
    expect(recordPath(repo.clone)).toBe(path.join(repo.clone, ".git", "omega-update-rollback.json"));
    expect(git(repo.clone, ["status", "--porcelain"])).toBe("");

    persistUpdateCheckState({ lastCheck: 5, behind: 0 }, env);
    const rollback = captureIo(env);
    expect(await runUpdateCommand(["rollback"], rollback.io, checkout(repo.clone), seams), rollback.text()).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.first);
    expect(git(repo.clone, ["branch", "--show-current"])).toBe(repo.branch);
    expect(git(repo.clone, ["rev-parse", "--abbrev-ref", "@{u}"])).toBe(`origin/${repo.branch}`);
    expect(git(repo.clone, ["status", "--porcelain"])).toBe("");
    expect(rollback.text()).toContain(`rolled back ${repo.second.slice(0, 7)} → ${repo.first.slice(0, 7)} on ${repo.branch}`);
    expect(rebuilt).toEqual([repo.clone, repo.clone]);
    expect(readUpdateCheckState(env)).toMatchObject({ lastCheck: 5, behind: 1 }); // a rollback asks no server, so it is no check

    const again = captureIo(env);
    expect(await runUpdateCommand(["rollback"], again.io, checkout(repo.clone), seams), again.text()).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    for (const text of [update.text(), rollback.text(), again.text()]) {
      expect(text).not.toMatch(HELD);
      expect(text).not.toContain("release proof pack");
    }
  });

  it("refuses with local changes or when the checkout moved since the update, and changes nothing", async () => {
    const repo = checkoutOneBehind();
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const seams = { rebuildCli: () => true };
    expect(await runUpdateCommand([], captureIo(env).io, checkout(repo.clone), seams)).toBe(0);

    writeFileSync(path.join(repo.clone, "release.txt"), "edited\n");
    const dirty = captureIo(env);
    expect(await runUpdateCommand(["rollback"], dirty.io, checkout(repo.clone), seams)).toBe(1);
    expect(dirty.text()).toContain("tracked files have local changes, so nothing was changed");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);

    git(repo.clone, ["commit", "-qam", "local work"]);
    const local = git(repo.clone, ["rev-parse", "HEAD"]);
    const moved = captureIo(env);
    expect(await runUpdateCommand(["rollback"], moved.io, checkout(repo.clone), seams)).toBe(1);
    expect(moved.text()).toContain("the checkout moved since `omega update`");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(local);
  });

  it("leaves untracked files alone, and refuses only when one is where the rollback would write", async () => {
    const repo = checkoutOneBehind("removed-by-update.txt");
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const seams = { rebuildCli: () => true };
    expect(await runUpdateCommand([], captureIo(env).io, checkout(repo.clone), seams)).toBe(0);
    expect(existsSync(path.join(repo.clone, "removed-by-update.txt"))).toBe(false);

    // You created a file where the update deleted one: the rollback would write over it, so it refuses.
    writeFileSync(path.join(repo.clone, "removed-by-update.txt"), "mine\n");
    writeFileSync(path.join(repo.clone, "notes.txt"), "mine\n");
    const blocked = captureIo(env);
    expect(await runUpdateCommand(["rollback"], blocked.io, checkout(repo.clone), seams)).toBe(1);
    expect(blocked.text()).toContain("untracked files are where the rollback would write, so nothing was changed: removed-by-update.txt.");
    expect(blocked.text()).toContain("git stash -u");
    expect(blocked.text()).not.toContain("notes.txt");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    expect(readFileSync(path.join(repo.clone, "removed-by-update.txt"), "utf8")).toBe("mine\n");

    // An untracked file anywhere else does not block it, and stays as it is.
    rmSync(path.join(repo.clone, "removed-by-update.txt"));
    const rolledBack = captureIo(env);
    expect(await runUpdateCommand(["rollback"], rolledBack.io, checkout(repo.clone), seams), rolledBack.text()).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.first);
    expect(readFileSync(path.join(repo.clone, "notes.txt"), "utf8")).toBe("mine\n");
    expect(readFileSync(path.join(repo.clone, "removed-by-update.txt"), "utf8")).toBe("tracked in first\n");
  });

  it("refuses when a git-ignored file is where the rollback would write (git would replace it without a word), names it, and keeps it", async () => {
    // The update stops tracking cfg.txt and ignores it; you then create your own cfg.txt.
    const repo = checkoutOneBehind("cfg.txt", { second: (seed) => writeFileSync(path.join(seed, ".gitignore"), "cfg.txt\n") });
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const rebuilt: string[] = [];
    const seams = { rebuildCli: (root: string) => { rebuilt.push(root); return true; } };
    const cfg = path.join(repo.clone, "cfg.txt");
    expect(await runUpdateCommand([], captureIo(env).io, checkout(repo.clone), seams)).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    writeFileSync(cfg, "MY LOCAL CONFIG\n");
    // git status does not list it, and `git reset --keep` alone would write over it.
    expect(git(repo.clone, ["status", "--porcelain", "--untracked-files=all"])).toBe("");

    const blocked = captureIo(env);
    expect(await runUpdateCommand(["rollback"], blocked.io, checkout(repo.clone), seams)).toBe(1);
    expect(blocked.text()).toContain("untracked files are where the rollback would write, so nothing was changed: cfg.txt (ignored by git).");
    expect(blocked.text()).toContain("Move or delete them, then re-run `omega update rollback`.");
    expect(blocked.text()).toContain("`git status` does not list ignored files, and `git stash -u` does not take them.");
    expect(readFileSync(cfg, "utf8")).toBe("MY LOCAL CONFIG\n");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    expect(readRecord(repo.clone)).toEqual({ branch: repo.branch, from: repo.first, to: repo.second });
    expect(rebuilt).toEqual([repo.clone]); // the update's rebuild only

    // Moved out of the way, the rollback runs and brings the tracked file back; your copy stays where you put it.
    renameSync(cfg, path.join(repo.clone, "cfg.txt.mine"));
    const rolledBack = captureIo(env);
    expect(await runUpdateCommand(["rollback"], rolledBack.io, checkout(repo.clone), seams), rolledBack.text()).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.first);
    expect(readFileSync(cfg, "utf8")).toBe("tracked in first\n");
    expect(readFileSync(path.join(repo.clone, "cfg.txt.mine"), "utf8")).toBe("MY LOCAL CONFIG\n");
  });

  it("refuses for an ignored directory holding files where the rollback writes a file, and an ignored file where it needs a directory", async () => {
    // The first commit has the file p and the directory conf/; the update deletes both and ignores the names.
    const repo = checkoutOneBehind(undefined, {
      first: (seed) => {
        writeFileSync(path.join(seed, "p"), "tracked p\n");
        mkdirSync(path.join(seed, "conf"));
        writeFileSync(path.join(seed, "conf", "app.json"), "{}\n");
      },
      second: (seed) => {
        rmSync(path.join(seed, "p"));
        rmSync(path.join(seed, "conf"), { recursive: true });
        writeFileSync(path.join(seed, ".gitignore"), "p\nconf\n");
      }
    });
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const seams = { rebuildCli: () => true };
    expect(await runUpdateCommand([], captureIo(env).io, checkout(repo.clone), seams)).toBe(0);
    mkdirSync(path.join(repo.clone, "p"));
    writeFileSync(path.join(repo.clone, "p", "notes.md"), "mine\n");
    writeFileSync(path.join(repo.clone, "conf"), "my conf\n");

    const blocked = captureIo(env);
    expect(await runUpdateCommand(["rollback"], blocked.io, checkout(repo.clone), seams)).toBe(1);
    expect(blocked.text()).toContain("so nothing was changed: conf (ignored by git), p/ (ignored by git).");
    expect(readFileSync(path.join(repo.clone, "p", "notes.md"), "utf8")).toBe("mine\n");
    expect(readFileSync(path.join(repo.clone, "conf"), "utf8")).toBe("my conf\n");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
  });

  it("is not stopped by ignored files elsewhere, empty directories, or a clean tracked file where it writes a directory", async () => {
    // The update deletes the file e and ignores it, and turns the directory t/ into a file t.
    const repo = checkoutOneBehind("e", {
      first: (seed) => {
        mkdirSync(path.join(seed, "t"));
        writeFileSync(path.join(seed, "t", "inner.txt"), "inner\n");
      },
      second: (seed) => {
        rmSync(path.join(seed, "t"), { recursive: true });
        writeFileSync(path.join(seed, "t"), "t is a file now\n");
        writeFileSync(path.join(seed, ".gitignore"), "e\nbuild/\n");
      }
    });
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const seams = { rebuildCli: () => true };
    expect(await runUpdateCommand([], captureIo(env).io, checkout(repo.clone), seams)).toBe(0);
    mkdirSync(path.join(repo.clone, "e", "a", "b"), { recursive: true }); // empty directories only: git removes them
    mkdirSync(path.join(repo.clone, "build"));
    writeFileSync(path.join(repo.clone, "build", "out.log"), "log\n");

    const rolledBack = captureIo(env);
    expect(await runUpdateCommand(["rollback"], rolledBack.io, checkout(repo.clone), seams), rolledBack.text()).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.first);
    expect(readFileSync(path.join(repo.clone, "e"), "utf8")).toBe("tracked in first\n");
    expect(readFileSync(path.join(repo.clone, "t", "inner.txt"), "utf8")).toBe("inner\n");
    expect(readFileSync(path.join(repo.clone, "build", "out.log"), "utf8")).toBe("log\n");
  });

  it("is not stopped by a clean case-only rename (on a case-insensitive disk the old name is the same file)", async () => {
    // The update renames Cfg.txt to cfg.txt. On a case-insensitive disk the rollback's Cfg.txt is the clean cfg.txt
    // the update's commit tracks, so it is not in the way; on a case-sensitive disk nothing is at Cfg.txt.
    const repo = checkoutOneBehind(undefined, {
      first: (seed) => writeFileSync(path.join(seed, "Cfg.txt"), "config\n"),
      second: (seed) => {
        git(seed, ["mv", "Cfg.txt", "cfg.txt"]);
      }
    });
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const seams = { rebuildCli: () => true };
    expect(await runUpdateCommand([], captureIo(env).io, checkout(repo.clone), seams)).toBe(0);
    expect(git(repo.clone, ["ls-files"]).split("\n")).toContain("cfg.txt");

    const rolledBack = captureIo(env);
    expect(await runUpdateCommand(["rollback"], rolledBack.io, checkout(repo.clone), seams), rolledBack.text()).toBe(0);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.first);
    expect(git(repo.clone, ["ls-files"]).split("\n")).toContain("Cfg.txt");
    expect(git(repo.clone, ["status", "--porcelain", "--untracked-files=all"])).toBe("");
    expect(readFileSync(path.join(repo.clone, "Cfg.txt"), "utf8")).toBe("config\n");
  });

  it("checks every path when git's list of what the rollback writes is over 1 MiB (spawnSync's default output limit)", { timeout: 120_000 }, async () => {
    // The first commit has 2,200 files at long paths, over 1 MiB of names; the update deletes them and cfg.txt and
    // ignores cfg.txt, which you then create. The rollback would write all of them back.
    const deep = `many/${"a".repeat(240)}/${"b".repeat(240)}`;
    const names = Array.from({ length: 2200 }, (_, index) => `${deep}/${String(index).padStart(4, "0")}-${"c".repeat(90)}`);
    const listBytes = names.reduce((sum, name) => sum + Buffer.byteLength(name) + 1, 0) + "cfg.txt\0".length;
    expect(listBytes).toBeGreaterThan(1024 * 1024);
    const repo = checkoutOneBehind("cfg.txt", {
      first: (seed) => {
        mkdirSync(path.join(seed, deep), { recursive: true });
        for (const name of names) {
          writeFileSync(path.join(seed, name), "x\n");
        }
      },
      second: (seed) => {
        rmSync(path.join(seed, "many"), { recursive: true });
        writeFileSync(path.join(seed, ".gitignore"), "cfg.txt\n");
      }
    });
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const rebuilt: string[] = [];
    const seams = { rebuildCli: (root: string) => { rebuilt.push(root); return true; } };
    const cfg = path.join(repo.clone, "cfg.txt");
    updateByMerge(repo);
    writeFileSync(cfg, "MY LOCAL CONFIG\n");

    const blocked = captureIo(env);
    expect(await runUpdateCommand(["rollback"], blocked.io, checkout(repo.clone), seams), blocked.text()).toBe(1);
    expect(blocked.text()).toContain("untracked files are where the rollback would write, so nothing was changed: cfg.txt (ignored by git).");
    expect(readFileSync(cfg, "utf8")).toBe("MY LOCAL CONFIG\n");
    expect(existsSync(path.join(repo.clone, "many"))).toBe(false);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    expect(rebuilt).toEqual([]);
  });

  it("refuses, changing nothing, when git cannot list what the rollback writes (the recorded commit is gone), and says what git said", async () => {
    const repo = checkoutOneBehind();
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const rebuilt: string[] = [];
    // A record naming a commit this repository does not have: git cannot say what moving there would write.
    const missing = "1".repeat(40);
    const record = { branch: repo.branch, from: missing, to: repo.first };
    writeFileSync(recordPath(repo.clone), `${JSON.stringify(record)}\n`);
    const out = captureIo(env);
    expect(await runUpdateCommand(["rollback"], out.io, checkout(repo.clone), { rebuildCli: (root: string) => { rebuilt.push(root); return true; } })).toBe(1);
    expect(out.text()).toContain(`could not list the paths the rollback would write (git diff: fatal: bad object ${missing}), so nothing was changed:`);
    expect(out.text()).not.toContain("git reset --keep 1111111 failed");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.first);
    expect(git(repo.clone, ["branch", "--show-current"])).toBe(repo.branch);
    expect(readRecord(repo.clone)).toEqual(record);
    expect(rebuilt).toEqual([]);
  });

  it("a failed git reset changes nothing, says what git said, and does not rebuild", async () => {
    const repo = checkoutOneBehind();
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const rebuilt: string[] = [];
    const seams = { rebuildCli: (root: string) => { rebuilt.push(root); return true; } };
    expect(await runUpdateCommand([], captureIo(env).io, checkout(repo.clone), seams)).toBe(0);
    // Another git process holds the index lock: `git reset --keep` cannot move the branch.
    writeFileSync(path.join(repo.clone, ".git", "index.lock"), "");
    const out = captureIo(env);
    expect(await runUpdateCommand(["rollback"], out.io, checkout(repo.clone), seams)).toBe(1);
    expect(out.text()).toContain(`git reset --keep ${repo.first.slice(0, 7)} failed in ${repo.clone} (`);
    expect(out.text()).toContain("index.lock");
    expect(out.text()).toContain(`so nothing was changed. Check out ${repo.first} yourself.`);
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.second);
    expect(git(repo.clone, ["branch", "--show-current"])).toBe(repo.branch);
    expect(readRecord(repo.clone)).toEqual({ branch: repo.branch, from: repo.first, to: repo.second });
    expect(rebuilt).toEqual([repo.clone]); // the update's rebuild only
  });

  it("a checkout `omega update` never moved says there is nothing to roll back to and how to go back by hand, exit 1", async () => {
    const repo = checkoutOneBehind();
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    const out = captureIo(env);
    expect(await runUpdateCommand(["rollback"], out.io, checkout(repo.clone), { rebuildCli: () => true })).toBe(1);
    expect(out.text()).toContain("has not updated the checkout");
    expect(out.text()).toContain(`git -C ${repo.clone} checkout <commit>, then pnpm install && pnpm build`);
    expect(out.text()).not.toContain("release tag");
    expect(git(repo.clone, ["rev-parse", "HEAD"])).toBe(repo.first);
  });
});

// ── install.sh's bundle ─────────────────────────────────────────────────────────────────────────

/** A bundle at `version`: the files install.sh installs and apply-bundle-swap.sh checks, and a launcher printing its version. */
function writeBundle(dir: string, version: string, opts: { readonly helper?: boolean } = {}): void {
  mkdirSync(path.join(dir, "chunks"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "@omega/cli", version, type: "module", bin: { omega: "./omega-launch.cjs" } })}\n`);
  writeFileSync(path.join(dir, "omega-launch.cjs"), `process.stdout.write(${JSON.stringify(`${version}\n`)});\n`);
  chmodSync(path.join(dir, "omega-launch.cjs"), 0o755);
  writeFileSync(path.join(dir, "omega.mjs"), "export {};\n");
  writeFileSync(path.join(dir, "held-name-guard.cjs"), "module.exports = {};\n");
  writeFileSync(path.join(dir, "chunks", `build-${version}.mjs`), "export {};\n");
  if (opts.helper !== false) {
    writeFileSync(path.join(dir, "apply-bundle-swap.sh"), "#!/bin/sh\n");
    chmodSync(path.join(dir, "apply-bundle-swap.sh"), 0o755);
  }
}

/**
 * install.sh's layout (install.sh write_artifact_owner; the curl | sh installer writes the same) at `version`,
 * with no helper of its own: `omega update --yes` then runs the checkout's packages/cli/scripts/apply-bundle-swap.sh,
 * the one file of omega's own package it may run from here (module-scope.ts).
 */
function installShInstall(version: string, opts: { readonly server?: string } = {}): { root: string; installDir: string; pkgDir: string; keptDir: string; entry: string } {
  const root = scratch("omega-rollback-bundle-");
  const installDir = path.join(root, "share", "omega");
  const pkgDir = path.join(installDir, "node_modules", "@omega", "cli");
  writeBundle(pkgDir, version, { helper: false });
  mkdirSync(path.join(installDir, "node_modules", ".bin"), { recursive: true });
  symlinkSync("../@omega/cli/omega-launch.cjs", path.join(installDir, "node_modules", ".bin", "omega"));
  writeFileSync(
    path.join(installDir, ".omega-install-owner"),
    `omega-cli-install-owner-v1\nid=1.2.3\ninstall=${installDir}\ncommand=${root}/bin/omega\ntarget=${installDir}/node_modules/.bin/omega\n`
  );
  if (opts.server !== undefined) {
    writeFileSync(path.join(installDir, ".omega-release-source"), `omega-release-source-v1\nbase=${opts.server}\nchannel=stable\n`);
  }
  return { root, installDir, pkgDir, keptDir: path.join(installDir, "node_modules", "@omega", ".cli.previous"), entry: path.join(pkgDir, "omega.mjs") };
}

/** An npm-pack-shaped tarball (everything under package/) of the bundle at `version`. */
function bundleTarball(root: string, version: string): Uint8Array<ArrayBuffer> {
  const stage = mkdtempSync(path.join(root, "release-"));
  writeBundle(path.join(stage, "package"), version);
  const file = path.join(stage, `omega-cli-${version}.tgz`);
  execFileSync("tar", ["-czf", file, "-C", stage, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return new Uint8Array(readFileSync(file));
}

/** A release server as a fetch stub: latest.json names `version`, and its tarball URL answers `bytes`. */
function releaseFetch(version: string, bytes: Uint8Array<ArrayBuffer>): typeof fetch {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const url = `https://r.example/stable/omega-cli-${version}.tgz`;
  return (async (input: string | URL | Request) => {
    const href = String(input);
    if (href === "https://r.example/stable/latest.json") return new Response(JSON.stringify({ version, url, sha256 }), { status: 200 });
    if (href === url) return new Response(bytes, { status: 200 });
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
}

/**
 * The seam that makes the install's own entry the running module, as a bundle chunk is in production: the
 * rollback's --version check (module-scope.ts) starts only the copy kept beside the running module's package.
 */
function runningFrom(bundle: { readonly entry: string }): { readonly installAnchor: string } {
  return { installAnchor: pathToFileURL(bundle.entry).href };
}

/** Run `body` with process.argv[1] at `entry`: the command updates and rolls back the install the running entry belongs to. */
async function asEntry<T>(entry: string, body: () => Promise<T>): Promise<T> {
  const argv = [...process.argv];
  process.argv[1] = entry;
  try {
    return await body();
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
  }
}

describe("omega update rollback on install.sh's bundle puts back the copy `omega update --yes` kept (no network)", { timeout: 60_000 }, () => {
  it("--yes keeps the replaced copy beside the install; rollback swaps it back; a second rollback returns", async () => {
    const bundle = installShInstall("0.1.0");
    const env = { OMEGA_HOME: scratch("omega-rollback-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    vi.stubGlobal("fetch", releaseFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));
    const owner = readFileSync(path.join(bundle.installDir, ".omega-install-owner"), "utf8");
    await asEntry(bundle.entry, async () => {
      const update = captureIo(env);
      expect(await runUpdateCommand(["--yes"], update.io, { kind: "npm-bundle", version: "0.1.0" }, runningFrom(bundle)), update.text()).toBe(0);
      expect(update.text()).toContain("✓ updated omega 0.1.0 → 0.2.0.");
      expect(update.text()).toContain(`kept omega 0.1.0 at ${bundle.keptDir}; \`omega update rollback\` puts it back.`);
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
      expect(versionOf(bundle.keptDir)).toBe("0.1.0");

      persistUpdateCheckState({ lastCheck: 5, latestVersion: "0.2.0", updateAvailable: false }, env);
      const rollback = captureIo(env);
      expect(await runUpdateCommand(["rollback"], rollback.io, { kind: "npm-bundle", version: "0.2.0" }, runningFrom(bundle)), rollback.text()).toBe(0);
      expect(rollback.text()).toContain(`rolled back omega 0.2.0 → 0.1.0 in ${bundle.installDir}.`);
      expect(rollback.text()).toContain(`omega 0.2.0 is kept at ${bundle.keptDir}: \`omega update rollback\` again returns to it.`);
      expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
      expect(existsSync(path.join(bundle.pkgDir, "chunks", "build-0.1.0.mjs"))).toBe(true);
      expect(versionOf(bundle.keptDir)).toBe("0.2.0");
      // The notice offers the release rolled back from again; the receipt, the link and nothing else beside the install changed.
      expect(readUpdateCheckState(env)).toMatchObject({ lastCheck: 5, latestVersion: "0.2.0", updateAvailable: true });
      expect(readFileSync(path.join(bundle.installDir, ".omega-install-owner"), "utf8")).toBe(owner);
      expect(execFileSync(process.execPath, [path.join(bundle.installDir, "node_modules", ".bin", "omega")], { encoding: "utf8" })).toBe("0.1.0\n");
      expect(readdirSync(path.dirname(bundle.pkgDir)).sort()).toEqual([".cli.previous", "cli"]);

      const again = captureIo(env);
      expect(await runUpdateCommand(["rollback"], again.io, { kind: "npm-bundle", version: "0.1.0" }, runningFrom(bundle)), again.text()).toBe(0);
      expect(again.text()).toContain("rolled back omega 0.1.0 → 0.2.0");
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
      expect(versionOf(bundle.keptDir)).toBe("0.1.0");
      for (const text of [update.text(), rollback.text(), again.text()]) {
        expect(text).not.toMatch(HELD);
        expect(text).not.toMatch(NPM_COMMAND);
      }
    });
  });

  it("with nothing kept, says so and how to install a version (the installer's own command when it recorded its server), exit 1", async () => {
    const bundle = installShInstall("0.2.0", { server: "https://releases.example.com" });
    const env = { OMEGA_HOME: scratch("omega-rollback-home-") };
    await asEntry(bundle.entry, async () => {
      const out = captureIo(env);
      expect(await runUpdateCommand(["rollback"], out.io, { kind: "npm-bundle", version: "0.2.0" }, runningFrom(bundle))).toBe(1);
      expect(out.text()).toContain(`nothing to roll back to: no previous install is kept at ${bundle.keptDir}.`);
      expect(out.text()).toContain("`omega update --yes` keeps the version it replaces there");
      expect(out.text()).toContain("curl -fsSL https://releases.example.com/install.sh | sh -s -- --version <version>");
      expect(out.text()).not.toMatch(NPM_COMMAND);
      expect(out.text()).not.toMatch(HELD);
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
    });
    const plain = installShInstall("0.2.0");
    await asEntry(plain.entry, async () => {
      const out = captureIo(env);
      expect(await runUpdateCommand(["rollback"], out.io, { kind: "npm-bundle", version: "0.2.0" }, runningFrom(plain))).toBe(1);
      expect(out.text()).toContain("run `sh install.sh` again");
    });
  });

  it("a path at the keep location that is not an Omega install is left as it is: --yes still updates and says nothing was kept, rollback refuses", async () => {
    const bundle = installShInstall("0.1.0");
    mkdirSync(bundle.keptDir);
    writeFileSync(path.join(bundle.keptDir, "notes.txt"), "mine\n");
    const env = { OMEGA_HOME: scratch("omega-rollback-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    vi.stubGlobal("fetch", releaseFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));
    await asEntry(bundle.entry, async () => {
      const update = captureIo(env);
      expect(await runUpdateCommand(["--yes"], update.io, { kind: "npm-bundle", version: "0.1.0" }, runningFrom(bundle)), update.text()).toBe(0);
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
      expect(update.text()).toContain(`! omega 0.1.0 could not be kept at ${bundle.keptDir}, so \`omega update rollback\` has nothing to put back.`);
      expect(update.text()).toContain("something that is not an Omega install is there; it was left as it is");
      expect(readFileSync(path.join(bundle.keptDir, "notes.txt"), "utf8")).toBe("mine\n");

      const rollback = captureIo(env);
      expect(await runUpdateCommand(["rollback"], rollback.io, { kind: "npm-bundle", version: "0.2.0" }, runningFrom(bundle))).toBe(1);
      expect(rollback.text()).toContain("is not a complete Omega install");
      expect(rollback.text()).toContain("Nothing was changed.");
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
      expect(readFileSync(path.join(bundle.keptDir, "notes.txt"), "utf8")).toBe("mine\n");
    });
  });
});

describe("apply-bundle-swap.sh keeps the replaced install only where it is told to", { timeout: 60_000 }, () => {
  function tarballFile(root: string, version: string): string {
    const file = path.join(root, `omega-cli-${version}.tgz`);
    writeFileSync(file, bundleTarball(root, version));
    return file;
  }
  function swap(args: readonly string[]): { code: number; stdout: string; stderr: string } {
    const result = spawnSync("sh", [SWAP_SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` } });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  }

  it("keeps the replaced install at the keep location, replacing an older kept copy", () => {
    const bundle = installShInstall("0.2.0");
    writeBundle(bundle.keptDir, "0.1.0");
    const result = swap([tarballFile(bundle.root, "0.3.0"), bundle.pkgDir, "0.3.0", bundle.keptDir]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`kept the previous install at ${bundle.keptDir}`);
    expect(versionOf(bundle.pkgDir)).toBe("0.3.0");
    expect(versionOf(bundle.keptDir)).toBe("0.2.0");
    expect(existsSync(path.join(bundle.keptDir, "chunks", "build-0.1.0.mjs"))).toBe(false);
    expect(readdirSync(path.dirname(bundle.pkgDir)).sort()).toEqual([".cli.previous", "cli"]);
  });

  it("never deletes a path at the keep location that is not an Omega install; the update still stands", () => {
    const bundle = installShInstall("0.2.0");
    mkdirSync(bundle.keptDir);
    writeFileSync(path.join(bundle.keptDir, "notes.txt"), "mine\n");
    const result = swap([tarballFile(bundle.root, "0.3.0"), bundle.pkgDir, "0.3.0", bundle.keptDir]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`could not keep the previous install at ${bundle.keptDir} (something that is not an Omega install is there; it was left as it is)`);
    expect(versionOf(bundle.pkgDir)).toBe("0.3.0");
    expect(readFileSync(path.join(bundle.keptDir, "notes.txt"), "utf8")).toBe("mine\n");
    expect(readdirSync(path.dirname(bundle.pkgDir)).sort()).toEqual([".cli.previous", "cli"]);
  });

  it("refuses a keep location that is not beside the install, or is the install itself, before changing anything", () => {
    const bundle = installShInstall("0.2.0");
    for (const keep of [path.join(bundle.root, "elsewhere", ".cli.previous"), bundle.pkgDir]) {
      const result = swap([tarballFile(bundle.root, "0.3.0"), bundle.pkgDir, "0.3.0", keep]);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/keep-previous dir must (sit beside|differ from) the install dir/u);
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
      expect(readdirSync(path.dirname(bundle.pkgDir))).toEqual(["cli"]);
    }
  });

  it("without a keep location it deletes the replaced install, as before", () => {
    const bundle = installShInstall("0.2.0");
    const result = swap([tarballFile(bundle.root, "0.3.0"), bundle.pkgDir, "0.3.0"]);
    expect(result.code, result.stderr).toBe(0);
    expect(versionOf(bundle.pkgDir)).toBe("0.3.0");
    expect(existsSync(bundle.keptDir)).toBe(false);
    expect(readdirSync(path.dirname(bundle.pkgDir))).toEqual(["cli"]);
  });
});
