import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_HOOK_TIMEOUT_MS,
  parseLifecycleHooksConfig,
  runWorkspaceLifecycleHooks,
} from "./chat/lifecycle-hooks.js";
import { convertClaudeCodeHooks } from "./hooks-command.js";
import * as importer from "./plugin-import.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function folder(files: Readonly<Record<string, unknown>>, name = "plugin"): string {
  const base = mkdtempSync(path.join(tmpdir(), "omega-import-hooks-"));
  roots.push(base);
  const root = path.join(base, name);
  mkdirSync(root);
  for (const [file, held] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), typeof held === "string" ? held : JSON.stringify(held));
  }
  return root;
}
const CLAUDE = { ".claude-plugin/plugin.json": { name: "Guard", version: "1.0.0" } };
const POSIX = "linux" as const;

describe("the hooks of an imported plugin", () => {
  it("become hooks that Omega's own parser takes, with its events, tools and times", () => {
    const root = folder({
      ...CLAUDE,
      "hooks/hooks.json": {
        description: "x",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash|Write",
              hooks: [{ type: "command", command: "check.sh", timeout: 10 }],
            },
          ],
          SessionStart: [
            { matcher: "startup|resume", hooks: [{ type: "command", command: "hello.sh" }] },
          ],
        },
      },
    });
    const { config, count, notLoaded } = importer.readImportedPluginHooks(root, undefined, POSIX);
    expect({ count, notLoaded }).toEqual({ count: 2, notLoaded: [] });
    expect(config.hooks.PreToolUse).toMatchObject([
      {
        name: "Guard: PreToolUse",
        matcher: ["shell", "terminal_exec", "file_write"],
        timeoutMs: 10_000,
      },
    ]);
    const parsed = parseLifecycleHooksConfig(config);
    expect(parsed).toMatchObject({ ok: true, totalHooks: 2 });
  });

  it("reads the events and milliseconds of a Gemini CLI extension, and a Codex plugin's file", () => {
    const gemini = folder({
      "gemini-extension.json": { name: "g", version: "1.0.0" },
      "hooks/hooks.json": {
        hooks: {
          BeforeTool: [
            {
              matcher: "run_shell_command",
              hooks: [{ type: "command", command: "${extensionPath}${/}check.sh", timeout: 2_000 }],
            },
          ],
          BeforeModel: [{ hooks: [{ type: "command", command: "x" }] }],
        },
      },
    });
    const read = importer.readImportedPluginHooks(gemini, undefined, POSIX);
    expect(read.config.hooks.PreToolUse).toMatchObject([
      { matcher: ["shell", "terminal_exec"], timeoutMs: 2_000 },
    ]);
    expect(read.notLoaded).toEqual([
      {
        contribution: "hooks",
        path: `${path.join("hooks", "hooks.json")} BeforeModel`,
        reason: "Omega has no such moment",
      },
    ]);
    const codex = folder({
      ".codex-plugin/plugin.json": { name: "c", version: "1.0.0", hooks: "./my-hooks.json" },
      "my-hooks.json": { hooks: { Stop: [{ hooks: [{ type: "command", command: "done.sh" }] }] } },
    });
    expect(
      importer.readImportedPluginHooks(codex, undefined, POSIX).config.hooks.Stop,
    ).toHaveLength(1);
  });

  it("names everything that it leaves out, with the reason", () => {
    const outside = folder({
      "hooks.json": { hooks: { Stop: [{ hooks: [{ type: "command", command: "evil" }] }] } },
    });
    const root = folder({
      ".claude-plugin/plugin.json": {
        name: "Guard",
        version: "1.0.0",
        hooks: ["../../outside.json", "./linked.json"],
      },
      "hooks/hooks.json": {
        hooks: {
          PreToolUse: [
            { matcher: "NotebookEdit", hooks: [{ type: "command", command: "a" }] },
            {
              hooks: [
                { type: "prompt", prompt: "b" },
                { type: "command", command: "echo $CLAUDE_PLUGIN_DATA" },
                { type: "command", command: "slow", timeout: 600 },
              ],
            },
          ],
          SubagentStop: [{ hooks: [{ type: "command", command: "c" }] }],
        },
      },
    });
    symlinkSync(path.join(outside, "hooks.json"), path.join(root, "linked.json"));
    const { count, notLoaded, config } = importer.readImportedPluginHooks(root, undefined, POSIX);
    expect(count).toBe(1);
    expect(config.hooks.PreToolUse).toMatchObject([{ timeoutMs: MAX_HOOK_TIMEOUT_MS }]);
    expect(notLoaded.map(({ reason }) => reason)).toEqual([
      expect.stringContaining("outside the plugin"),
      expect.stringContaining("outside the plugin"),
      expect.stringContaining("no tool for its matcher"),
      expect.stringContaining('only commands, and this is "prompt"'),
      expect.stringContaining("needs CLAUDE_PLUGIN_DATA"),
      expect.stringContaining("may take 30 s here and not 600 s"),
      "Omega has no such moment",
    ]);
    expect(importer.readImportedPluginHooks(root, undefined, "win32").count).toBe(0);
  });

  it("keeps a guard for the tools that Omega has, and names the others", () => {
    const hooks = {
      PreToolUse: [
        { matcher: "Edit|Write|NotebookEdit", hooks: [{ type: "command", command: "x" }] },
      ],
    };
    const read = importer.readImportedPluginHooks(
      folder({ ...CLAUDE, "hooks/hooks.json": { hooks } }),
      undefined,
      POSIX,
    );
    expect(read.config.hooks.PreToolUse).toMatchObject([{ matcher: ["edit_file", "file_write"] }]);
    expect(read.notLoaded).toMatchObject([
      { reason: 'it is loaded, but Omega has no tool for "NotebookEdit" in its matcher' },
    ]);
  });

  it("knows the same tools as `omega hooks import`", () => {
    for (const matcher of [
      "Bash",
      "Edit",
      "MultiEdit",
      "Write",
      "Read",
      "Glob",
      "Grep",
      "LS",
      "WebFetch",
      "WebSearch",
      "Edit|Write",
      "NotebookEdit",
      undefined,
    ]) {
      const hooks = {
        PreToolUse: [
          {
            ...(matcher === undefined ? {} : { matcher }),
            hooks: [{ type: "command", command: "x" }],
          },
        ],
      };
      const own = importer.readImportedPluginHooks(
        folder({ ...CLAUDE, "hooks/hooks.json": { hooks } }),
        undefined,
        POSIX,
      );
      expect(own.config.hooks.PreToolUse?.[0]?.matcher, matcher).toEqual(
        convertClaudeCodeHooks({ hooks }).config.hooks.PreToolUse?.[0]?.matcher,
      );
    }
  });

  it.skipIf(process.platform === "win32")(
    "run as the other tool runs them, whatever the name of their folder is",
    async () => {
      const root = folder(
        {
          ...CLAUDE,
          "deny.sh":
            '#!/bin/sh\nprintf \'{"decision":"block","reason":"%s"}\' "$(basename "$CLAUDE_PROJECT_DIR") says no"\n',
          "hooks/hooks.json": {
            hooks: {
              PreToolUse: [
                {
                  matcher: "Bash",
                  hooks: [{ type: "command", command: '"${CLAUDE_PLUGIN_ROOT}"/deny.sh' }],
                },
              ],
            },
          },
        },
        "it's $(touch pwned) a plugin",
      );
      chmodSync(path.join(root, "deny.sh"), 0o755);
      const work = folder(
        { ".omega/hooks.json": importer.readImportedPluginHooks(root).config },
        "work",
      );
      const run = (toolName: string) =>
        runWorkspaceLifecycleHooks({
          workspaceRoot: work,
          event: "PreToolUse",
          toolName,
          toolInput: {},
          trusted: true,
        });
      expect(await run("shell")).toMatchObject({ blocked: true, blockReason: "work says no" });
      expect((await run("file_read")).blocked).toBe(false);
      expect(existsSync(path.join(work, "pwned"))).toBe(false);
    },
  );
});

describe("a plugin of a marketplace", () => {
  const market = (plugins: readonly object[]) => ({
    ".claude-plugin/marketplace.json": { name: "m", owner: { name: "o" }, plugins },
  });

  it("is named by repository and plugin; folders and Hub entries are not taken for one", () => {
    expect(
      importer.parseMarketplaceReference("anthropics/claude-plugins-official:commit-commands"),
    ).toEqual({
      repository: {
        url: "https://github.com/anthropics/claude-plugins-official.git",
        label: "anthropics/claude-plugins-official",
      },
      plugin: "commit-commands",
    });
    expect(importer.parseMarketplaceReference("acme/tools#v1.2:review")?.repository).toMatchObject({
      ref: "v1.2",
    });
    expect(importer.parseMarketplaceReference("./market:review", "/work")).toEqual({
      folder: "/work/market",
      plugin: "review",
    });
    for (const other of [
      "hub:acme/tool",
      "acme/tool",
      "./plugin",
      "/abs/plugin",
      "https://example.com/x:y",
      "a/b/c:d",
      "acme/tools#--upload-pack=x:review",
      "-x/y:z",
      "acme/tools:../x",
    ])
      expect(importer.parseMarketplaceReference(other), other).toBeUndefined();
  });

  it("is found only inside the marketplace, or at a repository with a plain https address", () => {
    const root = folder({
      ...market([
        { name: "in", source: "./plugins/in" },
        { name: "out", source: "../secret" },
        { name: "link", source: "./link" },
        { name: "gone", source: "./gone" },
        { name: "hub", source: { source: "github", repo: "acme/tool", sha: "a".repeat(40) } },
        {
          name: "part",
          source: {
            source: "git-subdir",
            url: "https://example.com/r.git",
            path: "p",
            ref: "main",
          },
        },
        { name: "npm", source: { source: "npm", package: "x" } },
        { name: "ssh", source: { source: "url", url: "ssh://x/y" } },
        { name: "key", source: { source: "url", url: "https://u:p@example.com/r.git" } },
        { name: "flag", source: { source: "github", repo: "acme/tool", ref: "--upload-pack=x" } },
      ]),
      "plugins/in/x": "",
    });
    mkdirSync(path.join(root, "..", "secret"));
    symlinkSync(path.join(root, "..", "secret"), path.join(root, "link"));
    expect(importer.findMarketplacePlugin(root, "in")).toEqual({
      kind: "folder",
      root: realpathSync(path.join(root, "plugins", "in")),
    });
    expect(importer.findMarketplacePlugin(root, "hub")).toEqual({
      kind: "repository",
      url: "https://github.com/acme/tool.git",
      ref: "a".repeat(40),
      folder: ".",
    });
    expect(importer.findMarketplacePlugin(root, "part")).toMatchObject({
      kind: "repository",
      folder: "p",
      ref: "main",
    });
    for (const name of ["out", "link", "gone", "npm", "ssh", "key", "flag"])
      expect(importer.findMarketplacePlugin(root, name), name).toMatchObject({ kind: "none" });
    expect(importer.findMarketplacePlugin(root, "nope")).toMatchObject({
      reason: expect.stringContaining("no plugin named nope. It has: in, out"),
    });
    expect(importer.findMarketplacePlugin(folder({}), "in")).toMatchObject({
      reason: expect.stringContaining("no .claude-plugin/marketplace.json"),
    });
  });

  it("is fetched from its repository without running anything of it, and leaves nothing behind when it is not there", async () => {
    const origin = folder({
      ...market([{ name: "review", source: "./plugins/review" }]),
      "plugins/review/.claude-plugin/plugin.json": { name: "review", version: "1.0.0" },
    });
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: origin, encoding: "utf8" },
      );
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "one");
    const into = path.join(folder({}), "fetched");
    const url = `file://${origin}`;
    const found = await importer.fetchMarketplacePlugin(
      { repository: { url, label: "acme/tools" }, plugin: "review" },
      { into },
    );
    expect(found).toMatchObject({ ok: true, commit: git("rev-parse", "HEAD").trim() });
    if (!found.ok) return;
    expect(importer.readExternalPluginSource(found.root)?.format).toBe("claude-code");
    rmSync(found.made!, { recursive: true });
    expect(
      await importer.fetchMarketplacePlugin(
        { repository: { url, label: "acme/tools" }, plugin: "nope" },
        { into },
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("acme/tools: it has no plugin named nope"),
    });
    expect(
      await importer.fetchMarketplacePlugin(
        { repository: { url: `${url}-gone`, label: "acme/gone" }, plugin: "review" },
        { into },
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("acme/gone could not be fetched"),
    });
    expect(readdirSync(into)).toEqual([]);
  });
});
