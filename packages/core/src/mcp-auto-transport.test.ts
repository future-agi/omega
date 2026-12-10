import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connectOmegaMcpServers, loadOmegaMcpServers } from "./mcp-config.js";
import { createMcpRemoteClient, McpAutoClient, McpHttpClient, McpSseClient, type McpRemoteTransport } from "./mcp.js";

const cleanups: (() => Promise<void>)[] = [];

function closeAfterTest<T extends { close(): Promise<void> }>(resource: T): T {
  cleanups.push(() => resource.close());
  return resource;
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "MCP test cleanup failed");
});

interface ServerBehavior {
  initializeStatus?: number;
  listStatus?: number;
  streamStatus?: number;
}

const echoTool = {
  name: "echo",
  description: "Echoes text.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
};

interface RpcMessage {
  method: string;
  id?: number;
  params?: { name?: string; arguments?: { text?: string } };
}

function rpcReply(message: RpcMessage, protocolVersion: string) {
  const { id, method, params } = message;
  const envelope = { jsonrpc: "2.0", id };
  if (method === "initialize") {
    return { ...envelope, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } };
  }
  if (method === "tools/list") return { ...envelope, result: { tools: [echoTool] } };
  if (method === "tools/call" && params?.name === "echo") {
    return { ...envelope, result: { content: [{ type: "text", text: `echo: ${params.arguments?.text}` }] } };
  }
  return { ...envelope, error: { code: -32601, message: "Unknown method" } };
}

/** Both transports use /mcp; only the legacy stream uses the separate /messages endpoint. */
async function startServer(behavior: ServerBehavior = {}) {
  const requests: string[] = [];
  const streams = new Map<string, ServerResponse>();
  let nextSession = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const { pathname } = url;
    if (req.method === "GET" && pathname === "/mcp") {
      requests.push("GET /mcp");
      if (behavior.streamStatus !== undefined) {
        res.writeHead(behavior.streamStatus).end();
        return;
      }
      const session = String(++nextSession);
      streams.set(session, res);
      res.once("close", () => streams.delete(session));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: endpoint\ndata: /messages?sessionId=${session}\n\n`);
      return;
    }
    if (req.method !== "POST" || (pathname !== "/mcp" && pathname !== "/messages")) {
      requests.push(`${req.method} ${pathname}`);
      res.writeHead(404).end();
      return;
    }

    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const message = JSON.parse(body) as RpcMessage;
      requests.push(`POST ${pathname} ${message.method}`);
      if (pathname === "/mcp") {
        const refusal = message.method === "initialize" ? behavior.initializeStatus
          : message.method === "tools/list" ? behavior.listStatus : undefined;
        if (refusal !== undefined) {
          res.writeHead(refusal).end();
        } else if (message.id === undefined) {
          res.writeHead(202).end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(rpcReply(message, "2025-06-18")));
        }
        return;
      }

      const stream = streams.get(url.searchParams.get("sessionId") ?? "");
      if (stream === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(202).end();
      if (message.id !== undefined) {
        stream.write(`event: message\ndata: ${JSON.stringify(rpcReply(message, "2024-11-05"))}\n\n`);
      }
    });
  });

  await once(server.listen(0, "127.0.0.1"), "listening");
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
  return { url: `http://127.0.0.1:${address.port}/mcp`, requests };
}

const httpInitialize = "POST /mcp initialize";
const httpHandshake = [httpInitialize, "POST /mcp notifications/initialized"];
const sseHandshake = ["GET /mcp", "POST /messages initialize", "POST /messages notifications/initialized"];
const echoResult = { content: [{ type: "text", text: "echo: hello" }] };

async function loadTestConfig(mcpServers: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), "omega-mcp-auto-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify({ mcpServers }), "utf8");
  return await loadOmegaMcpServers({ configPath });
}

describe("McpAutoClient", () => {
  it("selects Streamable HTTP without opening an event stream", async () => {
    const { url, requests } = await startServer();
    const client = closeAfterTest(new McpAutoClient({ url }));
    expect(client.transport).toBeUndefined();
    expect(requests).toEqual([]);

    await expect(client.listTools()).resolves.toEqual([echoTool]);
    expect(client.transport).toBe("http");
    expect(requests).toEqual([...httpHandshake, "POST /mcp tools/list"]);
  });

  it("rejects an aborted ping without contacting the server", async () => {
    const { url, requests } = await startServer();
    const client = closeAfterTest(new McpAutoClient({ url }));

    await expect(client.ping({ signal: AbortSignal.abort() })).rejects.toHaveProperty("message", "MCP request was cancelled: ping");
    expect(requests).toEqual([]);
  });

  it("omits the bearer token from JSON serialization", () => {
    const client = closeAfterTest(new McpAutoClient({ url: "http://127.0.0.1/mcp", authToken: "tok-secret" }));

    expect(JSON.stringify(client)).not.toContain("tok-secret");
  });

  it.each([405, 404, 400])("falls back to SSE when initialize returns %i", async (initializeStatus) => {
    const { url, requests } = await startServer({ initializeStatus });
    const client = closeAfterTest(new McpAutoClient({ url }));

    await expect(client.listTools()).resolves.toEqual([echoTool]);
    expect(client.transport).toBe("sse");
    await expect(client.callTool("echo", { text: "hello" })).resolves.toEqual(echoResult);
    expect(requests).toEqual([
      httpInitialize, ...sseHandshake, "POST /messages tools/list", "POST /messages tools/call"
    ]);
  });

  it.each([401, 403, 500])("reports initialize status %i without opening an event stream", async (initializeStatus) => {
    const { url, requests } = await startServer({ initializeStatus });
    const client = closeAfterTest(new McpAutoClient({ url }));

    await expect(client.listTools()).rejects.toHaveProperty("message", `MCP HTTP request failed with status ${initializeStatus}.`);
    expect(client.transport).toBeUndefined();
    expect(requests).toEqual([httpInitialize]);
  });

  it("keeps the HTTP choice when tools/list returns 400", async () => {
    const { url, requests } = await startServer({ listStatus: 400 });
    const client = closeAfterTest(new McpAutoClient({ url }));

    await expect(client.listTools()).rejects.toHaveProperty("message", "MCP HTTP request failed with status 400.");
    expect(client.transport).toBe("http");
    await expect(client.callTool("echo", { text: "hello" })).resolves.toEqual(echoResult);
    expect(requests).toEqual([...httpHandshake, "POST /mcp tools/list", "POST /mcp tools/call"]);
  });

  it("reports both the initialize refusal and the SSE failure", async () => {
    const { url, requests } = await startServer({ initializeStatus: 405, streamStatus: 503 });
    const client = closeAfterTest(new McpAutoClient({ url }));

    await expect(client.listTools()).rejects.toHaveProperty(
      "message", "MCP server refused Streamable HTTP (status 405) and the SSE fallback failed: MCP HTTP request failed with status 503."
    );
    expect(client.transport).toBeUndefined();
    expect(requests).toEqual([httpInitialize, "GET /mcp"]);
  });

  it("selects the transport again after close", async () => {
    const behavior: ServerBehavior = { initializeStatus: 405 };
    const { url, requests } = await startServer(behavior);
    const client = closeAfterTest(new McpAutoClient({ url }));

    await expect(client.listTools()).resolves.toEqual([echoTool]);
    expect(client.transport).toBe("sse");
    await client.close();
    expect(client.transport).toBeUndefined();

    delete behavior.initializeStatus;
    await expect(client.listTools()).resolves.toEqual([echoTool]);
    expect(client.transport).toBe("http");
    expect(requests).toEqual([
      httpInitialize, ...sseHandshake, "POST /messages tools/list",
      ...httpHandshake, "POST /mcp tools/list"
    ]);
  });

  it("shares one initialize POST across concurrent first calls", async () => {
    const { url, requests } = await startServer();
    const client = closeAfterTest(new McpAutoClient({ url }));

    await expect(Promise.all([
      client.listTools(),
      client.callTool("echo", { text: "hello" })
    ])).resolves.toEqual([[echoTool], echoResult]);
    expect(client.transport).toBe("http");
    expect(requests.slice(0, 2)).toEqual(httpHandshake);
    expect(requests.slice(2).sort()).toEqual(["POST /mcp tools/call", "POST /mcp tools/list"]);
  });
});

describe("createMcpRemoteClient", () => {
  const url = "http://127.0.0.1/mcp";

  it("defaults to McpHttpClient when transport is omitted", () => {
    expect(closeAfterTest(createMcpRemoteClient({ url }))).toBeInstanceOf(McpHttpClient);
  });

  it.each([
    ["http", McpHttpClient], ["sse", McpSseClient], ["auto", McpAutoClient]
  ] as const)("constructs the client for transport %s", (transport, Client) => {
    expect(closeAfterTest(createMcpRemoteClient({ url, transport }))).toBeInstanceOf(Client);
  });

  it("rejects an unknown transport with TypeError", () => {
    expect(() => createMcpRemoteClient({ url, transport: "bogus" as McpRemoteTransport })).toThrow(TypeError);
  });

  it.each(["sse", "auto"] as const)("rejects authQueryParam with transport %s", (transport) => {
    const create = () => createMcpRemoteClient({ url, transport, authQueryParam: "token" });
    expect(create).toThrow(TypeError);
    expect(create).toThrow("MCP SSE transport does not support authQueryParam.");
  });
});

describe("Omega MCP remote transport config", () => {
  it("loads transport values from config.json", async () => {
    const mcpServers = ["http", "sse", "auto"].map((transport) => ({
      name: transport, url: "http://127.0.0.1/mcp", transport
    }));
    await expect(loadTestConfig(mcpServers)).resolves.toEqual(mcpServers);
  });

  it.each(["sse", "auto"] as const)("imports tools from a legacy server with transport %s", async (transport) => {
    const { url, requests } = await startServer({ initializeStatus: 405 });
    const servers = await loadTestConfig([{ name: "legacy", url, transport }]);
    const connection = closeAfterTest(await connectOmegaMcpServers(servers));

    expect(connection.servers).toEqual([{ name: "legacy", status: "connected", toolNames: ["legacy_echo"] }]);
    expect(connection.tools.map((tool) => tool.name)).toEqual(["legacy_echo"]);
    expect(requests).toEqual([
      ...(transport === "auto" ? [httpInitialize] : []), ...sseHandshake, "POST /messages tools/list"
    ]);
  });

  it("uses Streamable HTTP for an unrecognized URL transport value", async () => {
    const { url, requests } = await startServer();
    const servers = await loadTestConfig([{ name: "streamable", url, transport: "streamable-http" }]);
    const connection = closeAfterTest(await connectOmegaMcpServers(servers));

    expect(connection.servers).toEqual([{ name: "streamable", status: "connected", toolNames: ["streamable_echo"] }]);
    expect(connection.tools.map((tool) => tool.name)).toEqual(["streamable_echo"]);
    expect(requests).toEqual([...httpHandshake, "POST /mcp tools/list"]);
  });
});
