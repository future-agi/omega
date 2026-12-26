/**
 * Omega starts git by itself, for example at each message. In a chat whose folder nobody trusts it does so only where the repository
 * keeps git on this computer: each way a repository can lead git to another one is here, on a real Windows computer. No git is
 * started for these, so nothing leaves it.
 */
import { spawnSync as plainSpawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import "@omega/core"; // It tells own-programs.ts where a repository leads, as in every chat.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askTrustOfFolder, spawnSync } from "../own-programs.js";

const FAR = "//srv.invalid/share";
let top = "";
let root = "";
let link: string | undefined;

const git = (...args: readonly string[]): string => {
  const done = plainSpawn("git", args, { cwd: root, encoding: "utf8" });
  if (done.status !== 0) throw new Error(done.stderr);
  return done.stdout.trim();
};
const add = (file: string, text: string): void => {
  const at = path.resolve(root, file);
  mkdirSync(path.dirname(at), { recursive: true });
  appendFileSync(at, text);
};
/** The repository moves to another folder of this computer, and `.git` is a file that names it. */
function apart(): string {
  const store = path.join(top, "store");
  renameSync(path.join(root, ".git"), store);
  writeFileSync(path.join(root, ".git"), `gitdir: ${store.replaceAll("\\", "/")}\n`);
  return store;
}
function linkTo(file: string, kind: "dir" | "file" = "dir"): void {
  link = path.join(root, file);
  rmSync(link, { recursive: true, force: true });
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync("\\\\srv.invalid\\share\\p", link, kind);
}

const LEADS_AWAY: Readonly<Record<string, () => void>> = {
  "includes a file there": () => add(".git/config", `[include]\n\tpath = ${FAR}/c\n`),
  "includes a file that includes one there": () => {
    add(".git/config", "[include]\n\tpath = ../shared.cfg\n");
    add("shared.cfg", `[include]\n\tpath = ${FAR}/c\n`);
  },
  "includes, under a condition, a file that includes one there": () => {
    add(".git/config", '[includeIf "gitdir/i:**"]\n\tpath = ../shared.cfg\n');
    add("shared.cfg", `[include]\n\tpath = ${FAR}/c\n`);
  },
  "has a `.git` file that names a folder there": () => {
    rmSync(path.join(root, ".git"), { recursive: true, force: true });
    add(".git", `gitdir: ${FAR}/g\n`);
  },
  "has a `.git` file, and its store includes a file there": () =>
    add(path.join(apart(), "config"), `[include]\n\tpath = ${FAR}/c\n`),
  "is a worktree of a repository there": () => add(path.join(apart(), "commondir"), `${FAR}/s\n`),
  "holds a submodule of a repository there": () => {
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},sub`);
    add("sub/.git", `gitdir: ${FAR}/g\n`);
  },
  "takes objects from there": () => add(".git/objects/info/alternates", `${FAR}/o\n`),
  "takes objects from a folder that takes them from there": () => {
    add(".git/objects/info/alternates", "../../more\n");
    add("more/info/alternates", `${FAR}/o\n`);
  },
  "has its files there": () => add(".git/config", `[core]\n\tworktree = ${FAR}/w\n`),
  "ignores files by a list there": () => add(".git/config", `[core]\n\texcludesFile = ${FAR}/x\n`),
  "is a link that leads there": () => linkTo(".git"),
  "is a partial clone of one there": () =>
    add(
      ".git/config",
      `[extensions]\n\tpartialClone = origin\n[remote "origin"]\n\tpromisor = true\n\turl = ${FAR}/r\n`,
    ),
  "is a partial clone by a file address": () =>
    add(
      ".git/config",
      `[remote "origin"]\n\tpromisor = true\n\turl = file://srv.invalid/share/r\n`,
    ),
  "orders a diff by a list there": () => add(".git/config", `[diff]\n\torderFile = ${FAR}/o\n`),
  "takes names from a list there": () => add(".git/config", `[mailmap]\n\tfile = ${FAR}/m\n`),
  "has a `.gitignore` that is a link there": () => linkTo(".gitignore", "file"),
  "has one in a folder below": () => linkTo("lib/deep/.gitignore", "file"),
  "knows files in a folder that is a link there": () => linkTo("known"),
  "has its branches there": () => linkTo(".git/refs"),
  "has a link there in an ignored folder": () => {
    add(".gitignore", "node_modules\n");
    linkTo("node_modules/x");
  },
  "has a `.git` that is none, and the repository around it includes a file there": () => {
    renameSync(path.join(root, ".git"), path.join(top, ".git"));
    add(path.join(top, ".git", "config"), `[include]\n\tpath = ${FAR}/c\n`);
    mkdirSync(path.join(root, ".git"));
  },
  "is the folder itself": () => {
    for (const name of ["HEAD", "config", "objects", "refs"])
      renameSync(path.join(root, ".git", name), path.join(root, name));
    rmSync(path.join(root, ".git"), { recursive: true });
    add("config", `[include]\n\tpath = ${FAR}/c\n`);
  },
  "knows a file behind a link that stays here, where the next link leads there": () => {
    add(".gitignore", "shared\n");
    linkTo("shared/there");
    symlinkSync(path.join(root, "shared"), path.join(root, "own"), "dir");
    const id = git("rev-parse", "HEAD:a.js");
    git("update-index", "--add", "--cacheinfo", `100644,${id},own/there/x`);
  },
};

describe.runIf(process.platform === "win32")("git of Omega in a folder nobody trusts", () => {
  let isTrusted = false;
  /** Omega's own start of git, for the state of the workspace. */
  const start = (cwd = root, words: readonly string[] = ["status", "--short"]) =>
    spawnSync("git", [...words], { cwd, encoding: "utf8" });
  const headOf = (): string => start(root, ["rev-parse", "HEAD"]).stdout.trim();

  beforeEach(() => {
    top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-own-git-")));
    root = path.join(top, "project");
    mkdirSync(root);
    git("init", "--quiet");
    writeFileSync(path.join(root, "a.js"), "x\n");
    add("known/b.txt", "x\n");
    git("add", ".");
    git("-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "--quiet", "-m", "one");
    isTrusted = false;
    askTrustOfFolder(() => isTrusted, true);
  });
  afterEach(() => {
    askTrustOfFolder(() => false);
    if (link !== undefined) unlinkSync(link);
    link = undefined;
    rmSync(top, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it.each(Object.entries(LEADS_AWAY))("is not started where the repository %s", (_how, make) => {
    make();
    mkdirSync(path.join(root, "src"));
    const why = /^git was not started: this folder is not trusted/;
    expect(start().error?.message).toMatch(why);
    expect(start(path.join(root, "src")).error?.message).toMatch(why);
  });

  it("is started where it stays here, also with a `.git` file and a second file of settings", () => {
    const head = git("rev-parse", "HEAD");
    expect([headOf(), start().status]).toEqual([head, 0]);
    const store = apart();
    add(path.join(store, "config"), "[include]\n\tpath = more.cfg\n");
    add(path.join(store, "more.cfg"), "[user]\n\tname = b\n");
    expect([headOf(), start().status]).toEqual([head, 0]);
  });

  it("is started everywhere once the person trusts the folder", () => {
    const head = git("rev-parse", "HEAD");
    add(".git/config", "[include]\n\tpath = ../shared.cfg\n");
    add("shared.cfg", "[core]\n\texcludesFile = //srv.invalid/share/x\n");
    expect(start().error?.message).toMatch(/not trusted/);
    isTrusted = true;
    expect(headOf()).toBe(head);
  });

  it("waits in a large project for the end of the look, and has the branch before", async () => {
    for (let n = 0; n < 6_000; n += 1)
      mkdirSync(path.join(root, "node_modules", `p${n % 60}`, `d${n}`), { recursive: true });
    add(".gitignore", "node_modules\n");
    expect(headOf()).toMatch(/^[0-9a-f]{40}$/);
    await expect.poll(() => start().status, { timeout: 20_000 }).toBe(0);
  }, 60_000);
});
