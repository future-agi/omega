/** `omega chat --worktree` in a large project on Windows that nobody trusts yet: git may run only when Omega has looked through it. Seen there; the look is played here. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareChatWorktree } from "./chat-worktree.js";

const look = vi.hoisted(() => ({
  asked: 0,
  ends: 4,
  says: "open",
  worktree: "",
  wasMadeBefore: false,
}));
vi.mock("../own-programs.js", async (original) => {
  const { existsSync: isThere } = await import("node:fs");
  const says = () => {
    look.asked += 1;
    if (look.asked <= look.ends) look.wasMadeBefore ||= isThere(look.worktree);
    return look.asked <= look.ends ? "looking" : look.says;
  };
  return {
    ...(await original<typeof import("../own-programs.js")>()),
    gitInFolder: says,
    gitWith: says,
  };
});

let repo = "";
beforeEach(() => {
  repo = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-worktree-look-")));
  const git = (...args: string[]): void =>
    void execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
      cwd: repo,
    });
  git("init", "-q");
  writeFileSync(path.join(repo, "a.js"), "x\n");
  git("add", ".");
  git("commit", "-qm", "one");
  Object.assign(look, { asked: 0, says: "open", wasMadeBefore: false });
  look.worktree = path.join(repo, ".omega", "worktrees", "w1");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

it("makes the worktree when the look has ended, and not before", async () => {
  expect(await prepareChatWorktree({ workspaceRoot: repo, name: "w1" })).toMatchObject({
    ok: true,
    created: true,
  });
  expect(look.asked).toBeGreaterThan(look.ends);
  expect(look.wasMadeBefore).toBe(false);
  expect(existsSync(path.join(look.worktree, "a.js"))).toBe(true);
});

it("says why there is none when git may not run, and calls no worktree a foreign folder", async () => {
  expect((await prepareChatWorktree({ workspaceRoot: repo, name: "w1" })).ok).toBe(true);
  Object.assign(look, { asked: 0, says: "closed" });
  const again = await prepareChatWorktree({ workspaceRoot: repo, name: "w1" });
  expect(again).toEqual({
    ok: false,
    name: "w1",
    reason: expect.stringMatching(/does not use git in this folder until you trust it/),
  });
  expect(existsSync(path.join(look.worktree, "a.js"))).toBe(true);
});
