import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpStdioClient, type McpStdioClientOptions } from "./mcp.js";
import type { JsonObject } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

// Structural contract keeps these tests collectable before the option exists.
interface Root { readonly uri: string; readonly name?: string }
interface Roots { readonly list: () => readonly Root[] | Promise<readonly Root[]> }
interface RootsClient { notifyRootsChanged(): void }
interface Wire {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

const REFUSED = { code: -32603, message: "MCP roots request refused." };
const clients: McpStdioClient[] = [];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

async function open(roots?: Roots) {
  const writes: Wire[] = [];
  const stdout = new PassThrough(), stderr = new PassThrough();
  const send = (message: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const request = JSON.parse(chunk.toString("utf8")) as Wire;
      writes.push(request);
      if (request.method === "initialize") {
        queueMicrotask(() => send({ id: request.id!, result: {
          protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" }
        } }));
      } else if (request.method === "tools/list") {
        queueMicrotask(() => send({ id: request.id!, result: { tools: [] } }));
      }
      callback();
    }
  });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, exitCode: null, signalCode: null,
    kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
  });
  spawnMock.mockReturnValueOnce(child);
  const options = { command: "roots-fixture", requestTimeoutMs: 5_000, ...(roots ? { roots } : {}) } as McpStdioClientOptions;
  const client = new McpStdioClient(options);
  clients.push(client);
  await client.listTools();
  const reply = (id: string | number) => writes.find((item) => item.id === id && item.method === undefined);
  return {
    client, writes, send, reply,
    capabilities: (writes.find((item) => item.method === "initialize")?.params as JsonObject)?.capabilities,
    notifications: () => writes.filter((item) => item.method === "notifications/roots/list_changed"),
    async listRoots(id: string | number = "roots") {
      send({ id, method: "roots/list", params: {} });
      await flush();
      await flush();
      return reply(id);
    }
  };
}

const many = (count: number): Root[] => Array.from({ length: count }, (_, index) => ({ uri: `file:///work/r${index}` }));

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

describe("MCP stdio opt-in roots", () => {
  it("declares no roots capability and refuses roots/list without the opt-in", async () => {
    const fixture = await open();
    expect(fixture.capabilities).toEqual({});
    expect((await fixture.listRoots())?.error?.code).toBe(-32601);
  });

  it("declares roots with listChanged only when roots are given", async () => {
    const fixture = await open({ list: () => [] });
    expect(fixture.capabilities).toEqual({ roots: { listChanged: true } });
  });

  it("answers roots/list with the listed roots, sync or async", async () => {
    const roots: Root[] = [{ uri: "file:///home/alice/project", name: "project" }, { uri: "file:///tmp/scratch" }];
    const list = vi.fn(async () => roots);
    const fixture = await open({ list });
    expect(await fixture.listRoots(7)).toEqual({ jsonrpc: "2.0", id: 7, result: { roots } });
    expect(list).toHaveBeenCalledOnce();

    const sync = await open({ list: () => [{ uri: "file:///srv/data" }] });
    expect((await sync.listRoots())?.result).toEqual({ roots: [{ uri: "file:///srv/data" }] });
  });

  it("answers with own uri and name fields only", async () => {
    const extra = { uri: "file:///a", name: "a", secret: "do-not-send" } as Root;
    const fixture = await open({ list: () => [extra] });
    expect((await fixture.listRoots())?.result).toEqual({ roots: [{ uri: "file:///a", name: "a" }] });
  });

  it("leaves out a name inherited from the prototype", async () => {
    const root = Object.assign(Object.create({ name: "inherited" }) as Root, { uri: "file:///a" });
    const fixture = await open({ list: () => [root] });
    expect((await fixture.listRoots())?.result).toEqual({ roots: [{ uri: "file:///a" }] });
  });

  it("reads only the array's own indexed roots, whatever its iterator yields", async () => {
    const roots = Object.assign([{ uri: "file:///a" }], {
      *[Symbol.iterator]() { for (let index = 0; index < 65; index++) yield { uri: `file:///x${index}` }; }
    });
    const fixture = await open({ list: () => roots });
    expect((await fixture.listRoots())?.result).toEqual({ roots: [{ uri: "file:///a" }] });
  });

  it("accepts exactly 64 roots and a 256-character name", async () => {
    const fixture = await open({ list: () => [...many(63), { uri: "file:///last", name: "n".repeat(256) }] });
    const answer = await fixture.listRoots();
    expect((answer?.result as { roots: Root[] }).roots).toHaveLength(64);
  });

  it.each([
    ["an http URI", [{ uri: "http://example.com/project" }]],
    ["a relative path", [{ uri: "project/src" }]],
    ["an absolute path without a scheme", [{ uri: "/home/alice/project" }]],
    ["a file URI with a query", [{ uri: "file:///home/alice?x=1" }]],
    ["a file URI with an empty query", [{ uri: "file:///home/alice?" }]],
    ["a file URI with a fragment", [{ uri: "file:///home/alice#top" }]],
    ["a file URI without the authority slashes", [{ uri: "file:home/ada" }]],
    ["a non-string uri", [{ uri: 42 as unknown as string }]],
    ["a name of 257 characters", [{ uri: "file:///a", name: "n".repeat(257) }]],
    ["a non-string name", [{ uri: "file:///a", name: 1 as unknown as string }]],
    ["more than 64 roots", many(65)],
    ["a non-array list", { roots: [] } as unknown as Root[]],
    ["a null entry", [null as unknown as Root]],
    ["a uri inherited from the prototype", [Object.create({ uri: "file:///etc" }) as Root]],
    ["a sparse list", [, { uri: "file:///a" }] as unknown as Root[]]
  ])("refuses %s with -32603 and a fixed message", async (_label, roots) => {
    const fixture = await open({ list: () => roots });
    expect((await fixture.listRoots())?.error).toEqual(REFUSED);
  });

  it("refuses a throwing or rejecting list() without leaking its error text", async () => {
    const throwing = await open({ list: () => { throw new Error("secret path /home/alice/.ssh"); } });
    const thrown = await throwing.listRoots();
    expect(thrown?.error).toEqual(REFUSED);
    expect(JSON.stringify(thrown)).not.toContain("secret");

    const rejecting = await open({ list: async () => { throw new Error("secret token"); } });
    const rejected = await rejecting.listRoots();
    expect(rejected?.error).toEqual(REFUSED);
    expect(JSON.stringify(rejected)).not.toContain("secret");
  });

  it("sends notifications/roots/list_changed only when roots are given", async () => {
    const opted = await open({ list: () => [] });
    (opted.client as unknown as RootsClient).notifyRootsChanged();
    expect(opted.notifications()).toEqual([
      expect.objectContaining({ method: "notifications/roots/list_changed" })
    ]);
    expect(opted.notifications()[0]).not.toHaveProperty("id");

    const plain = await open();
    (plain.client as unknown as RootsClient).notifyRootsChanged();
    expect(plain.notifications()).toEqual([]);
  });

  it("notifyRootsChanged before the first request starts nothing", async () => {
    spawnMock.mockReset();
    const client = new McpStdioClient({ command: "roots-fixture", roots: { list: () => [] } } as McpStdioClientOptions);
    clients.push(client);
    expect(() => (client as unknown as RootsClient).notifyRootsChanged()).not.toThrow();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
