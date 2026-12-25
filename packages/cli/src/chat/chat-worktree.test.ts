import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatWorktreeArg, formatChatWorktreeNotice, prepareChatWorktree, resolveGitStartPoint, validChatWorktreeName, withoutWorktreeAndWorkspaceArgs } from "./chat-worktree.js";

const TEST_TIMEOUT_MS = 30_000;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-")));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  writeFileSync(path.join(root, "README.md"), "hello\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  return root;
}

describe("omega chat --worktree", () => {
  it("makes the named worktree on first use and reopens it after", async () => {
    const root = repo();
    const first = await prepareChatWorktree({ workspaceRoot: root, name: "fix-login" });
    expect(first).toMatchObject({ ok: true, created: true, branch: "omega/worktree/fix-login", path: path.join(root, ".omega", "worktrees", "fix-login") });
    expect(existsSync(path.join(root, ".omega", "worktrees", "fix-login", "README.md"))).toBe(true);
    const again = await prepareChatWorktree({ workspaceRoot: root, name: "fix-login" });
    expect(again).toMatchObject({ ok: true, created: false, branch: "omega/worktree/fix-login" });
    // From inside the worktree the same name resolves to the same checkout.
    const inside = await prepareChatWorktree({ workspaceRoot: path.join(root, ".omega", "worktrees", "fix-login"), name: "fix-login" });
    expect(inside).toMatchObject({ ok: true, created: false, path: path.join(root, ".omega", "worktrees", "fix-login") });
  }, TEST_TIMEOUT_MS);

  it("uses a configured external root and refuses roots outside its allow list", async () => {
    const root = repo();
    const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-root-")));
    roots.push(parent);
    const allowed = path.join(parent, "allowed");
    const made = await prepareChatWorktree({
      workspaceRoot: root,
      name: "external",
      location: { root: allowed, allowedRoots: [parent] }
    });
    expect(made).toMatchObject({ ok: true, path: path.join(allowed, "external") });
    expect(existsSync(path.join(allowed, "external", "README.md"))).toBe(true);
    expect(await prepareChatWorktree({
      workspaceRoot: root,
      name: "blocked",
      location: { root: path.join(parent, "other"), allowedRoots: [allowed] }
    })).toMatchObject({ ok: false, reason: expect.stringContaining("outside the allowed roots") });
  }, TEST_TIMEOUT_MS);

  it("takes the base ref and the branch in a configured root too, and reopens it while it is in use", async () => {
    const root = repo();
    execFileSync("git", ["branch", "feature/base"], { cwd: root, stdio: "pipe" });
    const location = { root: "trees", allowedRoots: ["."] };
    const made = await prepareChatWorktree({ workspaceRoot: root, name: "login", location, from: "feature/base", branch: "team/login" });
    expect(made).toMatchObject({ ok: true, created: true, baseRef: "feature/base", branch: "team/login", path: path.join(root, "trees", "login") });
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "login", location })).toMatchObject({ ok: true, created: false, branch: "team/login" });
  }, TEST_TIMEOUT_MS);

  it("starts from a selected ref on an independently named branch", async () => {
    const root = repo();
    execFileSync("git", ["branch", "feature/base"], { cwd: root, stdio: "pipe" });
    const made = await prepareChatWorktree({ workspaceRoot: root, name: "login", from: "feature/base", branch: "team/login" });
    expect(made).toMatchObject({ ok: true, created: true, baseRef: "feature/base", branch: "team/login" });
    expect(execFileSync("git", ["-C", path.join(root, ".omega", "worktrees", "login"), "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim()).toBe("team/login");
  }, TEST_TIMEOUT_MS);

  it("refuses a base ref shaped like a refspec and never moves a local branch", async () => {
    const upstream = repo();
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-clone-")));
    roots.push(root);
    execFileSync("git", ["clone", "-q", upstream, root], { stdio: "pipe" });
    const run = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=f@example.invalid", "-c", "user.name=F", ...args], { encoding: "utf8" }).trim();
    run("checkout", "-q", "-b", "feature");
    writeFileSync(path.join(root, "local.txt"), "local only\n");
    run("add", "local.txt");
    run("commit", "-q", "-m", "local");
    const featureHead = run("rev-parse", "feature");
    run("checkout", "-q", "-");

    for (const ref of ["+refs/heads/main:refs/heads/feature", "+refs/heads/master:refs/heads/feature", "a:b", "+main", "main..feature", "ma*n"]) {
      expect(await resolveGitStartPoint(root, ref)).toMatchObject({ ok: false });
    }
    expect(run("rev-parse", "feature")).toBe(featureHead);
  }, TEST_TIMEOUT_MS);

  it("names the base only when --from gave one, so the line reads as it always did", async () => {
    const root = repo();
    const made = await prepareChatWorktree({ workspaceRoot: root, name: "plain" });
    const where = path.join(root, ".omega", "worktrees", "plain");
    if (!made.ok) throw new Error(made.reason);
    const shown = process.platform === "win32" ? '".omega\\worktrees\\plain"' : ".omega/worktrees/plain";
    expect(formatChatWorktreeNotice(made)).toBe(`Made worktree plain at ${where} (branch omega/worktree/plain). Remove it when done: git worktree remove ${shown}\n`);
    expect(formatChatWorktreeNotice({ ...made, baseRef: "origin/main" })).toContain("(branch omega/worktree/plain, base origin/main)");
  }, TEST_TIMEOUT_MS);

  it("opens a worktree for a second chat, and makes it once when several launches ask at the same moment", async () => {
    const root = repo();
    const results = await Promise.all([1, 2, 3].map(() => prepareChatWorktree({ workspaceRoot: root, name: "lane" })));
    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(results.filter((result) => result.ok && result.created)).toHaveLength(1);
    expect(readdirSync(path.join(root, ".omega", "worktree-locks"))).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it("waits for a launch that is still making the worktree, and goes on when that launch is gone", async () => {
    const root = repo();
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "lane" })).toMatchObject({ ok: true, created: true });
    const lock = path.join(root, ".omega", "worktree-locks", "lane.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, token: "maker" }));
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "lane", makerWaitMs: 50 })).toMatchObject({ ok: false, reason: expect.stringContaining("still making") });
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, token: "gone" }));
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "lane", makerWaitMs: 50 })).toMatchObject({ ok: true, created: false });
  }, TEST_TIMEOUT_MS);

  it.skipIf(process.getuid?.() === 0)("reopens a worktree where nothing can be written", async () => {
    const root = repo();
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "lane" })).toMatchObject({ ok: true, created: true });
    const readOnly = [path.join(root, ".omega", "worktree-locks"), path.join(root, ".omega"), path.join(root, ".git"), root];
    for (const folder of readOnly) chmodSync(folder, 0o500);
    try {
      expect(await prepareChatWorktree({ workspaceRoot: root, name: "lane" })).toMatchObject({ ok: true, created: false });
    } finally {
      for (const folder of readOnly) chmodSync(folder, 0o700);
    }
  }, TEST_TIMEOUT_MS);

  it("keeps the new checkout out of the main repo's git status and never makes one through a linked .omega", async () => {
    const root = repo();
    const made = await prepareChatWorktree({ workspaceRoot: root, name: "clean" });
    expect(made).toMatchObject({ ok: true, created: true });
    expect(existsSync(path.join(root, ".omega", ".gitignore"))).toBe(true);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" })).toBe("");

    const linked = repo();
    const elsewhere = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-elsewhere-")));
    roots.push(elsewhere);
    symlinkSync(elsewhere, path.join(linked, ".omega"));
    expect(await prepareChatWorktree({ workspaceRoot: linked, name: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("not a plain folder") });
    expect(readdirSync(elsewhere)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it("refuses a bad name and a folder outside git", async () => {
    expect(validChatWorktreeName("ok_name-1.2")).toBe(true);
    for (const bad of ["", "../x", ".hidden", "a/b", "x.lock"]) expect(validChatWorktreeName(bad)).toBe(false);
    const root = repo();
    expect(await prepareChatWorktree({ workspaceRoot: root, name: "../escape" })).toMatchObject({ ok: false });
    const plain = mkdtempSync(path.join(os.tmpdir(), "omega-chat-worktree-plain-"));
    roots.push(plain);
    expect(await prepareChatWorktree({ workspaceRoot: plain, name: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("not inside a git repository") });
  }, TEST_TIMEOUT_MS);

  it("reads the flag and swaps it for --workspace", () => {
    expect(chatWorktreeArg(["--model", "m", "--worktree", "w1"])).toEqual({ present: true, value: "w1" });
    expect(chatWorktreeArg(["--worktree=w2"])).toEqual({ present: true, value: "w2" });
    expect(chatWorktreeArg(["--worktree"])).toEqual({ present: true });
    expect(chatWorktreeArg(["--model", "m"])).toEqual({ present: false });
    expect(withoutWorktreeAndWorkspaceArgs(["--worktree", "w", "--workspace", "/a", "--model", "m", "--workspace=/b"])).toEqual(["--model", "m"]);
  });
});
