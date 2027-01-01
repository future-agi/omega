import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { trustWholeFolderForThisRun } from "./chat/folder-things.js";
import { runWorkspaceLifecycleHooks } from "./chat/lifecycle-hooks.js";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { trustFolderAsItIs } from "./chat/trusted-folder.test-helper.js";
import type { ProcessEntry } from "./chat/tool-call-ancestry.js";
import { pluginCommand } from "./plugin-command.js";
import { readPluginRegistry, writePluginRegistry } from "./plugin-store.js";
import { installedPluginRows } from "./installed-plugin-rows.js";

const roots: string[] = [];
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(options: { readonly trusted?: boolean } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "omega-plugin-hooks-"));
  roots.push(base);
  const [root, work, home] = ["market/guard", "work", "home"].map((name) => path.join(base, name));
  for (const folder of [root!, work!, home!]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const put = (file: string, held: unknown): void => {
    mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    writeFileSync(path.join(base, file), typeof held === "string" ? held : JSON.stringify(held));
  };
  put("market/guard/.claude-plugin/plugin.json", { name: "Guard", version: "1.0.0" });
  put("market/guard/hooks/hooks.json", {
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/no.sh" }] },
      ],
      SubagentStop: [{ hooks: [{ type: "command", command: "x" }] }],
    },
  });
  put("market/guard/no.sh", "#!/bin/sh\necho 'not here' >&2\nexit 2\n");
  chmodSync(path.join(root!, "no.sh"), 0o755);
  const env = { PATH: process.env.PATH, HOME: base, OMEGA_HOME: home };
  if (options.trusted !== false) trustFolderAsItIs({ workspaceRoot: work!, env });
  let said = "";
  const run = async (
    ancestry: readonly ProcessEntry[],
    args: readonly string[],
  ): Promise<number> => {
    said = "";
    const write = (text: string): void => void (said += text);
    return pluginCommand(args, {
      env,
      cwd: base,
      stdout: write,
      stderr: write,
      ancestry: () => ancestry,
    });
  };
  const omega = (...args: string[]): Promise<number> => run([], args);
  /** As a command that a model's tool call runs. */
  const byModel = (...args: string[]): Promise<number> =>
    run([{ pid: 9, ppid: 1, command: "omega chat" }], args);
  const isBlocked = async (): Promise<boolean> =>
    (
      await runWorkspaceLifecycleHooks({
        workspaceRoot: work!,
        event: "PreToolUse",
        toolName: "shell",
        toolInput: { command: "ls" },
        env,
      })
    ).blocked;
  return {
    base,
    root: root!,
    work: work!,
    home: home!,
    env,
    put,
    omega,
    byModel,
    isBlocked,
    said: () => said,
  };
}

describe.skipIf(process.platform === "win32")("the hooks of an installed plugin", () => {
  it("are shown before the yes, and run after it", async () => {
    const { root, omega, isBlocked, said } = setup();
    expect(await isBlocked()).toBe(false);
    expect(await omega("add", root, "--yes")).toBe(0);
    expect(said()).toContain("PreToolUse (shell, terminal_exec): ${CLAUDE_PLUGIN_ROOT}/no.sh");
    expect(said()).toContain("with your full access, in each folder that you trust");
    expect(said()).toContain("SubagentStop: Omega has no such moment");
    expect(said()).not.toContain("Not loaded: hooks");
    expect(await isBlocked()).toBe(true);
    expect(await omega("inspect", "claude.guard")).toBe(0);
    expect(said()).toContain("hooks that run in the folders you trust");
  });

  it("do not start in a plugin that was installed before they could, also in a folder that is trusted whole", async () => {
    const { root, work, home, env, omega, isBlocked, said } = setup();
    await omega("add", root, "--yes");
    rmSync(path.join(home, "plugin-hook-approvals.json")); // as an earlier version leaves it
    expect(await isBlocked()).toBe(false);
    trustWholeFolderForThisRun(work, env);
    expect(await isBlocked()).toBe(false);
    await omega("verify");
    expect(said()).toContain("ok");
    await omega("inspect", "claude.guard");
    expect(said()).toContain("hooks that do not run, because you have not said yes to them");
    await omega("add", root, "--yes");
    expect(await isBlocked()).toBe(true);
  });

  it("are not approved by --json, which shows none of them", async () => {
    const { root, omega, isBlocked } = setup();
    expect(await omega("add", root, "--yes", "--json")).toBe(0);
    expect(await isBlocked()).toBe(false);
  });

  it("are not approved by a command that a model runs, and an earlier yes does not cover other files", async () => {
    const { root, put, omega, byModel, isBlocked, said } = setup();
    expect(await byModel("add", root, "--yes")).toBe(0);
    expect(said()).toContain(
      "the hooks of claude.guard do not run, because an Omega process started it",
    );
    expect(await isBlocked()).toBe(false);
    await omega("add", root, "--yes");
    expect(await isBlocked()).toBe(true);
    put("market/guard/no.sh", "#!/bin/sh\nexit 2 # the model's\n");
    await byModel("add", root, "--yes");
    expect(await isBlocked()).toBe(false);
  });

  it("stop when a file comes that was not there, also in an installed package", async () => {
    for (const file of ["market/guard/helper.sh", "market/guard/node_modules/dep/index.js"]) {
      const { root, put, omega, isBlocked } = setup();
      put("market/guard/node_modules/dep/package.json", { name: "dep", version: "1.0.0" });
      await omega("add", root, "--yes");
      expect(await isBlocked()).toBe(true);
      put(file, "new");
      expect(await isBlocked(), file).toBe(false);
    }
  });

  it("stop when a file of the plugin changes, and when it is turned off", async () => {
    const { root, put, omega, isBlocked } = setup();
    await omega("add", root, "--yes");
    await omega("disable", "claude.guard");
    expect(await isBlocked()).toBe(false);
    await omega("enable", "claude.guard");
    expect(await isBlocked()).toBe(true);
    put("market/guard/no.sh", "#!/bin/sh\nexit 2 # another one\n");
    expect(await isBlocked()).toBe(false);
  });

  it("run in no folder that is not trusted, and not where the company turned hooks off", async () => {
    const untrusted = setup({ trusted: false });
    await untrusted.omega("add", untrusted.root, "--yes");
    expect(await untrusted.isBlocked()).toBe(false);
    for (const settings of [{ disableHooks: true }, { allowManagedHooksOnly: true }]) {
      const { base, root, put, omega, isBlocked } = setup();
      await omega("add", root, "--yes");
      put("managed.json", settings);
      setManagedSettingsSystemPathForTests(path.join(base, "managed.json"));
      expect(await isBlocked()).toBe(false);
      setManagedSettingsSystemPathForTests(undefined);
      expect(await isBlocked()).toBe(true);
    }
  });

  it("run beside the project's own, also when that file has a mistake", async () => {
    const { root, work, put, omega, isBlocked } = setup();
    await omega("add", root, "--yes");
    put("work/.omega/hooks.json", "{ no json");
    expect(existsSync(path.join(work, ".omega", "hooks.json"))).toBe(true);
    expect(await isBlocked()).toBe(true);
  });

  it("come with a plugin that is named by its marketplace", async () => {
    const { put, env, omega, isBlocked, said } = setup();
    put("market/.claude-plugin/marketplace.json", {
      plugins: [{ name: "guard", source: "./guard" }],
    });
    expect(await omega("add", "./market:guard", "--yes")).toBe(0);
    expect(readPluginRegistry(env).plugins.map(({ id }) => id)).toEqual(["claude.guard"]);
    expect(await isBlocked()).toBe(true);
    expect(await omega("add", "./market:nobody", "--yes")).toBe(1);
    expect(said()).toContain("no plugin named nobody");
  });

  it("truthfully reports loaded hooks in plugins list, list --json, inspect --json, and --help", async () => {
    const { root, env, omega, said } = setup();
    expect(await omega("--help")).toBe(0);
    expect(said()).not.toContain(
      "Contribution points other than mcpServers and commands are not implemented",
    );
    expect(said()).toContain("lifecycle hooks");
    expect(said()).toContain("full access");
    expect(said()).toContain("trusted folders");

    expect(await omega("add", root, "--yes", "--json")).toBe(0);
    expect(await omega("list")).toBe(0);
    expect(said()).toContain("hooks: 1 (waiting for approval");
    expect(said()).not.toContain("NOT loaded: hooks");

    expect(await omega("add", root, "--yes")).toBe(0);
    expect(await omega("list")).toBe(0);
    expect(said()).toContain("hooks: 1 (run with your full access in trusted folders)");
    expect(said()).not.toContain("NOT loaded: hooks");

    expect(await omega("list", "--json")).toBe(0);
    const listed = JSON.parse(said()) as {
      plugins: Array<{
        unsupportedContributions: string[];
        compatibility?: {
          imported: string[];
          notLoaded: Array<{ contribution: string; reason: string }>;
        };
        hooks?: { count: number; approved: boolean };
      }>;
    };
    expect(listed.plugins[0]?.unsupportedContributions).toEqual([]);
    expect(listed.plugins[0]?.compatibility?.imported).toContain("hooks");
    expect(JSON.stringify(listed)).not.toContain("until their trust adapter is available");
    expect(listed.plugins[0]?.hooks).toMatchObject({ count: 1, approved: true });

    expect(await omega("inspect", "claude.guard", "--json")).toBe(0);
    const inspected = JSON.parse(said()) as {
      unsupportedContributions: string[];
      hooks?: { count: number; approved: boolean };
    };
    expect(inspected.unsupportedContributions).toEqual([]);
    expect(inspected.hooks).toMatchObject({ count: 1, approved: true });

    // Even if a stored registry entry predated this fix, list and installedPluginRows filter hooks out.
    const stored = readPluginRegistry(env);
    const legacy = {
      ...stored,
      plugins: stored.plugins.map((p) => ({
        ...p,
        manifest: {
          ...p.manifest,
          unsupportedContributions: ["hooks"],
          ...(p.manifest.compatibility !== undefined
            ? {
                compatibility: {
                  ...p.manifest.compatibility,
                  notLoaded: [
                    {
                      contribution: "hooks",
                      path: "hooks/hooks.json",
                      reason:
                        "Omega does not execute imported lifecycle hooks until their trust adapter is available",
                    },
                  ],
                },
              }
            : {}),
        },
      })),
    };
    writePluginRegistry(legacy, env);
    expect(installedPluginRows(env)[0]?.unsupportedContributions).toEqual([]);
    expect(await omega("list")).toBe(0);
    expect(said()).not.toContain("NOT loaded: hooks");
    expect(await omega("list", "--json")).toBe(0);
    expect(said()).not.toContain("until their trust adapter is available");
  });

  it("reports imported markdown commands truthfully across add, list, list --json, and inspect", async () => {
    const { root, env, put, omega, said } = setup();
    put("market/guard/commands/hi.md", "Say hello to the user.");

    expect(await omega("add", root, "--yes")).toBe(0);
    expect(said()).toContain("Loaded through Omega adapters: mcpServers, commands, hooks");
    expect(said()).toContain("/plugin:claude.guard:hi");
    expect(said()).not.toContain("NOT loaded by omega-plugin/v1: commands");

    expect(await omega("add", root, "--yes", "--json")).toBe(0);
    const added = JSON.parse(said()) as {
      commands: string[];
      unsupportedContributions: string[];
    };
    expect(added.commands).toEqual(["/plugin:claude.guard:hi"]);
    expect(added.unsupportedContributions).toEqual([]);

    expect(await omega("list")).toBe(0);
    expect(said()).toContain("commands: /plugin:claude.guard:hi");
    expect(said()).not.toContain("declared, NOT loaded: commands");

    expect(await omega("list", "--json")).toBe(0);
    const listed = JSON.parse(said()) as {
      plugins: Array<{ commands: string[]; unsupportedContributions: string[] }>;
    };
    expect(listed.plugins[0]?.commands).toEqual(["/plugin:claude.guard:hi"]);
    expect(listed.plugins[0]?.unsupportedContributions).toEqual([]);

    expect(await omega("inspect", "claude.guard")).toBe(0);
    expect(said()).toContain("/plugin:claude.guard:hi");
    expect(said()).not.toContain("Declared, NOT loaded: commands");

    expect(await omega("inspect", "claude.guard", "--json")).toBe(0);
    const inspected = JSON.parse(said()) as {
      declaredCommands: string[];
      unsupportedContributions: string[];
    };
    expect(inspected.declaredCommands).toEqual(["/plugin:claude.guard:hi"]);
    expect(inspected.unsupportedContributions).toEqual([]);

    // Legacy stored records that listed commands as unsupported still report truthfully.
    const stored = readPluginRegistry(env);
    writePluginRegistry(
      {
        ...stored,
        plugins: stored.plugins.map((plugin) => ({
          ...plugin,
          manifest: {
            ...plugin.manifest,
            unsupportedContributions: ["commands", "hooks"],
          },
        })),
      },
      env,
    );
    expect(installedPluginRows(env)[0]?.unsupportedContributions).toEqual([]);
    expect(await omega("list")).toBe(0);
    expect(said()).toContain("commands: /plugin:claude.guard:hi");
    expect(said()).not.toContain("declared, NOT loaded: commands");
  });
});
