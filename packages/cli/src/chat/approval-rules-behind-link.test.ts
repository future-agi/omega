import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  ApprovalRulesOfOtherFolderError,
  approvalRulesKeyPath,
  approvalRulesPath,
  earlierRulesNotCounted,
  loadApprovalRules,
  revokeApprovalRule,
  saveApprovalRule,
} from "./approval-rules.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { buildDirectoryTrustInventory } from "./directory-trust-inventory.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";

const KEY = "ab".repeat(32);
let root: string;
let env: NodeJS.ProcessEnv;
let work: string;
let other: string;

/** The rules file 1.9.0 writes in `omega`: nothing in it names a folder. */
function writeEarlierRules(omega: string): void {
  const entry = {
    id: 1,
    kind: "exact-command",
    pattern: "npm test",
    createdAt: "2026-12-20T12:00:00.000Z",
    sessionId: "s1",
    prevHash: "genesis",
  };
  const hash = createHmac("sha256", Buffer.from(KEY, "hex"))
    .update(["omega-approval-rules/v2", "1", ...Object.values(entry).slice(1)].join("\n"))
    .digest("hex");
  mkdirSync(omega, { recursive: true });
  writeFileSync(
    path.join(omega, "approval-rules.json"),
    JSON.stringify({ protocol: "omega-approval-rules/v2", rules: [{ ...entry, hash }] }),
  );
}
function trust(folder: string, decision: "trusted" | "reduced" = "trusted"): void {
  recordDirectoryTrustDecision({
    workspaceRoot: folder,
    decision,
    sessionId: "s1",
    env,
    now: () => new Date("2026-12-20T11:00:00.000Z"),
  });
}
function project(name: string): string {
  const folder = path.join(root, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "readme.txt"), name);
  return folder;
}
const git = (folder: string, ...args: string[]): void => {
  const as = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
  execFileSync("git", [...as, ...args], { cwd: folder, stdio: "ignore" });
};
/** Puts the link `name` in git's list, as a clone has it. `git add` does not do that for a Windows junction. */
function trackAsLink(folder: string, name = ".omega"): void {
  const input = { cwd: folder, input: "elsewhere", encoding: "utf8" } as const;
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], input).trim();
  git(folder, "update-index", "--add", "--cacheinfo", `120000,${blob},${name}`);
}
const link = (to: string, at: string): void => symlinkSync(to, at, "junction");
const save = (folder: string) =>
  saveApprovalRule({ workspaceRoot: folder, pattern: "npm run build", sessionId: "s2", env });
/** What `/permissions <args>` prints in `folder`. */
async function permissions(folder: string, args: string): Promise<string> {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  let out = "";
  const write = (text: string): boolean => {
    out += text;
    return true;
  };
  const commands = createSafetyControlSlashCommands<void>({
    io: { stdout: { write } },
    json: false,
    workspaceRoot: folder,
    state: createDefaultChatOperatorState(),
  });
  await new ChatSlashRegistry<void>()
    .registerAll(commands)
    .dispatch(`/permissions ${args}`, undefined);
  return out;
}
/** How many answers count in `folder`, or why none does. */
function counted(folder: string): number | string | undefined {
  const { rules, askedAgain, chainOk } = loadApprovalRules(folder, env);
  expect(chainOk).toBe(true);
  return rules.length > 0 ? rules.length : askedAgain?.because;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-rules-link-")));
  env = { PATH: process.env.PATH, HOME: root, OMEGA_HOME: path.join(root, "home") };
  mkdirSync(path.join(root, "home"));
  writeFileSync(approvalRulesKeyPath(env), `${KEY}\n`, { mode: 0o600 });
  work = project("work");
  other = project("other");
  trust(work);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("approvals saved before 1.10 behind a link", () => {
  it("do not count when .omega leads to another project, whatever is trusted", async () => {
    writeEarlierRules(path.join(other, ".omega"));
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    expect(counted(work)).toBe("another-project");
    trust(other);
    expect(counted(other)).toBe(1);
    expect(counted(work)).toBe("another-project");
    expect(earlierRulesNotCounted(loadApprovalRules(work, env))).toBe(
      'Omega does not use 1 saved approval from before 1.10 here: ".omega" is a link to another project, so they may have been given there; to save answers for this folder, replace the link with a folder of its own; in a script, "/approve <command>" as the first line allows a command for that chat.',
    );
    trust(work, "reduced");
    expect(counted(work)).toBe("another-project");
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: work, env });
    const rules = inventory.groups.find(({ note }) => note?.includes("another project"));
    expect(rules?.note).toBe(
      'not used here, also after you trust this folder: ".omega" is a link to another project',
    );
  });

  it("do not count between two repositories, or two folders of a home folder kept in git", () => {
    writeEarlierRules(path.join(other, ".omega"));
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    git(root, "init", "-q");
    expect(counted(work)).toBe("another-project");
    git(work, "init", "-q");
    git(other, "init", "-q");
    expect(counted(work)).toBe("another-project");
  });

  it("count in a worktree of the same repository, both ways", () => {
    git(work, "init", "-q");
    git(work, "add", "readme.txt");
    git(work, "commit", "-qm", "first");
    const tree = path.join(root, "tree");
    git(work, "worktree", "add", "-q", tree);
    trust(tree);
    writeEarlierRules(path.join(work, ".omega"));
    link(path.join(work, ".omega"), path.join(tree, ".omega"));
    expect([counted(work), counted(tree)]).toEqual([1, 1]);
    rmSync(path.join(tree, ".omega"));
    renameSync(path.join(work, ".omega"), path.join(tree, ".omega"));
    link(path.join(tree, ".omega"), path.join(work, ".omega"));
    expect([counted(work), counted(tree)]).toEqual([1, 1]);
  });

  it("count when the project moved and left only its .omega behind", () => {
    const old = path.join(root, "old");
    writeEarlierRules(path.join(old, ".omega"));
    trust(old);
    link(path.join(old, ".omega"), path.join(work, ".omega"));
    expect(counted(work)).toBe(1);
    expect(save(work).created).toBe(true);
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
  });

  it("count in a place of their own, until another project uses the same place", () => {
    const state = path.join(root, "state", "a");
    writeEarlierRules(state);
    project("state");
    link(state, path.join(work, ".omega"));
    expect(counted(work)).toBe(1);
    link(state, path.join(other, ".omega"));
    expect(counted(work)).toBe(1); // nobody ever answered for the other folder
    trust(other);
    expect(counted(work)).toBe("another-project");
  });

  it("count in a place of their own below the Omega home, and are saved there", () => {
    const place = path.join(root, ".omega", "state", "work");
    writeEarlierRules(place);
    renameSync(approvalRulesKeyPath(env), path.join(root, ".omega", "approval-rules.key"));
    env = { ...env, OMEGA_HOME: path.join(root, ".omega") };
    trust(work);
    link(place, path.join(work, ".omega"));
    expect(counted(work)).toBe(1);
    expect(save(work).created).toBe(true);
    rmSync(path.join(place, "approval-rules.json"));
    expect(save(work).created).toBe(true);
    expect(loadApprovalRules(work, env).rules).toHaveLength(1);
    rmSync(path.join(work, ".omega"));
    writeEarlierRules(path.join(root, ".omega"));
    link(path.join(root, ".omega"), path.join(work, ".omega"));
    expect(counted(work)).toBe("another-project"); // the Omega home itself
  });

  it("do not count when the link writes the .omega of another project in capitals", () => {
    writeEarlierRules(path.join(other, ".OMEGA"));
    link(path.join(other, ".OMEGA"), path.join(work, ".omega"));
    expect(counted(work)).toBe("another-project");
  });

  it("count when a link further on is tracked by the repository of another folder", () => {
    const state = path.join(root, "state", "work");
    writeEarlierRules(state);
    const dotfiles = project("dotfiles");
    git(dotfiles, "init", "-q");
    link(state, path.join(dotfiles, "omega"));
    trackAsLink(dotfiles, "omega");
    link(path.join(dotfiles, "omega"), path.join(work, ".omega"));
    expect(counted(work)).toBe(1);
    git(work, "init", "-q");
    expect(counted(work)).toBe(1);
    trackAsLink(work);
    expect(counted(work)).toBe("link-tracked-by-git");
  });

  it("count between two folders of one checkout, also when its .git lies elsewhere", () => {
    const [a, b] = [project(path.join("mono", "a")), project(path.join("mono", "b"))];
    for (const folder of [a, b]) trust(folder);
    writeEarlierRules(path.join(a, ".omega"));
    link(path.join(a, ".omega"), path.join(b, ".omega"));
    expect(counted(b)).toBe("another-project");
    git(path.join(root, "mono"), "init", "-q", "--separate-git-dir", path.join(root, "mono.git"));
    expect([counted(a), counted(b)]).toEqual([1, 1]);
  });

  it("do not count when the way leads through the .omega of another project", () => {
    const state = path.join(root, "state");
    writeEarlierRules(state);
    link(state, path.join(other, ".omega"));
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    expect(counted(work)).toBe("another-project");
  });

  it.skipIf(process.platform === "win32")("do not count when only the file is a link", () => {
    writeEarlierRules(path.join(other, ".omega"));
    mkdirSync(path.join(work, ".omega"));
    symlinkSync(approvalRulesPath(other), approvalRulesPath(work));
    expect(counted(work)).toBe("another-project");
  });

  it("do not count when git tracks the link", () => {
    const state = path.join(root, "state");
    writeEarlierRules(state);
    link(state, path.join(work, ".omega"));
    git(work, "init", "-q");
    expect(counted(work)).toBe(1);
    trackAsLink(work);
    expect(counted(work)).toBe("link-tracked-by-git");
    expect(earlierRulesNotCounted(loadApprovalRules(work, env))).toContain(
      "git tracks the link they are behind, so it may have come with the project; save them again",
    );
    env = { ...env, PATH: path.join(root, "nothing") };
    expect(counted(work)).toBe("link-git-cannot-tell");
    expect(earlierRulesNotCounted(loadApprovalRules(work, env))).toContain(
      "git could not be asked whether the link they are behind came with the project;",
    );
  });

  it("count behind the Omega home that a person keeps elsewhere, and behind a link that stays in the folder", () => {
    const home = path.join(root, "dotfiles", "omega");
    writeEarlierRules(home);
    renameSync(approvalRulesKeyPath(env), path.join(home, "approval-rules.key"));
    project("dotfiles");
    link(home, path.join(work, ".omega"));
    env = { ...env, OMEGA_HOME: path.join(work, ".omega") };
    trust(work);
    expect(counted(work)).toBe(1);
    rmSync(path.join(other, ".omega"), { force: true });
    writeEarlierRules(path.join(other, "tools", "omega"));
    link(path.join(other, "tools", "omega"), path.join(other, ".omega"));
    trust(other);
    expect(counted(other)).toBe(1);
    git(other, "init", "-q");
    trackAsLink(other);
    expect(counted(other)).toBe(1); // it leads nowhere else, so nobody else's answers are there
  });

  it("leaves the approvals of the other project as they are when one is saved here", () => {
    writeEarlierRules(path.join(other, ".omega"));
    trust(other);
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    const before = readFileSync(approvalRulesPath(other), "utf8");
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(() => save(work)).toThrow(
      `Approved for this session only. The rule was not saved: ${approvalRulesPath(work)} is a link to ${approvalRulesPath(other)}, outside this project, and the rules there were left as they are. To save answers for this folder, replace the link with a folder of its own.`,
    );
    expect(readFileSync(approvalRulesPath(other), "utf8")).toBe(before);
    save(other); // written by this version now, for the other project
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(loadApprovalRules(other, env)).toMatchObject({ chainOk: true });
    expect(loadApprovalRules(other, env).rules).toHaveLength(2);
    expect(readdirSync(path.join(other, ".omega"))).toEqual(["approval-rules.json"]);
  });

  it("asks for the trust first in a folder that is not trusted, when git tracks the link", () => {
    const state = path.join(root, "state");
    writeEarlierRules(state);
    link(state, path.join(work, ".omega"));
    git(work, "init", "-q");
    trackAsLink(work);
    trust(work, "reduced");
    expect(counted(work)).toBe("link-tracked-by-git");
    expect(earlierRulesNotCounted(loadApprovalRules(work, env))).toBe(
      'Omega asks once more about 1 saved approval from before 1.10: git tracks the link they are behind, so it may have come with the project; after "/trust", save them again with "always".',
    );
  });

  it("starts no rules in another project that has none", async () => {
    mkdirSync(path.join(other, ".omega"));
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(() => save(work)).toThrow(
      "outside this project, and nothing was written there. To save answers for this folder, replace the link with a folder of its own.",
    );
    expect(readdirSync(path.join(other, ".omega"))).toEqual([]);
    const list = await permissions(work, "rules");
    expect(list).toMatch(
      /none saved for this folder · .* is a link to .*, outside this project; to save answers for this folder, replace the link with a folder of its own\.\n/,
    );
    expect(list).not.toContain("pick");
    expect(await permissions(other, "rules")).toContain(
      'none saved — pick "always" on an approval',
    );
    save(other);
    revokeApprovalRule(other, 1, env); // a file without rules
    const before = readFileSync(approvalRulesPath(other));
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(readFileSync(approvalRulesPath(other)).equals(before)).toBe(true);
    expect(await permissions(work, "revoke 1")).toContain("no rule #1");
    writeEarlierRules(path.join(other, ".omega"));
    revokeApprovalRule(other, 1, env); // the same for a file from before 1.10
    const emptied = readFileSync(approvalRulesPath(other));
    expect(() => save(work)).toThrow("nothing was written there");
    expect(readFileSync(approvalRulesPath(other)).equals(emptied)).toBe(true);
  });

  it("starts rules in a place of their own, also when another folder leads there, and in a checkout from its worktree", () => {
    const state = path.join(root, "state", "a");
    mkdirSync(state, { recursive: true });
    trust(other);
    for (const folder of [work, other]) link(state, path.join(folder, ".omega"));
    expect(save(work).created).toBe(true);
    revokeApprovalRule(work, 1, env);
    expect(save(work).created).toBe(true);
    expect(() => save(other)).toThrow(ApprovalRulesOfOtherFolderError);
    const main = project("main");
    git(main, "init", "-q");
    git(main, "add", "readme.txt");
    git(main, "commit", "-qm", "first");
    mkdirSync(path.join(main, ".omega"));
    const tree = path.join(root, "tree");
    git(main, "worktree", "add", "-q", tree);
    link(path.join(main, ".omega"), path.join(tree, ".omega"));
    expect(save(tree).created).toBe(true);
    expect(loadApprovalRules(tree, env).rules).toHaveLength(1);
  });

  it("goes on with the rules of this folder that already lie in the other project", () => {
    const old = path.join(root, "old");
    mkdirSync(path.join(old, ".omega"), { recursive: true });
    link(path.join(old, ".omega"), path.join(work, ".omega"));
    expect(save(work).created).toBe(true);
    project("old"); // it holds more than its .omega now
    const more = { workspaceRoot: work, pattern: "npm run docs", sessionId: "s2", env };
    expect(saveApprovalRule(more).created).toBe(true);
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
  });

  it("in a worktree the checkout's approvals count, and saving and revoking leave them as they are", async () => {
    git(work, "init", "-q");
    git(work, "add", "readme.txt");
    git(work, "commit", "-qm", "first");
    const tree = path.join(root, "tree");
    git(work, "worktree", "add", "-q", tree);
    trust(tree);
    writeEarlierRules(path.join(work, ".omega"));
    link(path.join(work, ".omega"), path.join(tree, ".omega"));
    const before = readFileSync(approvalRulesPath(work));
    expect(counted(tree)).toBe(1);
    expect(await permissions(tree, "rules")).toMatch(
      /1 saved · chain ✓[^]*revoke: in the folder they belong to; .* is a link to /,
    );
    expect(() => save(tree)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(revokeApprovalRule(tree, 1, env)).toMatchObject({ removed: undefined, chainOk: true });
    expect(readFileSync(approvalRulesPath(work)).equals(before)).toBe(true);
    expect(readdirSync(path.join(work, ".omega"))).toEqual(["approval-rules.json"]);
    expect([counted(work), counted(tree)]).toEqual([1, 1]);
    expect(revokeApprovalRule(work, 1, env).removed?.pattern).toBe("npm test");
  });

  it("are listed and not revoked by /permissions in the linked folder", async () => {
    writeEarlierRules(path.join(other, ".omega"));
    trust(other);
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    const before = readFileSync(approvalRulesPath(other));
    const list = await permissions(work, "rules");
    expect(list).toContain("approval rules: none count now.");
    expect(list).toContain('".omega" is a link to another project');
    expect(list).toContain('#1  "npm test"');
    expect(list).not.toContain("remove one for good");
    expect(await permissions(work, "revoke 1")).toContain(
      `nothing was revoked: ${approvalRulesPath(work)} is a link to ${approvalRulesPath(other)}, outside this project; revoke them in the folder they belong to.`,
    );
    expect(JSON.parse(await permissions(work, "revoke 1 --json")).permissionsRevoke).toMatchObject({
      removed: false,
      chainOk: true,
      blocked: "rules-of-another-folder",
    });
    expect(readFileSync(approvalRulesPath(other)).equals(before)).toBe(true);
    expect(counted(other)).toBe(1);
    save(other); // written by this version now, for the other project
    const now = await permissions(work, "rules");
    expect(now).toMatch(/2 listed · not used in this folder: .* is a link to /);
    expect(now).toContain("revoke: in the folder they belong to; ");
    expect(now).not.toMatch(/quarantine|FAILED|permissions revoke/);
  });
});
