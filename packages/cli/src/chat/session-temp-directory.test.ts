import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, SANDBOX_TEMP_DIRECTORY_PREFIX, type Sandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChatToolRuntime, type ChatToolRuntime } from "./tool-runtime.js";

// Lead ruling 19:4x (R1-CORE-SANDBOX-RECONCILE, MEDIUM-2): `omega chat` gets ONE private temp directory per
// session, made on first use, shared by its turns and removed when the session ends; never one per turn kept
// until the process exits. The runtime asks `sandboxFactory` for the sandbox of every run (one turn), and
// `!` commands run in `mentionSandbox`; the session ends with the tool runtime's `dispose()`.
//
// The host's TMPDIR, where the directory is made, is a scratch directory of this file's own. On Linux each
// command names an XDG_RUNTIME_DIR, so the private directory is not withheld under the rootless-podman rule.

const created: string[] = [];
const runtimes: ChatToolRuntime[] = [];
let savedTmpdir: string | undefined;
let host = "";
let commandEnv: Record<string, string> = {};

beforeEach(async () => {
  host = await mkdtemp(path.join(tmpdir(), "omega-chat-session-host-"));
  created.push(host);
  commandEnv = process.platform === "linux"
    ? { XDG_RUNTIME_DIR: await mkdtemp(path.join(tmpdir(), "omega-chat-session-runtime-")) }
    : {};
  if (commandEnv.XDG_RUNTIME_DIR !== undefined) created.push(commandEnv.XDG_RUNTIME_DIR);
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = host;
});

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function chatSession(): Promise<ChatToolRuntime> {
  const workspaceRoot = await mkdtemp(path.join(host, "workspace-"));
  const runtime = await createChatToolRuntime({
    provider: new EchoModelProvider(),
    config: {},
    workspaceRoot,
    io: {},
    json: true,
    isTty: false,
    buildBaseTools: () => [],
    loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
    discoverPlatformTools: async () => ({ tools: [], notes: [] })
  });
  runtimes.push(runtime);
  return runtime;
}

/** The sandbox the runtime gets for one turn: it calls `sandboxFactory` once per run. */
const turnSandbox = (runtime: ChatToolRuntime): Promise<Sandbox> =>
  Promise.resolve(runtime.sandboxFactory({} as never, {} as never, {} as never));

/** Runs `script` with node in `sandbox`; the script sees `T`, the command's TMPDIR. */
async function node(sandbox: Sandbox, script: string): Promise<string> {
  const result = await sandbox.run({
    command: process.execPath,
    args: ["-e", `const fs = require("fs"); const path = require("path"); const T = process.env.TMPDIR; ${script}`],
    env: commandEnv
  });
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout;
}

/** The private temp directories made in the host's TMPDIR. */
const sessionDirectories = (): string[] =>
  readdirSync(host).filter((name) => name.startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).sort();

describe.skipIf(process.platform === "win32")("omega chat: one temp directory per session (lead ruling 19:4x)", () => {
  it("gives two turns the same $TMPDIR, keeps a file from the first for the second, and makes no second directory", async () => {
    const session = await chatSession();
    expect(sessionDirectories()).toEqual([]);

    const directory = await node(await turnSandbox(session), "fs.writeFileSync(path.join(T, 'turn-1.txt'), 'from turn 1'); process.stdout.write(T);");
    expect(path.dirname(directory)).toBe(path.resolve(host));
    expect(path.basename(directory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);

    const second = await node(await turnSandbox(session), "process.stdout.write(T + '|' + fs.readFileSync(path.join(T, 'turn-1.txt'), 'utf8'));");
    expect(second).toBe(`${directory}|from turn 1`);
    // A `!` command runs in the session's sandbox too.
    expect(await node(session.mentionSandbox, "process.stdout.write(T);")).toBe(directory);
    expect(sessionDirectories()).toEqual([path.basename(directory)]);
  }, 30_000);

  it("removes the directory when the session ends, and not when only the browser is closed", async () => {
    const session = await chatSession();
    const directory = await node(await turnSandbox(session), "fs.writeFileSync(path.join(T, 'kept.txt'), 'x'); process.stdout.write(T);");
    // `/browser close` in the full-screen terminal closes the browser and the MCP clients, not the session.
    await session.dispose({ keepSessionSandbox: true });
    expect(existsSync(path.join(directory, "kept.txt"))).toBe(true);
    await session.dispose();
    expect(existsSync(directory)).toBe(false);
    expect(sessionDirectories()).toEqual([]);
  }, 30_000);
});
