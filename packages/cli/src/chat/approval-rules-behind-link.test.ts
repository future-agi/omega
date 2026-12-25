import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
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
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatCommandIo } from "./types.js";

/** The chat the last gate was made for, so a test can hand it a card of its own. */
const gateIo = vi.hoisted(() => ({ last: undefined as ChatCommandIo | undefined }));
vi.mock("./approval-gate.js", async (original) => {
  const gate = await original<typeof import("./approval-gate.js")>();
  const makeChatApproveTool: typeof gate.makeChatApproveTool = (io, ...rest) => {
    gateIo.last = io;
    return gate.makeChatApproveTool(io, ...rest);
  };
  return { ...gate, makeChatApproveTool };
});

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
const link = (to: string, at: string): void => symlinkSync(to, at, "junction");
const save = (folder: string) =>
  saveApprovalRule({ workspaceRoot: folder, pattern: "npm run build", sessionId: "s2", env });
/** What a chat in `folder` prints for `command`. */
async function printed(folder: string, command: string): Promise<string> {
  let out = "";
  const stdout = { write: (text: string) => ((out += text), true) };
  const state = createDefaultChatOperatorState();
  const registry = new ChatSlashRegistry<void>().registerAll(
    createSafetyControlSlashCommands<void>({
      io: { stdout },
      json: false,
      workspaceRoot: folder,
      state,
    }),
  );
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME!);
  await registry.dispatch(command, undefined);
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
      'Omega does not use 1 saved approval from before 1.10 here: ".omega" is a link to another project, so they may have been given there; to save answers for this folder, replace the link with a folder of its own; in a script, "/approve <command>" as the first line of what is piped into "omega chat" (not with -p) allows a command for that chat.',
    );
    trust(work, "reduced");
    expect(counted(work)).toBe("another-project");
    const { groups } = await buildDirectoryTrustInventory({ workspaceRoot: work, env });
    expect(groups.find(({ kind }) => kind === "approvalSettings")?.note).toBe(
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

  it("count in a worktree also when a third folder leads to the rules of its checkout", () => {
    git(work, "init", "-q");
    git(work, "add", "readme.txt");
    git(work, "commit", "-qm", "first");
    const tree = path.join(root, "tree");
    git(work, "worktree", "add", "-q", tree);
    writeEarlierRules(path.join(work, ".omega"));
    for (const folder of [tree, other]) {
      link(path.join(work, ".omega"), path.join(folder, ".omega"));
      trust(folder);
    }
    expect([counted(work), counted(tree), counted(other)]).toEqual([1, 1, "another-project"]);
    save(work);
    const next = { workspaceRoot: tree, pattern: "npm run lint", sessionId: "s3", env };
    expect(saveApprovalRule(next).created).toBe(true);
    expect([work, tree].map((folder) => loadApprovalRules(folder, env).rules.length)).toEqual([
      3, 3,
    ]);
    expect(loadApprovalRules(other, env).chainOk).toBe(false);
    expect(() => save(other)).toThrow(ApprovalRulesOfOtherFolderError);
  });

  it("count in a place that was never a project, and not when one moved and left only its .omega behind", () => {
    const place = path.join(root, "place");
    writeEarlierRules(path.join(place, ".omega"));
    link(path.join(place, ".omega"), path.join(work, ".omega"));
    expect(counted(work)).toBe(1);
    expect(save(work).created).toBe(true);
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);

    const old = path.join(root, "old");
    writeEarlierRules(path.join(old, ".omega"));
    trust(old);
    rmSync(path.join(work, ".omega"));
    link(path.join(old, ".omega"), path.join(work, ".omega"));
    expect(counted(work)).toBe("another-project");
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    rmSync(path.join(old, ".omega", "approval-rules.json"));
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(readdirSync(path.join(old, ".omega"))).toEqual([]);
  });

  it("tell a script in a folder without trust to start with it", () => {
    writeEarlierRules(path.join(work, ".omega"));
    link(path.join(work, ".omega"), path.join(other, ".omega"));
    const said = (): string | undefined => earlierRulesNotCounted(loadApprovalRules(other, env));
    expect(said()).toContain(
      'in a script, "/approve <command>" as the first line of what is piped into "omega chat --trust-directory trusted" (not with -p) allows a command for that chat.',
    );
    trust(other);
    expect(said()).toContain('as the first line of what is piped into "omega chat" (not with -p)');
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

  it("count in a folder of their own below the Omega home, but not in the Omega home itself", () => {
    env = { ...env, OMEGA_HOME: path.join(root, ".omega") };
    mkdirSync(path.join(root, ".omega"));
    renameSync(path.join(root, "home"), path.join(root, "before"));
    writeFileSync(approvalRulesKeyPath(env), `${KEY}\n`, { mode: 0o600 });
    trust(work);
    const state = path.join(root, ".omega", "state", "work");
    writeEarlierRules(state);
    link(state, path.join(work, ".omega"));
    expect(counted(work)).toBe(1);
    expect(save(work).created).toBe(true);
    rmSync(path.join(state, "approval-rules.json"));
    expect(save(work).created).toBe(true);
    rmSync(path.join(work, ".omega"));
    link(path.join(root, ".omega"), path.join(work, ".omega"));
    writeEarlierRules(path.join(root, ".omega"));
    expect(counted(work)).toBe("another-project");
  });

  it("do not count when the link spells the .omega of another project in capitals", () => {
    writeEarlierRules(path.join(other, ".OMEGA"));
    link(path.join(other, ".OMEGA"), path.join(work, ".omega"));
    expect(counted(work)).toBe("another-project");
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
  });

  const canBeClosed = process.platform !== "win32" && process.getuid?.() !== 0;
  it.skipIf(!canBeClosed)("do not count when a folder you trusted cannot be looked into", () => {
    const state = path.join(root, "state");
    writeEarlierRules(state);
    link(state, path.join(work, ".omega"));
    trust(other);
    expect(counted(work)).toBe(1);
    chmodSync(other, 0);
    try {
      expect(counted(work)).toBe("another-project");
    } finally {
      chmodSync(other, 0o700);
    }
    rmSync(other, { recursive: true });
    expect(counted(work)).toBe(1);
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

  it.skipIf(process.platform === "win32")("do not count when git tracks the link", () => {
    const state = path.join(root, "state");
    writeEarlierRules(state);
    link(state, path.join(work, ".omega"));
    git(work, "init", "-q");
    expect(counted(work)).toBe(1);
    git(work, "add", "-f", ".omega");
    expect(counted(work)).toBe("link-tracked-by-git");
    expect(earlierRulesNotCounted(loadApprovalRules(work, env))).toContain(
      "git tracks the link they are behind, so it may have come with the project; save them again",
    );
    env = { ...env, PATH: path.join(root, "nothing") };
    expect(counted(work)).toBe("link-git-cannot-tell");
    expect(earlierRulesNotCounted(loadApprovalRules(work, env))).toContain(
      "git could not be asked whether the link they are behind came with the project;",
    );
    trust(work, "reduced");
    expect(earlierRulesNotCounted(loadApprovalRules(work, env))).toContain(
      'came with the project; after "/trust", save them again with "always"',
    );
  });

  it.skipIf(process.platform === "win32")("count when a tracked link stays in the folder", () => {
    writeEarlierRules(path.join(work, "tools", "omega"));
    link(path.join(work, "tools", "omega"), path.join(work, ".omega"));
    git(work, "init", "-q");
    git(work, "add", "-f", ".omega");
    expect(counted(work)).toBe(1);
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
  });

  it("leaves the approvals of the other project as they are when one is saved here", () => {
    writeEarlierRules(path.join(other, ".omega"));
    trust(other);
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    const before = readFileSync(approvalRulesPath(other), "utf8");
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(() => save(work)).toThrow(
      `Approved for this session only. The rule was not saved: .omega/approval-rules.json is a link to ${approvalRulesPath(other)}, outside this project, and the rules there were left as they are. To save answers for this folder, replace the link with a folder of its own.`,
    );
    expect(revokeApprovalRule(work, 1, env).removed).toBeUndefined();
    expect(readFileSync(approvalRulesPath(other), "utf8")).toBe(before);
    save(other); // written by this version now, for the other project
    expect(() => save(work)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(loadApprovalRules(other, env)).toMatchObject({ chainOk: true });
    expect(loadApprovalRules(other, env).rules).toHaveLength(2);
    expect(readdirSync(path.join(other, ".omega"))).toEqual(["approval-rules.json"]);
    rmSync(path.join(work, ".omega"));
    mkdirSync(path.join(work, ".omega")); // the way out
    expect(save(work).created).toBe(true);
    expect(loadApprovalRules(work, env).rules).toHaveLength(1);
  });

  it("changes the approvals of a checkout only in the checkout, not from its worktree", async () => {
    git(work, "init", "-q");
    git(work, "add", "readme.txt");
    git(work, "commit", "-qm", "first");
    const tree = path.join(root, "tree");
    git(work, "worktree", "add", "-q", tree);
    trust(tree);
    writeEarlierRules(path.join(work, ".omega"));
    link(path.join(work, ".omega"), path.join(tree, ".omega"));
    const before = readFileSync(approvalRulesPath(work), "utf8");
    expect(await printed(tree, "/permissions rules")).toMatch(
      /1 saved · chain ✓[^]*revoke: in the folder they belong to; /,
    );
    expect(() => save(tree)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(() => save(tree)).toThrow(
      `To save answers for this folder, save the first new one in ${work}, which shares its rules with this worktree.`,
    );
    expect(revokeApprovalRule(tree, 1, env).ofOtherFolder).toBeDefined();
    expect(readFileSync(approvalRulesPath(work), "utf8")).toBe(before);
    expect([counted(work), counted(tree)]).toEqual([1, 1]);
    expect(save(work).created).toBe(true); // the way out
    for (const folder of [work, tree]) expect(loadApprovalRules(folder, env).rules).toHaveLength(2);
    const next = { workspaceRoot: tree, pattern: "npm run lint", sessionId: "s3", env };
    expect(saveApprovalRule(next).created).toBe(true);
    expect(loadApprovalRules(work, env).rules).toHaveLength(3);
  });

  it("starts no rules file in another project, and writes over no empty one", async () => {
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    const refusal = `Approved for this session only. The rule was not saved: .omega/approval-rules.json is a link to ${approvalRulesPath(other)}, outside this project, and nothing was written there. To save answers for this folder, replace the link with a folder of its own.`;
    expect(() => save(work)).toThrow(refusal);
    expect(readdirSync(other)).toEqual(["readme.txt"]);
    mkdirSync(path.join(other, ".omega"));
    expect(() => save(work)).toThrow(refusal);
    expect(readdirSync(path.join(other, ".omega"))).toEqual([]);
    const list = await printed(work, "/permissions rules");
    expect(list).toContain("none saved for this folder · .omega/approval-rules.json is a link to ");
    expect(list).not.toContain("pick");
    trust(other);
    save(other);
    revokeApprovalRule(other, 1, env);
    const empty = readFileSync(approvalRulesPath(other), "utf8");
    expect(() => save(work)).toThrow(refusal);
    expect(await printed(work, "/permissions revoke 1")).toContain("no rule #1");
    writeEarlierRules(path.join(other, ".omega"));
    expect(readFileSync(approvalRulesPath(other), "utf8")).not.toBe(empty);
    trust(other, "reduced");
    expect(revokeApprovalRule(other, 1, env).removed).toBeDefined(); // the last rule of a file from before 1.10
    const emptied = readFileSync(approvalRulesPath(other), "utf8");
    expect(() => save(work)).toThrow(refusal);
    expect(readFileSync(approvalRulesPath(other), "utf8")).toBe(emptied);
  });

  it("starts a rules file in a shared place, for the first folder that saves, and in the checkout of a worktree", () => {
    const state = path.join(root, "state");
    mkdirSync(state);
    trust(other);
    link(state, path.join(work, ".omega"));
    link(state, path.join(other, ".omega"));
    expect(save(work).created).toBe(true);
    expect(() => save(other)).toThrow(ApprovalRulesOfOtherFolderError);
    expect(revokeApprovalRule(work, 1, env).removed).toBeDefined();
    expect(save(work).created).toBe(true);

    const checkout = project("checkout");
    git(checkout, "init", "-q");
    git(checkout, "add", "readme.txt");
    git(checkout, "commit", "-qm", "first");
    const tree = path.join(root, "tree");
    git(checkout, "worktree", "add", "-q", tree);
    trust(tree);
    mkdirSync(path.join(checkout, ".omega"));
    link(path.join(checkout, ".omega"), path.join(tree, ".omega"));
    expect(save(tree).created).toBe(true);
    expect(loadApprovalRules(tree, env).rules).toHaveLength(1);
  });

  it("goes on in a file that holds this folder's own rules, when its place becomes a project later", () => {
    const later = path.join(root, "later");
    mkdirSync(path.join(later, ".omega"), { recursive: true });
    link(path.join(later, ".omega"), path.join(work, ".omega"));
    expect(save(work).created).toBe(true);
    project("later");
    const second = { workspaceRoot: work, pattern: "npm run lint", sessionId: "s3", env };
    expect(saveApprovalRule(second).created).toBe(true);
    expect(loadApprovalRules(work, env).rules).toHaveLength(2);
    expect(revokeApprovalRule(work, 1, env).removed?.pattern).toBe("npm run build");
    expect(loadApprovalRules(work, env).rules).toHaveLength(1);
    rmSync(path.join(work, ".omega"));
    mkdirSync(path.join(work, ".omega"));
    expect(counted(work)).toBeUndefined();
  });

  it("says whose approvals they are in the list and when one is to be revoked", async () => {
    writeEarlierRules(path.join(other, ".omega"));
    trust(other);
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    const where = `.omega/approval-rules.json is a link to ${approvalRulesPath(other)}, outside this project`;
    const earlier = await printed(work, "/permissions rules");
    expect(earlier).toContain("approval rules: none count now.");
    expect(earlier).toContain('#1  "npm test"');
    expect(earlier).not.toContain("revoke");
    expect(await printed(work, "/permissions revoke 1")).toBe(
      `\n  ✗ nothing was revoked: ${where}; revoke them in the folder they belong to.\n`,
    );
    expect(JSON.parse(await printed(work, "/permissions revoke 1 --json"))).toMatchObject({
      permissionsRevoke: { removed: false, chainOk: true, blocked: "rules-of-another-folder" },
    });
    save(other); // written by this version now, for the other project
    const now = await printed(work, "/permissions rules");
    expect(now).toContain(`approval rules: 2 listed, none count here · ${where}; to save answers`);
    expect(now).toContain(`revoke: in the folder they belong to; ${where}`);
    expect(now).not.toMatch(/quarantine|FAILED|permissions revoke/);
    expect(await printed(work, "/permissions revoke 1")).toContain(`nothing was revoked: ${where}`);
    expect(loadApprovalRules(other, env).rules).toHaveLength(2);
  });

  it('says so beside the card and after "always", with the way out', async () => {
    writeEarlierRules(path.join(other, ".omega"));
    link(path.join(other, ".omega"), path.join(work, ".omega"));
    const before = readFileSync(approvalRulesPath(other), "utf8");
    const answers: unknown[] = [];
    const lines: string[] = [];
    let settled = false;
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => {
        if (answers.length === 0)
          answers.push(await gateIo.last!.confirm!({ command: "npm test", risk: "high" }));
        return { content: "done" };
      },
    };
    const chat = createLiveTuiController({
      io: {
        provider,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        workspace: work,
        env,
      },
      args: ["--model", provider.id, "--max-retries", "0", "--no-society-auto", "--session", "s"],
      workspaceRoot: work,
    });
    const nothing = (): void => undefined;
    try {
      await chat.start({
        onMessage: ({ text }) => void lines.push(text),
        onStreamDelta: nothing,
        onStreamEnd: nothing,
        onTool: nothing,
        onThinking: nothing,
        onModelOptions: nothing,
        onSocietyTree: nothing,
        onExit: nothing,
        onStatus: ({ busy, settledTurn }) => {
          if (busy === false && settledTurn === true) settled = true;
        },
        onApproval: (card) => void chat.resolveApproval(card.id, "always"),
      });
      chat.setWorkflowMode?.("direct");
      chat.submit("hello");
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 20_000 });
    } finally {
      await (chat.shutdown?.() ?? Promise.resolve(chat.stop()));
    }
    const wayOut = "To save answers for this folder, replace the link with a folder of its own";
    expect(answers).toEqual([true]);
    expect(lines).toContain(
      `Answers saved before 1.10 do not count here: ".omega" is a link to another project. ${wayOut}`,
    );
    expect(lines).toContain(
      `Approved for this session only. The rule was not saved: .omega/approval-rules.json is a link to ${approvalRulesPath(other)}, outside this project, and the rules there were left as they are. ${wayOut}.`,
    );
    expect(readFileSync(approvalRulesPath(other), "utf8")).toBe(before);
  }, 60_000);
});
