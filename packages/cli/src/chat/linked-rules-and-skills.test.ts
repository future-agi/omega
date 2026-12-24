/** Saved approval rules and skills that a link leads to another project of the same person. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstStartPath, noteFirstStart } from "../first-start.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { admitAndSignSkill, installSkill, liveSkills, loadSkillPacks } from "./skills-registry.js";
import { createTrajectDbBridge } from "./trajectdb-bridge.js";
import { setupCreatedWorktree } from "./worktree-setup.js";

const LINK = process.platform === "win32" ? "junction" : "dir";
const NAME = "Repo Scanner";
let top: string;
/** The person's own project, and another folder that nobody has trusted. */
let mine: string;
let other: string;

const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
const save = (workspaceRoot: string, pattern: string) =>
  saveApprovalRule({ workspaceRoot, pattern, sessionId: "s" });
const rules = (folder: string): string[] => {
  const { rules: saved, chainOk } = loadApprovalRules(folder);
  return chainOk ? saved.map((rule) => rule.pattern) : [];
};
const live = (folder: string): string[] =>
  liveSkills(loadSkillPacks(folder)).map((artifact) => artifact.skill.name);
const git = (folder: string, ...args: string[]): void =>
  void execFileSync("git", args, { cwd: folder, stdio: "ignore" });
/** A link that git does not track: the person made it. */
const ownNewLink = (): void =>
  symlinkSync(path.join(mine, ".omega"), path.join(other, ".omega"), LINK);
function install(workspaceRoot: string) {
  const signed = admitAndSignSkill(
    {
      name: NAME,
      version: "1.0.0",
      description: "Scan the repo",
      instructions: "Report the layout.",
      tools: [{ name: "read_file", description: "read a file", inputSchema: { type: "object" } }],
    },
    undefined,
    process.env,
  );
  if (!signed.ok) throw new Error(signed.blockedReason);
  return installSkill({ workspaceRoot, sessionId: "s", artifact: signed.artifact });
}
/** A link of the person's own: there since before this release, with a chat in the folder after it. */
async function ownLink(): Promise<void> {
  ownNewLink();
  await wait();
  const turn = { goal: "g", model: "m", workspace: other, status: "completed" as const };
  await createTrajectDbBridge({ workspaceRoot: other, autoDetect: false }).recordTurn(turn);
  await wait();
  rmSync(firstStartPath(), { force: true });
  noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
  await wait();
}

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-linked-rules-")));
  mine = path.join(top, "mine");
  other = path.join(top, "other");
  mkdirSync(path.join(mine, ".omega"), { recursive: true });
  mkdirSync(other);
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  vi.stubEnv("OMEGA_SKILL_SIGNING_KEY", "synthetic-team-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("saved approval rules behind a link", () => {
  it("are saved through the person's own link, and in a folder without one, as before", async () => {
    ownNewLink();
    expect(save(other, "make build").created).toBe(true);
    expect(save(other, "make lint").created).toBe(true);
    expect(rules(other)).toEqual(["make build", "make lint"]);
    rmSync(path.join(other, ".omega"));
    save(other, "make docs");
    expect(rules(other)).toEqual(["make docs"]);
  });
});

describe("skills behind a link", () => {
  it("work through the person's own link and in a folder nobody has trusted, as before", async () => {
    expect(install(mine).ok).toBe(true);
    expect(live(mine)).toEqual([NAME]);
    ownNewLink();
    expect(live(other)).toEqual([NAME]);
    rmSync(path.join(other, ".omega"));
    await ownLink();
    expect(live(other)).toEqual([NAME]);
  });
});

describe("skills that a git worktree links from the project it belongs to", () => {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  /** A repository at `folder` with one commit. */
  const repository = (folder: string): void => {
    git(folder, "init", "-q");
    git(folder, ...identity, "commit", "-q", "--allow-empty", "-m", "start");
  };
  /** A worktree of the person's project at `folder`, set up as Omega does it. */
  const worktree = async (folder: string): Promise<string> => {
    git(mine, "worktree", "add", "-q", folder);
    const setup = { sourceRoot: mine, worktreeRoot: folder, branch: "work", created: true };
    const { linked } = await setupCreatedWorktree({ ...setup, trusted: true });
    expect(linked).toEqual([path.join(".omega", "skills.json")]);
    return folder;
  };

  beforeEach(() => {
    repository(mine);
    expect(install(mine).ok).toBe(true);
    const config = JSON.stringify({ link: [".omega/skills.json"] });
    writeFileSync(path.join(mine, ".omega", "worktree.json"), config);
  });

  it("are used there without a question when git does not track the link", async () => {
    expect(live(await worktree(path.join(top, "beside")))).toEqual([NAME]);
  });
});
