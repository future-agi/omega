import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpToolServer } from "./mcp-server.js";
import * as transports from "./mcp-server-transports.js";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "./types.js";

// Exercise the HTTP request handler without opening a socket.
const http = vi.hoisted(() => ({ listener: undefined as ((request: IncomingMessage, response: ServerResponse) => void) | undefined }));
vi.mock("node:http", () => ({
  createServer: (listener: NonNullable<typeof http.listener>) => {
    http.listener = listener;
    const server = {
      once: () => server,
      off: () => server,
      listen: (_port: number, _host: string, ready: () => void) => ready(),
      address: () => ({ family: "IPv4", address: "127.0.0.1", port: 12345 }),
      close: (closed: () => void) => closed(),
      closeAllConnections: () => undefined
    };
    return server;
  }
}));

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => {
  // Freeze deadlines, but keep stream delivery and setImmediate scheduling real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
  vi.useRealTimers();
});

const sample: JsonObject & { messages: JsonObject[]; maxTokens: number } = {
  messages: [{ role: "user", content: { type: "text", text: "Summarize this." } }],
  maxTokens: 32,
  systemPrompt: "Be brief.",
  modelPreferences: { hints: [{ name: "preferred-model" }], intelligencePriority: 0.8 }
};
const completion = (text: string): JsonObject => ({
  role: "assistant", content: { type: "text", text }, model: "client-model", stopReason: "endTurn"
});
const tool = (execute: (context: ToolExecutionContext, args: JsonObject) => Promise<JsonValue> | JsonValue, timeoutMs?: number): ToolDefinition => ({
  name: "sample", description: "Samples through the client.", inputSchema: { type: "object" },
  ...(timeoutMs !== undefined ? { annotations: { timeoutMs } } : {}),
  execute: (args, context) => execute(context, args)
});
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function client(server: ReturnType<typeof createMcpToolServer>, samplingTimeoutMs = 50) {
  const input = new PassThrough(), output = new PassThrough();
  const received: JsonObject[] = [];
  let buffer = "";
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      received.push(JSON.parse(buffer.slice(0, newline)) as JsonObject);
      buffer = buffer.slice(newline + 1);
    }
  });
  const stdio = transports.serveMcpStdio(server, { input, output, samplingTimeoutMs });
  cleanups.push(() => stdio.close());
  const send = (message: JsonValue): void => { input.write(`${JSON.stringify(message)}\n`); };
  const request = (id: number, method: string, params: JsonObject = {}): void => send({ jsonrpc: "2.0", id, method, params });
  const reply = async (id: number): Promise<JsonObject> => {
    await turn();
    const found = received.find((message) => message.id === id && message.method === undefined);
    expect(found, `response to client request ${id}`).toBeDefined();
    return found!;
  };
  const sampling = async (): Promise<JsonObject[]> => {
    await turn();
    const requests = received.filter((message) => message.method === "sampling/createMessage");
    expect(requests.length).toBeGreaterThan(0);
    return requests;
  };
  const initialize = async (capabilities: JsonObject = { sampling: {} }): Promise<void> => {
    request(1, "initialize", { capabilities, protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" } });
    expect((await reply(1)).error).toBeUndefined();
  };
  return { input, stdio, received, send, request, reply, sampling, initialize };
}

async function httpPost(message: JsonObject): Promise<JsonObject> {
  const request = Object.assign(new PassThrough(), { method: "POST", url: "/mcp", headers: { "content-type": "application/json" } });
  let complete!: (value: JsonObject) => void;
  const result = new Promise<JsonObject>((resolve) => { complete = resolve; });
  const response = Object.assign(new EventEmitter(), {
    writableFinished: false, headersSent: false,
    setHeader: () => undefined,
    writeHead: (status: number) => { expect(status).toBe(200); return response; },
    end: (body: string) => { response.writableFinished = true; complete(JSON.parse(body) as JsonObject); }
  });
  http.listener!(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  request.end(JSON.stringify(message));
  return result;
}

function expectSamplingError(error: unknown): void {
  expect(error).toBeInstanceOf(transports.McpSamplingError);
  expect(error).toMatchObject({ name: "McpSamplingError", message: "MCP sampling request failed." });
  expect(error).not.toHaveProperty("cause");
  expect(error).not.toHaveProperty("data");
}

describe("MCP server sampling over stdio", () => {
  it("delivers a client sampling completion to the calling tool", async () => {
    const c = client(createMcpToolServer({ tools: [tool((context) => context.mcpSample!(sample))] }));
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    const [request] = await c.sampling();
    expect(request).toMatchObject({ jsonrpc: "2.0", params: sample });
    expect(typeof request!.id).toBe("string");
    c.send({ jsonrpc: "2.0", id: request!.id!, result: completion("answer") });
    expect((await c.reply(2)).result).toMatchObject({ isError: false, structuredContent: completion("answer") });
  });

  it("an inherited Object.prototype.method does not misroute a sampling response", async () => {
    const c = client(createMcpToolServer({ tools: [tool((context) => context.mcpSample!(sample))] }));
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    const [request] = await c.sampling();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "method");
    try {
      Object.defineProperty(Object.prototype, "method", { configurable: true, writable: true, value: "ping" });
      c.send({ jsonrpc: "2.0", id: request!.id!, result: completion("own response") });
      await turn(); // Keep the inherited method present through stream delivery.
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "method");
      else Object.defineProperty(Object.prototype, "method", previous);
    }
    expect((await c.reply(2)).result).toMatchObject({ isError: false, structuredContent: completion("own response") });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("inherited params cannot enable sampling at initialize", async () => {
    const c = client(createMcpToolServer({ tools: [tool((context) => ({ available: "mcpSample" in context }))] }));
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "params");
    try {
      Object.defineProperty(Object.prototype, "params", {
        configurable: true, writable: true, value: { capabilities: { sampling: {} } }
      });
      c.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
      expect((await c.reply(1)).error).toBeUndefined();
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "params");
      else Object.defineProperty(Object.prototype, "params", previous);
    }
    c.request(2, "tools/call", { name: "sample" });
    expect((await c.reply(2)).result).toMatchObject({ structuredContent: { available: false } });
    expect(c.received.some((message) => message.method === "sampling/createMessage")).toBe(false);
  });

  it("does not offer mcpSample when the client has no sampling capability", async () => {
    const c = client(createMcpToolServer({ tools: [tool((context) => ({ available: "mcpSample" in context }))] }));
    await c.initialize({});
    c.request(2, "tools/call", { name: "sample" });
    expect((await c.reply(2)).result).toMatchObject({ structuredContent: { available: false } });
    expect(c.received.some((message) => message.method === "sampling/createMessage")).toBe(false);
  });

  it("turns a client error into McpSamplingError without the client payload", async () => {
    let caught: unknown;
    const c = client(createMcpToolServer({ tools: [tool(async (context) => {
      try { return await context.mcpSample!(sample); }
      catch (error) { caught = error; throw error; }
    })] }));
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    const [request] = await c.sampling();
    // No clock advance: the pending request can fail only when the client error arrives.
    expect(vi.isFakeTimers()).toBe(true);
    expect(caught).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);
    c.send({ jsonrpc: "2.0", id: request!.id!, error: { code: -1, message: "private client details", data: { private: "payload" } } });
    const response = await c.reply(2);
    expectSamplingError(caught);
    expect(vi.getTimerCount()).toBe(0);
    expect(response.result).toEqual({ isError: true, content: [{ type: "text", text: "MCP sampling request failed." }] });
    expect(JSON.stringify(caught)).not.toContain("private");
    expect(JSON.stringify(response)).not.toContain("payload");
  });

  it("times out a sampling request at the configured deadline", async () => {
    let caught: unknown;
    const c = client(createMcpToolServer({ tools: [tool(async (context) => {
      try { return await context.mcpSample!(sample); }
      catch (error) { caught = error; throw error; }
    })] }), 25);
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    const [request] = await c.sampling();
    await vi.advanceTimersByTimeAsync(24);
    expect(caught).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expectSamplingError(caught);
    expect((await c.reply(2)).result).toMatchObject({ isError: true });
    c.send({ jsonrpc: "2.0", id: request!.id!, result: completion("too late") });
    await turn();
    expect(c.received.filter((message) => message.id === 2)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts sampling and sends notifications/cancelled for the server request id", async () => {
    let caught: unknown;
    const c = client(createMcpToolServer({ tools: [tool(async (context) => {
      try { return await context.mcpSample!(sample); }
      catch (error) { caught = error; return null; }
    })] }));
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    const [request] = await c.sampling();
    c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    await turn();
    expectSamplingError(caught);
    expect(c.received).toContainEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: request!.id } });
    expect(c.received.some((message) => message.id === 2)).toBe(false);
  });

  it("matches two concurrent sampling requests by id when replies arrive in reverse order", async () => {
    const c = client(createMcpToolServer({ tools: [tool((context, args) => context.mcpSample!({ ...sample, systemPrompt: String(args.label) }))] }));
    await c.initialize();
    c.request(2, "tools/call", { name: "sample", arguments: { label: "first" } });
    c.request(3, "tools/call", { name: "sample", arguments: { label: "second" } });
    const requests = await c.sampling();
    expect(requests).toHaveLength(2);
    expect(requests[0]!.id).not.toEqual(requests[1]!.id);
    c.send({ jsonrpc: "2.0", id: "unknown", result: completion("ignored") });
    for (const request of [...requests].reverse()) {
      const label = (request.params as JsonObject).systemPrompt;
      c.send({ jsonrpc: "2.0", id: request.id!, result: completion(String(label)) });
    }
    expect((await c.reply(2)).result).toMatchObject({ structuredContent: completion("first") });
    expect((await c.reply(3)).result).toMatchObject({ structuredContent: completion("second") });
  });

  it("never offers mcpSample over HTTP, even after a sampling-capable stdio initialization", async () => {
    const server = createMcpToolServer({ tools: [tool((context) => ({ available: "mcpSample" in context }))] });
    const c = client(server);
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    expect((await c.reply(2)).result).toMatchObject({ structuredContent: { available: true } });
    const endpoint = await transports.serveMcpHttp(server);
    cleanups.push(() => endpoint.close());
    await httpPost({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: { sampling: {} } } });
    const response = await httpPost({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sample" } });
    expect(response.result).toMatchObject({ structuredContent: { available: false } });
  });

  it("uses the tool's timeout signal to cancel sampling", async () => {
    const c = client(createMcpToolServer({ tools: [tool((context) => context.mcpSample!(sample), 25)] }));
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    const [request] = await c.sampling();
    await vi.advanceTimersByTimeAsync(25);
    expect(c.received).toContainEqual({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: request!.id } });
    expect((await c.reply(2)).result).toMatchObject({ isError: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects pending sampling when the input ends", async () => {
    let caught: unknown;
    const c = client(createMcpToolServer({ tools: [tool(async (context) => {
      try { return await context.mcpSample!(sample); }
      catch (error) { caught = error; return null; }
    })] }));
    await c.initialize();
    c.request(2, "tools/call", { name: "sample" });
    await c.sampling();
    c.input.end();
    await c.stdio.done;
    expectSamplingError(caught);
  });

  it("cleans up completed requests so later tool cancellation sends no stale notification", async () => {
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    const c = client(createMcpToolServer({ tools: [tool(async (context) => {
      await context.mcpSample!(sample);
      await wait;
      return null;
    })] }));
    try {
      await c.initialize();
      c.request(2, "tools/call", { name: "sample" });
      const [request] = await c.sampling();
      c.send({ jsonrpc: "2.0", id: request!.id!, result: completion("done") });
      await turn();
      expect(vi.getTimerCount()).toBe(0);
      c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
      await turn();
      expect(c.received.some((message) => message.method === "notifications/cancelled")).toBe(false);
    } finally { finish(); }
  });
});
