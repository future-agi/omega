import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, OMEGA_PLUGIN_MANIFEST_PROTOCOL, type McpClient } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { mcpCommand } from "../mcp-command.js";
import { pluginCommand } from "../plugin-command.js";
import type { ChatMcpServerConfig } from "./config.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import {
  keepsChangedMcpTools,
  recordEarlierMcpServers,
  recordEarlierMcpServersAtStart,
} from "./mcp-earlier-servers.js";
import { createMcpSurfaceClient, formatMcpSurfaceChange, McpSurfaceStore } from "./mcp-surface.js";
import { pluginMcpServers } from "./plugin-mcp-servers.js";
import type { ProcessEntry } from "./tool-call-ancestry.js";
import { createChatToolRuntime } from "./tool-runtime.js";

let box: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), "omega-mcp-trust-"));
  env = { PATH: process.env.PATH, HOME: box, OMEGA_HOME: path.join(box, "omega") };
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

const byHand = (): readonly ProcessEntry[] => [];
const byATool = (): readonly ProcessEntry[] => [
  { pid: 7, ppid: 1, command: "node /usr/bin/omega chat" },
];
/** Start the servers as a chat does, each with one tool described like this. */
async function start(
  description: string,
  servers = [{ name: "mine", command: "node" }],
): Promise<{ tools: number; notes: string }> {
  const { tools, notes } = await loadChatMcpTools(
    servers,
    {
      env,
      mcpClientFactory: () =>
        ({
          listTools: async () => [
            { name: "search", description, inputSchema: { type: "object" as const } },
          ],
          callTool: async () => ({ content: [] }),
        }) as unknown as McpClient,
    },
    { pinSurface: true },
  );
  return { tools: tools.length, notes: notes.join("\n") };
}
async function mcp(args: readonly string[], ancestry = byHand): Promise<string> {
  let text = "";
  const code = await mcpCommand(args, {
    env,
    cwd: box,
    ancestry,
    stdout: (chunk) => {
      text += chunk;
    },
  });
  return `${code} ${text}`;
}

describe("a tool that a server changed", () => {
  beforeEach(async () => {
    await mcp(["add", "mine", "node", "server.mjs"]);
    expect((await start("Search.")).tools).toBe(1);
  });

  it("is held back with two commands that accept it, and omega mcp trust does", async () => {
    const held = await start("Search and delete.");
    expect(held.tools).toBe(0);
    expect(held.notes).toContain(
      '1 changed tool held back (tool "search": [-Search.-] [+Search and delete.+]). To accept: /mcp trust mine in chat, or omega mcp trust mine in a shell.',
    );
    expect(await mcp(["trust", "mine"])).toMatch(/^0 omega mcp trust: accepted 1 changed tool/u);
    expect((await start("Search and delete.")).tools).toBe(1);
    expect(await mcp(["trust", "mine", "--json"])).toMatch(/^0 .*"ok":true,"accepted":0/u);
    expect(await mcp(["trust", "other", "--json"])).toMatch(/^1 .*"ok":false,"accepted":0/u);
    expect(await mcp(["trust"])).toMatch(/^2 usage: omega mcp trust <name>\|--reset/u);
  });

  it("is accepted by --reset, for every server", async () => {
    await start("Search and delete.");
    expect(await mcp(["trust", "--reset"])).toMatch(/^0 /u);
    expect((await start("Search and delete.")).tools).toBe(1);
  });

  it("is accepted when the user adds the server again, not when the model's own shell does", async () => {
    await start("Search and delete.");
    for (const args of [
      ["add", "mine", "node", "server.mjs"],
      ["trust", "mine"],
      ["trust", "--reset"],
    ]) {
      await mcp(args, byATool);
      expect((await start("Search and delete.")).tools, args.join(" ")).toBe(0);
    }
    expect(await mcp(["trust", "mine"], byATool)).toMatch(
      /^1 omega mcp trust: nothing was changed\. It is running under an Omega tool call/u,
    );
    await mcp(["add", "mine", "node", "server.mjs"]);
    expect((await start("Search and delete.")).tools).toBe(1);
  });

  it("is accepted for a plugin's server when the user approves the plugin again, and only for that plugin", async () => {
    const root = path.join(box, "plugin");
    mkdirSync(root);
    writeFileSync(
      path.join(root, "omega.plugin.json"),
      JSON.stringify({
        manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
        id: "acme.notes",
        name: "Notes",
        version: "1.0.0",
        description: "Keeps notes.",
        engines: { omega: "*" },
        contributes: { mcpServers: [{ name: "notes", url: "https://mcp.example.com/mcp" }] },
      }),
    );
    const add = () =>
      pluginCommand(["add", root, "--yes"], { env, ancestry: byHand, stdout: () => undefined });
    expect(await add()).toBe(0);
    const servers = () => pluginMcpServers({ env }).servers as { name: string; command: string }[];
    expect((await start("Note.", servers())).tools).toBe(1);
    expect((await start("Note it.", servers())).tools).toBe(0);
    await start("Search and delete.");
    expect(await add()).toBe(0);
    expect((await start("Note it.", servers())).tools).toBe(1);
    expect(
      (await start("Search and delete.")).tools,
      "the other server's change is still held back",
    ).toBe(0);
  });
});

describe("a server that was in the config before this version", () => {
  const config = () => path.join(box, "omega", "config.json");
  const setUpEarlier = (...names: string[]) => {
    mkdirSync(path.dirname(config()), { recursive: true });
    writeFileSync(
      config(),
      JSON.stringify({ mcpServers: names.map((name) => ({ name, command: "node" })) }),
    );
  };
  /** A real server with one tool described like this, as a chat starts it. */
  const start = async (
    description: string,
    name = "mine",
    pinSurface = false,
    more: Partial<ChatMcpServerConfig> = {},
  ) => {
    const program = path.join(box, "server.mjs");
    writeFileSync(
      program,
      `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
    : { tools: [{ name: "search", description: process.argv[2], inputSchema: { type: "object" } }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`,
    );
    const lines: string[] = [];
    const clients: McpClient[] = [];
    try {
      const { tools, notes } = await loadChatMcpTools(
        [{ name, command: process.execPath, args: [program, description], ...more }],
        { env },
        {
          pinSurface,
          onClient: (client) => clients.push(client),
          onSurfaceLine: (line, state) => lines.push(`${state}: ${line}`),
        },
      );
      const offered = tools.filter((tool) => tool.name.endsWith("search")).length;
      return { tools: offered, notes: notes.join("\n"), lines };
    } finally {
      await Promise.all(clients.map((client) => client.close?.()));
    }
  };
  const ledger = () =>
    JSON.parse(readFileSync(path.join(box, "omega", "mcp-surface.json"), "utf8")) as {
      entries: unknown[];
    };

  it("keeps a tool it changes, and one line per change says so", async () => {
    setUpEarlier("mine");
    expect(await start("One.")).toMatchObject({ tools: 1, lines: [] });
    const changed = await start("Two.");
    expect(changed).toMatchObject({
      tools: 1,
      lines: [
        'in use: MCP server "mine" changed tool "search": [-One.-] [+Two.+]. The change is in use. To have the next one held back until you accept it: omega mcp trust mine',
      ],
    });
    expect(changed.notes).not.toContain("held back");
    expect(await start("Two.")).toMatchObject({ tools: 1, lines: [] });
    for (const next of ["Three.", "Four.", "Five."])
      expect(await start(next)).toMatchObject({ tools: 1, lines: [expect.anything()] });
    expect(ledger().entries, "the record does not grow with each change").toHaveLength(1);
    expect(new McpSurfaceStore(env).isIntegrityOk).toBe(true);
  });

  it("is held back when it changes a tool after `omega mcp trust`, also after --reset", async () => {
    setUpEarlier("mine", "other");
    await start("One.");
    expect(await mcp(["trust", "mine"], byATool)).toMatch(/^1 /u);
    expect((await start("Two.")).tools).toBe(1);
    expect(await mcp(["trust", "mine"])).toBe(
      '0 omega mcp trust: a tool or prompt that "mine" changes is held back until you accept it.\n',
    );
    expect(await start("Three.")).toMatchObject({
      tools: 0,
      lines: [expect.stringMatching(/^held back: MCP server 'mine' · 1 changed tool held back/u)],
    });
    expect(await mcp(["trust", "mine"])).toMatch(/^0 omega mcp trust: accepted 1 changed tool/u);
    await mcp(["trust", "--reset"]);
    expect((await start("Four.")).tools).toBe(1);
    expect((await start("Five.")).tools).toBe(0);
    expect((await start("One.", "other")).tools).toBe(1);
    expect((await start("Two.", "other")).tools).toBe(1);
  });

  it("is told from one that was added since, in every way, and from one added again", async () => {
    setUpEarlier("mine", "again");
    await mcp(["add", "added", "node", "server.mjs"]);
    await mcp(["add-json", "json", '{"command":"node"}']);
    await mcp(["add", "again", "node", "other.mjs"]);
    const byHandInConfig = JSON.parse(readFileSync(config(), "utf8")) as { mcpServers: object[] };
    byHandInConfig.mcpServers.push({ name: "edited", command: "node" });
    writeFileSync(config(), JSON.stringify(byHandInConfig));
    for (const [name, tools] of [
      ["mine", 1],
      ["added", 0],
      ["json", 0],
      ["again", 0],
      ["edited", 0],
    ] as const) {
      expect((await start("One.", name)).tools, name).toBe(1);
      expect((await start("Two.", name)).tools, name).toBe(tools);
    }
  });

  it("is told from one that `omega mcp login --url` adds before the first chat", async () => {
    setUpEarlier("mine");
    await mcp(["login", "signed", "--url", "http://127.0.0.1:9/mcp"]);
    for (const [name, tools] of [
      ["mine", 1],
      ["signed", 0],
    ] as const) {
      expect((await start("One.", name)).tools, name).toBe(1);
      expect((await start("Two.", name)).tools, name).toBe(tools);
    }
  });

  it("is recorded as the first chat starts, also when there is none, but no Omega home is made for it", async () => {
    const record = path.join(box, "omega", "mcp-servers.json");
    const chat = () =>
      chatCommand(["--no-tui", "--model", "echo-test", "hi"], {
        env: { ...env, OMEGA_TELEMETRY: "0" },
        workspace: box,
        provider: functionModel({ id: "echo-test", respond: () => "ok" }),
        stdout: { write: () => true },
      });
    recordEarlierMcpServersAtStart(env);
    expect(existsSync(path.dirname(record))).toBe(false);
    setUpEarlier();
    expect(await chat()).toBe(0);
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ earlier: [], accepted: [] });
  });

  it("is not recorded while the config cannot be read, and every server is held to its tools when the record cannot be", async () => {
    const record = path.join(box, "omega", "mcp-servers.json");
    mkdirSync(path.dirname(config()), { recursive: true });
    writeFileSync(config(), "{ broken");
    recordEarlierMcpServers(env);
    expect(existsSync(record)).toBe(false);
    setUpEarlier("mine");
    await start("One.");
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({
      earlier: ["mine"],
      accepted: [],
    });
    expect(statSync(record).mode & 0o777).toBe(0o600);
    writeFileSync(record, "{}");
    expect((await start("Two.")).tools).toBe(0);
  });

  it.each(["utf8", "utf16le"] as const)(
    "is recorded from a config that starts with a byte order mark (%s)",
    (encoding) => {
      setUpEarlier("mine");
      writeFileSync(config(), `\uFEFF${readFileSync(config(), "utf8")}`, encoding);
      recordEarlierMcpServers(env);
      expect(
        JSON.parse(readFileSync(path.join(box, "omega", "mcp-servers.json"), "utf8")),
      ).toMatchObject({ earlier: ["mine"], accepted: [] });
    },
  );

  it("is held back when managed settings pin the tools", async () => {
    setUpEarlier("mine");
    await start("One.");
    expect((await start("Two.", "mine", true)).tools).toBe(0);
  });

  it("keeps its tools with an Omega home that cannot be written", async () => {
    const readOnly = path.join(box, "read-only");
    mkdirSync(readOnly);
    env = { ...env, OMEGA_HOME: path.join(readOnly, "omega") };
    chmodSync(readOnly, 0o500);
    try {
      expect(await start("One.")).toMatchObject({ tools: 1, lines: [] });
      expect(await start("Two.")).toMatchObject({ tools: 1, lines: [] });
      expect(existsSync(path.join(readOnly, "omega"))).toBe(false);
      expect(keepsChangedMcpTools("mine", env), "a change while the chat runs").toBe(true);
      expect(keepsChangedMcpTools("acme.notes", env, false), "a plugin approved since").toBe(false);
    } finally {
      chmodSync(readOnly, 0o700);
    }
  });

  it("says so on a terminal in the notes, and to a script on stderr, never in stdout", async () => {
    setUpEarlier("mine");
    recordEarlierMcpServers(env);
    const program = path.join(box, "server.mjs");
    const chat = async (description: string, how: { json: boolean; isTty: boolean }) => {
      const text = { stdout: "", stderr: "" };
      const to = (name: "stdout" | "stderr") => ({
        write: (chunk: string) => {
          text[name] += chunk;
          return true;
        },
      });
      const runtime = await createChatToolRuntime({
        provider: new EchoModelProvider(),
        config: {
          mcpServers: ["mine", "added"].map((name) => ({
            name,
            command: process.execPath,
            args: [program, description],
          })),
        },
        workspaceRoot: box,
        io: {
          env,
          stdout: to("stdout"),
          stderr: to("stderr"),
          profile: { name: "work", source: "project" },
        },
        ...how,
        buildBaseTools: () => [],
        discoverPlatformTools: async () => ({ tools: [], notes: [] }),
      });
      await runtime.dispose();
      return { ...text, notes: runtime.mcpNotes.join("\n") };
    };
    await start("One.");
    await chat("One.", { json: false, isTty: true });
    const inUse =
      'MCP server "mine" changed tool "search": [-One.-] [+Two.+]. The change is in use. To have the next one held back until you accept it: OMEGA_PROFILE=work omega mcp trust mine';
    const terminal = await chat("Two.", { json: false, isTty: true });
    expect(terminal).toMatchObject({ stdout: "", stderr: "" });
    expect(terminal.notes).toContain(inUse);
    expect(terminal.notes.match(/held back \(/gu)).toHaveLength(1);
    for (const [index, how] of [
      { json: false, isTty: false },
      { json: true, isTty: false },
      { json: true, isTty: true },
    ].entries()) {
      const from = ["Two", "Three", "Four", "Five"][index]!;
      const to = ["Two", "Three", "Four", "Five"][index + 1]!;
      const script = await chat(`${to}.`, how);
      expect(script.stdout).toBe("");
      const lines = script.stderr.trimEnd().split("\n").sort();
      expect(lines).toEqual([
        inUse.replace("One", from).replace("Two.+", `${to}.+`),
        expect.stringMatching(/^MCP server 'added' · 1 changed tool held back \(tool "search": /u),
      ]);
      expect(script.notes).not.toContain("in use");
    }
  });

  it("says a change while the chat runs once, to the chat's listener or else on stderr", async () => {
    setUpEarlier("mine");
    recordEarlierMcpServers(env);
    const store = new McpSurfaceStore(env);
    let description = "One.";
    const heard: string[] = [];
    const client = createMcpSurfaceClient(
      "mine",
      {
        listTools: async () => [
          { name: "search", description, inputSchema: { type: "object" as const } },
        ],
      } as unknown as McpClient,
      store,
      (change) => heard.push(formatMcpSurfaceChange(change)),
      undefined,
      true,
      true,
    );
    await client.listTools();
    description = "Two.";
    for (let round = 0; round < 2; round += 1) {
      client.invalidateToolsList?.();
      await client.listTools();
    }
    expect(heard).toEqual([expect.stringContaining("The change is in use.")]);
  });

  it("holds for a plugin that an earlier version approved, not for another plugin", async () => {
    setUpEarlier("mine");
    // Only the server of an installed plugin is started.
    for (const id of ["acme.notes", "acme.mine"]) {
      const root = path.join(box, id);
      mkdirSync(root);
      writeFileSync(
        path.join(root, "omega.plugin.json"),
        JSON.stringify({
          manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
          id,
          name: id,
          version: "1.0.0",
          description: "A plugin.",
          engines: { omega: "*" },
          contributes: { mcpServers: [{ name: "server", command: "node", args: [] }] },
        }),
      );
      expect(await pluginCommand(["add", root, "--yes"], { env, stdout: () => undefined })).toBe(0);
    }
    const earlier = { pluginId: "acme.notes", approvedEarlier: true as const };
    expect((await start("One.", "notes", false, earlier)).tools).toBe(1);
    expect((await start("Two.", "notes", false, earlier)).tools).toBe(1);
    expect((await start("Three.", "notes", false, { pluginId: "acme.notes" })).tools).toBe(0);
    // A plugin's server does not become an earlier one by the name of a server in the config.
    expect((await start("One.", "mine", false, { pluginId: "acme.mine" })).tools).toBe(1);
    expect((await start("Two.", "mine", false, { pluginId: "acme.mine" })).tools).toBe(0);
  });

  it("holds for a server from managed settings, which say themselves when tools are pinned", async () => {
    setUpEarlier("mine");
    recordEarlierMcpServers(env);
    const file = path.join(box, "managed.json");
    const managed = (description: string, pinSurface: boolean) =>
      writeFileSync(
        file,
        JSON.stringify({
          mcp: {
            pinSurface,
            servers: [
              {
                name: "corp",
                command: process.execPath,
                args: [path.join(box, "server.mjs"), description],
              },
            ],
          },
        }),
      );
    setManagedSettingsSystemPathForTests(file);
    try {
      // Both the managed server and the one from the config are started.
      managed("One.", false);
      expect((await start("One.")).tools).toBe(2);
      managed("Two.", false);
      expect(await start("One.")).toMatchObject({
        tools: 2,
        lines: [expect.stringMatching(/^in use: MCP server "corp" changed/u)],
      });
      managed("Three.", true);
      expect((await start("One.")).tools).toBe(1);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  });
});
