import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  McpHttpClient,
  createMcpToolServer,
  defineTool,
  importMcpTools,
  mcpAgentTool,
  runAgent,
  serveMcpHttp,
  serveMcpStdio,
  type JsonObject,
  type JsonValue,
  type McpHttpServer,
  type ToolApprovalRequest
} from "./index.js";

/**
 * Omega tools served as an MCP server, checked with Omega's own MCP clients: the stdio framing over
 * in-process streams, and Streamable HTTP on 127.0.0.1 with `McpHttpClient`. No model, no network.
 */

const add = defineTool({
  name: "add",
  description: "Adds two numbers.",
  inputSchema: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
    additionalProperties: false
  },
  annotations: { readOnly: true, idempotent: true, risk: "low" },
  execute: ({ a, b }) => ({ sum: Number(a) + Number(b) })
});

const greet = defineTool({
  name: "greet",
  description: "Greets someone.",
  inputSchema: { properties: { name: { type: "string" } }, required: ["name"] },
  execute: ({ name }) => `Hello, ${String(name)}!`
});

function deleteFileTool(deleted: string[]) {
  return defineTool({
    name: "delete_file",
    description: "Deletes a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    annotations: { destructive: true },
    execute: ({ path }) => {
      deleted.push(String(path));
      return { deleted: String(path) };
    }
  });
}

const servers: McpHttpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function http(...args: Parameters<typeof serveMcpHttp>): Promise<McpHttpServer> {
  const server = await serveMcpHttp(...args);
  servers.push(server);
  return server;
}

/** A line-oriented MCP client over the two in-process streams `serveMcpStdio` reads and writes. */
function stdioClient(server: ReturnType<typeof createMcpToolServer>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const stdio = serveMcpStdio(server, { input, output });
  const received: JsonObject[] = [];
  let buffer = "";
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      received.push(JSON.parse(buffer.slice(0, newline)) as JsonObject);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  });
  const send = (message: JsonValue | string): void => {
    input.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
  };
  const reply = async (id: JsonValue): Promise<JsonObject> => {
    for (let waited = 0; waited < 2_000; waited += 5) {
      const found = received.find((message) => message.id === id);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`no reply for ${JSON.stringify(id)}`);
  };
  return { stdio, input, received, send, reply };
}

describe("createMcpToolServer", () => {
  it("publishes each tool's input schema and hints, and withholds a tool that needs approval", async () => {
    const server = createMcpToolServer({ tools: [add, greet, deleteFileTool([])], name: "calc", version: "1.2.3" });

    expect(server.tools).toEqual(["add", "greet"]);
    expect(server.withheld).toEqual([
      { name: "delete_file", reason: "Tool is marked destructive and requires approval." }
    ]);

    const init = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }
    });
    expect(init).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "calc", version: "1.2.3" }
      }
    });

    const list = (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as JsonObject;
    expect((list.result as JsonObject).tools).toEqual([
      {
        name: "add",
        description: "Adds two numbers.",
        inputSchema: add.inputSchema,
        annotations: { readOnlyHint: true, idempotentHint: true }
      },
      {
        name: "greet",
        description: "Greets someone.",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] }
      }
    ]);
  });

  it("answers an unknown protocol version with the newest it speaks, and an unknown method with -32601", async () => {
    const server = createMcpToolServer({ tools: [add] });
    const init = (await server.handle({ jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: "1999-01-01" } })) as JsonObject;
    expect((init.result as JsonObject).protocolVersion).toBe("2025-11-25");
    expect(await server.handle({ jsonrpc: "2.0", id: "b", method: "resources/list" })).toEqual({
      jsonrpc: "2.0",
      id: "b",
      error: { code: -32601, message: "Method not found: resources/list" }
    });
    expect(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
    expect(await server.handle({ jsonrpc: "2.0", id: 3, method: "ping" })).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });

  it("asks approveTool for a tool that needs approval, and runs it only when approved", async () => {
    const deleted: string[] = [];
    const asked: ToolApprovalRequest[] = [];
    const server = createMcpToolServer({
      tools: [deleteFileTool(deleted)],
      approveTool: (request) => {
        asked.push(request);
        return request.arguments.path === "tmp/scratch.txt"
          ? { approved: true, reviewerId: "policy" }
          : { approved: false, reason: "Only tmp/ may be deleted." };
      }
    });
    expect(server.tools).toEqual(["delete_file"]);
    expect(server.withheld).toEqual([]);

    const allowed = (await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "delete_file", arguments: { path: "tmp/scratch.txt" } }
    })) as JsonObject;
    expect(allowed.result).toEqual({
      content: [{ type: "text", text: '{"deleted":"tmp/scratch.txt"}' }],
      structuredContent: { deleted: "tmp/scratch.txt" },
      isError: false
    });

    const refused = (await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "delete_file", arguments: { path: "src/index.ts" } }
    })) as JsonObject;
    expect(refused.result).toEqual({
      content: [{ type: "text", text: "Tool approval was refused: Only tmp/ may be deleted." }],
      isError: true
    });
    expect(deleted).toEqual(["tmp/scratch.txt"]);
    expect(asked.map((request) => [request.toolName, request.reason, request.arguments])).toEqual([
      ["delete_file", "Tool is marked destructive and requires approval.", { path: "tmp/scratch.txt" }],
      ["delete_file", "Tool is marked destructive and requires approval.", { path: "src/index.ts" }]
    ]);
  });

  it("checks the schema before approveTool: a call with invalid input never reaches the handler", async () => {
    const deleted: string[] = [];
    const asked: ToolApprovalRequest[] = [];
    const server = createMcpToolServer({
      tools: [deleteFileTool(deleted)],
      approveTool: (request) => {
        asked.push(request);
        return { approved: true, reviewerId: "policy" };
      }
    });
    const invalid = (await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "delete_file", arguments: {} }
    })) as JsonObject;
    expect((invalid.result as JsonObject).isError).toBe(true);
    expect(JSON.stringify((invalid.result as JsonObject).content)).toContain("Invalid input for delete_file:");
    expect(asked).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it("withholds a tool with no annotations when unannotatedTools is \"ask\", as the runtime asks for its approval", async () => {
    const strict = createMcpToolServer({ tools: [add, greet], unannotatedTools: "ask" });
    expect(strict.tools).toEqual(["add"]);
    expect(strict.withheld).toEqual([{ name: "greet", reason: 'Tool has no annotations, and unannotatedTools is "ask".' }]);
    const refused = (await strict.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "greet", arguments: { name: "Ada" } }
    })) as JsonObject;
    expect((refused.result as JsonObject).isError).toBe(true);

    const asked: string[] = [];
    const approved = createMcpToolServer({
      tools: [greet],
      unannotatedTools: "ask",
      approveTool: (request) => {
        asked.push(request.reason);
        return { approved: true, reviewerId: "policy" };
      }
    });
    const greeted = (await approved.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "greet", arguments: { name: "Ada" } }
    })) as JsonObject;
    expect(greeted.result).toEqual({ content: [{ type: "text", text: "Hello, Ada!" }], isError: false });
    expect(asked).toEqual(['Tool has no annotations, and unannotatedTools is "ask".']);
    expect(createMcpToolServer({ tools: [greet] }).tools).toEqual(["greet"]);
  });

  it("withholds a tool that is risky at the server's approvalRiskThreshold", () => {
    const server = createMcpToolServer({ tools: [add], approvalRiskThreshold: "low" });
    expect(server.tools).toEqual([]);
    expect(server.withheld).toEqual([{ name: "add", reason: "Tool risk is low; approval threshold is low." }]);
  });

  it("aborts a call's signal at toolTimeoutMs: a tool still running fails, one that settles on the abort answers itself", async () => {
    const slow = (name: string, onAbort?: "resolve" | "reject") => defineTool({
      name,
      description: `Takes 400 ms; ${onAbort ?? "ignores"} on abort.`,
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, risk: "low" },
      // A plain function returning a promise, so settling in the abort listener settles the call.
      execute: (_input, context) => new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => resolve("done"), 400);
        if (onAbort === undefined) return;
        context.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          if (onAbort === "resolve") resolve("stopped early");
          else reject(new Error("the tool saw the abort"));
        });
      })
    });
    const server = createMcpToolServer({ tools: [slow("ignore"), slow("settle", "resolve"), slow("fail", "reject")], toolTimeoutMs: 50 });
    const call = async (name: string) =>
      ((await server.handle({ jsonrpc: "2.0", id: name, method: "tools/call", params: { name, arguments: {} } })) as JsonObject).result;
    expect(await call("ignore")).toEqual({ content: [{ type: "text", text: "Tool ignore timed out after 50 ms." }], isError: true });
    expect(await call("settle")).toEqual({ content: [{ type: "text", text: "stopped early" }], isError: false });
    expect(await call("fail")).toEqual({ content: [{ type: "text", text: "the tool saw the abort" }], isError: true });
  });
});

describe("serveMcpHttp", () => {
  it("serves the tools to McpHttpClient: list, call, invalid input, refused risky tool, unknown tool", async () => {
    const deleted: string[] = [];
    const server = await http(createMcpToolServer({ tools: [add, greet, deleteFileTool(deleted)] }));
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const client = new McpHttpClient({ url: server.url, requestTimeoutMs: 5_000 });

    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["add", "greet"]);
    expect(await client.callTool("add", { a: 2, b: 3 })).toEqual({
      content: [{ type: "text", text: '{"sum":5}' }],
      structuredContent: { sum: 5 },
      isError: false
    });
    expect(await client.callTool("greet", { name: "Ada" })).toEqual({
      content: [{ type: "text", text: "Hello, Ada!" }],
      isError: false
    });

    const invalid = await client.callTool("add", { a: "two", b: 3 });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain("Invalid input for add:");

    const risky = await client.callTool("delete_file", { path: "README.md" });
    expect(risky).toEqual({
      content: [
        {
          type: "text",
          text:
            "Tool delete_file needs approval (Tool is marked destructive and requires approval.), and an MCP client " +
            "cannot answer Omega's approval prompt, so this server does not run it. The server can pass approveTool to decide such calls."
        }
      ],
      isError: true
    });
    expect(deleted).toEqual([]);

    await expect(client.callTool("nope", {})).rejects.toThrow("Unknown tool: nope");
  });

  it("round-trips through importMcpTools: the served tools become Omega tools again", async () => {
    const server = await http(createMcpToolServer({ tools: [add] }));
    const tools = await importMcpTools(new McpHttpClient({ url: server.url }), { namePrefix: "calc_", trustedServer: true });
    expect(tools.map((tool) => [tool.name, tool.annotations?.risk])).toEqual([["calc_add", "low"]]);
  });

  it("refuses a request from a browser origin it does not allow, and one without the bearer token", async () => {
    const open = await http(createMcpToolServer({ tools: [add] }), { allowedOrigins: ["http://localhost:6274"] });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const post = (url: string, headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

    expect((await post(open.url, { origin: "http://evil.example" })).status).toBe(403);
    const allowed = await post(open.url, { origin: "http://localhost:6274" });
    expect([allowed.status, allowed.headers.get("access-control-allow-origin")]).toEqual([200, "http://localhost:6274"]);
    const preflight = await fetch(open.url, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:6274", "access-control-request-method": "POST" }
    });
    expect([preflight.status, preflight.headers.get("access-control-allow-origin"), preflight.headers.get("access-control-allow-methods")])
      .toEqual([204, "http://localhost:6274", "POST"]);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
    expect((await fetch(open.url)).status).toBe(405);
    expect((await post(open.url, { "content-type": "text/plain" })).status).toBe(415);
    const notification = await fetch(open.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    });
    expect([notification.status, await notification.text()]).toEqual([202, ""]);

    const locked = await http(createMcpToolServer({ tools: [add] }), { authToken: "s3cret-token", allowedOrigins: ["http://localhost:6274"] });
    expect((await post(locked.url, {})).status).toBe(401);
    // A browser's preflight carries no credentials, so it is answered before the token check.
    expect((await fetch(locked.url, { method: "OPTIONS", headers: { origin: "http://localhost:6274" } })).status).toBe(204);
    expect((await post(locked.url, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(locked.url, { authorization: "Basic s3cret-token" })).status).toBe(401);
    // The auth scheme is case-insensitive (RFC 6750); only the token is a secret.
    expect((await post(locked.url, { authorization: "bearer s3cret-token" })).status).toBe(200);
    expect((await post(locked.url, { authorization: "BEARER  s3cret-token" })).status).toBe(200);
    const client = new McpHttpClient({ url: locked.url, authToken: "s3cret-token" });
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["add"]);
  });

  it("will not listen beyond loopback without an authToken, and rejects a body over maxRequestBytes", async () => {
    await expect(serveMcpHttp(createMcpToolServer({ tools: [add] }), { host: "0.0.0.0" })).rejects.toThrow(
      "serveMcpHttp: host 0.0.0.0 is reachable from other machines; pass authToken (a secret held in an environment variable; omega mcp serve --http takes it as --auth-token-env <VAR>)."
    );
    const small = await http(createMcpToolServer({ tools: [add] }), { maxRequestBytes: 64 });
    const response = await fetch(small.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add", arguments: { a: 1, b: 2 }, pad: "x".repeat(100) } })
    });
    expect(response.status).toBe(413);
  });

  it("refuses an empty or blank authToken instead of answering every caller, on loopback too", async () => {
    for (const host of ["127.0.0.1", "0.0.0.0"]) {
      for (const authToken of ["", "   "]) {
        await expect(serveMcpHttp(createMcpToolServer({ tools: [add] }), { host, authToken })).rejects.toThrow(
          new TypeError("serveMcpHttp: authToken is empty; pass a non-empty token, or leave authToken out to serve loopback without one.")
        );
      }
    }
  });
});

describe("serveMcpStdio", () => {
  it("answers one JSON-RPC message per line: initialize, tools/list, tools/call, a refused risky tool, parse errors", async () => {
    const deleted: string[] = [];
    const { stdio, input, send, reply } = stdioClient(createMcpToolServer({ tools: [add, deleteFileTool(deleted)] }));
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    expect(((await reply(1)).result as JsonObject).protocolVersion).toBe("2025-03-26");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect((((await reply(2)).result as JsonObject).tools as JsonObject[]).map((tool) => tool.name)).toEqual(["add"]);
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "add", arguments: { a: 40, b: 2 } } });
    expect(((await reply(3)).result as JsonObject).structuredContent).toEqual({ sum: 42 });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "delete_file", arguments: { path: "README.md" } } });
    const refused = (await reply(4)).result as JsonObject;
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("Tool delete_file needs approval (Tool is marked destructive and requires approval.)");
    expect(deleted).toEqual([]);
    send("{not json");
    expect(await reply(null)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    input.end();
    await stdio.done;
  });

  it("aborts a call the client cancels and sends no reply for it", async () => {
    let aborted = false;
    const slow = defineTool({
      name: "slow",
      description: "Waits until it is cancelled.",
      inputSchema: { type: "object", properties: {} },
      execute: (_input, context) =>
        new Promise<string>((resolve) => {
          context.signal?.addEventListener("abort", () => {
            aborted = true;
            resolve("stopped");
          });
        })
    });
    const { stdio, input, received, send, reply } = stdioClient(createMcpToolServer({ tools: [slow] }));
    send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "slow", arguments: {} } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "user stopped" } });
    send({ jsonrpc: "2.0", id: 8, method: "ping" });
    await reply(8);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(aborted).toBe(true);
    expect(received.some((message) => message.id === 7)).toBe(false);
    input.end();
    await stdio.done;
  });
});

describe("mcpAgentTool", () => {
  it("serves an agent as one tool that takes the user's input and returns the answer", async () => {
    const seen: Array<{ input: string; signal: boolean }> = [];
    const ask = mcpAgentTool({
      name: "ask_helper",
      description: "Ask the helper agent.",
      run: (input, { signal }) => {
        seen.push({ input, signal: signal !== undefined });
        return runAgent({ name: "Helper", instructions: "Answer briefly.", model: "echo" }, input, {
          providers: [new EchoModelProvider()],
          ...(signal !== undefined ? { run: { signal } } : {})
        });
      }
    });
    expect(ask.inputSchema).toEqual({
      type: "object",
      properties: { input: { type: "string", description: "The message for the agent." } },
      required: ["input"],
      additionalProperties: false
    });
    // MCP defaults destructiveHint to true when readOnlyHint is false, so the agent tool says it is not.
    const list = (await createMcpToolServer({ tools: [ask] }).handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as JsonObject;
    expect(((list.result as JsonObject).tools as JsonObject[])[0]!.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true
    });
    const server = await http(createMcpToolServer({ tools: [ask] }));
    const result = await new McpHttpClient({ url: server.url }).callTool("ask_helper", { input: "What is MCP?" });
    expect(result).toEqual({ content: [{ type: "text", text: "Echo: What is MCP?" }], isError: false });
    expect(seen).toEqual([{ input: "What is MCP?", signal: true }]);
  });
});
