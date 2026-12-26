// `omega hub add`: copies the files (never runs them), records the lock, and installs plugin, skill
// and MCP entries only through the existing commands.
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hubCommand } from "./hub-command.js";
import { absoluteArgs } from "./hub-add.js";
import { entryPackages } from "./hub-npm.js";
import { REPO_ROOT, captureIo, makeEntry, tarGz, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function setup(copy: string[] = []) {
  const hub = tempHub(copy);
  cleanups.push(hub.cleanup);
  return hub;
}

describe("omega hub add", () => {
  it("copies an entry without its recording and records source, commit and digest", async () => {
    const hub = setup();
    const { io, text } = captureIo({ cwd: hub.work });
    expect(await hubCommand(["add", "cafe-chat-page"], io)).toBe(0);
    const copied = readdirSync(path.join(hub.work, "cafe-chat-page")).sort();
    expect(copied).toEqual([".env.example", "README.md", "agent.ts", "main.test.ts", "main.ts", "omega.hub.json", "package.json", "page.html", "server.ts"]);
    const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8"));
    expect(lock.schema).toBe("omega-hub-lock/v1");
    expect(lock.entries["cafe-chat-page"]).toMatchObject({ source: "checkout", dir: "cafe-chat-page", addedAt: "2026-10-08T00:00:00.000Z" });
    expect(lock.entries["cafe-chat-page"].digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(text()).toContain("Copied 9 files of cafe-chat-page");
    expect(text()).toContain(
      "It imports @omega/core.\nomega hub run cafe-chat-page takes that from your Omega checkout. To start it with plain Node instead:\n  cd cafe-chat-page\n  npm install \"@omega/core@npm:@future-agi/omega-core@^1\"\n  node main.ts\nNext: omega hub run cafe-chat-page\n"
    );
  });

  it("describes local lookup order for a custom directory when the default copy also exists", async () => {
    const hub = setup();
    expect(await hubCommand(["add", "cafe-chat-page"], captureIo({ cwd: hub.work }).io)).toBe(0);
    const { io, text } = captureIo({ cwd: hub.work });
    expect(await hubCommand(["add", "cafe-chat-page", "--dir", "my-cafe"], io)).toBe(0);
    expect(text().split("\n")).toContain("Next: omega hub run cafe-chat-page (checks ./cafe-chat-page first, then the copy recorded at ./my-cafe in .omega/hub.lock.json)");
    const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8"));
    expect(lock.entries["cafe-chat-page"].dir).toBe("my-cafe");
    expect(existsSync(path.join(hub.work, "cafe-chat-page", "omega.hub.json"))).toBe(true);
  });

  it.each([["cafe-chat-page", "app"], ["first-agent", "agent"]])("labels %s's kind when --install has no action", async (id, kind) => {
    const hub = setup();
    const plugins = vi.fn(async () => 0);
    const capabilityPacks = vi.fn(async () => 0);
    const mcp = vi.fn(async () => 0);
    const { io, text } = captureIo({ cwd: hub.work, delegates: { plugins, capabilityPacks, mcp } });
    expect(await hubCommand(["add", id, "--install"], io)).toBe(0);
    expect(text()).toContain(`--install: ${id} has nothing to install (kind: ${kind}).\nNext: omega hub run ${id}\n`);
    expect(plugins).not.toHaveBeenCalled();
    expect(capabilityPacks).not.toHaveBeenCalled();
    expect(mcp).not.toHaveBeenCalled();
  });

  it("refuses to overwrite a folder unless --force", async () => {
    const hub = setup();
    mkdirSync(path.join(hub.work, "cafe-chat-page"));
    writeFileSync(path.join(hub.work, "cafe-chat-page", "mine.txt"), "keep");
    const first = captureIo({ cwd: hub.work });
    expect(await hubCommand(["add", "cafe-chat-page"], first.io)).toBe(1);
    expect(first.text()).toContain("already exists and is not empty");
    const forced = captureIo({ cwd: hub.work });
    expect(await hubCommand(["add", "cafe-chat-page", "--force", "--dir", "cafe-chat-page"], forced.io)).toBe(0);
    expect(existsSync(path.join(hub.work, "cafe-chat-page", "main.ts"))).toBe(true);
  });

  it("copies a source entry's folder and, with --install, inspects and plans the skill pack without installing it", async () => {
    const hub = setup();
    const capabilityPacks = vi.fn(async () => 0);
    const { io, text } = captureIo({ cwd: hub.work, delegates: { capabilityPacks } });
    expect(await hubCommand(["add", "omega-coding-skills", "--install"], io)).toBe(0);
    expect(existsSync(path.join(hub.work, "omega-coding-skills", "omega-core", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(hub.work, "omega-coding-skills", "omega.hub.json"))).toBe(false);
    const target = path.join(hub.work, "omega-coding-skills");
    expect(capabilityPacks.mock.calls).toEqual([[["inspect", target]], [["plan", target]]]);
    expect(text()).toContain("Planned, not installed");
  });

  it("installs a plugin entry switched off and registers an MCP entry's server, through the existing commands", async () => {
    const hub = setup();
    makeEntry(hub.hubDir, "my-plugin", "plugin");
    makeEntry(hub.hubDir, "my-mcp", "mcp");
    const plugins = vi.fn(async () => 0);
    const mcp = vi.fn(async () => 0);
    const env = { OMEGA_HUB_DIR: hub.hubDir };
    expect(await hubCommand(["add", "my-plugin", "--install", "--yes"], captureIo({ cwd: hub.work, env, delegates: { plugins } }).io)).toBe(0);
    expect(plugins).toHaveBeenCalledWith(["add", path.join(hub.work, "my-plugin", "plugin"), "--disabled", "--yes"]);
    expect(await hubCommand(["add", "my-mcp", "--install"], captureIo({ cwd: hub.work, env, delegates: { mcp } }).io)).toBe(0);
    expect(mcp).toHaveBeenCalledWith(["add", "greeter", "node", "--", "--import", pathToFileURL(path.join(REPO_ROOT, "scripts", "hub", "live-preload.mjs")).href, path.join(hub.work, "my-mcp", "server.mjs")]);
  });

  it("adds from a github tarball and records the resolved commit", async () => {
    const hub = setup();
    const files = ["omega.hub.json", "README.md", "main.ts", "main.test.ts", "demo.cast", ".env.example", "package.json"];
    const source = makeEntry(setup().hubDir, "remote-agent", "agent");
    const tar = tarGz(files.map((name) => ({ path: `omega-sha/hub/remote-agent/${name}`, content: readFileSync(path.join(source, name), "utf8") })), "e".repeat(40));
    const fetchTar = vi.fn(async () => new Response(new Uint8Array(tar))) as unknown as typeof fetch;
    const { io, text } = captureIo({ cwd: hub.work, fetch: fetchTar });
    expect(await hubCommand(["add", "remote-agent", "--from", "github:future-agi/omega@v1.0.0"], io)).toBe(0);
    expect(fetchTar).toHaveBeenCalledWith("https://codeload.github.com/future-agi/omega/tar.gz/v1.0.0");
    const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8"));
    expect(lock.entries["remote-agent"]).toMatchObject({ source: "github:future-agi/omega@v1.0.0", commit: "e".repeat(40) });
    expect(text()).toContain("Copied 6 files of remote-agent");
  });

  it("refuses an entry that fails the rules, and copies nothing", async () => {
    const hub = setup();
    const dir = makeEntry(hub.hubDir, "broken-one", "agent", "your-github-handle");
    expect(existsSync(dir)).toBe(true);
    const { io, text } = captureIo({ cwd: hub.work, env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["add", "broken-one"], io)).toBe(1);
    expect(text()).toContain("does not pass the hub rules");
    expect(existsSync(path.join(hub.work, "broken-one"))).toBe(false);
  });

  it("finds packages up the tree and makes MCP file arguments absolute", () => {
    const hub = setup();
    mkdirSync(path.join(hub.root, "node_modules", "@omega", "core"), { recursive: true });
    writeFileSync(path.join(hub.root, "node_modules", "@omega", "core", "package.json"), "{}");
    expect(entryPackages(hub.work, ["@omega/core/testing", "@omega/sdk"]).missing).toEqual(["@omega/sdk"]);
    writeFileSync(path.join(hub.work, "server.mjs"), "");
    expect(absoluteArgs(["node", "server.mjs", "--flag"], hub.work)).toEqual(["node", path.join(hub.work, "server.mjs"), "--flag"]);
  });
});
