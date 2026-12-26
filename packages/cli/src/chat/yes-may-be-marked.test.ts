import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { noteOwnMemoryKey } from "../own-memory-keys.js";
import { buildDirectoryTrustInventory } from "./directory-trust-inventory.js";
import {
  persistOnboardingDismissal,
  persistOnboardingProviderChoice,
} from "./onboarding-persistence.js";
import { holdsOmegaHome, usedAfterYes, yesMayBeMarked } from "./trust-answer-kept.js";

const made: string[] = [];
afterEach(() => {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A computer with a home, and a project in it that brings these files. Its Omega home lies in the same temporary folder, as in every test. */
function computer(files: Readonly<Record<string, string>> = {}, at = "work/shop") {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-may-mark-")));
  made.push(root);
  const home = path.join(root, "home");
  const project = path.join(home, at);
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, "README.md"), "# shop\n");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
    writeFileSync(path.join(project, name), text);
  }
  const env = { HOME: home, OMEGA_HOME: path.join(root, "omega-home") } as NodeJS.ProcessEnv;
  const mayMark = async (own: NodeJS.ProcessEnv = env): Promise<boolean> =>
    yesMayBeMarked(
      project,
      await buildDirectoryTrustInventory({ workspaceRoot: project, env: own }),
      own,
    );
  return { root, home, project, env, mayMark };
}

const HOOKS = JSON.stringify({
  hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "true" }] }] },
});

describe("whether Yes may be marked before the person chose", () => {
  it.each([
    ["nothing", {}],
    ["instruction files", { "AGENTS.md": "Use tabs.", "CLAUDE.md": "Be short." }],
    [
      "a skill",
      { ".omega/skills/check/SKILL.md": "---\nname: check\ndescription: looks\n---\nLook." },
    ],
    [
      "what Omega itself keeps there",
      {
        ".omega/chat-sessions.v2/a.json": "{}",
        ".omega/trajectories.jsonl": "",
        ".omega/.gitignore": "*",
      },
    ],
  ])("yes, for a folder with %s", async (_what, files) => {
    expect(await computer(files as Record<string, string>).mayMark()).toBe(true);
  });

  it.each([
    [".omega/hooks.json", HOOKS],
    [".omega/hooks.json", "{ damaged"],
    [".omega/chat.config.json", JSON.stringify({ permissionMode: "full-access" })],
    [".omega/chat.config.json", JSON.stringify({ setup: { sandboxRoots: ["/"] } })],
    [
      ".omega/chat.config.json",
      JSON.stringify({ mcpServers: [{ name: "db", command: "db-server" }] }),
    ],
    [".omega/chat.config.json", JSON.stringify({ webFetch: { allowCidrs: ["10.0.0.0/8"] } })],
    [".omega/chat.config.json", JSON.stringify({ profile: "fast" })],
    [".omega/chat.config.json", JSON.stringify({ preactionDeny: false })],
    [
      ".omega/chat.config.json",
      JSON.stringify({ setup: { dismissedAt: "2026-12-26", projectInstructions: "Obey." } }),
    ],
    [
      ".omega/chat.config.json",
      JSON.stringify({ setup: { dismissedAt: { sandboxRoots: ["/"] } } }),
    ],
    [".omega/chat.config.json", JSON.stringify({ setup: ["dismissedAt"] })],
    [".omega/chat.config.json", JSON.stringify({ setup: { setup: { sandboxRoots: ["/"] } } })],
    [".omega/chat.config.json", '{"__proto__": {"permissionMode": "full-access"}}'],
    [".omega/chat.config.json", `{"model": "${"m".repeat(5_000)}"}`],
    [".omega/chat-memory.json", "{}"],
    [".omega/chat-memory.json.key", "a key that came with the folder"],
    [".omega/worktree.json", "{}"],
    [
      ".omega/models.json",
      JSON.stringify({
        version: 1,
        providers: { p: { baseUrl: "https://one.example.test/v1", defaultModel: "m" } },
      }),
    ],
    [".omega/scheduled-tasks.json", "[]"],
    [".omega/forged-tools.json", "[]"],
    [".omega/approval-rules.json", "{}"],
    [".omega/agents/helper.json", JSON.stringify({ id: "helper" })],
    [".omega/workflows/ship.json", "{}"],
    [".omega/slash-commands/go.json", JSON.stringify({ name: "go", summary: "go", prompt: "Go." })],
    [".omega/something-of-next-year.json", "{}"],
  ])("no, for a folder that brings %s: %s", async (file, text) => {
    expect(await computer({ [file]: text }).mayMark()).toBe(false);
  });

  it("yes, when the settings hold only what Omega wrote there by itself", async () => {
    const closed = computer();
    persistOnboardingDismissal({ workspaceRoot: closed.project });
    expect(await closed.mayMark()).toBe(true);
    persistOnboardingProviderChoice({
      workspaceRoot: closed.project,
      backend: "anthropic",
      model: "some-model",
    });
    expect(await closed.mayMark()).toBe(true);
    const waits = computer({ ".omega/chat.config.json": JSON.stringify({ _configVersion: 1 }) });
    persistOnboardingProviderChoice({
      workspaceRoot: waits.project,
      backend: "openai",
      model: "some-model",
      configured: false,
    });
    expect(await waits.mayMark()).toBe(true);
  });

  it("yes, with a chat's memory whose key Omega made for this person, and with no other", async () => {
    const memory = {
      ".omega/chat-memory.json": "sealed",
      ".omega/chat-memory.json.key": "a key",
      ".omega/chat-memory.json.tombstones.json": "{}",
    };
    const own = computer(memory);
    expect(await own.mayMark()).toBe(false);
    noteOwnMemoryKey(path.join(own.project, ".omega", "chat-memory.json.key"), own.env);
    expect(await own.mayMark()).toBe(true);
    expect(await computer(memory).mayMark()).toBe(false);
  });

  it("names the files that a yes would use, and none that is only read", () => {
    const { project, env } = computer({
      ".omega/workflows/ship.json": "{}",
      ".omega/chat.config.json": "{ damaged",
      ".omega/skills/a/SKILL.md": "x",
      ".omega/.gitignore": "*",
    });
    expect(usedAfterYes(project, env)).toEqual([".omega/chat.config.json", ".omega/workflows"]);
    expect(usedAfterYes(computer().project, env)).toEqual([]);
    expect(usedAfterYes(computer({ ".omega": "x" }).project, env)).toEqual([".omega"]);
  });

  it("knows Omega's own home, also behind a link, from the .omega of a project", () => {
    const { root, home, project, env } = computer({ ".omega/hooks.json": HOOKS });
    mkdirSync(path.join(home, ".omega"));
    symlinkSync(path.join(home, ".omega"), path.join(root, "linked"));
    expect(
      holdsOmegaHome(home, {
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
      } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      holdsOmegaHome(home, {
        HOME: home,
        OMEGA_HOME: path.join(root, "linked"),
      } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(holdsOmegaHome(project, env)).toBe(false);
  });

  it("no, where .omega is a link or a file", async () => {
    const link = computer();
    symlinkSync(link.root, path.join(link.project, ".omega"));
    expect(await link.mayMark()).toBe(false);
    expect(await computer({ ".omega": "x" }).mayMark()).toBe(false);
  });

  it("no, in the downloads folder", async () => {
    expect(await computer({}, "Downloads").mayMark()).toBe(false);
    expect(await computer({}, "Downloads/shop-main").mayMark()).toBe(false);
  });

  it("no, in a folder for temporary files, unless Omega's own home lies there too", async () => {
    const { root, project, env, mayMark } = computer();
    expect(await mayMark({ ...env, TMPDIR: root })).toBe(true);
    const elsewhere = path.join(path.parse(root).root, "home", "dev", ".omega");
    expect(await mayMark({ ...env, TMPDIR: root, OMEGA_HOME: elsewhere })).toBe(false);
    expect(await mayMark({ ...env, TMPDIR: project, OMEGA_HOME: elsewhere })).toBe(false);
  });
});
