// MCP argument completion (`completion/complete`) in both built-in clients, against scripted fake servers: a mocked
// stdio child process (the mcp-elicitation pattern) and an injected HTTP fetch that answers over SSE (the mcp-input-rounds
// pattern). No network, no real process.
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpClient, McpStdioClient, type McpClient } from "./mcp.js";
import type { JsonObject } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

// Structural contract keeps the RED tests collectable before the method exists.
type Ref = { readonly type: "ref/prompt"; readonly name: string } | { readonly type: "ref/resource"; readonly uri: string };
type Complete = (ref: Ref, argument: { readonly name: string; readonly value: string },
  context?: { readonly arguments?: Readonly<Record<string, string>> }) => Promise<unknown>;
interface Wire { id?: number | string; method?: string; params?: JsonObject; result?: unknown }

const UNSUPPORTED = "MCP server does not support completions.";
const INVALID_RESULT = "Invalid MCP completion result.";
const INVALID_REQUEST = "Invalid MCP completion request.";

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

/**
 * A scripted server: `capabilities` is the initialize result's capabilities, or one entry per handshake (the last one repeats);
 * `reply` answers each completion/complete. A stdio client gets a fresh fake child on every spawn.
 */
function harness(kind: "stdio" | "http", reply: (params: JsonObject) => unknown,
  capabilities: JsonObject | readonly JsonObject[] = { completions: {} }, httpOptions: { cacheToolsList?: boolean } = {}) {
  const completions: JsonObject[] = [];
  const perHandshake = Array.isArray(capabilities) ? capabilities : [capabilities];
  let handshakes = 0;
  const answer = (request: Wire): unknown => {
    if (request.method === "initialize") {
      const declared = perHandshake[Math.min(handshakes++, perHandshake.length - 1)];
      return { protocolVersion: "2025-06-18", capabilities: declared, serverInfo: { name: "fixture", version: "1" } };
    }
    if (request.method === "completion/complete") {
      // The clients' own protocol `_meta` rides on every request; the tests check the completion fields.
      const { _meta: _protocol, ...params } = request.params!;
      completions.push(params);
      return reply(params);
    }
    return {};
  };
  let client: McpClient;
  if (kind === "stdio") {
    spawnMock.mockImplementation(() => {
    const stdout = new PassThrough(), stderr = new PassThrough();
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as Wire;
          if (request.id !== undefined && request.method !== undefined) {
            const result = answer(request);
            queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`));
          }
        }
        callback();
      }
    });
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr, exitCode: null, signalCode: null, kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
    });
    return child;
    });
    client = new McpStdioClient({ command: "completion-fixture", requestTimeoutMs: 5_000 });
  } else {
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as Wire;
      if (request.id === undefined) return new Response(null, { status: 202 });
      const result = answer(request);
      const frame = JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      return new Response(`event: message\ndata: ${frame}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, requestTimeoutMs: 5_000, ...httpOptions });
  }
  closers.push(() => client.close?.());
  const complete = ((...args: Parameters<Complete>) =>
    (client as unknown as { complete: Complete }).complete(...args)) as Complete;
  return { client, complete, completions };
}

/** Runs `body` while Object.prototype carries `key`, so a plain property read would see it. */
async function withInherited(key: string, value: unknown, body: () => Promise<void>): Promise<void> {
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
  try { await body(); } finally { delete (Object.prototype as Record<string, unknown>)[key]; }
}

const ok = (completion: unknown) => () => ({ completion });
const prompt = (name = "greet"): Ref => ({ type: "ref/prompt", name });

describe.each(["stdio", "http"] as const)("%s client: completion/complete", (kind) => {
  it("is an McpClient method on the built-in client", () => {
    const { client } = harness(kind, ok({ values: [] }));
    expect(typeof client.complete).toBe("function");
  });

  it("completes a prompt argument with context and returns values, total and hasMore", async () => {
    const { complete, completions } = harness(kind, ok({ values: ["python", "pytorch"], total: 10, hasMore: true }));
    const result = await complete(prompt("code_review"), { name: "language", value: "py" }, { arguments: { framework: "flask" } });
    expect(result).toEqual({ values: ["python", "pytorch"], total: 10, hasMore: true });
    expect(completions).toEqual([{
      ref: { type: "ref/prompt", name: "code_review" },
      argument: { name: "language", value: "py" },
      context: { arguments: { framework: "flask" } }
    }]);
  });

  it("completes a resource template variable without context and returns only the fields the server sent", async () => {
    const { complete, completions } = harness(kind, ok({ values: ["a.txt"] }));
    const result = await complete({ type: "ref/resource", uri: "file:///{path}" }, { name: "path", value: "a" });
    expect(result).toEqual({ values: ["a.txt"] });
    expect(Object.keys(result as object)).toEqual(["values"]);
    expect(completions).toEqual([{ ref: { type: "ref/resource", uri: "file:///{path}" }, argument: { name: "path", value: "a" } }]);
  });

  it("sends only the documented fields, never extra caller keys", async () => {
    const { complete, completions } = harness(kind, ok({ values: [] }));
    const ref = { type: "ref/prompt", name: "p", extra: 1 } as unknown as Ref;
    const argument = { name: "a", value: "v", extra: 2 } as unknown as { name: string; value: string };
    await complete(ref, argument, { arguments: { k: "v" }, extra: 3 } as unknown as { arguments: Record<string, string> });
    expect(completions).toEqual([{ ref: { type: "ref/prompt", name: "p" }, argument: { name: "a", value: "v" }, context: { arguments: { k: "v" } } }]);
  });

  it("refuses with a fixed error when the server did not declare capabilities.completions, sending nothing", async () => {
    const { complete, completions } = harness(kind, ok({ values: ["x"] }), {});
    await expect(complete(prompt(), { name: "a", value: "" })).rejects.toThrow(UNSUPPORTED);
    expect(completions).toEqual([]);
  });

  it("refuses when capabilities.completions is only inherited, not declared", async () => {
    const { complete, completions } = harness(kind, ok({ values: ["x"] }), {});
    await withInherited("completions", {}, async () => {
      await expect(complete(prompt(), { name: "a", value: "" })).rejects.toThrow(UNSUPPORTED);
    });
    expect(completions).toEqual([]);
  });

  it("reads result values from own keys only, never inherited ones", async () => {
    const { complete } = harness(kind, ok({}));
    await withInherited("values", ["x"], async () => {
      await expect(complete(prompt(), { name: "a", value: "" })).rejects.toThrow(INVALID_RESULT);
    });
  });

  it.each(kind === "http" ? [false, true] : [false])("checks the capability again after close() and a new handshake (cacheToolsList %s)",
    async (cacheToolsList) => {
      const { client, complete, completions } = harness(kind, ok({ values: ["x"] }), [{ completions: {} }, {}], { cacheToolsList });
      await expect(complete(prompt(), { name: "a", value: "" })).resolves.toEqual({ values: ["x"] });
      await client.close?.();
      await expect(complete(prompt(), { name: "a", value: "" })).rejects.toThrow(UNSUPPORTED);
      expect(completions).toHaveLength(1);
    });

  it("accepts the caps exactly: 100 values of 1000 characters and total 0", async () => {
    const values = Array.from({ length: 100 }, (_, index) => `${index}`.padEnd(1000, "x"));
    const { complete } = harness(kind, ok({ values, total: 0, hasMore: false }));
    await expect(complete(prompt(), { name: "a", value: "" })).resolves.toEqual({ values, total: 0, hasMore: false });
  });

  const invalid: Array<[string, unknown]> = [
    ["no completion object", undefined],
    ["completion is an array", []],
    ["values missing", {}],
    ["values not an array", { values: "python" }],
    ["a value is not a string", { values: ["ok", 3] }],
    ["a value over 1000 characters", { values: ["x".repeat(1001)] }],
    ["more than 100 values", { values: Array.from({ length: 101 }, () => "v") }],
    ["negative total", { values: [], total: -1 }],
    ["fractional total", { values: [], total: 1.5 }],
    ["string total", { values: [], total: "3" }],
    ["non-boolean hasMore", { values: [], hasMore: "yes" }]
  ];
  it.each(invalid)("throws the fixed invalid-result error when %s", async (_label, completion) => {
    const { complete, completions } = harness(kind, () => completion === undefined ? { other: 1 } : { completion });
    await expect(complete(prompt(), { name: "a", value: "" })).rejects.toThrow(INVALID_RESULT);
    expect(completions).toHaveLength(1);
  });

  it("accepts input at the limits: names of 128 characters and values of 4096", async () => {
    const { complete, completions } = harness(kind, ok({ values: [] }));
    const name = "n".repeat(128), value = "v".repeat(4096);
    await complete(prompt(name), { name, value }, { arguments: { [name]: value } });
    expect(completions).toHaveLength(1);
  });

  const badInputs: Array<[string, Parameters<Complete>]> = [
    ["an empty prompt name", [prompt(""), { name: "a", value: "" }]],
    ["a prompt name over 128 characters", [prompt("p".repeat(129)), { name: "a", value: "" }]],
    ["an unknown ref type", [{ type: "ref/tool", name: "t" } as unknown as Ref, { name: "a", value: "" }]],
    ["a resource ref without a uri", [{ type: "ref/resource" } as unknown as Ref, { name: "a", value: "" }]],
    ["an empty resource uri", [{ type: "ref/resource", uri: "" }, { name: "a", value: "" }]],
    ["an empty argument name", [prompt(), { name: "", value: "" }]],
    ["an argument name over 128 characters", [prompt(), { name: "a".repeat(129), value: "" }]],
    ["an argument value over 4096 characters", [prompt(), { name: "a", value: "v".repeat(4097) }]],
    ["a non-string argument value", [prompt(), { name: "a", value: 3 as unknown as string }]],
    ["an empty context name", [prompt(), { name: "a", value: "" }, { arguments: { "": "v" } }]],
    ["a context name over 128 characters", [prompt(), { name: "a", value: "" }, { arguments: { ["k".repeat(129)]: "v" } }]],
    ["a context value over 4096 characters", [prompt(), { name: "a", value: "" }, { arguments: { k: "v".repeat(4097) } }]],
    ["a non-string context value", [prompt(), { name: "a", value: "" }, { arguments: { k: 1 as unknown as string } }]]
  ];
  it.each(badInputs)("refuses %s with a TypeError before any request", async (_label, args) => {
    const { complete, completions } = harness(kind, ok({ values: [] }));
    await expect(complete(...args)).rejects.toThrow(new TypeError(INVALID_REQUEST));
    expect(completions).toEqual([]);
  });
});
