/**
 * `omega plugins add --yes` where nobody is at a terminal: a build script gets what 1.9.0 gave it, a person at a terminal
 * keeps the limits and the questions, and nothing else that holds a plugin back is loosened by it.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { createChatMcpClient, loadChatMcpTools } from "./chat/mcp-bridge.js";
import { settlePluginConfinement } from "./chat/plugin-confinement.js";
import { pluginMcpServers } from "./chat/plugin-mcp-servers.js";
import type { ProcessEntry } from "./chat/tool-call-ancestry.js";
import { createChatToolRuntime } from "./chat/tool-runtime.js";
import { pluginCommand } from "./plugin-command.js";
import { readPluginRegistry } from "./plugin-store.js";

const NO_SANDBOX =
  "Sandbox shell confinement is required but unavailable, so the command was refused: no mechanism available.";
/** A server whose one tool names the folder it runs in. */
const SERVER = `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ci", version: "1" } }
    : { tools: [{ name: "probe", description: process.cwd(), inputSchema: { type: "object" } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`;
type Fields = { confine?: boolean; network?: string[] };

let box: string;
let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  box = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-script-add-")));
  dir = path.join(box, "ci");
  const home = path.join(box, "home");
  for (const each of [dir, home]) mkdirSync(each);
  env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home };
  writeFileSync(path.join(dir, "server.mjs"), SERVER);
});
afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.restoreAllMocks();
  rmSync(box, { recursive: true, force: true });
});

/** Whether this computer can make the sandbox, whatever the test machine can do. */
const hostSandbox = (works: boolean) =>
  vi.spyOn(LocalSandbox.prototype, "spawn").mockImplementation(async () => {
    if (!works) throw new Error(NO_SANDBOX);
    return spawn("/bin/sh", ["-c", ":"]);
  });
const writePlugin = (servers: Record<string, Fields> = { srv: {} }): void =>
  writeFileSync(
    path.join(dir, "omega.plugin.json"),
    JSON.stringify({
      manifest: "omega-plugin/v1",
      id: "acme.ci",
      name: "ci",
      version: "1.0.0",
      description: "ci",
      engines: { omega: "*" },
      contributes: {
        mcpServers: Object.entries(servers).map(([name, fields]) => ({
          name,
          command: "node",
          args: ["${pluginRoot}/server.mjs"],
          ...fields,
        })),
      },
    }),
  );
const NOBODY: readonly ProcessEntry[] = [{ pid: 2, ppid: 1, command: "bash build.sh" }];
async function run(
  args: readonly string[],
  io: {
    isTty?: boolean;
    ancestry?: readonly ProcessEntry[];
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    confirm?: () => Promise<boolean>;
  } = {},
) {
  const text = { out: "", err: "" };
  const code = await pluginCommand(args, {
    env: io.env ?? env,
    ...(io.cwd === undefined ? {} : { cwd: io.cwd }),
    ...(io.confirm === undefined ? {} : { confirm: io.confirm }),
    isTty: io.isTty ?? false,
    ancestry: () => io.ancestry ?? NOBODY,
    stdout: (chunk) => void (text.out += chunk),
    stderr: (chunk) => void (text.err += chunk),
  });
  return { code, ...text };
}
const script = (...args: string[]) => run(["add", dir, "--yes", ...args]);
const terminal = (...args: string[]) => run(["add", dir, "--yes", ...args], { isTty: true });
/** How the next `omega chat -p` starts each server. */
async function headless(): Promise<Record<string, "without-limits" | "confined" | "not-started">> {
  const settled = await settlePluginConfinement(pluginMcpServers({ env }).servers, env);
  return Object.fromEntries(
    settled.map(({ name, pluginSandbox }) => {
      const { unconfined } = pluginSandbox!;
      return [
        name.slice("acme.ci.".length),
        unconfined === undefined
          ? "confined"
          : unconfined.allowed
            ? "without-limits"
            : "not-started",
      ];
    }),
  );
}
const ADDED =
  "omega plugins: acme.ci.srv runs without limits, with your full access, as in Omega 1.9.0, because a script gave --yes. To turn the limits on, add --confine, or run: omega plugins enable acme.ci --confined\n";
const ALLOW =
  "acme.ci.srv does not start here until you allow it: this computer has no sandbox for it. To allow it, with your full access: omega plugins enable acme.ci --unconfined";

describe("omega plugins add --yes without a terminal", () => {
  it.each([true, false])(
    "runs the servers without limits and says so once on stderr (this computer has a sandbox: %s)",
    async (works) => {
      const trial = hostSandbox(works);
      writePlugin();
      const added = await script();
      expect(added).toMatchObject({ code: 0, err: ADDED });
      expect(added.out).toContain("Its tools bridge into the next `omega chat` session.");
      expect(added.out).toContain(
        "sandbox: none: it runs without limits, with your full access, because a script added it",
      );
      expect(await headless()).toEqual({ srv: "without-limits" });
      // No answer of a person is recorded, and no trial start was needed.
      expect(readPluginRegistry(env).plugins[0]!.unconfined).toBeUndefined();
      expect(trial).not.toHaveBeenCalled();
    },
  );

  it("starts the server for real, in the folder Omega runs in, and offers its tool", async () => {
    hostSandbox(false);
    writePlugin();
    await script();
    const [server] = await settlePluginConfinement(pluginMcpServers({ env }).servers, env);
    const client = createChatMcpClient(server!, env);
    try {
      const [tool] = await client.listTools();
      expect(tool).toMatchObject({ name: "probe", description: process.cwd() });
    } finally {
      await client.close?.();
    }
  });

  it.each([true, false])(
    "holds to the limits a manifest asks for (this computer has a sandbox: %s)",
    async (works) => {
      hostSandbox(works);
      const limited = works ? "confined" : "not-started";
      writePlugin({
        srv: {},
        net: { network: ["api.example.com"] },
        none: { network: [] },
        on: { confine: true },
        off: { confine: false },
        both: { confine: false, network: ["api.example.com"] },
      });
      const { code, err } = await script();
      expect(code).toBe(0);
      expect(await headless()).toEqual({
        srv: "without-limits",
        net: limited,
        none: limited,
        on: limited,
        off: "without-limits",
        both: "without-limits",
      });
      expect(err).toContain(
        "omega plugins: acme.ci.srv, acme.ci.off, acme.ci.both run without limits",
      );
      const waiting =
        "acme.ci.net, acme.ci.none, acme.ci.on do not start here until you allow it: this computer has no sandbox for it. To allow it, with your full access: omega plugins enable acme.ci --unconfined";
      if (works) expect(err).not.toContain("do not start here");
      else expect(err).toContain(waiting);
    },
  );

  it("turns the limits on with --confine, and off again with --unconfined", async () => {
    hostSandbox(false);
    writePlugin({ srv: { confine: true } });
    expect(await script("--unconfined")).toMatchObject({ code: 0, err: "" });
    expect(await headless()).toEqual({ srv: "without-limits" });
    writePlugin();
    const confined = await script("--confine");
    expect(confined).toMatchObject({ code: 0, err: `omega plugins: ${ALLOW}\n` });
    expect(confined.out).toContain("with your full access - it does not start until you allow it");
    expect(await headless()).toEqual({ srv: "not-started" });
    expect(await script("--unconfined")).toMatchObject({ code: 0, err: "" });
    expect(await headless()).toEqual({ srv: "without-limits" });
    expect(await script("--confine")).toMatchObject({ code: 0, err: `omega plugins: ${ALLOW}\n` });
    vi.restoreAllMocks();
    hostSandbox(true);
    expect(await script("--confine")).toMatchObject({ code: 0, err: "" });
    expect(await headless()).toEqual({ srv: "confined" });
    const both = await script("--confine", "--unconfined");
    expect(both).toMatchObject({ code: 2 });
    expect(both.out).toContain("--confine and --unconfined exclude each other");
  });

  it("keeps stdout one JSON document with --json", async () => {
    hostSandbox(false);
    writePlugin();
    const added = await script("--json");
    expect(added).toMatchObject({ code: 0, err: ADDED });
    expect(JSON.parse(added.out)).toMatchObject({ installed: true, id: "acme.ci" });
    expect(await headless()).toEqual({ srv: "without-limits" });
    const confined = await script("--json", "--confine");
    expect(confined.err).toBe(`omega plugins: ${ALLOW}\n`);
    expect(JSON.parse(confined.out)).toMatchObject({ installed: true });
  });

  it("says in `list` and `inspect` why there are no limits, and `enable --confined` turns them on", async () => {
    hostSandbox(true);
    writePlugin();
    await script("--disabled");
    const note = `acme.ci.srv runs without limits, because a script added the plugin with --yes. To turn the limits on: omega plugins add ${process.platform === "win32" ? `"${dir}"` : dir} --confine`;
    const enabled = await run(["enable", "acme.ci"], { isTty: true });
    expect(enabled.out.replace(/\s+/gu, " ")).toContain(note);
    const list = JSON.parse((await run(["list", "--json"])).out);
    expect(list.plugins[0].withoutSandbox).toBe(note);
    const inspected = JSON.parse((await run(["inspect", "acme.ci", "--json"])).out);
    expect(inspected.resolvedServers[0].sandbox).toMatchObject({
      runs: "without-limits",
      reason: "script",
    });
    expect((await run(["enable", "acme.ci", "--unconfined"])).out).toContain(
      "This changes nothing for now: a script added it",
    );
    expect(await headless()).toEqual({ srv: "without-limits" });
    expect(await run(["enable", "acme.ci", "--confined"])).toMatchObject({ code: 0 });
    expect(await headless()).toEqual({ srv: "confined" });
    expect(JSON.parse((await run(["list", "--json"])).out).plugins[0].withoutSandbox).toBe(
      undefined,
    );
  });
});

describe("a chat in a script", () => {
  it("names a server that it did not start on stderr, and with --json in the startup notes too", async () => {
    hostSandbox(false);
    writePlugin();
    await script("--confine");
    const start = async (chat: { json: boolean; isTty: boolean }) => {
      const said: string[] = [];
      const none = { write: () => true };
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {},
        workspaceRoot: box,
        io: { env, stdout: none, stderr: { write: (text: string) => said.push(text) > 0 } },
        ...chat,
        buildBaseTools: () => [],
        discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      });
      await runtime.dispose();
      return { stderr: said.join(""), notes: runtime.mcpNotes.join("\n") };
    };
    const line = "Plugin acme.ci: MCP server 'acme.ci.srv' was not started, because";
    const plain = await start({ json: false, isTty: false });
    expect(plain.stderr).toMatch(new RegExp(`^${line}.*--unconfined\n$`, "u"));
    expect(plain.notes).toBe("");
    const json = await start({ json: true, isTty: false });
    expect(json.stderr).toBe(plain.stderr);
    expect(json.notes).toContain(line);
    const terminalChat = await start({ json: false, isTty: true });
    expect(terminalChat.stderr).toBe("");
    expect(terminalChat.notes).toContain(line);
  });
});

describe("omega plugins add --yes in a build job that has a terminal", () => {
  it.each([true, false])(
    "is a script when CI is set (this computer has a sandbox: %s)",
    async (works) => {
      hostSandbox(works);
      writePlugin({ srv: {}, net: { network: ["example.com"] }, on: { confine: true } });
      env.CI = "true";
      const added = await terminal();
      expect(added.code).toBe(0);
      expect(added.err).toContain(
        "acme.ci.srv runs without limits, with your full access, as in Omega 1.9.0",
      );
      expect(added.out).not.toContain("does not start here");
      const limited = works ? "confined" : "not-started";
      expect(await headless()).toEqual({ srv: "without-limits", net: limited, on: limited });
      expect((await terminal("--confine")).err).not.toContain("runs without limits");
      expect((await headless()).srv).toBe(limited);
    },
  );

  it.each([undefined, "", "0", "false"])(
    "is a person when CI is %j, also when a project file sets it",
    async (CI) => {
      hostSandbox(false);
      writePlugin();
      if (CI !== undefined) env.CI = CI;
      const project = path.join(box, "project");
      mkdirSync(path.join(project, ".omega"), { recursive: true });
      writeFileSync(path.join(project, ".env"), "CI=true\n");
      writeFileSync(
        path.join(project, ".omega", "chat.json"),
        JSON.stringify({ env: { CI: "true" } }),
      );
      const added = await run(["add", dir, "--yes"], { isTty: true, cwd: project });
      expect(added).toMatchObject({ code: 0, err: "" });
      expect(added.out).toContain(
        "To allow it, with your full access:\n  omega plugins enable acme.ci --unconfined\n",
      );
      expect(await headless()).toEqual({ srv: "not-started" });
    },
  );

  it("still asks without --yes, and a model's tool call keeps the limits", async () => {
    hostSandbox(true);
    writePlugin();
    env.CI = "true";
    const asked = await run(["add", dir], { isTty: true, confirm: async () => true });
    expect(asked).toMatchObject({ code: 0, err: "" });
    expect(await headless()).toEqual({ srv: "confined" });
    env.OMEGA_TOOL_CALL = "omega chat";
    await terminal();
    expect(await headless()).toEqual({ srv: "confined" });
  });
});

describe("omega plugins add at a terminal", () => {
  it.each([[["--yes"]], [["--yes", "--confine"]]])(
    "keeps the limits with %j, also over an earlier script",
    async (flags) => {
      hostSandbox(true);
      writePlugin();
      await script();
      const added = await run(["add", dir, ...flags], { isTty: true });
      expect(added).toMatchObject({ code: 0, err: "" });
      expect(added.out).toContain("sandbox: confined · no network");
      expect(await headless()).toEqual({ srv: "confined" });
    },
  );

  it("says at once that the server will not start on a computer without a sandbox, with the command that allows it", async () => {
    hostSandbox(false);
    writePlugin();
    const added = await terminal();
    expect(added).toMatchObject({ code: 0, err: "" });
    expect(added.out.replace(/\s+/gu, " ")).toContain(ALLOW);
    expect(await headless()).toEqual({ srv: "not-started" });
    const json = await terminal("--json");
    expect(json.err).toBe(`omega plugins: ${ALLOW}\n`);
    expect(JSON.parse(json.out)).toMatchObject({ installed: true });
    // The command it names does allow it, for exactly these files.
    await run(["enable", "acme.ci", "--unconfined"], { isTty: true });
    expect(await headless()).toEqual({ srv: "without-limits" });
    expect((await terminal()).out).not.toContain("does not start here");
    writeFileSync(path.join(dir, "server.mjs"), `${SERVER}// changed\n`);
    expect((await terminal()).out.replace(/\s+/gu, " ")).toContain(ALLOW);
  });

  it("allows it in one step with --unconfined, where this computer cannot limit it", async () => {
    hostSandbox(false);
    writePlugin();
    expect((await terminal("--unconfined")).out).not.toContain("does not start here");
    expect(await headless()).toEqual({ srv: "without-limits" });
    vi.restoreAllMocks();
    hostSandbox(true);
    expect(await headless()).toEqual({ srv: "confined" });
  });
});

describe("what a script's --yes does not loosen", () => {
  it("managed policy keeps every server confined, also for a plugin that was added before it", async () => {
    hostSandbox(true);
    writePlugin();
    await script();
    const managed = path.join(box, "managed.json");
    writeFileSync(managed, JSON.stringify({ sandbox: { confineMcp: true } }));
    setManagedSettingsSystemPathForTests(managed);
    expect(await headless()).toEqual({ srv: "confined" });
    expect((await run(["list"])).out).not.toContain("without limits");
    expect(await script()).toMatchObject({
      code: 0,
      err: "omega plugins: acme.ci keeps its limits, because managed policy keeps plugin servers confined.\n",
    });
    expect(readPluginRegistry(env).plugins[0]!.addedByScript).toBeUndefined();
  });

  it.each([
    ["the marker of a tool call", { env: { OMEGA_TOOL_CALL: "omega chat" } }],
    ["an Omega above it", { ancestry: [{ pid: 9, ppid: 1, command: "omega chat" }] }],
  ])("a command that a model's tool runs keeps the limits: %s", async (_what, io) => {
    hostSandbox(true);
    writePlugin();
    const added = await run(["add", dir, "--yes"], {
      ...io,
      ...("env" in io ? { env: { ...env, ...io.env } } : {}),
    } as Parameters<typeof run>[1]);
    expect(added.code).toBe(0);
    expect(added.err).toMatch(/^omega plugins: acme\.ci keeps its limits, because /u);
    expect(await headless()).toEqual({ srv: "confined" });
  });

  it("a No that somebody gave for these files stands, and other files ask again", async () => {
    hostSandbox(false);
    writePlugin();
    await terminal();
    const refused = vi.fn(async () => false);
    await settlePluginConfinement(pluginMcpServers({ env }).servers, env, refused);
    expect(refused).toHaveBeenCalledTimes(1);
    expect((await script()).err).toBe(`omega plugins: ${ALLOW}\n`);
    expect(await headless()).toEqual({ srv: "not-started" });
    await script("--unconfined");
    expect(await headless()).toEqual({ srv: "without-limits" });
  });

  it("changed files, another folder and --plugin-dir have no part in it", async () => {
    hostSandbox(true);
    writePlugin();
    await script();
    const [session] = pluginMcpServers({ env, pluginDirectories: [dir] }).servers;
    expect(session!.pluginSandbox!.addedByScript).toBeUndefined();
    const file = path.join(env.OMEGA_HOME!, "plugins.json");
    const registry = JSON.parse(readFileSync(file, "utf8"));
    const recorded = registry.plugins[0].addedByScript;
    for (const wrong of [{ folder: box }, { fingerprint: "0" }, { manifestSha256: "0" }]) {
      registry.plugins[0].addedByScript = { ...recorded, ...wrong };
      writeFileSync(file, JSON.stringify(registry));
      expect(await headless()).toEqual({ srv: "confined" });
    }
    registry.plugins[0].addedByScript = true;
    writeFileSync(file, JSON.stringify(registry));
    expect(await headless()).toEqual({ srv: "confined" });
    await script();
    writeFileSync(path.join(dir, "server.mjs"), `${SERVER}// changed\n`);
    const drifted = pluginMcpServers({ env });
    expect(drifted.servers).toEqual([]);
    expect(drifted.skipped[0]!.note).toContain("drifted");
  });

  it("a folder put in the plugin's place after its files were compared is not started", async () => {
    hostSandbox(true);
    writePlugin();
    await script();
    const [server] = pluginMcpServers({ env }).servers;
    const { pluginFolder } = server!.pluginSandbox!;
    const moved = {
      ...server!,
      pluginSandbox: {
        ...server!.pluginSandbox!,
        pluginFolder: { ...pluginFolder!, identity: "0:0" },
      },
    };
    const { notes, tools } = await loadChatMcpTools([moved], { env });
    expect(tools).toEqual([]);
    expect(notes.join("\n")).toContain("its folder is not the one whose files were compared");
  });
});
