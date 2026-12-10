import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importMcpTools, McpSseClient, type McpSseClientOptions } from "./mcp.js";
import { NoopSandbox } from "./sandbox.js";
import { ToolRegistry } from "./tools.js";

interface ClientMessage {
  id?: number | string;
  method?: string;
  params?: {
    cursor?: string;
    name?: string;
    arguments?: { text?: string };
    _meta?: { progressToken?: string };
  };
}

interface Session {
  id: string;
  closed: Promise<void>;
  end(): void;
  send(message: object): void;
}

interface Post {
  message: ClientMessage;
  authorization: string | undefined;
  headers: IncomingMessage["headers"];
  session: Session;
}

interface LegacyServerOptions {
  endpoint?: (streamUrl: string, path: string) => string;
  endpointLineEnding?: "\r" | "\r\n";
  sessionId?: string;
  getStatus?: number;
  contentType?: string;
  holdPostResponse?: (post: Post) => boolean;
  sendPingWithEndpoint?: boolean;
  postStatus?: (post: Post) => number;
  onPost?: (post: Post) => true | void;
}

type Traffic = {
  verb: string | undefined;
  path: string;
  authorization: string | undefined;
  accept: string | undefined;
  contentType: string | undefined;
  message?: ClientMessage;
};

const clients: McpSseClient[] = [];
const servers: ReturnType<typeof createServer>[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function tool(name: string) {
  return {
    name,
    description: `Fixture tool: ${name}`,
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
  };
}

function echo(text: string) {
  return { content: [{ type: "text", text: `echo: ${text}` }] };
}

function result({ session, message }: Post, value: object) {
  session.send({ id: message.id, result: value });
}

async function legacyServer(options: LegacyServerOptions = {}) {
  const traffic: Traffic[] = [];
  const sessions = new Map<string, Session>();
  const opened: Session[] = [];
  let url: string;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const target = new URL(req.url ?? "/", url);
    const entry: Traffic = {
      verb: req.method, path: target.pathname + target.search,
      authorization: req.headers.authorization, accept: req.headers.accept, contentType: req.headers["content-type"]
    };
    traffic.push(entry);
    if (req.method === "GET" && target.pathname === "/sse") {
      const status = options.getStatus ?? 200;
      const contentType = options.contentType ?? "text/event-stream";
      res.writeHead(status, { "content-type": contentType, "cache-control": "no-cache" });
      if (status !== 200 || contentType !== "text/event-stream") {
        res.end("fixture response");
        return;
      }
      const id = options.sessionId ?? `legacy/session ${opened.length + 1}+`;
      const path = `/messages?${new URLSearchParams({ sessionId: id })}`;
      const session: Session = {
        id,
        closed: new Promise<void>((resolve) => res.once("close", () => { sessions.delete(id); resolve(); })),
        end: () => res.end(),
        send: (message) => { res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`); }
      };
      sessions.set(id, session);
      opened.push(session);
      const eol = options.endpointLineEnding ?? "\n";
      const endpointFrame = `event: endpoint${eol}data: ${options.endpoint?.(url, path) ?? path}${eol}${eol}`;
      const pingFrame = options.sendPingWithEndpoint
        ? `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "ping", id: "same-chunk-ping" })}\n\n`
        : "";
      res.write(endpointFrame + pingFrame);
      return;
    }
    if (req.method !== "POST" || target.pathname !== "/messages") {
      res.writeHead(404).end();
      return;
    }
    const session = sessions.get(target.searchParams.get("sessionId") ?? "");
    if (session === undefined) {
      res.writeHead(404).end();
      return;
    }
    req.setEncoding("utf8");
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as ClientMessage;
    entry.message = message;
    const post = { session, message, authorization: entry.authorization, headers: req.headers };
    if (options.holdPostResponse?.(post)) return;
    const status = options.postStatus?.(post) ?? 202;
    res.writeHead(status).end();
    if (status !== 202 || options.onPost?.(post) || message.id === undefined) return;
    if (message.method === "initialize") {
      result(post, {
        protocolVersion: "2024-11-05", capabilities: { tools: { listChanged: true }, logging: {} },
        serverInfo: { name: "legacy-fixture", version: "1" }
      });
    } else if (message.method === "tools/list") {
      result(post, { tools: [tool("echo")] });
    } else if (message.method === "tools/call") {
      result(post, echo(message.params?.arguments?.text ?? ""));
    } else if (message.method === "ping") {
      result(post, {});
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: Error) => res.destroy(error));
  });
  servers.push(server);
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a listening TCP server");
  url = `http://127.0.0.1:${address.port}/sse`;
  return {
    url, traffic, opened,
    steps: () => traffic.map((entry) => entry.message?.method ?? entry.verb)
  };
}

function connect(url: string, options: Omit<McpSseClientOptions, "url"> = {}) {
  const client = new McpSseClient({ url, ...options });
  clients.push(client);
  return client;
}

afterEach(async () => {
  try {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  } finally {
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    })));
  }
});

describe("McpSseClient", () => {
  it.each(["relative", "absolute"] as const)("opens the stream before initializing at a same-origin %s endpoint", async (kind) => {
    const server = await legacyServer({
      endpoint: (url, path) => kind === "absolute" ? new URL(path, url).href : path.slice(1)
    });
    const client = connect(server.url, { clientInfo: { name: "fixture-client", version: "2" } });

    await expect(client.listTools()).resolves.toMatchObject([{ name: "echo" }]);
    expect(server.steps()).toEqual(["GET", "initialize", "notifications/initialized", "tools/list"]);
    const path = `/messages?${new URLSearchParams({ sessionId: server.opened[0]!.id })}`;
    expect(server.traffic).toMatchObject([
      { verb: "GET", path: "/sse", accept: "text/event-stream" },
      { verb: "POST", path, contentType: "application/json", message: {
        jsonrpc: "2.0", id: expect.any(Number), method: "initialize", params: {
          protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture-client", version: "2" }
        }
      } },
      { verb: "POST", path, message: { jsonrpc: "2.0", method: "notifications/initialized" } },
      { verb: "POST", path, message: { jsonrpc: "2.0", method: "tools/list" } }
    ]);
    expect(server.traffic[2]?.message).not.toHaveProperty("id");
  });

  it("initializes from a CR-only endpoint frame without further stream data", async () => {
    const server = await legacyServer({ endpointLineEnding: "\r", sessionId: "fixture" });
    const client = connect(server.url, { requestTimeoutMs: 2_000 });

    await expect(client.callTool("echo", { text: "CR" })).resolves.toMatchObject(echo("CR"));
    expect(server.steps()).toEqual(["GET", "initialize", "notifications/initialized", "tools/call"]);
    expect(server.traffic[1]?.path).toBe("/messages?sessionId=fixture");
  });

  it("initializes from a CRLF endpoint frame with CR and LF in separate reads", async () => {
    const server = await legacyServer({ endpointLineEnding: "\r\n" });
    const fetchWithSplit: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method !== "GET" || response.body === null) return response;

      // Split the event field's CRLF at the reader boundary regardless of HTTP chunking.
      let bytesBeforeSplit = "event: endpoint\r".length;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (bytesBeforeSplit > 0 && bytesBeforeSplit < chunk.length) {
            controller.enqueue(chunk.subarray(0, bytesBeforeSplit));
            controller.enqueue(chunk.subarray(bytesBeforeSplit));
          } else {
            controller.enqueue(chunk);
          }
          bytesBeforeSplit -= chunk.length;
        }
      }));
      return new Response(body, response);
    };
    const client = connect(server.url, { fetch: fetchWithSplit, requestTimeoutMs: 2_000 });

    await expect(client.callTool("echo", { text: "CRLF" })).resolves.toMatchObject(echo("CRLF"));
    expect(server.steps()).toEqual(["GET", "initialize", "notifications/initialized", "tools/call"]);
  });

  it("times out a stream GET that announces no endpoint and closes promptly", async () => {
    const cancelled = deferred<void>();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(": stream-open\n\n")); },
      // The fetch ignores its signal and the source does not finish cancelling on its own.
      cancel: () => cancelled.promise
    });
    const client = connect("http://127.0.0.1/sse", {
      fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
      requestTimeoutMs: 60
    });

    try {
      await expect(client.listTools()).rejects.toHaveProperty("message", "MCP HTTP request timed out.");
      await expect(client.close()).resolves.toBeUndefined();
    } finally {
      cancelled.resolve();
    }
  });

  it("closes a pending first listTools call without an unhandled rejection", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const signal = init?.signal;
      if (signal?.aborted) throw signal.reason;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const client = connect("http://127.0.0.1/sse", { fetch });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const pending = client.listTools();
      await Promise.all([client.close(), expect(pending).rejects.toThrow()]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects a pending call promptly when closed during initialization", async () => {
    const accepted = deferred<void>();
    const server = await legacyServer({ onPost({ message }) {
      if (message.method !== "initialize") return;
      accepted.resolve();
      return true;
    } });
    const client = connect(server.url, { requestTimeoutMs: 5_000 });
    const pending = client.callTool("echo", {});
    await Promise.race([accepted.promise, pending]);

    const started = performance.now();
    await client.close();
    await expect(pending).rejects.toThrow("MCP HTTP connection was closed.");
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(server.steps()).toEqual(["GET", "initialize"]);
  }, 7_000);

  it("rejects an endpoint on another origin without posting to it", async () => {
    const other = await legacyServer();
    const server = await legacyServer({ endpoint: (_url, path) => new URL(path, other.url).href });
    await expect(connect(server.url, { requestTimeoutMs: 1_000 }).listTools()).rejects.toThrow(
      "MCP SSE server announced an endpoint on another origin."
    );
    expect(server.steps()).toEqual(["GET"]);
    expect(other.traffic).toEqual([]);
  });

  it("follows tools/list cursors and calls a tool over the same stream", async () => {
    const server = await legacyServer({ onPost(post) {
      if (post.message.method !== "tools/list") return;
      result(post, post.message.params?.cursor === "page-2"
        ? { tools: [tool("echo")] }
        : { tools: [tool("first")], nextCursor: "page-2" });
      return true;
    } });
    const client = connect(server.url);

    expect((await client.listTools()).map(({ name }) => name)).toEqual(["first", "echo"]);
    await expect(client.callTool("echo", { text: "hello" })).resolves.toMatchObject(echo("hello"));
    const lists = server.traffic.filter(({ message }) => message?.method === "tools/list");
    expect(lists.map(({ message }) => message?.params?.cursor)).toEqual([undefined, "page-2"]);
    expect(server.traffic.at(-1)?.message).toMatchObject({
      method: "tools/call", params: { name: "echo", arguments: { text: "hello" } }
    });
    expect(server.opened).toHaveLength(1);
  });

  it("imports and executes a legacy SSE tool through the tool registry", async () => {
    const server = await legacyServer();
    const [imported] = await importMcpTools(connect(server.url));
    expect(imported?.name).toBe("mcp_echo");
    const registry = new ToolRegistry().register(imported!);
    const execution = await registry.execute("mcp_echo", { callId: "call_echo", text: "bridged" }, {
      runId: "run_sse",
      traceId: "trace_sse",
      agent: { id: "agent_sse", name: "MCP Agent", instructions: "Use MCP tools.", model: "echo" },
      sessionId: "session_sse",
      sandbox: new NoopSandbox(),
      remember: async () => { throw new Error("Unexpected memory access"); },
      learn: async () => undefined
    });
    expect(execution).toMatchObject({ id: "call_echo", ok: true, content: echo("bridged") });
    expect(server.traffic.at(-1)?.message?.params?.arguments).toEqual({ text: "bridged" });
  });

  it("surfaces a JSON-RPC error from a tool call", async () => {
    const server = await legacyServer({ onPost({ session, message }) {
      if (message.method !== "tools/call") return;
      session.send({ id: message.id, error: { code: -32602, message: "fixture refused arguments" } });
      return true;
    } });
    await expect(connect(server.url).callTool("echo", {})).rejects.toThrow("MCP HTTP error (tools/call): fixture refused arguments");
  });

  it("delivers progress for the tool call's progress token", async () => {
    const update = { progress: 1, total: 2, message: "halfway" };
    const server = await legacyServer({ onPost({ session, message }) {
      if (message.method !== "tools/call") return;
      session.send({ method: "notifications/progress", params: { ...update, progressToken: "unrelated-token" } });
      session.send({ method: "notifications/progress", params: { ...update, progressToken: message.params?._meta?.progressToken } });
    } });
    const onProgress = vi.fn();
    await expect(connect(server.url).callTool("echo", { text: "work" }, { onProgress })).resolves.toMatchObject(echo("work"));
    expect(server.traffic.at(-1)?.message?.params?._meta?.progressToken).toEqual(expect.any(String));
    expect(onProgress.mock.calls).toEqual([[update]]);
  });

  it("cancels a pending tool call and sends its request ID to the server", async () => {
    const call = deferred<Post>();
    const cancelled = deferred<Post>();
    const server = await legacyServer({ onPost(post) {
      if (post.message.method === "tools/call") { call.resolve(post); return true; }
      if (post.message.method === "notifications/cancelled") cancelled.resolve(post);
    } });
    const controller = new AbortController();
    const pending = connect(server.url).callTool("echo", {}, { signal: controller.signal });
    const rejection = expect(pending).rejects.toThrow("MCP request was cancelled: tools/call");
    const request = await call.promise;
    controller.abort();

    await rejection;
    const notice = await cancelled.promise;
    expect(notice.session.id).toBe(request.session.id);
    expect(notice.message).toMatchObject({
      jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: request.message.id }
    });
    expect(notice.message).not.toHaveProperty("id");
  });

  it("times out a tool call whose accepted POST has no SSE reply", async () => {
    const server = await legacyServer({ onPost({ message }) {
      if (message.method === "tools/call") return true;
    } });
    const client = connect(server.url, { requestTimeoutMs: 200 });
    await expect(client.callTool("echo", {})).rejects.toThrow("MCP HTTP request timed out.");
    expect(server.steps()).toEqual(["GET", "initialize", "notifications/initialized", "tools/call"]);
  });

  it("rejects a held POST when its SSE stream closes", async () => {
    const posted = deferred<Session>();
    const server = await legacyServer({
      holdPostResponse: ({ session, message }) => {
        if (message.method !== "tools/call") return false;
        posted.resolve(session);
        return true;
      }
    });
    const client = connect(server.url, { requestTimeoutMs: 5_000 });
    const pending = client.callTool("echo", { text: "held" });
    const session = await Promise.race([posted.promise, pending.then(() => {
      throw new Error("Tool call resolved before its POST was held");
    })]);
    const started = performance.now();
    session.end();
    await expect(pending).rejects.toHaveProperty("message", "MCP SSE stream closed.");
    expect(performance.now() - started).toBeLessThan(1_000);
  }, 7_000);

  it("reports a 404 from the stream GET", async () => {
    const server = await legacyServer({ getStatus: 404 });
    await expect(connect(server.url).listTools()).rejects.toThrow("MCP HTTP request failed with status 404.");
    expect(server.steps()).toEqual(["GET"]);
  });

  it("rejects a GET response without an event-stream content type", async () => {
    const server = await legacyServer({ contentType: "text/plain" });
    await expect(connect(server.url).listTools()).rejects.toThrow("MCP SSE stream has an unsupported content type.");
    expect(server.steps()).toEqual(["GET"]);
  });

  it.each([
    { shutdown: "stream EOF", error: "MCP SSE stream closed." },
    { shutdown: "client close", error: "MCP HTTP connection was closed." }
  ])("rejects a waiting request after $shutdown and repeats the handshake", async ({ shutdown, error }) => {
    const waiting = deferred<Session>();
    const server = await legacyServer({ onPost({ message, session }) {
      if (message.method !== "tools/call" || message.params?.arguments?.text !== "wait") return;
      waiting.resolve(session);
      return true;
    } });
    const client = connect(server.url);
    const pending = client.callTool("echo", { text: "wait" });
    const rejection = expect(pending).rejects.toThrow(error);
    const first = await waiting.promise;
    if (shutdown === "stream EOF") first.end();
    else await client.close();
    await rejection;
    await first.closed;

    await expect(client.callTool("echo", { text: "reconnected" })).resolves.toMatchObject(echo("reconnected"));
    expect(server.steps()).toEqual([
      "GET", "initialize", "notifications/initialized", "tools/call",
      "GET", "initialize", "notifications/initialized", "tools/call"
    ]);
    expect(server.opened).toHaveLength(2);
    expect(server.opened[1]?.id).not.toBe(first.id);
    expect(new URL(server.traffic.at(-1)!.path, server.url).searchParams.get("sessionId")).toBe(server.opened[1]?.id);
  });

  it("answers a server ping sent with the endpoint event", async () => {
    const pingReply = deferred<ClientMessage>();
    const server = await legacyServer({
      sendPingWithEndpoint: true,
      onPost({ message }) {
        if (message.id === "same-chunk-ping") pingReply.resolve(message);
      }
    });
    await connect(server.url).listTools();

    await expect(pingReply.promise).resolves.toEqual({ jsonrpc: "2.0", id: "same-chunk-ping", result: {} });
  });

  it("answers a server ping and rejects an unsupported server request", async () => {
    const pingReply = deferred<ClientMessage>();
    const unsupportedReply = deferred<ClientMessage>();
    const server = await legacyServer({ onPost({ message }) {
      if (message.id === "server-ping") pingReply.resolve(message);
      if (message.id === 9000) unsupportedReply.resolve(message);
    } });
    await connect(server.url).listTools();
    const session = server.opened[0]!;
    session.send({ method: "ping", id: "server-ping" });
    session.send({ method: "fixture/unsupported", id: 9000 });

    expect(await pingReply.promise).toEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
    expect(await unsupportedReply.promise).toMatchObject({ jsonrpc: "2.0", id: 9000, error: { code: -32601 } });
  });

  it("invalidates cached discovery and calls onListChanged for tools/list_changed", async () => {
    let lists = 0;
    const server = await legacyServer({ onPost(post) {
      if (post.message.method !== "tools/list") return;
      result(post, { tools: [tool(`tool-${++lists}`)] });
      return true;
    } });
    const changed = deferred<string>();
    const onListChanged = vi.fn((kind: string) => changed.resolve(kind));
    const client = connect(server.url, { cacheToolsList: true, onListChanged });
    const names = async () => (await client.listTools()).map(({ name }) => name);
    expect(await names()).toEqual(["tool-1"]);
    expect(await names()).toEqual(["tool-1"]);
    expect(lists).toBe(1);

    server.opened[0]!.send({ method: "notifications/tools/list_changed" });
    expect(await changed.promise).toBe("tools");
    expect(onListChanged.mock.calls).toEqual([["tools"]]);
    expect(await names()).toEqual(["tool-2"]);
    expect(await names()).toEqual(["tool-2"]);
    expect(lists).toBe(2);
  });

  it("delivers notifications/message to onLog", async () => {
    const log = { level: "info", logger: "legacy-fixture", data: { step: 1 } };
    const server = await legacyServer({ onPost({ session, message }) {
      if (message.method === "tools/call") session.send({ method: "notifications/message", params: log });
    } });
    const onLog = vi.fn();
    await connect(server.url, { onLog }).callTool("echo", { text: "log" });
    expect(onLog.mock.calls).toEqual([[log]]);
  });

  it("sends the Bearer token on the stream GET and message POSTs", async () => {
    const server = await legacyServer();
    await connect(server.url, { authToken: "fixture-bearer" }).listTools();
    expect(server.steps()).toEqual(["GET", "initialize", "notifications/initialized", "tools/list"]);
    expect(server.traffic.map(({ authorization }) => authorization)).toEqual(Array(4).fill("Bearer fixture-bearer"));
  });

  it.each([202, 401])("refreshes the provider token and retries a 401 POST once when the retry returns %i", async (retryStatus) => {
    const server = await legacyServer({ postStatus({ message, authorization }) {
      if (message.method !== "tools/call") return 202;
      return authorization === "Bearer refreshed-token" ? retryStatus : 401;
    } });
    const authTokenProvider = vi.fn(({ reason }: { reason: "initial" | "unauthorized" }) =>
      reason === "initial" ? "initial-token" : "refreshed-token"
    );
    const client = connect(server.url, { authTokenProvider });
    const call = client.callTool("echo", { text: "retry" });
    if (retryStatus === 202) await expect(call).resolves.toMatchObject(echo("retry"));
    else await expect(call).rejects.toThrow("MCP HTTP request failed with status 401.");

    expect(authTokenProvider.mock.calls).toEqual([[{ reason: "initial" }], [{ reason: "unauthorized" }]]);
    expect(server.steps()).toEqual(["GET", "initialize", "notifications/initialized", "tools/call", "tools/call"]);
    expect(server.traffic.map(({ authorization }) => authorization)).toEqual([
      "Bearer initial-token", "Bearer initial-token", "Bearer initial-token", "Bearer initial-token", "Bearer refreshed-token"
    ]);
    expect(server.traffic[4]?.message).toEqual(server.traffic[3]?.message);
    expect(server.traffic[4]?.path).toBe(server.traffic[3]?.path);
  });

  it("drops the connection when a single event exceeds the byte limit", async () => {
    const server = await legacyServer({ onPost(post) {
      if (post.message.method !== "tools/call" || post.message.params?.arguments?.text !== "oversized") return;
      result(post, echo("💬".repeat(120)));
      return true;
    } });
    const client = connect(server.url, { maxResponseBytes: 384 });
    await expect(client.callTool("echo", { text: "oversized" })).rejects.toThrow("MCP HTTP response exceeds the 384-byte limit.");
    await server.opened[0]!.closed;
    await expect(client.callTool("echo", { text: "small" })).resolves.toMatchObject(echo("small"));
    expect(server.opened).toHaveLength(2);
  });

  it("redacts the endpoint session ID echoed in a remote error", async () => {
    const server = await legacyServer({ onPost({ session, message }) {
      if (message.method !== "tools/call") return;
      const query = new URLSearchParams({ sessionId: session.id });
      session.send({ id: message.id, error: { code: -32000, message: `invalid session ${session.id} (${query})` } });
      return true;
    } });
    await expect(connect(server.url).callTool("echo", {})).rejects.toThrow(
      "MCP HTTP error (tools/call): invalid session [REDACTED] (sessionId=[REDACTED])"
    );
  });

  it("redacts a custom header echoed by a remote JSON-RPC error", async () => {
    const secret = "custom-secret-value";
    const server = await legacyServer({ onPost({ session, message, headers }) {
      if (message.method !== "tools/call") return;
      session.send({ id: message.id, error: { code: -32000, message: `credential ${headers["x-auth"]}` } });
      return true;
    } });

    await expect(connect(server.url, { headers: { "x-auth": secret } }).callTool("echo", {})).rejects.toHaveProperty(
      "message", "MCP HTTP error (tools/call): credential [REDACTED]"
    );
  });

  it("preserves the initial auth provider Error object", async () => {
    const failure = new Error("provider fixture failure");
    const authTokenProvider = vi.fn(async () => { throw failure; });
    const server = await legacyServer();

    await expect(connect(server.url, { authTokenProvider }).listTools()).rejects.toBe(failure);
    expect(authTokenProvider.mock.calls).toEqual([[{ reason: "initial" }]]);
    expect(server.traffic).toEqual([]);
  });

  const localUrl = "http://127.0.0.1/sse";
  it.each([
    { invalid: "a non-HTTP URL", options: { url: "file:///sse" }, error: "absolute http or https URL" },
    { invalid: "URL credentials", options: { url: "https://user:password@127.0.0.1/sse" }, error: "without credentials" },
    { invalid: "authQueryParam", options: { url: localUrl, authQueryParam: "access_token" }, error: "does not support authQueryParam" },
    {
      invalid: "authTokenProvider combined with authToken",
      options: { url: localUrl, authTokenProvider: () => "provider-token", authToken: "static-token" },
      error: "authTokenProvider cannot be combined with authToken"
    }
  ])("throws TypeError for $invalid", ({ options, error }) => {
    expect(() => new McpSseClient(options)).toThrow(TypeError);
    expect(() => new McpSseClient(options)).toThrow(error);
  });
});
