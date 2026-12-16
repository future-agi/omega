// Stateless MCP input rounds (`resultType: "input_required"`) in both built-in clients, against scripted fake
// servers: a mocked stdio child process and an injected HTTP fetch. No network, no real process.
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpClient, McpStdioClient, type McpCallToolOptions, type McpClient } from "./mcp.js";
import type { JsonObject } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

// Structural contracts keep the RED tests collectable before the options exist.
type Answer = { readonly action: "accept"; readonly content: Readonly<JsonObject> } | { readonly action: "decline" | "cancel" };
interface Elicitation {
  readonly ask: (request: { readonly message: string; readonly requestedSchema: Readonly<JsonObject> },
    context: { readonly server: string; readonly signal: AbortSignal }) => Promise<Answer>;
}
type RoundOptions = McpCallToolOptions & {
  readonly inputRequired?: "ask" | "return";
  readonly resume?: { readonly requestState: string; readonly inputResponses: Readonly<Record<string, Answer>> };
  readonly _meta?: JsonObject;
};
type Call = (name: string, args: JsonObject, options?: RoundOptions) => Promise<JsonObject>;
type Script = (params: JsonObject, index: number) => JsonObject;
interface Wire { id?: number | string; method?: string; params?: JsonObject; result?: unknown }

const CAPABILITY = "io.modelcontextprotocol/clientCapabilities";
const NEEDS_INPUT = { isError: true, content: [{ type: "text", text: "The MCP server needs input that this client cannot collect." }] };
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const schema = (): JsonObject => ({ type: "object", properties: { name: { type: "string", minLength: 1 }, age: { type: "integer", minimum: 0 } }, required: ["name"] });
const form = (message = "Who are you?", requestedSchema: JsonObject = schema()): JsonObject =>
  ({ method: "elicitation/create", params: { mode: "form", message, requestedSchema } });
const inputRequired = (requests: JsonObject = { who: form() }, requestState = "state-1"): JsonObject =>
  ({ resultType: "input_required", inputRequests: requests, requestState });
const done = (text = "done"): JsonObject => ({ content: [{ type: "text", text }] });

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

const HANG = "hang" as const;

/** A scripted server over one transport; records every tools/call params and notifications/cancelled params. A script may answer
 * HANG: the call never gets a reply (HTTP: until its fetch is aborted). `spawnNext` queues a fresh stdio child for a respawn. */
async function harness(kind: "stdio" | "http", script: Script | ((params: JsonObject, index: number) => JsonObject | typeof HANG),
  elicitation?: Elicitation, url = "https://mcp.example/mcp") {
  const calls: JsonObject[] = [], cancels: JsonObject[] = [], ids: Array<number | string> = [];
  const answer = (request: Wire): unknown => {
    if (request.method === "initialize") return { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } };
    if (request.method === "tools/list") return { tools: [] };
    if (request.method === "tools/call") { calls.push(request.params!); ids.push(request.id!); return script(request.params!, calls.length - 1); }
    return undefined;
  };
  const children: Array<EventEmitter & { received: Wire[] }> = [];
  const spawnNext = () => {
    const stdout = new PassThrough(), stderr = new PassThrough(), received: Wire[] = [];
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as Wire;
          received.push(request);
          if (request.method === "notifications/cancelled") cancels.push(request.params!);
          if (request.id !== undefined && request.method !== undefined) {
            const result = answer(request);
            if (result !== HANG) queueMicrotask(() => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`));
          }
        }
        callback();
      }
    });
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr, exitCode: null, signalCode: null, received, kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
    });
    children.push(child);
    spawnMock.mockReturnValueOnce(child);
    return child;
  };
  let client: McpClient;
  if (kind === "stdio") {
    spawnNext();
    client = new McpStdioClient({ command: "rounds-fixture", requestTimeoutMs: 5_000, ...(elicitation ? { elicitation } : {}) });
  } else {
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as Wire;
      if (request.method === "notifications/cancelled") cancels.push(request.params!);
      if (request.id === undefined) return new Response(null, { status: 202 });
      const result = answer(request);
      if (result === HANG) return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    }) as unknown as typeof fetch;
    client = new McpHttpClient({ url, fetch: fetchImpl, requestTimeoutMs: 5_000,
      ...(elicitation ? { elicitation } : {}) } as ConstructorParameters<typeof McpHttpClient>[0]);
  }
  closers.push(() => client.close?.());
  const call = client.callTool.bind(client) as unknown as Call;
  return { client, call, calls, cancels, ids, children, spawnNext };
}

/** An answer that settles and then runs `next` once the client has checked that ask (two microtasks later: after the race over the
 * ask settles and the ask's own abort check ran) and before the client goes on to the next key or the resend. */
function answerThen(answer: Answer, next: () => void): Promise<Answer> {
  return { then(resolve: (value: Answer) => void) { resolve(answer); queueMicrotask(() => queueMicrotask(next)); } } as unknown as Promise<Answer>;
}

/** The round fields of one recorded tools/call. */
const rounds = (params: JsonObject) => ({ requestState: params.requestState, inputResponses: params.inputResponses });

describe.each(["stdio", "http"] as const)("%s client: stateless input rounds", (kind) => {
  it("ask mode answers one round and resends once with the server's requestState and the answers", async () => {
    const asked: unknown[] = [];
    const { call, calls } = await harness(kind, (_params, index) => index === 0 ? inputRequired() : done(), {
      ask: async (request, context) => { asked.push({ request, server: typeof context.server }); return { action: "accept", content: { name: "Ada", age: 3 } }; }
    });
    expect(await call("profile", { id: 1 })).toEqual(done());
    expect(asked).toEqual([{ request: { message: "Who are you?", requestedSchema: schema() }, server: "string" }]);
    expect(calls).toHaveLength(2);
    // Exactly the first call's params plus the round's two fields (lens P2-3): no extra param or _meta on a resend.
    expect(calls[1]).toEqual({ ...calls[0], requestState: "state-1", inputResponses: { who: { action: "accept", content: { name: "Ada", age: 3 } } } });
    expect(Object.hasOwn(calls[0]!, "requestState")).toBe(false);
  });

  it("ask mode runs two rounds, asking each key in order and threading each round's requestState", async () => {
    const order: string[] = [];
    const { call, calls } = await harness(kind, (_params, index) => [
      inputRequired({ first: form("one?"), second: form("two?") }, "s1"), inputRequired({ third: form("three?") }, "s2"), done()
    ][index]!, { ask: async (request) => { order.push(request.message); return { action: "accept", content: { name: request.message } }; } });
    expect(await call("t", {})).toEqual(done());
    expect(order).toEqual(["one?", "two?", "three?"]);
    expect(calls.map(rounds)).toEqual([
      { requestState: undefined, inputResponses: undefined },
      { requestState: "s1", inputResponses: { first: { action: "accept", content: { name: "one?" } }, second: { action: "accept", content: { name: "two?" } } } },
      { requestState: "s2", inputResponses: { third: { action: "accept", content: { name: "three?" } } } }
    ]);
  });

  it("allows four input rounds and throws on a fifth", async () => {
    const four = await harness(kind, (_params, index) => index < 4 ? inputRequired(undefined, `s${index}`) : done(),
      { ask: async () => ({ action: "decline" }) });
    expect(await four.call("t", {})).toEqual(done());
    expect(four.calls).toHaveLength(5);
    const endless = await harness(kind, (_params, index) => inputRequired(undefined, `s${index}`), { ask: async () => ({ action: "decline" }) });
    await expect(endless.call("t", {})).rejects.toThrow("MCP server kept asking for input.");
    expect(endless.calls).toHaveLength(5);
  });

  it("forwards decline and cancel answers, and turns an invalid or rejected answer into cancel", async () => {
    const answers: Array<Answer | Error | JsonObject> = [
      { action: "decline" }, { action: "cancel" }, { action: "accept", content: { name: "" } },
      { action: "accept", content: { name: "x", extra: true } }, { action: "maybe" }, new Error("person left")
    ];
    const keys = answers.map((_answer, index) => `k${index}`);
    const { call, calls } = await harness(kind, (_params, index) => index === 0 ? inputRequired(Object.fromEntries(keys.map((key) => [key, form()]))) : done(), {
      ask: async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next as Answer; }
    });
    expect(await call("t", {})).toEqual(done());
    expect(calls[1]!.inputResponses).toEqual({
      k0: { action: "decline" }, k1: { action: "cancel" }, k2: { action: "cancel" }, k3: { action: "cancel" }, k4: { action: "cancel" }, k5: { action: "cancel" }
    });
  });

  const nine = Object.fromEntries(Array.from({ length: 9 }, (_value, index) => [`k${index}`, form()]));
  it.each([
    ["non-object inputRequests", inputRequired([] as unknown as JsonObject)],
    ["string inputRequests", { ...inputRequired(), inputRequests: "who" }],
    ["zero keys", inputRequired({})],
    ["nine keys", inputRequired(nine)],
    ["an overlong key", inputRequired({ ["k".repeat(129)]: form() })],
    ["url mode", inputRequired({ who: { method: "elicitation/create", params: { mode: "url", message: "Open", url: "https://example.test", elicitationId: "e" } } })],
    ["another method", inputRequired({ who: { method: "sampling/createMessage", params: (form().params as JsonObject) } })],
    ["a nested schema", inputRequired({ who: form("Nested?", { type: "object", properties: { address: { type: "object", properties: {} } } }) })],
    ["a missing requestState", { resultType: "input_required", inputRequests: { who: form() } }],
    ["an empty requestState", inputRequired(undefined, "")],
    ["an oversize requestState", inputRequired(undefined, "s".repeat(16_385))]
  ])("refuses %s without asking, in ask and return modes", async (_label, result) => {
    for (const inputRequiredMode of ["ask", "return"] as const) {
      const ask = vi.fn(async (): Promise<Answer> => ({ action: "decline" }));
      const { call } = await harness(kind, () => result, { ask });
      await expect(call("t", {}, { inputRequired: inputRequiredMode })).rejects.toThrow("Invalid MCP input_required result.");
      expect(ask).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["an empty key", inputRequired({ "": form() })],
    ["a numeric requestState", { ...inputRequired(), requestState: 12345 }],
    ["an entry with an extra field", inputRequired({ who: { ...form(), extra: true } })]
  ])("refuses %s without asking, in ask and return modes (lens P2-1)", async (_label, result) => {
    for (const inputRequiredMode of ["ask", "return"] as const) {
      const ask = vi.fn(async (): Promise<Answer> => ({ action: "decline" }));
      const { call } = await harness(kind, () => result, { ask });
      await expect(call("t", {}, { inputRequired: inputRequiredMode })).rejects.toThrow("Invalid MCP input_required result.");
      expect(ask).not.toHaveBeenCalled();
    }
  });

  it("accepts exactly 8 keys of 128 characters and a 16384-character requestState, frozen throughout (lens P2-1, P3-1)", async () => {
    const keys = Array.from({ length: 8 }, (_value, index) => String(index).padEnd(128, "k"));
    const state = "s".repeat(16_384);
    const { call } = await harness(kind, () => inputRequired(Object.fromEntries(keys.map((key) => [key, form()])), state), { ask: async () => ({ action: "decline" }) });
    const result = await call("t", {}, { inputRequired: "return" });
    expect(Object.keys(result.inputRequests as JsonObject)).toEqual(keys);
    expect(result.requestState).toBe(state);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.inputRequests)).toBe(true);
    for (const entry of Object.values(result.inputRequests as Record<string, JsonObject>)) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.params)).toBe(true);
    }
  });

  it("a complete result resolves unchanged; an unknown resultType rejects (lens P2-2)", async () => {
    const complete = { resultType: "complete", content: [{ type: "text", text: "ok" }] };
    const ok = await harness(kind, () => complete, { ask: async () => ({ action: "decline" }) });
    expect(await ok.call("t", {})).toEqual(complete);
    for (const mode of ["ask", "return"] as const) {
      const odd = await harness(kind, () => ({ resultType: "streaming", content: [] }), { ask: async () => ({ action: "decline" }) });
      await expect(odd.call("t", {}, { inputRequired: mode })).rejects.toThrow("Unsupported MCP tools/call resultType.");
    }
  });

  it("refuses inputRequests whose keys are only inherited", async () => {
    const ask = vi.fn(async (): Promise<Answer> => ({ action: "decline" }));
    const { call } = await harness(kind, () => inputRequired({ marker: true }), { ask });
    // JSON on the wire cannot carry a prototype, so swap the parsed object for one with inherited keys only.
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      const value = parse(text) as { result?: { inputRequests?: unknown } } | null;
      if (value?.result?.inputRequests !== undefined) value.result.inputRequests = Object.create({ who: form() });
      return value;
    });
    await expect(call("t", {})).rejects.toThrow("Invalid MCP input_required result.");
    expect(ask).not.toHaveBeenCalled();
  });

  it("return mode yields the typed result and resume resends exactly its requestState and answers with the same name, arguments and _meta", async () => {
    const ask = vi.fn(async (): Promise<Answer> => ({ action: "decline" }));
    const { call, calls } = await harness(kind, (_params, index) => index === 0 ? inputRequired(undefined, "opaque{\"not\":parsed}") : done(), { ask });
    const first = await call("book", { seat: "4A" }, { inputRequired: "return", _meta: { trace: "t1" } });
    expect(first).toEqual(inputRequired(undefined, "opaque{\"not\":parsed}"));
    expect(Object.isFrozen(first.inputRequests)).toBe(true);
    const inputResponses = { who: { action: "accept", content: { name: "Ada" } } } as const;
    expect(await call("book", { seat: "4A" }, { inputRequired: "return", _meta: { trace: "t1" },
      resume: { requestState: first.requestState as string, inputResponses } })).toEqual(done());
    expect(ask).not.toHaveBeenCalled();
    expect(calls[1]).toEqual({ ...calls[0], requestState: "opaque{\"not\":parsed}", inputResponses });
    expect((calls[1]!._meta as JsonObject).trace).toBe("t1");
  });

  it("without the opt-in an input_required result is an error result, never a success; return mode still yields it", async () => {
    const { call, calls } = await harness(kind, () => inputRequired());
    expect(await call("t", {})).toEqual(NEEDS_INPUT);
    expect(await call("t", {}, { inputRequired: "ask" })).toEqual(NEEDS_INPUT);
    expect(await call("t", {}, { inputRequired: "return" })).toEqual(inputRequired());
    expect(calls).toHaveLength(3);
  });

  it("declares the form capability in _meta only when opted in, merged with the caller's _meta", async () => {
    const plain = await harness(kind, () => done());
    await plain.call("t", {}, { _meta: { trace: "t1" } });
    expect(Object.hasOwn(plain.calls[0]!._meta as JsonObject, CAPABILITY)).toBe(false);
    expect((plain.calls[0]!._meta as JsonObject).trace).toBe("t1");
    const opted = await harness(kind, () => done(), { ask: async () => ({ action: "decline" }) });
    await opted.call("t", {}, { _meta: { trace: "t2" } });
    await opted.call("t", {});
    expect(opted.calls[0]!._meta).toMatchObject({ trace: "t2", [CAPABILITY]: { elicitation: { form: {} } } });
    expect(opted.calls[1]!._meta).toMatchObject({ [CAPABILITY]: { elicitation: { form: {} } } });
  });

  it("the client's capability wins over a caller _meta entry of the same key (lens P3-2)", async () => {
    const { call, calls } = await harness(kind, () => done(), { ask: async () => ({ action: "decline" }) });
    await call("t", {}, { _meta: { [CAPABILITY]: { sampling: {} }, trace: "t3" } });
    expect((calls[0]!._meta as JsonObject)[CAPABILITY]).toEqual({ elicitation: { form: {} } });
    expect((calls[0]!._meta as JsonObject).trace).toBe("t3");
  });

  it("ask mode sends a caller's resume first, and each later round carries only its own answers (lens P3-3)", async () => {
    const { call, calls } = await harness(kind, (_params, index) => index === 0 ? inputRequired({ second: form("two?") }, "s1") : done(),
      { ask: async (request) => ({ action: "accept", content: { name: request.message } }) });
    const resume = { requestState: "s0", inputResponses: { first: { action: "decline" } } } as const;
    expect(await call("t", { a: 1 }, { resume })).toEqual(done());
    const { requestState: _state, inputResponses: _responses, ...plain } = calls[0]!;
    expect(calls[0]).toEqual({ ...plain, requestState: "s0", inputResponses: { first: { action: "decline" } } });
    expect(calls[1]).toEqual({ ...plain, requestState: "s1", inputResponses: { second: { action: "accept", content: { name: "two?" } } } });
  });

  it("an abort during ask aborts the ask, rejects the call and sends notifications/cancelled", async () => {
    const controller = new AbortController();
    let askSignal: AbortSignal | undefined;
    const { call, calls, cancels, ids } = await harness(kind, () => inputRequired(), {
      ask: (_request, context) => { askSignal = context.signal; queueMicrotask(() => controller.abort()); return new Promise<Answer>(() => undefined); }
    });
    await expect(call("t", {}, { signal: controller.signal })).rejects.toThrow(/cancelled/i);
    await flush();
    expect(askSignal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(cancels).toEqual([expect.objectContaining({ requestId: ids[0] })]);
  });
});

describe.each(["stdio", "http"] as const)("%s client: cancellation across rounds", (kind) => {
  it("aborting a resent tools/call in flight rejects it and cancels that request (lens P2-5)", async () => {
    const controller = new AbortController();
    const h = await harness(kind, (_params, index) => index === 0 ? inputRequired() : HANG, { ask: async () => ({ action: "decline" }) });
    const call = h.call("t", {}, { signal: controller.signal });
    for (let tries = 0; h.calls.length < 2 && tries < 200; tries++) await flush();
    expect(h.calls).toHaveLength(2);
    controller.abort();
    await expect(call).rejects.toThrow(/cancelled/i);
    for (let tries = 0; h.cancels.length === 0 && tries < 50; tries++) await flush();
    expect(h.cancels).toEqual([expect.objectContaining({ requestId: h.ids[1] })]);
  });

  it("a signal aborted after one answer and before the next key's ask never asks that key (lens P2-6)", async () => {
    const controller = new AbortController();
    const ask = vi.fn(() => answerThen({ action: "decline" }, () => controller.abort()));
    const h = await harness(kind, () => inputRequired({ first: form("one?"), second: form("two?") }), { ask });
    await expect(h.call("t", {}, { signal: controller.signal })).rejects.toThrow(/cancelled/i);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(h.calls).toHaveLength(1);
  });

  it("removes every abort listener it added to the caller's signal (lens P3-4)", async () => {
    const controller = new AbortController();
    const added: unknown[] = [], removed: unknown[] = [];
    const add = controller.signal.addEventListener.bind(controller.signal), remove = controller.signal.removeEventListener.bind(controller.signal);
    vi.spyOn(controller.signal, "addEventListener").mockImplementation((type, listener, options) => { if (type === "abort") added.push(listener); add(type, listener, options); });
    vi.spyOn(controller.signal, "removeEventListener").mockImplementation((type, listener, options) => { if (type === "abort") removed.push(listener); remove(type, listener, options); });
    const h = await harness(kind, (_params, index) => index < 2 ? inputRequired({ a: form(), b: form() }, `s${index}`) : done(), { ask: async () => ({ action: "decline" }) });
    expect(await h.call("t", {}, { signal: controller.signal })).toEqual(done());
    expect(added.length).toBeGreaterThan(0);
    expect(added.filter((listener) => !removed.includes(listener))).toEqual([]);
  });
});

describe("http client: the server label an ask sees (lens P3-6, P3-S1)", () => {
  it("is the endpoint's origin only: no userinfo, path secret, query or fragment", async () => {
    const servers: string[] = [];
    const { call } = await harness("http", (_params, index) => index === 0 ? inputRequired() : done(),
      { ask: async (_request, context) => { servers.push(context.server); return { action: "decline" }; } },
      "https://user:pass-SECRET@mcp.example:8443/mcp/sk-SECRET-PATH?token=QUERY-SECRET#frag-SECRET");
    expect(await call("t", {})).toEqual(done());
    expect(servers).toEqual(["https://mcp.example:8443"]);
  });
});

describe("stdio client: a restarted server never receives the old round (lens P2-4)", () => {
  it("the child exits and a new one starts between the answer and the resend: the call rejects and nothing reaches the new child", async () => {
    const h = await harness("stdio", (_params, index) => index === 0 ? inputRequired() : done(), {
      ask: () => answerThen({ action: "decline" }, () => {
        h.children[0]!.emit("exit", 1, null);
        h.spawnNext();
        void h.client.listTools().catch(() => undefined);
      })
    });
    await expect(h.call("t", {})).rejects.toThrow("MCP client closed while asking for input.");
    await flush();
    expect(h.children).toHaveLength(2);
    expect(h.children[1]!.received.filter((request) => request.method === "tools/call")).toEqual([]);
    expect(h.calls).toHaveLength(1);
  });
});

describe("stdio client: losing the server during an ask", () => {
  it("closing the client aborts a pending ask and rejects the call without resending", async () => {
    let askSignal: AbortSignal | undefined;
    const { client, call, calls } = await harness("stdio", () => inputRequired(), {
      ask: (_request, context) => { askSignal = context.signal; queueMicrotask(() => void client.close()); return new Promise<Answer>(() => undefined); }
    });
    await expect(call("t", {})).rejects.toThrow("MCP client closed while asking for input.");
    expect(askSignal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
