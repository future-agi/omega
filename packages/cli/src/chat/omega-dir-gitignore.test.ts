import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSpec } from "@omega/core";
import { setProjectChatModelChoice } from "./config.js";
import {
  OMEGA_DIR_GITIGNORE_CONTENT,
  ensureOmegaDirGitignore,
  ensureOmegaDirGitignoreFor,
  ensureWorkspaceOmegaDirGitignore
} from "./omega-dir-gitignore.js";
import { openChatSessionStore } from "./session-controls.js";

const agent: AgentSpec = { id: "omega-chat", name: "Omega", instructions: "chat", model: "fixture" };
// Hermetic git: a host-level excludesFile that happens to list `.omega` would make the pre-fix
// assertions pass for the wrong reason, so global/system config is switched off.
const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
delete gitEnv.GIT_DIR;
delete gitEnv.GIT_WORK_TREE;
delete gitEnv.GIT_INDEX_FILE;

let ws: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: ws, env: gitEnv, encoding: "utf8" });
}

function untracked(): string[] {
  return git("status", "--porcelain", "--untracked-files=all").split("\n").filter((line) => line.length > 0);
}

function initRepo(): void {
  git("init", "-q");
  writeFileSync(path.join(ws, "README.md"), "# app\n");
  git("add", "-A");
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
}

async function chatSessionWrite(): Promise<void> {
  const store = openChatSessionStore([], ws, { notify: () => undefined });
  await store.create({
    agent,
    input: { input: "", sessionId: "chat-1", workspaceId: "proj" },
    metadata: { chatSessionId: "chat-1", transcript: [{ role: "user", content: "secret plan" }] }
  });
}

beforeEach(() => {
  ws = mkdtempSync(path.join(tmpdir(), "omega-dir-gitignore-"));
});

afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

describe(".omega/.gitignore keeps private runtime state out of git", () => {
  it("a chat session write in a fresh repo leaves no private .omega file visible to git", { timeout: 30_000 }, async () => {
    initRepo();
    await chatSessionWrite();
    // Later private writers (memory, permissions, rules) land in the same dir — ignored by default.
    for (const name of ["chat-memory.json", "tool-permissions.json", "approval-rules.json", "config-history.json"]) {
      writeFileSync(path.join(ws, ".omega", name), "{}\n");
    }
    expect(untracked()).toEqual([]);
    expect(readFileSync(path.join(ws, ".omega", ".gitignore"), "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  });

  it("shareable entries (including nested skill files) stay visible", { timeout: 30_000 }, async () => {
    initRepo();
    await chatSessionWrite();
    mkdirSync(path.join(ws, ".omega", "skills", "demo"), { recursive: true });
    writeFileSync(path.join(ws, ".omega", "skills", "demo", "SKILL.md"), "# demo\n");
    mkdirSync(path.join(ws, ".omega", "agents"), { recursive: true });
    writeFileSync(path.join(ws, ".omega", "agents", "reviewer.md"), "# reviewer\n");
    writeFileSync(path.join(ws, ".omega", "team-policy.md"), "no force pushes\n");
    expect(untracked().sort()).toEqual([
      "?? .omega/agents/reviewer.md",
      "?? .omega/skills/demo/SKILL.md",
      "?? .omega/team-policy.md"
    ]);
  });

  it("a project chat-config write as the FIRST writer also ignores itself (per-user onboarding/model state)", { timeout: 30_000 }, () => {
    initRepo();
    setProjectChatModelChoice(ws, "openai", "gpt-test");
    expect(existsSync(path.join(ws, ".omega", "chat.config.json"))).toBe(true);
    expect(untracked()).toEqual([]);
  });

  it("never touches a user-edited .omega/.gitignore", { timeout: 30_000 }, async () => {
    initRepo();
    mkdirSync(path.join(ws, ".omega"));
    const mine = "# mine\nchat-sessions.v2/\n";
    writeFileSync(path.join(ws, ".omega", ".gitignore"), mine);
    await chatSessionWrite();
    setProjectChatModelChoice(ws, "openai", "gpt-test");
    expect(ensureWorkspaceOmegaDirGitignore(ws)).toBe(false);
    expect(readFileSync(path.join(ws, ".omega", ".gitignore"), "utf8")).toBe(mine);
  });

  it("backfills an existing .omega/ that predates the ignore file (startup and next write)", { timeout: 30_000 }, async () => {
    initRepo();
    mkdirSync(path.join(ws, ".omega"));
    writeFileSync(path.join(ws, ".omega", "chat-memory.json"), "{}\n");
    expect(untracked()).toEqual(["?? .omega/chat-memory.json"]);
    expect(ensureWorkspaceOmegaDirGitignore(ws)).toBe(true);
    expect(untracked()).toEqual([]);

    rmSync(path.join(ws, ".omega", ".gitignore"));
    await chatSessionWrite();
    expect(untracked()).toEqual([]);
  });

  it("is idempotent across writers: written once, identical bytes", () => {
    const omegaDir = path.join(ws, ".omega");
    expect(ensureOmegaDirGitignoreFor(path.join(omegaDir, "chat.config.json"))).toBe(true);
    expect(ensureOmegaDirGitignoreFor(path.join(omegaDir, "chat-sessions.v2"))).toBe(false);
    expect(ensureOmegaDirGitignore(omegaDir)).toBe(false);
    expect(ensureWorkspaceOmegaDirGitignore(ws)).toBe(false);
    expect(readFileSync(path.join(omegaDir, ".gitignore"), "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  });

  it("works unchanged in a non-git directory and never creates .omega/ on its own", async () => {
    expect(ensureWorkspaceOmegaDirGitignore(ws)).toBe(false);
    expect(existsSync(path.join(ws, ".omega"))).toBe(false);
    // A custom store path outside .omega/ must not conjure one.
    const store = openChatSessionStore(["--session-store", "state/sessions.json"], ws, { notify: () => undefined });
    await store.create({ agent, input: { input: "", sessionId: "s", workspaceId: "p" }, metadata: { chatSessionId: "s" } });
    expect(existsSync(path.join(ws, ".omega"))).toBe(false);
    expect(existsSync(path.join(ws, "state", ".gitignore"))).toBe(false);
    // The default store still works outside git and gets the (harmless) ignore file.
    await chatSessionWrite();
    expect(readFileSync(path.join(ws, ".omega", ".gitignore"), "utf8")).toBe(OMEGA_DIR_GITIGNORE_CONTENT);
  });

  it("fails soft when the directory cannot be created", () => {
    writeFileSync(path.join(ws, "blocker"), "a file, not a dir");
    expect(() => ensureOmegaDirGitignore(path.join(ws, "blocker", ".omega"))).not.toThrow();
    expect(ensureOmegaDirGitignore(path.join(ws, "blocker", ".omega"))).toBe(false);
  });

  it("never writes through a .omega symlink (a repo can commit one pointing outside the workspace)", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "omega-outside-"));
    try {
      symlinkSync(outside, path.join(ws, ".omega"));
      expect(ensureWorkspaceOmegaDirGitignore(ws)).toBe(false);
      expect(ensureOmegaDirGitignoreFor(path.join(ws, ".omega", "chat.config.json"))).toBe(false);
      expect(existsSync(path.join(outside, ".gitignore"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
