import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpClient, McpStdioClient, type McpHttpClientOptions, type McpStdioClientOptions } from "./mcp.js";
import type { JsonObject } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

type ListKind = "tools" | "resources" | "prompts";
// Structural contract keeps the tests collectable before the options and methods exist.
interface NotifyOptions {
  readonly onListChanged?: (kind: ListKind) => void;
  readonly onResourceUpdated?: (uri: string) => void;
}
interface Subscribing {
  subscribeResource(uri: unknown): Promise<void>;
  unsubscribeResource(uri: unknown): Promise<void>;
  listTools(): Promise<unknown[]>;
  close(): Promise<void>;
}
interface Wire {
  id?: number | string;
  method?: string;
  params?: JsonObject;
  result?: unknown;
  error?: { code: number; message: string };
}

const SUBSCRIBE = { resources: { subscribe: true } };
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const stdioClients: McpStdioClient[] = [];

function stdioChild(capabilities: JsonObject, writes: Wire[], failOnce: Set<string>) {
  const stdout = new PassThrough(), stderr = new PassThrough();
  const send = (message: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as Wire;
        writes.push(request);
        if (request.id === undefined) continue;
        if (request.method !== undefined && failOnce.delete(request.method)) {
          queueMicrotask(() => send({ id: request.id!, error: { code: -32000, message: "busy" } }));
          continue;
        }
        const result = request.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities, serverInfo: { name: "fixture", version: "1" } }
          : request.method === "tools/list" ? { tools: [{ name: `tool-${writes.filter((w) => w.method === "tools/list").length}` }] }
          : {};
        queueMicrotask(() => send({ id: request.id!, result }));
      }
      callback();
    }
  });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, exitCode: null, signalCode: null,
    kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
  });
  return { child, send };
}

async function openStdio(options: NotifyOptions & { cacheToolsList?: boolean } = {}, capabilities: JsonObject = SUBSCRIBE) {
  const writes: Wire[] = [];
  const failOnce = new Set<string>();
  let current = stdioChild(capabilities, writes, failOnce);
  spawnMock.mockImplementation(() => current.child);
  const client = new McpStdioClient({ command: "notify-fixture", requestTimeoutMs: 5_000, ...options } as McpStdioClientOptions);
  stdioClients.push(client);
  await client.listTools();
  return {
    client: client as unknown as Subscribing, writes,
    send: (message: Wire) => current.send(message),
    /** The next spawn gets a fresh child process. */
    respawn: () => { current = stdioChild(capabilities, writes, failOnce); },
    /** The next request with this method gets a JSON-RPC error. */
    failOnce: (method: string) => failOnce.add(method),
    methods: () => writes.map((w) => w.method)
  };
}

const sse = (frames: readonly object[]) => new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } });

function openHttp(options: NotifyOptions & { cacheToolsList?: boolean } = {}, capabilities: JsonObject = SUBSCRIBE) {
  const calls: Wire[] = [];
  let notifications: object[] = [];
  let lists = 0;
  let hold: { method: string; release: Promise<void>; frames: object[] } | undefined;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const message = JSON.parse(String(init?.body)) as Wire;
    calls.push(message);
    const { id, method } = message;
    const held = hold?.method === method ? hold : undefined;
    if (held) { hold = undefined; await held.release; }
    if (held && method !== "initialize") {
      return sse([...held.frames.map((frame) => ({ jsonrpc: "2.0", ...frame })), { jsonrpc: "2.0", id, result: { prompts: [] } }]);
    }
    if (method?.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (method === "initialize") {
      return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities, serverInfo: { name: "f", version: "1" } } });
    }
    if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: `tool-${++lists}` }] } });
    if (method === "tools/call") {
      const frames = notifications;
      notifications = [];
      return sse([...frames, { jsonrpc: "2.0", id, result: { content: [] } }]);
    }
    return Response.json({ jsonrpc: "2.0", id, result: {} });
  };
  const client = new McpHttpClient({ url: "https://fixture.invalid/mcp", fetch, ...options } as McpHttpClientOptions);
  return {
    client: client as unknown as Subscribing & McpHttpClient, calls,
    /** Delivers the given notification frames ahead of the next tools/call reply. */
    async deliver(...frames: object[]) {
      notifications = frames.map((frame) => ({ jsonrpc: "2.0", ...frame }));
      await client.callTool("signal", {});
    },
    methods: () => calls.map((w) => w.method),
    /** Holds the next request with this method until release(); a non-initialize one then answers over SSE with frames first. */
    hold(method: string, ...frames: object[]) {
      let release!: () => void;
      hold = { method, release: new Promise<void>((resolve) => { release = resolve; }), frames };
      return release;
    }
  };
}

const listChanged = (kind: ListKind) => ({ method: `notifications/${kind}/list_changed` });
const updated = (uri: string) => ({ method: "notifications/resources/updated", params: { uri } });

afterEach(async () => {
  for (const client of stdioClients.splice(0)) await client.close();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

describe("McpStdioClient list_changed and resource subscriptions", () => {
  it("reports each list_changed kind to onListChanged, and tools still invalidate the cached list", async () => {
    const kinds: ListKind[] = [];
    const fixture = await openStdio({ cacheToolsList: true, onListChanged: (kind) => kinds.push(kind) });
    await fixture.client.listTools();
    expect(fixture.methods().filter((m) => m === "tools/list")).toHaveLength(1);
    for (const kind of ["tools", "resources", "prompts"] as const) fixture.send(listChanged(kind));
    await flush();
    expect(kinds).toEqual(["tools", "resources", "prompts"]);
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-2" }]);
    expect(fixture.methods().filter((m) => m === "tools/list")).toHaveLength(2);
  });

  it("ignores resources and prompts list_changed without the option, and keeps tools invalidation", async () => {
    const fixture = await openStdio({ cacheToolsList: true });
    fixture.send(listChanged("resources"));
    fixture.send(listChanged("prompts"));
    await flush();
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-1" }]);
    fixture.send(listChanged("tools"));
    await flush();
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-2" }]);
  });

  it("refuses to subscribe when the server did not declare resources.subscribe", async () => {
    for (const capabilities of [{}, { resources: {} }, { resources: { subscribe: "yes" } }] as JsonObject[]) {
      const fixture = await openStdio({ onResourceUpdated: () => undefined }, capabilities);
      await expect(fixture.client.subscribeResource("file:///a")).rejects.toThrow("MCP server does not support resource subscriptions.");
      expect(fixture.methods()).not.toContain("resources/subscribe");
      await fixture.client.close();
    }
  });

  it("subscribes, delivers updates only for subscribed URIs, and unsubscribes", async () => {
    const seen: string[] = [];
    const fixture = await openStdio({ onResourceUpdated: (uri) => seen.push(uri) });
    await fixture.client.subscribeResource("file:///a");
    expect(fixture.writes.find((w) => w.method === "resources/subscribe")?.params?.uri).toBe("file:///a");
    fixture.send(updated("file:///a"));
    fixture.send(updated("file:///b"));
    fixture.send({ method: "notifications/resources/updated", params: { uri: 7 } as unknown as JsonObject });
    await flush();
    expect(seen).toEqual(["file:///a"]);
    await fixture.client.unsubscribeResource("file:///a");
    expect(fixture.writes.find((w) => w.method === "resources/unsubscribe")?.params?.uri).toBe("file:///a");
    fixture.send(updated("file:///a"));
    await flush();
    expect(seen).toEqual(["file:///a"]);
  });

  it("validates the URI before any request", async () => {
    const fixture = await openStdio({ onResourceUpdated: () => undefined });
    for (const uri of [7, undefined, "", "x".repeat(2049)]) {
      await expect(fixture.client.subscribeResource(uri)).rejects.toThrow(TypeError);
      await expect(fixture.client.unsubscribeResource(uri)).rejects.toThrow(TypeError);
    }
    expect(fixture.methods()).not.toContain("resources/subscribe");
    await expect(fixture.client.subscribeResource(`file:///${"x".repeat(2040)}`)).resolves.toBeUndefined();
  });

  it("catches and drops a throwing callback", async () => {
    const onListChanged = vi.fn(() => { throw new Error("listener failed"); });
    const onResourceUpdated = vi.fn(() => { throw new Error("listener failed"); });
    const fixture = await openStdio({ onListChanged, onResourceUpdated });
    await fixture.client.subscribeResource("file:///a");
    fixture.send(listChanged("resources"));
    fixture.send(updated("file:///a"));
    fixture.send(listChanged("prompts"));
    await flush();
    expect(onListChanged.mock.calls).toEqual([["resources"], ["prompts"]]);
    expect(onResourceUpdated.mock.calls).toEqual([["file:///a"]]);
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-2" }]);
  });

  it("keeps a URI that a concurrent or later subscribe tracks when an earlier attempt fails", async () => {
    const seen: string[] = [];
    const fixture = await openStdio({ onResourceUpdated: (uri) => seen.push(uri) });
    fixture.failOnce("resources/subscribe");
    const results = await Promise.allSettled([fixture.client.subscribeResource("file:///a"), fixture.client.subscribeResource("file:///a")]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    fixture.send(updated("file:///a"));
    await flush();
    expect(seen).toEqual(["file:///a"]);
    // A lone failed attempt leaves nothing tracked.
    fixture.failOnce("resources/subscribe");
    await expect(fixture.client.subscribeResource("file:///b")).rejects.toThrow("busy");
    fixture.send(updated("file:///b"));
    await flush();
    expect(seen).toEqual(["file:///a"]);
  });

  it("drops subscriptions on close and on child loss", async () => {
    const seen: string[] = [];
    const fixture = await openStdio({ onResourceUpdated: (uri) => seen.push(uri) });
    await fixture.client.subscribeResource("file:///a");
    await fixture.client.close();
    fixture.respawn();
    await fixture.client.listTools();
    fixture.send(updated("file:///a"));
    await flush();
    expect(seen).toEqual([]);
    await fixture.client.subscribeResource("file:///b");
    fixture.respawn();
    const lost = spawnMock.mock.results.at(-1)!.value as EventEmitter;
    lost.emit("exit", 1, null);
    await fixture.client.listTools();
    fixture.send(updated("file:///b"));
    await flush();
    expect(seen).toEqual([]);
    // A dropped subscription is not sent to the server again.
    const before = fixture.methods().filter((m) => m === "resources/unsubscribe").length;
    await fixture.client.unsubscribeResource("file:///b");
    expect(fixture.methods().filter((m) => m === "resources/unsubscribe")).toHaveLength(before);
  });
});

describe("McpHttpClient list_changed and resource subscriptions", () => {
  it("reports each list_changed kind from an SSE reply, and tools still invalidate the cached list", async () => {
    const kinds: ListKind[] = [];
    const fixture = openHttp({ cacheToolsList: true, onListChanged: (kind) => kinds.push(kind) });
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-1" }]);
    await fixture.deliver(listChanged("tools"), listChanged("resources"), listChanged("prompts"));
    expect(kinds).toEqual(["tools", "resources", "prompts"]);
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-2" }]);
  });

  it("refuses to subscribe when the server did not declare resources.subscribe", async () => {
    const fixture = openHttp({ onResourceUpdated: () => undefined }, {});
    await expect(fixture.client.subscribeResource("file:///a")).rejects.toThrow("MCP server does not support resource subscriptions.");
    expect(fixture.methods()).not.toContain("resources/subscribe");
    await expect(fixture.client.subscribeResource("x".repeat(2049))).rejects.toThrow(TypeError);
  });

  it("subscribes, delivers updates only for subscribed URIs, and unsubscribes", async () => {
    const seen: string[] = [];
    const fixture = openHttp({ onResourceUpdated: (uri) => seen.push(uri) });
    await fixture.client.subscribeResource("file:///a");
    expect(fixture.calls.find((w) => w.method === "resources/subscribe")?.params?.uri).toBe("file:///a");
    await fixture.deliver(updated("file:///a"), updated("file:///b"));
    expect(seen).toEqual(["file:///a"]);
    await fixture.client.unsubscribeResource("file:///a");
    expect(fixture.calls.find((w) => w.method === "resources/unsubscribe")?.params?.uri).toBe("file:///a");
    await fixture.deliver(updated("file:///a"));
    expect(seen).toEqual(["file:///a"]);
  });

  it("catches and drops a throwing callback", async () => {
    const onListChanged = vi.fn(() => { throw new Error("listener failed"); });
    const onResourceUpdated = vi.fn(() => { throw new Error("listener failed"); });
    const fixture = openHttp({ onListChanged, onResourceUpdated });
    await fixture.client.subscribeResource("file:///a");
    await expect(fixture.deliver(listChanged("prompts"), updated("file:///a"), listChanged("resources"))).resolves.toBeUndefined();
    expect(onListChanged.mock.calls).toEqual([["prompts"], ["resources"]]);
    expect(onResourceUpdated.mock.calls).toEqual([["file:///a"]]);
  });

  it("reports list_changed without cacheToolsList, and leaves tools uncached", async () => {
    const kinds: ListKind[] = [];
    const fixture = openHttp({ onListChanged: (kind) => kinds.push(kind) });
    await fixture.deliver(listChanged("resources"), listChanged("tools"));
    expect(kinds).toEqual(["resources", "tools"]);
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-1" }]);
    expect(await fixture.client.listTools()).toEqual([{ name: "tool-2" }]);
  });

  it.each([false, true])("never reports events of a reply sent before close() (cacheToolsList=%s)", async (cacheToolsList) => {
    const seen: string[] = [];
    const kinds: ListKind[] = [];
    const fixture = openHttp({ cacheToolsList, onResourceUpdated: (uri) => seen.push(uri), onListChanged: (kind) => kinds.push(kind) });
    await fixture.client.listTools();
    const release = fixture.hold("prompts/list", updated("file:///a"), listChanged("prompts"));
    const old = fixture.client.listPrompts().catch(() => undefined);
    await flush();
    await fixture.client.close();
    await fixture.client.subscribeResource("file:///a");
    release();
    await old;
    expect(seen).toEqual([]);
    expect(kinds).toEqual([]);
    await fixture.deliver(updated("file:///a"));
    expect(seen).toEqual(["file:///a"]);
  });

  it("still knows the server's capabilities after close() races the handshake", async () => {
    const fixture = openHttp({ onResourceUpdated: () => undefined });
    const release = fixture.hold("initialize");
    const first = fixture.client.listTools();
    await flush();
    await fixture.client.close();
    release();
    await expect(first).rejects.toThrow("MCP HTTP connection was closed.");
    await expect(fixture.client.subscribeResource("file:///a")).resolves.toBeUndefined();
  });

  it("drops subscriptions on close", async () => {
    const seen: string[] = [];
    const fixture = openHttp({ onResourceUpdated: (uri) => seen.push(uri) });
    await fixture.client.subscribeResource("file:///a");
    await fixture.client.close();
    await fixture.deliver(updated("file:///a"));
    expect(seen).toEqual([]);
  });
});
