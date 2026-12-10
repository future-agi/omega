import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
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

  async function run(args: string[]) {
    const chunks: string[] = [];
    const code = await mcpCommand(args, {
      cwd: dir,
      env: { HOME: path.join(dir, "home"), OMEGA_HOME: path.dirname(configPath()) },
      stdout: (text) => chunks.push(text)
    });
    return { code, output: chunks.join("") };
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
