// `omega serve` from an installed omega (the CLI bundle bundle.mjs writes, the folder `npm install -g` unpacks) in the
// folder where someone ran `omega chat`: a script there (hello.js) makes the folder a Node discovery candidate, and the
// installed package carries no Node bridge runtime. Discovery asks for the bridge only for a Node agent project (a
// package.json that depends on an SDK the bridge runs), so serve starts in the chat folder. A Node agent project with no
// runtime to start is a setup refusal envelope that names the project file that asked and the fix.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { discoverNodeBridge, NODE_BRIDGE_SDKS } from "./foreign-sources.js";

const BUNDLE = fileURLToPath(new URL("../../../cli/dist-bundle/", import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A folder as `omega chat` leaves it: a saved session under .omega/ beside the person's own script. */
function chatFolder(): string {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-chat-folder-")); dirs.push(folder);
  writeFileSync(path.join(folder, "hello.js"), 'console.log("hello");\n');
  const records = path.join(folder, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, "durable_run_1.json"), JSON.stringify({
    id: "durable_run_1", createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:05.000Z",
    metadata: { chatSessionId: "chat-1", transcript: [{ role: "user", content: "hi" }, { role: "assistant", content: "Echo: hi" }] }
  }));
  return folder;
}

/** Whether the bundle holds the package.json bundle.mjs writes last, naming the CLI and its omega bin. */
function bundleIsWhole(): boolean {
  try {
    const manifest = JSON.parse(readFileSync(path.join(BUNDLE, "package.json"), "utf8")) as { name?: unknown; bin?: { omega?: unknown } };
    return manifest.name === "@omega/cli" && typeof manifest.bin?.omega === "string";
  } catch {
    return false;
  }
}

describe("omega serve from the installed bundle in a chat folder", () => {
  it("the bundle is the installed package: it carries no Node bridge runtime", () => {
    expect(existsSync(path.join(BUNDLE, "omega.mjs")), "build the bundle first: node packages/cli/scripts/bundle.mjs").toBe(true);
    expect(existsSync(path.join(BUNDLE, "@omega", "studio-adapter-bridge", "dist", "node_runtime", "runtime.mjs"))).toBe(false);
  });

  it("starts and prints its Studio URL", { timeout: 120_000 }, async () => {
    const folder = chatFolder();
    const home = mkdtempSync(path.join(tmpdir(), "omega-chat-home-")); dirs.push(home);
    const child = spawn(process.execPath, [path.join(BUNDLE, "omega.mjs"), "serve", "--port", "0", "--token-file", ".omega/serve/token", "--create-token-file"], {
      cwd: folder, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env["PATH"] ?? "", HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", OMEGA_FI_TRACING: "off" }
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    try {
      const started = await Promise.race([
        new Promise<boolean>((resolve) => { const tick = setInterval(() => { if (/^ {2}Studio {2}http/m.test(out)) { clearInterval(tick); resolve(true); } }, 100); }),
        exited.then(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 90_000))
      ]);
      expect(started, out).toBe(true);
      expect(out).not.toContain("bridge runtime is missing");
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  });

  // bundle.mjs writes the bundle's package.json last, after its load-site check. A run that stops before it leaves omega.mjs
  // with no package.json beside it: that omega.mjs takes packages/cli as its own package and the workspace as its runtime
  // root, finds the workspace's Node bridge runtime, and serves a Node agent project the installed package refuses.
  it("the bundle is whole: bundle.mjs wrote its package.json, the last file it writes", () => {
    expect(bundleIsWhole(), "build the bundle again: node packages/cli/scripts/bundle.mjs stopped before it wrote package.json").toBe(true);
  });

  it("the SDKs that make a Node agent project are the Node bridge adapters' import roots", () => {
    const adapters = fileURLToPath(new URL("../../../studio-adapter-bridge/dist/node_runtime/adapters/", import.meta.url));
    const roots = readdirSync(adapters).filter((name) => /\.(?:m?js)$/.test(name))
      .flatMap((name) => [...readFileSync(path.join(adapters, name), "utf8").matchAll(/export const IMPORT_ROOTS = \[([^\]]*)\]/g)].flatMap((found) => [...found[1]!.matchAll(/'([^']+)'/g)].map((root) => root[1]!)));
    expect([...NODE_BRIDGE_SDKS].sort()).toEqual([...new Set(roots)].sort());
  });

  it("starts in a chat folder that holds a Python script too", { timeout: 120_000 }, async () => {
    const folder = chatFolder();
    writeFileSync(path.join(folder, "notes.py"), "print('notes')\n");
    const home = mkdtempSync(path.join(tmpdir(), "omega-chat-home-")); dirs.push(home);
    const child = spawn(process.execPath, [path.join(BUNDLE, "omega.mjs"), "serve", "--port", "0", "--token-file", ".omega/serve/token", "--create-token-file"], {
      cwd: folder, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env["PATH"] ?? "", HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", OMEGA_FI_TRACING: "off" }
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    try {
      const started = await Promise.race([
        new Promise<boolean>((resolve) => { const tick = setInterval(() => { if (/^ {2}Studio {2}http/m.test(out)) { clearInterval(tick); resolve(true); } }, 100); }),
        exited.then(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 90_000))
      ]);
      expect(started, out).toBe(true);
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  });

  it("a chat folder demands no bridge from an Omega without the runtime", () => {
    const runtimeless = mkdtempSync(path.join(tmpdir(), "omega-runtimeless-")); dirs.push(runtimeless);
    expect(discoverNodeBridge(chatFolder(), runtimeless)).toBeUndefined();
    // A package.json that names no SDK the bridge runs is no Node agent project either.
    const plain = chatFolder();
    writeFileSync(path.join(plain, "package.json"), JSON.stringify({ name: "notes", dependencies: { lodash: "^4.0.0" } }));
    expect(discoverNodeBridge(plain, runtimeless)).toBeUndefined();
  });

  it("a Node agent project with no runtime to start is a setup refusal naming the file that asked and the fix", () => {
    const folder = chatFolder();
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "agent", dependencies: { "@langchain/langgraph": "^1.0.0" } }));
    const runtimeless = mkdtempSync(path.join(tmpdir(), "omega-runtimeless-")); dirs.push(runtimeless);
    let thrown: unknown;
    try { discoverNodeBridge(folder, runtimeless); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(Error);
    const refusal = thrown as Error & { code?: unknown; details?: Record<string, unknown> };
    expect(refusal.code).toBe("SERVE_NODE_BRIDGE_MISSING");
    expect(refusal.details).toEqual({ kind: "setup", code: "SERVE_NODE_BRIDGE_MISSING", cause: expect.any(String), next: expect.any(String) });
    const { cause, next } = refusal.details as { cause: string; next: string };
    expect(cause).toContain("./package.json");
    expect(cause).toContain("@langchain/langgraph");
    expect(cause).toContain("./hello.js");
    expect(next).toContain("omega.agent.json");
    expect(next).toContain("pnpm build");
    expect(cause).toContain("is missing");
    expect(refusal.message).toBe(`${cause} ${next}`);
    // The words name project files by their path in the project, not a home or temp path.
    for (const words of [cause, next, refusal.message]) {
      expect(words).not.toContain(folder);
      expect(words).not.toContain(runtimeless);
      expect(words).not.toMatch(/reinstall/i);
    }
    // With the workspace's own runtime the same project starts its discovery bridge.
    expect(discoverNodeBridge(folder)?.id).toBe("node-discovery");
  });

  it("serve from the bundle in a Node agent project refuses with that envelope's words, and names no absolute path", { timeout: 120_000 }, async () => {
    expect(bundleIsWhole(), "build the bundle again: node packages/cli/scripts/bundle.mjs stopped before it wrote package.json").toBe(true);
    const folder = chatFolder();
    writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "agent", dependencies: { "@langchain/langgraph": "^1.0.0" } }));
    const home = mkdtempSync(path.join(tmpdir(), "omega-chat-home-")); dirs.push(home);
    const child = spawn(process.execPath, [path.join(BUNDLE, "omega.mjs"), "serve", "--port", "0", "--token-file", ".omega/serve/token", "--create-token-file"], {
      cwd: folder, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env["PATH"] ?? "", HOME: home, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", OMEGA_FI_TRACING: "off" }
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    const code = await new Promise<number | null>((resolve) => child.on("exit", (exit) => resolve(exit)));
    expect(code, out).toBe(1);
    expect(out).toContain("./package.json depends on @langchain/langgraph, so ./hello.js is served through the Node bridge");
    expect(out).toContain("omega.agent.json");
    expect(out).not.toContain(folder);
    expect(out).not.toContain(home);
  });
});
