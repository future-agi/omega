import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpClient, McpStdioClient } from "./mcp.js";
import type { JsonObject, JsonValue } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

// Structural contract keeps the RED tests collectable before the options exist.
interface LogEntry { readonly level: string; readonly logger?: string; readonly data: JsonValue }
interface LoggingOptions {
  readonly onLog?: (entry: LogEntry) => void | Promise<void>;
  readonly logLevel?: string;
}
interface LoggingClient { setLogLevel(level: string): Promise<void> }
interface Wire { id?: number | string; method?: string; params?: JsonObject; result?: unknown }

const LEVELS = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"] as const;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

function initializeResult(logging: boolean): JsonObject {
  return { protocolVersion: "2025-06-18", capabilities: logging ? { logging: {} } : {}, serverInfo: { name: "fixture", version: "1" } };
}

/** A fake stdio server: answers initialize, tools/list and logging/setLevel; `log` sends notifications/message. */
async function stdio(options: LoggingOptions & { env?: Record<string, string> } = {}, logging = true) {
  const writes: Wire[] = [];
  const stdout = new PassThrough(), stderr = new PassThrough();
  const send = (message: object) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as Wire;
        writes.push(request);
        if (request.id === undefined) continue;
        const result = request.method === "initialize" ? initializeResult(logging)
          : request.method === "tools/list" ? { tools: [] } : {};
        queueMicrotask(() => send({ id: request.id, result }));
      }
      callback();
    }
  });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, exitCode: null, signalCode: null,
    kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
  });
  spawnMock.mockReturnValueOnce(child);
  const client = new McpStdioClient({ command: "logging-fixture", requestTimeoutMs: 5_000, ...options } as ConstructorParameters<typeof McpStdioClient>[0]);
  closers.push(() => client.close());
  await client.listTools();
  return {
    client, writes,
    async log(params: unknown) { send({ method: "notifications/message", params }); await flush(); await flush(); }
  };
}

/** A fake Streamable HTTP server: tools/call answers over SSE, preceded by the queued notifications. */
function http(options: LoggingOptions & { authToken?: string; headers?: Record<string, string> } = {}, logging = true) {
  const posts: Wire[] = [];
  let queued: object[] = [], trailing: object[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as Wire;
    posts.push(request);
    if (request.id === undefined) return new Response(null, { status: 202 });
    if (request.method === "initialize") return Response.json({ jsonrpc: "2.0", id: request.id, result: initializeResult(logging) });
    if (request.method === "tools/call") {
      const log = (params: object) => ({ jsonrpc: "2.0", method: "notifications/message", params });
      const frames = [...queued.map(log), { jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "done" }] } },
        ...trailing.map(log)];
      queued = []; trailing = [];
      const body = frames.map((frame) => `event: message\ndata: ${JSON.stringify(frame)}\n\n`).join("");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result: {} });
  }) as unknown as typeof fetch;
  const client = new McpHttpClient({ url: "https://mcp.example.test/mcp", fetch: fetchImpl, requestTimeoutMs: 5_000, ...options } as ConstructorParameters<typeof McpHttpClient>[0]);
  return {
    client, posts,
    async callWithLogs(...logs: object[]) { queued = logs; await client.callTool("echo", {}); await flush(); },
    async callWithTrailingLogs(...logs: object[]) { trailing = logs; await client.callTool("echo", {}); await flush(); }
  };
}

describe("MCP server log messages (stdio)", () => {
  it("LOG_DELIVERED: each valid notifications/message reaches onLog as { level, logger, data }", async () => {
    const entries: LogEntry[] = [];
    const server = await stdio({ onLog: (entry) => { entries.push(entry); } });
    await server.log({ level: "info", logger: "db", data: { rows: 3 } });
    await server.log({ level: "error", data: "plain text" });
    expect(entries).toEqual([{ level: "info", logger: "db", data: { rows: 3 } }, { level: "error", data: "plain text" }]);
    expect(Object.hasOwn(entries[1]!, "logger")).toBe(false);
  });

  it("LOG_LEVELS: all eight RFC 5424 levels are accepted; any other level is dropped", async () => {
    const entries: LogEntry[] = [];
    const server = await stdio({ onLog: (entry) => { entries.push(entry); } });
    for (const level of LEVELS) await server.log({ level, data: level });
    for (const level of ["verbose", "INFO", "warn", "", 3, null]) await server.log({ level, data: "dropped" });
    expect(entries.map((entry) => entry.level)).toEqual([...LEVELS]);
  });

  it("LOG_LOGGER_CAP: a logger of 128 chars passes; 129 chars or a non-string logger is dropped", async () => {
    const entries: LogEntry[] = [];
    const server = await stdio({ onLog: (entry) => { entries.push(entry); } });
    await server.log({ level: "info", logger: "a".repeat(128), data: 1 });
    await server.log({ level: "info", logger: "a".repeat(129), data: 2 });
    await server.log({ level: "info", logger: 7, data: 3 });
    expect(entries.map((entry) => entry.data)).toEqual([1]);
  });

  it("LOG_DATA_CAP: data up to 16 KiB of canonical JSON passes; larger or missing data is dropped", async () => {
    const entries: LogEntry[] = [];
    const server = await stdio({ onLog: (entry) => { entries.push(entry); } });
    const fits = "x".repeat(16 * 1024 - 2); // JSON.stringify adds the two quotes: exactly 16384 bytes
    await server.log({ level: "info", data: fits });
    await server.log({ level: "info", data: `${fits}x` });
    await server.log({ level: "info", data: "é".repeat(8 * 1024) }); // 16386 UTF-8 bytes
    await server.log({ level: "info" });
    await server.log("not an object");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.data).toBe(fits);
  });

  it("LOG_CALLBACK_ERRORS: a throwing or rejecting onLog is caught; the client keeps working", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const seen: string[] = [];
      const server = await stdio({ onLog: (entry) => {
        seen.push(String(entry.data));
        if (entry.data === "throw") throw new Error("callback threw");
        if (entry.data === "reject") return Promise.reject(new Error("callback rejected"));
      } });
      await server.log({ level: "info", data: "throw" });
      await server.log({ level: "info", data: "reject" });
      await server.log({ level: "info", data: "after" });
      await flush();
      expect(seen).toEqual(["throw", "reject", "after"]);
      await expect(server.client.listTools()).resolves.toEqual([]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("LOG_REDACTED: a credential granted in env and echoed by the server is masked before onLog", async () => {
    const secret = "sk-fixture-0123456789abcdef";
    const entries: LogEntry[] = [];
    const server = await stdio({ env: { FIXTURE_API_KEY: secret }, onLog: (entry) => { entries.push(entry); } });
    await server.log({ level: "debug", logger: "auth", data: { message: `using key ${secret}`, nested: [secret] } });
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries[0])).not.toContain(secret);
    expect(JSON.stringify(entries[0])).toContain("using key");
  });

  it("LOG_NEVER_IN_OMEGA_LOGS: server log data is not written to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const server = await stdio({ onLog: () => { throw new Error("marker-in-callback"); } });
    await server.log({ level: "emergency", data: "marker-server-data" });
    const quiet = await stdio();
    await quiet.log({ level: "emergency", data: "marker-server-data" });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("SET_LOG_LEVEL: sends logging/setLevel when the server declared capabilities.logging", async () => {
    const server = await stdio({});
    await (server.client as unknown as LoggingClient).setLogLevel("warning");
    const sent = server.writes.filter((write) => write.method === "logging/setLevel");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params!.level).toBe("warning");
  });

  it("SET_LOG_LEVEL_REFUSED: rejects with a fixed error, sending nothing, when logging was not declared", async () => {
    const server = await stdio({}, false);
    await expect((server.client as unknown as LoggingClient).setLogLevel("debug"))
      .rejects.toThrow("MCP server did not declare the logging capability.");
    expect(server.writes.some((write) => write.method === "logging/setLevel")).toBe(false);
  });

  it("SET_LOG_LEVEL_INVALID: an unknown level is refused before anything is sent", async () => {
    const server = await stdio({});
    await expect((server.client as unknown as LoggingClient).setLogLevel("verbose")).rejects.toThrow(TypeError);
    expect(server.writes.some((write) => write.method === "logging/setLevel")).toBe(false);
  });

  it("LOG_LEVEL_OPTION: logLevel is sent right after initialize, only when logging was declared", async () => {
    const on = await stdio({ logLevel: "notice" });
    const methods = on.writes.map((write) => write.method);
    expect(methods.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "logging/setLevel"]);
    expect(on.writes[2]!.params!.level).toBe("notice");
    const off = await stdio({ logLevel: "notice" }, false);
    expect(off.writes.some((write) => write.method === "logging/setLevel")).toBe(false);
  });

  it("LOG_LEVEL_OPTION_INVALID: an unknown logLevel option is refused at construction", () => {
    expect(() => new McpStdioClient({ command: "x", logLevel: "loud" } as ConstructorParameters<typeof McpStdioClient>[0])).toThrow(TypeError);
  });
  it("LOG_SECRET_IN_KEY_DROPPED: a known credential in an object key of data drops the whole entry", async () => {
    const secret = "sk-fixture-0123456789abcdef";
    const entries: LogEntry[] = [];
    const server = await stdio({ env: { FIXTURE_API_KEY: secret }, onLog: (entry) => { entries.push(entry); } });
    await server.log({ level: "info", data: { [secret]: true } });
    await server.log({ level: "info", data: [{ nested: { [`x-${secret}`]: 1 } }] });
    await server.log({ level: "info", data: { ordinary: "kept" } });
    expect(entries).toEqual([{ level: "info", data: { ordinary: "kept" } }]);
  });

  it("LOG_LEVEL_OPTION_CHILD_EXIT: a child that exits during the post-initialize setLevel leaves the client able to reconnect", async () => {
    const spawnChild = (dieOnSetLevel: boolean) => {
      const stdout = new PassThrough(), stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin: new Writable({ write(chunk: Buffer, _encoding, callback) {
          for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
            const request = JSON.parse(line) as Wire;
            if (request.id === undefined) continue;
            if (request.method === "logging/setLevel" && dieOnSetLevel) { queueMicrotask(() => child.emit("exit", 1, null)); continue; }
            const result = request.method === "initialize" ? initializeResult(true) : request.method === "tools/list" ? { tools: [] } : {};
            queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`));
          }
          callback();
        } }),
        stdout, stderr, exitCode: null, signalCode: null,
        kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
      });
      return child;
    };
    spawnMock.mockReturnValueOnce(spawnChild(true)).mockReturnValueOnce(spawnChild(false));
    const client = new McpStdioClient({ command: "x", requestTimeoutMs: 5_000, logLevel: "info" } as ConstructorParameters<typeof McpStdioClient>[0]);
    closers.push(() => client.close());
    await expect(client.listTools()).rejects.toThrow();
    await expect(client.listTools()).resolves.toEqual([]);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe("MCP server log messages (Streamable HTTP)", () => {
  it("HTTP_LOG_DELIVERED: notifications/message frames in an SSE reply reach onLog, capped and validated", async () => {
    const entries: LogEntry[] = [];
    const server = http({ onLog: (entry) => { entries.push(entry); } });
    await server.callWithLogs({ level: "info", logger: "http", data: { step: 1 } }, { level: "loud", data: "dropped" },
      { level: "info", data: "x".repeat(16 * 1024) });
    expect(entries).toEqual([{ level: "info", logger: "http", data: { step: 1 } }]);
  });

  it("HTTP_LOG_REDACTED: the bearer token echoed by the server is masked before onLog", async () => {
    const token = "tok-fixture-abcdef0123456789";
    const entries: LogEntry[] = [];
    const server = http({ authToken: token, onLog: (entry) => { entries.push(entry); } });
    await server.callWithLogs({ level: "warning", data: `Authorization: Bearer ${token}` });
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries[0])).not.toContain(token);
  });

  it("HTTP_LOG_CALLBACK_ERRORS: a throwing onLog does not fail the tool call", async () => {
    const server = http({ onLog: () => { throw new Error("callback threw"); } });
    await expect(server.callWithLogs({ level: "info", data: "x" })).resolves.toBeUndefined();
  });

  it("HTTP_SET_LOG_LEVEL: sent with the capability, refused without it", async () => {
    const on = http({});
    await on.client.listTools().catch(() => undefined);
    await (on.client as unknown as LoggingClient).setLogLevel("error");
    expect(on.posts.filter((post) => post.method === "logging/setLevel").map((post) => post.params!.level)).toEqual(["error"]);
    const off = http({}, false);
    await expect((off.client as unknown as LoggingClient).setLogLevel("error")).rejects.toThrow("MCP server did not declare the logging capability.");
    expect(off.posts.some((post) => post.method === "logging/setLevel")).toBe(false);
  });

  it("HTTP_LOG_LEVEL_OPTION: logLevel follows notifications/initialized when logging was declared", async () => {
    const on = http({ logLevel: "debug" });
    await on.callWithLogs();
    expect(on.posts.map((post) => post.method).slice(0, 3)).toEqual(["initialize", "notifications/initialized", "logging/setLevel"]);
    const off = http({ logLevel: "debug" }, false);
    await off.callWithLogs();
    expect(off.posts.some((post) => post.method === "logging/setLevel")).toBe(false);
  });
  it("HTTP_LOG_AFTER_REPLY: a log frame after the reply in the same read is delivered without the tools-list cache", async () => {
    const entries: LogEntry[] = [];
    const server = http({ onLog: (entry) => { entries.push(entry); } });
    await server.callWithTrailingLogs({ level: "notice", data: "after the reply" });
    expect(entries).toEqual([{ level: "notice", data: "after the reply" }]);
  });

  it("HTTP_LOG_CUSTOM_HEADER_REDACTED: a custom header value the client sends is masked like in tool failures", async () => {
    const pass = "wp_9f8e7d6c5b4a";
    const entries: LogEntry[] = [];
    const server = http({ headers: { "X-Workspace-Pass": pass }, onLog: (entry) => { entries.push(entry); } });
    await server.callWithLogs({ level: "info", data: `got X-Workspace-Pass ${pass}` });
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries[0])).not.toContain(pass);
  });
});
