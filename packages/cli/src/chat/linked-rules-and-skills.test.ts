/** Saved approval rules and skills that a link leads to another project of the same person. */
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { firstStartPath, noteFirstStart } from "../first-start.js";
import {
  ApprovalRulesOfOtherFolderError,
  approvalRulesKeyPath,
  approvalRulesPath,
  loadApprovalRules,
  revokeApprovalRule,
  saveApprovalRule,
} from "./approval-rules.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";
import {
  admitAndSignSkill,
  installSkill,
  liveSkills,
  loadSkillPacks,
  rollbackLastSkillChange,
  setSkillActive,
  uninstallSkill,
} from "./skills-registry.js";
import { renderSkillsList } from "./skills-surface.js";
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
/** Puts the link `name` in the list of git in `folder`, as a clone has it. `git add` does not do that for a Windows junction. */
function trackLink(folder: string, name: string): void {
  const input = { cwd: folder, input: "elsewhere", encoding: "utf8" } as const;
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], input).trim();
  git(folder, "update-index", "--add", "--cacheinfo", `120000,${blob},${name}`);
}
/** A link that came with the other folder: git tracks it there. */
function link(): void {
  ownNewLink();
  git(other, "init", "-q");
  trackLink(other, ".omega");
}
/** Every file of the person's project with its bytes. */
const state = (): string[][] =>
  readdirSync(path.join(mine, ".omega"))
    .sort()
    .map((name) => [name, readFileSync(path.join(mine, ".omega", name), "base64")]);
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
/** What `/permissions <args>` prints in `workspaceRoot`. */
async function permissions(workspaceRoot: string, args: string): Promise<string> {
  let out = "";
  const write = (text: string): boolean => {
    out += text;
    return true;
  };
  const io = { stdout: { write } };
  const state = createDefaultChatOperatorState();
  const commands = createSafetyControlSlashCommands<void>({
    ...{ io, json: false, workspaceRoot, state },
  });
  await new ChatSlashRegistry<void>()
    .registerAll(commands)
    .dispatch(`/permissions ${args}`, undefined);
  return out;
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
const trust = (workspaceRoot: string): void =>
  void recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test" });

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-linked-rules-")));
  mine = path.join(top, "mine");
  other = path.join(top, "other");
  mkdirSync(path.join(mine, ".omega"), { recursive: true });
  mkdirSync(other);
  for (const folder of [mine, other]) writeFileSync(path.join(folder, "readme.txt"), "a project"); // one with nothing but its .omega has moved away
  mkdirSync(path.join(top, "home")); // there before this process, as an earlier release's
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  vi.stubEnv("OMEGA_SKILL_SIGNING_KEY", "synthetic-team-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("rules that this release saved, and a link (approval-rules-behind-link.test.ts has the rest)", () => {
  it("wait behind a link made after this release came, which cannot be told from one in an archive", () => {
    save(mine, "make test");
    ownNewLink();
    trust(other);
    expect(rules(other)).toEqual([]);
    expect(() => save(other, "make build")).toThrow(ApprovalRulesOfOtherFolderError);
    expect(rules(mine)).toEqual(["make test"]);
  });

  it("of the folder that holds the Omega home do not count behind a link to that home, and stay as they are", () => {
    const person = path.join(top, "person");
    vi.stubEnv("OMEGA_HOME", path.join(person, ".omega"));
    mkdirSync(path.join(person, ".omega"), { recursive: true });
    save(person, "make test");
    symlinkSync(path.join(person, ".omega"), path.join(other, ".omega"), LINK);
    git(other, "init", "-q");
    trackLink(other, ".omega");
    trust(other);
    expect(rules(other)).toEqual([]);
    expect(() => save(other, "make build")).toThrow(ApprovalRulesOfOtherFolderError);
    expect(rules(person)).toEqual(["make test"]);
    save(person, "make lint");
    expect(rules(person)).toEqual(["make test", "make lint"]);
  });

  it("work where the Omega home itself is a link, as before", () => {
    const person = path.join(top, "person");
    mkdirSync(person);
    mkdirSync(path.join(top, "settings", "omega"), { recursive: true });
    symlinkSync(path.join(top, "settings", "omega"), path.join(person, ".omega"), LINK);
    vi.stubEnv("OMEGA_HOME", path.join(person, ".omega"));
    save(person, "make test");
    expect(rules(person)).toEqual(["make test"]);
  });
});

describe("rules that a git worktree shares with its checkout by a link", () => {
  let beside: string;
  const linkOmega = (from: string, to: string): void =>
    symlinkSync(path.join(to, ".omega"), path.join(from, ".omega"), LINK);
  beforeEach(() => {
    const as = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
    git(mine, "init", "-q");
    git(mine, ...as, "commit", "-q", "--allow-empty", "-m", "start");
    beside = path.join(top, "beside");
    git(mine, "worktree", "add", "-q", beside);
    for (const folder of [mine, beside]) trust(folder);
  });

  it("count, are saved and are revoked on either side", () => {
    linkOmega(beside, mine);
    const both = (): string[][] => [rules(mine), rules(beside)];
    save(beside, "make test"); // the first one, in the name of the checkout
    expect(both()).toEqual([["make test"], ["make test"]]);
    save(mine, "make build");
    save(beside, "make lint");
    const all = ["make test", "make build", "make lint"];
    expect(both()).toEqual([all, all]);
    expect(revokeApprovalRule(beside, 2).removed?.pattern).toBe("make build");
    expect(revokeApprovalRule(mine, 1).removed?.pattern).toBe("make test");
    expect(both()).toEqual([["make lint"], ["make lint"]]);
  });

  it.skipIf(process.platform === "win32")(
    "go on being shared where only the rules file is a link, as a worktree can be set up",
    () => {
      const [shared, linked] = [approvalRulesPath(mine), approvalRulesPath(beside)];
      mkdirSync(path.dirname(shared), { recursive: true });
      mkdirSync(path.dirname(linked));
      symlinkSync(shared, linked, "file");
      const both = (): string[][] => [rules(mine), rules(beside)];
      save(beside, "make test"); // there is no file yet
      expect(both()).toEqual([["make test"], ["make test"]]);
      save(mine, "make build");
      save(beside, "make lint");
      const all = ["make test", "make build", "make lint"];
      expect(both()).toEqual([all, all]);
      expect(revokeApprovalRule(beside, 1).removed?.pattern).toBe("make test");
      expect(both()).toEqual([all.slice(1), all.slice(1)]);
      expect(lstatSync(linked).isSymbolicLink()).toBe(true);
      expect(readdirSync(path.dirname(linked))).toEqual(["approval-rules.json"]);
    },
  );

  it("stay the worktree's own where 1.10 signed them for it", () => {
    save(beside, "make test");
    const [own, shared] = [approvalRulesPath(beside), approvalRulesPath(mine)];
    writeFileSync(shared, readFileSync(own));
    rmSync(path.dirname(own), { recursive: true });
    linkOmega(beside, mine);
    save(beside, "make build");
    expect(rules(beside)).toEqual(["make test", "make build"]);
    expect(rules(mine)).toEqual([]);
  });

  it("do not reach another folder of the worktree, which an archive can bring, nor do skills", () => {
    const [own, same, neighbour, unpacked] = [
      path.join(mine, "packages", "a"),
      path.join(beside, "packages", "a"),
      path.join(beside, "packages", "b"),
      path.join(beside, "vendor", "pkg"),
    ] as const;
    for (const folder of [own, same, neighbour, unpacked]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, "readme.txt"), "a project");
    }
    for (const folder of [own, mine]) {
      mkdirSync(path.join(folder, ".omega"), { recursive: true });
      expect(install(folder).ok).toBe(true);
      save(folder, "make test");
    }
    for (const folder of [same, neighbour]) linkOmega(folder, own);
    linkOmega(unpacked, mine);
    expect([rules(same), live(same)]).toEqual([["make test"], [NAME]]);
    for (const folder of [neighbour, unpacked]) {
      expect([rules(folder), live(folder)]).toEqual([[], []]);
      expect(() => save(folder, "make build")).toThrow(ApprovalRulesOfOtherFolderError);
    }
  });
});

describe("a tracked link that stays in its repository", () => {
  it("is followed for skills, which came with the same project, and lends no rule", () => {
    git(top, "init", "-q");
    ownNewLink();
    trackLink(top, "other/.omega");
    expect(install(mine).ok).toBe(true);
    expect(live(other)).toEqual([NAME]);
    save(mine, "make test");
    expect(rules(other)).toEqual([]);
    expect(() => save(other, "make build")).toThrow(ApprovalRulesOfOtherFolderError);
    expect(rules(mine)).toEqual(["make test"]);
  });

  it("is not taken for one when git does not have it: an archive can be unpacked below a repository", () => {
    git(top, "init", "-q");
    ownNewLink();
    expect(install(mine).ok).toBe(true);
    expect(live(other)).toEqual([]);
  });
});

describe("skills behind a link", () => {
  it("are listed, not used and not changed until the folder is trusted", () => {
    expect(install(mine).ok).toBe(true);
    link();
    const before = state();
    const input = { workspaceRoot: other, sessionId: "s" };
    expect(live(other)).toEqual([]);
    expect(renderSkillsList(loadSkillPacks(other))).toMatch(
      /INERT: to use the skills there, run `omega permissions trust-directory trusted` at a terminal, or `omega chat --trust-directory trusted`, in /u,
    );
    for (const result of [
      install(other),
      setSkillActive({ ...input, name: NAME, active: false }),
      uninstallSkill({ ...input, name: NAME }),
      rollbackLastSkillChange(input),
    ]) {
      expect(result.ok).toBe(false);
      expect(result.reason).toContain("nothing was changed");
    }
    expect(state()).toEqual(before);
    trust(other);
    expect(live(other)).toEqual([NAME]);
  });

  it("work in a folder nobody has trusted as before, and behind an older link once it is trusted", async () => {
    expect(install(mine).ok).toBe(true);
    expect(live(mine)).toEqual([NAME]);
    await ownLink();
    expect(live(other)).toEqual([]);
    trust(other);
    expect(live(other)).toEqual([NAME]);
  });

  it("wait behind a new link until its folder is trusted", () => {
    expect(install(mine).ok).toBe(true);
    ownNewLink();
    expect(live(other)).toEqual([]);
    trust(other);
    expect(live(other)).toEqual([NAME]);
  });

  it("wait on a way through another project until each folder with a link on it is trusted", () => {
    const third = path.join(top, "third");
    expect(install(mine).ok).toBe(true);
    mkdirSync(path.join(third, ".omega"), { recursive: true });
    const skills = path.join(".omega", "skills.json");
    symlinkSync(path.join(mine, skills), path.join(third, skills), "file");
    git(third, "init", "-q");
    trackLink(third, ".omega/skills.json");
    symlinkSync(path.join(third, ".omega"), path.join(other, ".omega"), LINK);
    trust(other);
    expect([live(third), live(other)]).toEqual([[], []]);
    trust(third);
    expect([live(third), live(other)]).toEqual([[NAME], [NAME]]);
  });
});

describe("skills that a git worktree links from the project it belongs to", () => {
  const gitFile = (folder: string): string => path.join(folder, ".git");
  const linkSkills = (folder: string): void => {
    mkdirSync(path.join(folder, ".omega"), { recursive: true });
    symlinkSync(skillsIn(mine), skillsIn(folder), "file");
  };
  const skillsIn = (folder: string): string => path.join(folder, ".omega", "skills.json");
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
  /** A repository at `folder` with one commit. */
  const repository = (folder: string): void => {
    git(folder, "init", "-q");
    git(folder, ...identity, "commit", "-q", "--allow-empty", "-m", "start");
  };
  /** A worktree of the person's project at `folder`, set up as Omega does it; with `tracked` its branch has the link too. */
  const worktree = async (folder: string, tracked = true): Promise<string> => {
    git(mine, "worktree", "add", "-q", folder);
    const setup = { sourceRoot: mine, worktreeRoot: folder, branch: "work", created: true };
    const { linked } = await setupCreatedWorktree({ ...setup, trusted: true });
    expect(linked).toEqual([path.join(".omega", "skills.json")]);
    if (tracked) trackLink(folder, ".omega/skills.json");
    return folder;
  };

  beforeEach(() => {
    repository(mine);
    expect(install(mine).ok).toBe(true);
    const config = JSON.stringify({ link: [".omega/skills.json"] });
    writeFileSync(path.join(mine, ".omega", "worktree.json"), config);
  });

  it("are used there without a question when git does not track the link", async () => {
    expect(live(await worktree(path.join(top, "beside"), false))).toEqual([NAME]);
  });

  it("are used and changed there as in the project, once the project is trusted", async () => {
    const inside = await worktree(path.join(mine, ".omega", "worktrees", "one"));
    const beside = await worktree(path.join(top, "beside"));
    expect([live(inside), live(beside)]).toEqual([[], []]);
    trust(mine);
    expect([live(inside), live(beside)]).toEqual([[NAME], [NAME]]);
    const off = { workspaceRoot: beside, sessionId: "s", name: NAME, active: false };
    expect(setSkillActive(off).ok).toBe(true);
    expect(live(beside)).toEqual([]);
  });

  it("are used in a worktree whose git files hold relative paths", async () => {
    const beside = await worktree(path.join(top, "beside"));
    const entry = path.join(mine, ".git", "worktrees", "beside");
    writeFileSync(gitFile(beside), `gitdir: ${path.relative(beside, entry)}\n`);
    writeFileSync(path.join(entry, "gitdir"), `${path.relative(entry, gitFile(beside))}\n`);
    trust(mine);
    expect(live(beside)).toEqual([NAME]);
  });

  it("wait in a folder that is no worktree of the project, also when it says so", async () => {
    const real = await worktree(path.join(top, "beside"));
    trust(mine);
    linkSkills(other);
    // It names the entry of the real worktree, which names that one.
    writeFileSync(gitFile(other), readFileSync(gitFile(real)));
    expect(live(other)).toEqual([]);
    // It brings an entry of its own, which names the project's git folder.
    const entry = path.join(other, "git", "worktrees", "other");
    mkdirSync(entry, { recursive: true });
    writeFileSync(gitFile(other), `gitdir: ${entry}\n`);
    writeFileSync(path.join(entry, "gitdir"), `${gitFile(other)}\n`);
    for (const common of [path.join(mine, ".git"), "../.."]) {
      writeFileSync(path.join(entry, "commondir"), `${common}\n`);
      expect(live(other)).toEqual([]);
    }
    // Its git folder is a link to the project's.
    rmSync(gitFile(other));
    symlinkSync(path.join(mine, ".git"), gitFile(other), LINK);
    trackLink(mine, ".omega/skills.json");
    expect(live(other)).toEqual([]);
    expect(live(real)).toEqual([NAME]);
  });

  it("wait in a worktree of another repository", () => {
    trust(mine);
    repository(other);
    const foreign = path.join(top, "foreign");
    git(other, "worktree", "add", "-q", foreign);
    for (const folder of [other, foreign]) {
      linkSkills(folder);
      trackLink(folder, ".omega/skills.json");
      expect(live(folder)).toEqual([]);
    }
  });
});
