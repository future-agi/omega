import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpHttpClient, type McpClient } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isValidMcpRemoteTransport, pickChatConfig } from "./chat/config.js";
import { createChatMcpClient, isMcpTransportError } from "./chat/mcp-bridge.js";
import { mcpCommand } from "./mcp-command.js";

const remoteUrl = "https://h.example/sse";

describe("omega mcp transport options", () => {
  let dir: string;
  const configPath = () => path.join(dir, "omega-home", "config.json");

  async function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    const chunks: string[] = [];
    let warned = "";
    const code = await mcpCommand(args, {
      cwd: dir,
      env: { HOME: path.join(dir, "home"), OMEGA_HOME: path.dirname(configPath()), ...env },
      stdout: (text) => chunks.push(text),
      stderr: (text) => { warned += text; }
    });
    return { code, output: chunks.join(""), warned };
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-transport-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each(["sse", "auto", "http"] as const)("adds a remote server with --transport %s", async (transport) => {
    const { code, output } = await run(["add", "demo", "--url", remoteUrl, "--transport", transport]);
    expect(code).toBe(0);
    expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([
      { name: "demo", url: remoteUrl, ...(transport === "http" ? {} : { transport }) }
    ]);
    expect(output).toContain(`Added remote MCP server 'demo' → ${remoteUrl} (${transport},`);
  });

  it.each([
    { condition: "an unknown transport", flags: ["--url", remoteUrl, "--transport", "bogus"] },
    { condition: "a transport without a URL", flags: ["node", "--transport", "sse"] }
  ])("rejects $condition without writing config", async ({ flags }) => {
    const { code, output } = await run(["add", "demo", ...flags]);
    expect(code).toBe(2);
    expect(output).toContain("Nothing was added: --transport takes http, sse or auto, and needs --url.");
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([
    ["Authorization: Bearer abc=:=", { Authorization: "Bearer abc=:=" }],
    ["X-API-Key:key-1", { "X-API-Key": "key-1" }],
    ["X-API-Key=key:1", { "X-API-Key": "key:1" }],
    ["X-Region=", { "X-Region": "" }]
  ])("reads --header %s", async (header, headers) => {
    for (const verb of [["add", "demo"], ["connect", "--name", "demo"]]) {
      const { code, output } = await run([...verb, "--url", remoteUrl, "--header", header]);
      expect(code).toBe(0);
      expect(output).not.toContain("left out");
      expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers[0].headers).toEqual(headers);
    }
  });

  it.each([
    ["docs", "https://h.example/mcp"],
    ["-t", "http", "docs", "https://h.example/mcp"],
    ["-s", "user", "-t", "http", "docs", "https://h.example/mcp"],
    ["docs", "https://h.example/mcp", "-t", "http"]
  ])("adds an address as a remote server: %s %s %s", async (...args) => {
    const { code, output } = await run(["add", ...args]);
    expect(code).toBe(0);
    expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([{ name: "docs", url: "https://h.example/mcp" }]);
    expect(output).toContain("If the server asks you to sign in: omega mcp login docs\n");
  });

  it("reads -H after the address, and adds no sign-in line to a server with a key", async () => {
    const { output } = await run(["add", "docs", "https://h.example/mcp", "-H", "X-API-Key: key-11111111"]);
    expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([
      { name: "docs", url: "https://h.example/mcp", headers: { "X-API-Key": "key-11111111" } }
    ]);
    expect(output).not.toContain("omega mcp login");
  });

  it("leaves the flags of a local command alone", async () => {
    await run(["add", "a", "npx", "-y", "pkg", "-t", "x", "https://h.example/mcp"]);
    await run(["add", "-e", "K=v", "b", "docker", "run", "-e", "K", "image"]);
    await run(["add", "--transport", "stdio", "c", "--", "npx", "-s", "https://h.example/mcp"]);
    await run(["add", "d", "open", "https://h.example/mcp"]);
    expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([
      { name: "a", command: "npx", args: ["-y", "pkg", "-t", "x", "https://h.example/mcp"] },
      { name: "b", command: "docker", args: ["run", "-e", "K", "image"], env: { K: "v" } },
      { name: "c", command: "npx", args: ["-s", "https://h.example/mcp"] },
      { name: "d", command: "open", args: ["https://h.example/mcp"] }
    ]);
  });

  it("without --transport, an address that ends in /sse also tries the SSE transport", async () => {
    await run(["add", "old", "--url", remoteUrl]);
    await run(["connect", "--name", "old2", "--url", `${remoteUrl}/?team=1`]);
    await run(["add", "new", "--url", "https://h.example/assets"]);
    await run(["add", "asked", "--url", remoteUrl, "--transport", "http"]);
    const saved = JSON.parse(await readFile(configPath(), "utf8")).mcpServers as { name: string; transport?: string }[];
    expect(saved.map(({ name, transport }) => [name, transport])).toEqual([["old", "auto"], ["old2", "auto"], ["new", undefined], ["asked", undefined]]);
  });

  it("refuses an address without https:// and offers the whole one", async () => {
    for (const verb of [["add", "docs"], ["connect", "--name", "docs"]]) {
      const { code, output } = await run([...verb, "--url", "mcp.example.com/mcp"]);
      expect(code).toBe(2);
      expect(output).toContain("Did you mean https://mcp.example.com/mcp ?");
    }
    expect((await run(["add", "docs", "--url", "docs"])).output).not.toContain("Did you mean");
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([
    ["example.com/mcp", "https://example.com/mcp"],
    ["mcp.example.com:8443/", "https://mcp.example.com:8443/"],
    ["localhost:3000/mcp", "http://localhost:3000/mcp"],
    ["127.0.0.1:3000/mcp", "http://127.0.0.1:3000/mcp"]
  ])("saves %s as typed, and says on stderr that it reads like a web address", async (typed, address) => {
    const { code, output, warned } = await run(["add", "js", typed]);
    expect(code).toBe(0);
    expect(output).toBe("Added MCP server 'js' (user scope, gated). Run 'omega chat' to use its tools.\n");
    expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([{ name: "js", command: typed }]);
    expect(warned).toContain(`note: there is no program ${typed}`);
    expect(warned).toContain(`  omega mcp add js ${address}\n`);
  });

  it("the line it offers quotes the name and keeps the scope, and says what a remote server does not take", async () => {
    const { warned } = await run(["add", "my js", "example.com/mcp", "--scope", "project", "--header", "X-Team=blue", "--trusted", "--env", "TEAM=blue", "--", "--verbose"]);
    expect(warned).toContain("  omega mcp add 'my js' https://example.com/mcp --scope project\n");
    expect(warned).toContain("Add your other options again at the end: --header, --trusted\n");
    expect(warned).toContain("The words after the address went to the saved command. A remote server takes none.\n");
    expect(warned).toContain("A remote server takes no --env");
    expect(warned).not.toContain("blue");
    const saved = JSON.parse(await readFile(path.join(dir, ".omega", "chat.config.json"), "utf8")).mcpServers;
    expect(saved).toEqual([{ name: "my js", command: "example.com/mcp", args: ["--verbose"], env: { TEAM: "blue" }, trusted: true }]);
  });

  it("keeps every real command, and one that is asked for as a command", async () => {
    await mkdir(path.join(dir, "my.tools"));
    await writeFile(path.join(dir, "my.tools", "server"), "");
    const commands = ["my.tools/server", "python3.11", "run.sh", "bin.d/server", "./example.com/mcp", "/opt/example.com/mcp", "../example.com/mcp", "node_modules/.bin/server", "@scope/pkg"];
    for (const command of commands) expect(await run(["add", "demo", command]), command).toMatchObject({ code: 0, warned: "" });
    for (const args of [["demo", "--transport", "stdio", "example.com/mcp"], ["demo", "--", "example.com/mcp"], ["--", "demo", "example.com/mcp"]]) {
      expect(await run(["add", ...args]), args.join(" ")).toMatchObject({ code: 0, warned: "" });
      expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([{ name: "demo", command: "example.com/mcp" }]);
    }
  });

  it("looks for the program below --cwd, where the server starts", async () => {
    await mkdir(path.join(dir, "app", "main.dist"), { recursive: true });
    await writeFile(path.join(dir, "app", "main.dist", "run"), "");
    const env = { PATH: "/nowhere" };
    for (const cwd of [path.join(dir, "app"), "app"]) {
      const added = await run(["add", "rel", "main.dist/run", "--cwd", cwd], env);
      expect(added, cwd).toMatchObject({ code: 0, warned: "" });
      expect(added.output).toContain("Added MCP server 'rel'");
      expect(added.output).not.toContain("not found");
      expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([{ name: "rel", command: "main.dist/run", cwd }]);
      expect((await run(["add-json", "rel", JSON.stringify({ command: "main.dist/run", cwd })], env)).output).not.toContain("not found");
      const { warned } = await run(["add", "rel", "example.com/mcp", "--cwd", cwd], env);
      expect(warned).toContain("note: there is no program example.com/mcp below --cwd, and it reads like a web address.");
      expect(warned).toContain("  omega mcp add rel https://example.com/mcp\n");
    }
    expect((await run(["add", "rel", "main.dist/run"], env)).warned).toContain("there is no program main.dist/run, and");
  });

  it.each([" http://127.0.0.1:4401/ok", "http://127.0.0.1:4401/ok ", "http:127.0.0.1:4401/ok", "http:/127.0.0.1:4401/ok", "HTTP://127.0.0.1:4401/ok"])("takes every address the client can call, as typed: '%s'", async (url) => {
    for (const verb of [["add", "docs"], ["connect", "--name", "docs"]]) {
      expect((await run([...verb, "--url", url])).code).toBe(0);
      expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([{ name: "docs", url }]);
    }
  });

  it("add-json takes a remote server as vendors print it", async () => {
    const added = await run(["add-json", "a", '{"type":"http","url":"https://h.example/mcp","headers":{"X-API-Key":"key-11111111","n":1}}']);
    expect(added.code).toBe(0);
    await run(["add-json", "-s", "user", "b", '{"type":"sse","url":"https://h.example/events"}']);
    await run(["add-json", "c", '{"type":"streamable-http","url":"https://h.example/mcp"}']);
    expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers).toEqual([
      { name: "a", url: "https://h.example/mcp", headers: { "X-API-Key": "key-11111111", n: "1" } },
      { name: "b", url: "https://h.example/events", transport: "sse" },
      { name: "c", url: "https://h.example/mcp" }
    ]);
    const refused = await run(["add-json", "d", '{"url":"h.example/mcp"}']);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain('add-json requires a "command" string, or a "url" that starts with https://.');
  });

  it("says that a header it cannot read was left out, and never shows it", async () => {
    const { code, output } = await run(["add", "demo", "--url", remoteUrl, "--header", "key-without-a-name"]);
    expect(code).toBe(0);
    expect(output).toContain('1 --header left out: write it as --header "Name: value"');
    expect(output).not.toContain("key-without-a-name");
  });

  it("an environment value keeps its colon and its first equals sign", async () => {
    await run(["add", "local", "node", "--env", "URL:X=a:b=c"]);
    expect(JSON.parse(await readFile(configPath(), "utf8")).mcpServers[0].env).toEqual({ "URL:X": "a:b=c" });
  });

  it("shows SSE in the text list and reports each transport in the JSON list", async () => {
    for (const transport of ["sse", "auto", "http"]) {
      expect((await run(["add", transport, "--url", remoteUrl, "--transport", transport])).code).toBe(0);
    }
    expect((await run(["add", "stdio", "node", "server.js"])).code).toBe(0);

    const list = await run(["list"]);
    expect(list.code).toBe(0);
    expect(list.output).toContain(`${remoteUrl} (sse)`);

    const json = await run(["list", "--json"]);
    expect(json.code).toBe(0);
    const { servers } = JSON.parse(json.output) as { servers: { name: string; transport: string }[] };
    expect(Object.fromEntries(servers.map(({ name, transport }) => [name, transport]))).toEqual({
      sse: "sse", auto: "auto", http: "http", stdio: "stdio"
    });
  });

  it("lists the remote transport choices in help", async () => {
    const { code, output } = await run(["--help"]);
    expect(code).toBe(0);
    expect(output).toContain("--transport http|sse|auto");
  });
});

describe("chat MCP transport validation", () => {
  it.each(["sse", "auto", "http"] as const)("keeps a URL entry with transport %s", (transport) => {
    const entry = { name: "demo", url: remoteUrl, transport };
    expect(isValidMcpRemoteTransport(entry)).toBe(true);
    expect(pickChatConfig({ mcpServers: [entry] }).mcpServers).toEqual([entry]);
  });

  const queryAuth = { authTokenEnv: "MCP_TOKEN", authQueryParam: "token" };
  it("keeps a Streamable HTTP entry with query authentication", () => {
    const entry = { name: "demo", url: remoteUrl, transport: "http", ...queryAuth };
    expect(isValidMcpRemoteTransport(entry)).toBe(true);
    expect(pickChatConfig({ mcpServers: [entry] }).mcpServers).toEqual([entry]);
  });

  it("keeps a URL entry with an unknown transport as Streamable HTTP", () => {
    const entry = { name: "demo", url: remoteUrl, transport: "bogus" };
    const servers = pickChatConfig({ mcpServers: [entry] }).mcpServers;
    expect(isValidMcpRemoteTransport(entry)).toBe(true);
    expect(servers).toStrictEqual([{ name: "demo", url: remoteUrl }]);
    expect(createChatMcpClient(servers![0]!, {})).toBeInstanceOf(McpHttpClient);
  });

  it.each([
    { condition: "SSE with query authentication", fields: { url: remoteUrl, transport: "sse", ...queryAuth } },
    { condition: "auto with query authentication", fields: { url: remoteUrl, transport: "auto", ...queryAuth } }
  ])("drops $condition", ({ fields }) => {
    const entry = { name: "demo", ...fields };
    const control = { name: "control", command: "node" };
    expect(isValidMcpRemoteTransport(entry)).toBe(false);
    expect(pickChatConfig({ mcpServers: [entry, control] }).mcpServers).toEqual([control]);
  });

  it("keeps a command entry and ignores its transport field", () => {
    for (const transport of ["stdio", "http", "sse"]) {
      const entry = { name: "local", command: "node", transport };
      expect(isValidMcpRemoteTransport(entry)).toBe(true);
      expect(pickChatConfig({ mcpServers: [entry] }).mcpServers).toEqual([{ name: "local", command: "node" }]);
    }
  });
});

describe("chat MCP transport error classification", () => {
  it("counts a closed SSE stream as a transport failure but excludes an intentional HTTP close", () => {
    expect(isMcpTransportError("MCP SSE stream closed.")).toBe(true);
    expect(isMcpTransportError("MCP HTTP connection was closed.")).toBe(false);
  });
});

function legacySseServer() {
  const negotiations: string[] = [];
  let stream: ServerResponse | undefined;
  const server = createServer((req, res) => {
    if (req.url === "/sse") {
      negotiations.push(`${req.method} ${req.url}`);
      if (req.method === "GET") {
        stream = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages?sessionId=demo\n\n");
      } else {
        res.writeHead(405, { allow: "GET" }).end();
      }
      return;
    }
    if (req.method !== "POST" || req.url !== "/messages?sessionId=demo" || !stream) {
      res.writeHead(404).end();
      return;
    }

    const events = stream;
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const { id, method } = JSON.parse(body) as { id?: string | number; method: string };
      res.writeHead(202).end();
      if (id === undefined) return;
      const reply = method === "initialize"
        ? { result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } } }
        : method === "tools/list"
          ? { result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } }
          : { error: { code: -32601, message: "Method not found" } };
      events.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n\n`);
    });
  });
  return { server, negotiations };
}

describe("chat MCP client transport selection", () => {
  let fixture: ReturnType<typeof legacySseServer>;
  let url: string;
  let client: McpClient | undefined;

  beforeEach(async () => {
    fixture = legacySseServer();
    client = undefined;
    await new Promise<void>((resolve, reject) => {
      fixture.server.once("error", reject);
      fixture.server.listen(0, "127.0.0.1", resolve);
    });
    const address = fixture.server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    url = `http://127.0.0.1:${address.port}/sse`;
  });

  afterEach(async () => {
    try {
      await client?.close?.();
    } finally {
      await new Promise<void>((resolve) => {
        fixture.server.close(() => resolve());
        fixture.server.closeAllConnections();
      });
    }
  });

  it("lists tools over SSE using a GET stream", async () => {
    client = createChatMcpClient({ name: "legacy", url, transport: "sse" }, {});
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["echo"]);
    expect(fixture.negotiations).toEqual(["GET /sse"]);
  });

  it("lists tools over SSE after auto receives HTTP 405", async () => {
    client = createChatMcpClient({ name: "legacy", url, transport: "auto" }, {});
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["echo"]);
    expect(fixture.negotiations).toEqual(["POST /sse", "GET /sse"]);
  });
});
