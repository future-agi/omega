import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpStdioClient, type McpStdioClientOptions } from "./mcp.js";
import type { JsonObject, ModelProvider, ModelResponse } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

// Local structural type keeps these tests collectable against BASE before the option exists.
interface Sampling {
  provider: ModelProvider;
  policy: (request: Readonly<JsonObject>, context: { readonly server: string }) => boolean | Promise<boolean>;
  maxTokens?: number;
}
interface Wire {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

const clients: McpStdioClient[] = [];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
// The stdio client's bound on reply bytes queued behind a server that does not read its stdin.
const replyCap = 8 * 1024 * 1024;
const params = (extra: JsonObject = {}): JsonObject => ({
  messages: [{ role: "user", content: { type: "text", text: "fixture prompt" } }],
  maxTokens: 32,
  ...extra
});
function provider(response: ModelResponse = { content: "fixture answer" }) {
  const generate = vi.fn<ModelProvider["generate"]>(async () => response);
  return { id: "fixed-provider", supports: ["text", "image"], generate } satisfies ModelProvider;
}

async function open(sampling?: Sampling, existingClient?: McpStdioClient) {
  const writes: Wire[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let holdLists = false;
  const send = (message: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const request = JSON.parse(chunk.toString("utf8")) as Wire;
      writes.push(request);
      if (request.method === "initialize") {
        queueMicrotask(() => send({ id: request.id!, result: {
          protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" }
        } }));
      } else if (request.method === "tools/list" && !holdLists) {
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
  const options: McpStdioClientOptions & { sampling?: Sampling } = {
    command: "sampling-fixture", requestTimeoutMs: 5_000, ...(sampling ? { sampling } : {})
  };
  const client = existingClient ?? new McpStdioClient(options);
  if (!existingClient) clients.push(client);
  await client.listTools();
  const reply = (id: number | string) => writes.find((item) => item.id === id && item.method === undefined);
  return {
    client, child, writes, send, reply,
    capabilities: writes.find((item) => item.method === "initialize")?.params?.capabilities,
    holdLists: () => { holdLists = true; },
    async sample(request: JsonObject = params(), id: number | string = "sample-1") {
      send({ id, method: "sampling/createMessage", params: request });
      await flush();
      return reply(id);
    }
  };
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

const refused = { code: -32000, message: "MCP sampling request refused." };

describe("MCP stdio policy-gated sampling", () => {
  it.each(["disabled", "unknown method", "refusal", "result"] as const)(
    "bounds %s replies when stdin backpressures without draining",
    async (kind) => {
      const model = provider();
      const fixture = await open(kind === "disabled" ? undefined : {
        provider: model, policy: () => kind !== "refusal"
      });
      fixture.holdLists();
      const listing = fixture.client.listTools().catch((error: unknown) => error);
      await flush();
      // The fake pipe is nearly full and never emits drain: queued bytes stay within the bound.
      const queued = { bytes: replyCap - 250 };
      vi.spyOn(fixture.child.stdin, "writableLength", "get").mockImplementation(() => queued.bytes);
      const write = vi.spyOn(fixture.child.stdin, "write").mockImplementation(((chunk: string) => {
        queued.bytes += Buffer.byteLength(chunk, "utf8");
        return false;
      }) as never);
      fixture.child.stdout.emit("data", Array.from({ length: 4 }, (_, index) => JSON.stringify({
        jsonrpc: "2.0", id: `blocked-${index}`,
        method: kind === "unknown method" ? "fixture/unknown" : "sampling/createMessage", params: params()
      }) + "\n").join(""));
      await flush();
      expect(write.mock.calls.length).toBeLessThan(4);
      expect(queued.bytes).toBeLessThanOrEqual(replyCap);
      expect(fixture.child.kill).toHaveBeenCalledTimes(1);
      expect(await listing).toEqual(new Error("MCP stdio response buffer limit exceeded."));
    }
  );

  it("rejects an oversized UTF-8 sampling reply before enqueueing bytes", async () => {
    const model = provider({ content: "é".repeat(replyCap / 2 + 1024) });
    const fixture = await open({ provider: model, policy: () => true });
    fixture.holdLists();
    const listing = fixture.client.listTools().catch((error: unknown) => error);
    await flush();
    const write = vi.spyOn(fixture.child.stdin, "write");
    await fixture.sample();
    expect(model.generate).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(fixture.child.kill).toHaveBeenCalledTimes(1);
    expect(await listing).toEqual(new Error("MCP stdio response buffer limit exceeded."));
  });

  it("includes already buffered stdin bytes in the response byte limit", async () => {
    const fixture = await open();
    fixture.holdLists();
    const listing = fixture.client.listTools().catch((error: unknown) => error);
    await flush();
    vi.spyOn(fixture.child.stdin, "writableLength", "get").mockReturnValue(replyCap - 1);
    const write = vi.spyOn(fixture.child.stdin, "write");
    await fixture.sample();
    expect(write).not.toHaveBeenCalled();
    expect(fixture.child.kill).toHaveBeenCalledTimes(1);
    expect(await listing).toEqual(new Error("MCP stdio response buffer limit exceeded."));
  });

  it("keeps the connection when one reply exceeds the pipe high-water mark but stays within the bound", async () => {
    const model = provider({ content: "x".repeat(64 * 1024) });
    const fixture = await open({ provider: model, policy: () => true });
    // write() returning false is ordinary backpressure on a large reply, not a reason to terminate.
    const write = vi.spyOn(fixture.child.stdin, "write").mockReturnValue(false);
    await fixture.sample();
    expect(write).toHaveBeenCalledTimes(1);
    expect(fixture.child.kill).not.toHaveBeenCalled();
    write.mockRestore();
    await expect(fixture.client.listTools()).resolves.toBeDefined();
  });

  it("omits sampling by default and answers a sampling request with method-not-found", async () => {
    const fixture = await open();
    expect(fixture.capabilities).toEqual({});
    expect(await fixture.sample()).toEqual({
      jsonrpc: "2.0", id: "sample-1", error: { code: -32601, message: "Method not found." }
    });
  });

  it("declares sampling and maps text, image, systemPrompt and maxTokens into one fixed-provider request", async () => {
    const model = provider();
    const policy = vi.fn<Sampling["policy"]>(() => true);
    const fixture = await open({ provider: model, policy });
    const request = params({
      systemPrompt: "fixture system", maxTokens: 64,
      messages: [
        { role: "user", content: { type: "text", text: "describe this" } },
        { role: "user", content: { type: "image", data: "AA==", mimeType: "image/png" } },
        { role: "assistant", content: { type: "text", text: "prior answer" } }
      ],
      modelPreferences: { hints: [{ name: "unconfigured-provider" }], intelligencePriority: 1 },
      includeContext: "allServers", metadata: { model: "unconfigured-provider" }
    });
    expect(fixture.capabilities).toEqual({ sampling: {} });
    expect(await fixture.sample(request)).toEqual({ jsonrpc: "2.0", id: "sample-1", result: {
      role: "assistant", content: { type: "text", text: "fixture answer" },
      model: "fixed-provider", stopReason: "endTurn"
    } });
    expect(policy).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledWith(request, { server: "sampling-fixture" });
    expect(model.generate).toHaveBeenCalledTimes(1);
    expect(model.generate).toHaveBeenCalledWith({
      agent: { id: "mcp-sampling", name: "MCP sampling", instructions: "fixture system", model: "fixed-provider" },
      messages: [
        { role: "system", content: "fixture system" },
        { role: "user", content: [{ type: "text", text: "describe this" }] },
        { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
        { role: "assistant", content: [{ type: "text", text: "prior answer" }] }
      ],
      tools: [], modalities: ["text", "image"], maxOutputTokens: 64
    });
  });

  it("bounds pending sampling policies per child and accepts requests after completion", async () => {
    const limit = 8;
    const model = provider();
    const approvals: Array<(decision: boolean) => void> = [];
    const policy = vi.fn<Sampling["policy"]>(() => new Promise<boolean>((resolve) => { approvals.push(resolve); }));
    const fixture = await open({ provider: model, policy });
    for (let index = 0; index < limit + 3; index += 1) {
      fixture.send({ id: `flood-${index}`, method: "sampling/createMessage", params: params() });
    }
    await flush();
    expect(policy).toHaveBeenCalledTimes(limit);
    expect(model.generate).not.toHaveBeenCalled();
    for (let index = 0; index < limit; index += 1) {
      expect(fixture.reply(`flood-${index}`)).toBeUndefined();
    }
    for (let index = limit; index < limit + 3; index += 1) {
      expect(fixture.reply(`flood-${index}`)).toEqual({ jsonrpc: "2.0", id: `flood-${index}`, error: refused });
    }
    for (const approve of approvals.splice(0)) approve(true);
    await flush();
    expect(model.generate).toHaveBeenCalledTimes(limit);
    expect(policy).toHaveBeenCalledTimes(limit);
    for (let index = 0; index < limit; index += 1) {
      expect(fixture.reply(`flood-${index}`)?.result).toMatchObject({ role: "assistant" });
    }
    await fixture.sample(params(), "after-completion");
    expect(policy).toHaveBeenCalledTimes(limit + 1);
    expect(fixture.reply("after-completion")).toBeUndefined();
    approvals[0]!(true);
    await flush();
    expect(model.generate).toHaveBeenCalledTimes(limit + 1);
    expect(fixture.reply("after-completion")?.result).toMatchObject({ role: "assistant" });
  });

  it("holds sampling slots through provider work and releases them on provider rejection", async () => {
    const limit = 8;
    const model = provider();
    const failures: Array<(error: Error) => void> = [];
    model.generate.mockImplementation(() => new Promise<ModelResponse>((_resolve, reject) => { failures.push(reject); }));
    const policy = vi.fn<Sampling["policy"]>(() => true);
    const fixture = await open({ provider: model, policy });
    for (let index = 0; index < limit; index += 1) {
      fixture.send({ id: `provider-${index}`, method: "sampling/createMessage", params: params() });
    }
    await flush();
    expect(model.generate).toHaveBeenCalledTimes(limit);
    expect((await fixture.sample(params(), "provider-overflow"))?.error).toEqual(refused);
    expect(policy).toHaveBeenCalledTimes(limit);
    expect(model.generate).toHaveBeenCalledTimes(limit);
    for (const fail of failures) fail(new Error("fixture private provider detail"));
    await flush();
    for (let index = 0; index < limit; index += 1) {
      expect(fixture.reply(`provider-${index}`)?.error).toEqual(refused);
    }
    model.generate.mockResolvedValue({ content: "fixture answer" });
    expect((await fixture.sample(params(), "provider-recovered"))?.result).toMatchObject({ role: "assistant" });
    expect(policy).toHaveBeenCalledTimes(limit + 1);
    expect(model.generate).toHaveBeenCalledTimes(limit + 1);
  });

  it("awaits policy approval before calling the model", async () => {
    const model = provider();
    let approve: (decision: boolean) => void = () => { throw new Error("policy not entered"); };
    const policy = vi.fn<Sampling["policy"]>(() => new Promise<boolean>((resolve) => { approve = resolve; }));
    const fixture = await open({ provider: model, policy });
    await fixture.sample();
    expect(policy).toHaveBeenCalledTimes(1);
    expect(model.generate).not.toHaveBeenCalled();
    expect(fixture.reply("sample-1")).toBeUndefined();
    approve(true);
    await flush();
    expect(model.generate).toHaveBeenCalledTimes(1);
    expect(fixture.reply("sample-1")?.result).toMatchObject({ role: "assistant" });
  });

  const refusals: Array<[string, Sampling["policy"]]> = [
    ["false", () => false],
    ["throws", () => { throw new Error("fixture private policy detail"); }],
    ["rejects", async () => { throw new Error("fixture private policy detail"); }]
  ];
  it.each(refusals)("refuses when policy %s without a model call or private error detail", async (_name, policy) => {
    const model = provider();
    const fixture = await open({ provider: model, policy });
    const response = await fixture.sample();
    expect(response?.error).toEqual(refused);
    expect(JSON.stringify(response)).not.toContain("fixture private policy detail");
    expect(JSON.stringify(response)).not.toContain("fixture prompt");
    expect(model.generate).not.toHaveBeenCalled();
  });

  it.each([33, 0, -1, 1.5, "32"])("refuses invalid or over-cap maxTokens %s without a model call", async (maxTokens) => {
    const model = provider();
    const fixture = await open({ provider: model, policy: () => true, maxTokens: 32 });
    expect((await fixture.sample(params({ maxTokens })))?.error).toEqual(refused);
    expect(model.generate).not.toHaveBeenCalled();
  });

  it("enforces the default token cap when none is configured", async () => {
    const model = provider();
    const fixture = await open({ provider: model, policy: () => true });
    expect((await fixture.sample(params({ maxTokens: 4097 })))?.error).toEqual(refused);
    expect(model.generate).not.toHaveBeenCalled();
  });

  it("accepts the configured cap boundary and does not forward model-selection hints", async () => {
    const model = provider();
    const fixture = await open({ provider: model, policy: () => true, maxTokens: 32 });
    expect((await fixture.sample(params({ modelPreferences: { hints: [{ name: "other" }] } })))?.result).toMatchObject({ model: "fixed-provider" });
    expect(model.generate).toHaveBeenCalledTimes(1);
    const request = model.generate.mock.calls[0]?.[0];
    expect(request?.agent.model).toBe("fixed-provider");
    expect(request?.maxOutputTokens).toBe(32);
    expect(request?.metadata).toBeUndefined();
  });

  const invalidMessages: Array<[string, JsonObject]> = [
    ["unknown content", { role: "user", content: { type: "resource", uri: "fixture:unread" } }],
    ["missing text", { role: "user", content: { type: "text" } }],
    ["missing image MIME", { role: "user", content: { type: "image", data: "AA==" } }],
    ["non-image MIME", { role: "user", content: { type: "image", data: "AA==", mimeType: "text/plain" } }],
    ["invalid role", { role: "system", content: { type: "text", text: "fixture" } }],
    ["missing role", { content: { type: "text", text: "fixture" } }]
  ];
  it.each(invalidMessages)("refuses %s without calling the model", async (_name, message) => {
    const model = provider();
    const fixture = await open({ provider: model, policy: () => true });
    expect((await fixture.sample(params({ messages: [message] })))?.error).toEqual(refused);
    expect(model.generate).not.toHaveBeenCalled();
  });

  it("does not treat inherited maxTokens as a server-supplied field", async () => {
    const model = provider();
    const fixture = await open({ provider: model, policy: () => true });
    const inherited = Object.assign(Object.create({ maxTokens: 32 }) as JsonObject, {
      messages: [{ role: "user", content: { type: "text", text: "fixture" } }]
    });
    // Isolate the parsed-message seam; no mutation of global prototypes or real process.
    vi.spyOn(JSON, "parse").mockReturnValueOnce({ jsonrpc: "2.0", id: "inherited", method: "sampling/createMessage", params: inherited });
    fixture.send({ id: "inherited", method: "sampling/createMessage", params: {} });
    await flush();
    expect(fixture.reply("inherited")?.error).toEqual(refused);
    expect(model.generate).not.toHaveBeenCalled();
  });

  it("masks provider failures in a value-free JSON-RPC error", async () => {
    const model = provider();
    model.generate.mockRejectedValueOnce(new Error("fixture private provider detail"));
    const fixture = await open({ provider: model, policy: () => true });
    expect((await fixture.sample())?.error).toEqual(refused);
    expect(model.generate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["length", "maxTokens"], ["max_tokens", "maxTokens"],
    ["MAX_TOKENS", "maxTokens"], ["max_output_tokens", "maxTokens"],
    ["stop_sequence", "stopSequence"], ["end_turn", "endTurn"]
  ])("maps provider finish reason %s to %s", async (finishReason, stopReason) => {
    const model = provider({ content: "bounded answer", raw: { finishReason } });
    const fixture = await open({ provider: model, policy: () => true });
    expect((await fixture.sample())?.result).toMatchObject({ stopReason });
  });

  it("returns an image content block and the configured route's model id", async () => {
    const model = { ...provider({ content: [{ type: "image", data: "AA==", mimeType: "image/png" }] }),
      route: { providerId: "fixture", endpointId: "local", modelId: "image-model" }
    };
    const fixture = await open({ provider: model, policy: () => true });
    expect((await fixture.sample())?.result).toEqual({
      role: "assistant", content: { type: "image", data: "AA==", mimeType: "image/png" }, model: "image-model", stopReason: "endTurn"
    });
  });

  it("joins text-only model parts without dropping content", async () => {
    const model = provider({ content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] });
    const fixture = await open({ provider: model, policy: () => true });
    expect((await fixture.sample())?.result).toMatchObject({ content: { type: "text", text: "onetwo" } });
  });

  it("keeps numeric server request ids separate from pending client request ids", async () => {
    const model = provider();
    const fixture = await open({ provider: model, policy: () => true });
    fixture.holdLists();
    let settled = false;
    const listing = fixture.client.listTools().then((tools) => { settled = true; return tools; });
    // BASE misreads the inbound request as a response; keep that rejection handled while asserting the missing reply.
    void listing.catch(() => undefined);
    await flush();
    const id = fixture.writes.filter((item) => item.method === "tools/list").at(-1)?.id;
    expect(typeof id).toBe("number");
    fixture.send({ id: id!, method: "sampling/createMessage", params: params() });
    await flush();
    expect(settled).toBe(false);
    expect(fixture.reply(id!)?.result).toMatchObject({ role: "assistant" });
    fixture.send({ id: id!, result: { tools: [{ name: "still-pending" }] } });
    await expect(listing).resolves.toEqual([{ name: "still-pending" }]);
  });

  it("gives a replacement child a fresh sampling budget without releasing its slots for retired work", async () => {
    const limit = 8;
    const model = provider();
    const approvals: Array<(decision: boolean) => void> = [];
    const policy = vi.fn<Sampling["policy"]>(() => new Promise<boolean>((resolve) => { approvals.push(resolve); }));
    const old = await open({ provider: model, policy });
    for (let index = 0; index < limit; index += 1) {
      old.send({ id: `old-${index}`, method: "sampling/createMessage", params: params() });
    }
    await flush();
    expect(policy).toHaveBeenCalledTimes(limit);
    const retiredApprovals = approvals.splice(0);
    await old.client.close();
    const replacement = await open(undefined, old.client);
    for (let index = 0; index < limit; index += 1) {
      replacement.send({ id: `new-${index}`, method: "sampling/createMessage", params: params() });
    }
    await flush();
    expect(policy).toHaveBeenCalledTimes(limit * 2);
    for (const approve of retiredApprovals) approve(true);
    await flush();
    expect(model.generate).not.toHaveBeenCalled();
    expect((await replacement.sample(params(), "new-overflow"))?.error).toEqual(refused);
    expect(policy).toHaveBeenCalledTimes(limit * 2);
    for (let index = 0; index < limit; index += 1) {
      expect(old.reply(`old-${index}`)).toBeUndefined();
      expect(replacement.reply(`old-${index}`)).toBeUndefined();
      expect(replacement.reply(`new-${index}`)).toBeUndefined();
    }
    for (const approve of approvals.splice(0)) approve(false);
    await flush();
    for (let index = 0; index < limit; index += 1) {
      expect(replacement.reply(`new-${index}`)?.error).toEqual(refused);
    }
    await replacement.sample(params(), "new-after-refusal");
    expect(policy).toHaveBeenCalledTimes(limit * 2 + 1);
    approvals[0]!(true);
    await flush();
    expect(model.generate).toHaveBeenCalledTimes(1);
    expect(replacement.reply("new-after-refusal")?.result).toMatchObject({ role: "assistant" });
  });

  it("drops retired-child stdout before buffering or sampling after reconnect", async () => {
    const model = provider();
    const policy = vi.fn<Sampling["policy"]>(() => true);
    const old = await open({ provider: model, policy });
    const queuedData = old.child.stdout.listeners("data")[0]!;
    await old.client.close();
    const replacement = await open(undefined, old.client);
    const writesBefore = replacement.writes.length;
    old.child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: "stale", method: "sampling/createMessage", params: params() })}\n`);
    // A previously queued listener must also fail the emitting-child identity check.
    queuedData(`${JSON.stringify({ jsonrpc: "2.0", id: "queued-stale", method: "sampling/createMessage", params: params() })}\n`);
    queuedData('{"id":"stale-partial"');
    await flush();
    expect(policy).not.toHaveBeenCalled();
    expect(model.generate).not.toHaveBeenCalled();
    expect(replacement.writes).toHaveLength(writesBefore);
    expect(old.child.stdout.listenerCount("data")).toBe(0);
    expect(old.child.stdout.destroyed).toBe(true);
    expect((await replacement.sample())?.result).toMatchObject({ role: "assistant" });
    expect(model.generate).toHaveBeenCalledTimes(1);
  });

  it("never writes an in-flight old sampling result to a replacement child", async () => {
    const model = provider();
    let complete: (response: ModelResponse) => void = () => { throw new Error("model not entered"); };
    model.generate.mockImplementationOnce(() => new Promise<ModelResponse>((resolve) => { complete = resolve; }));
    const old = await open({ provider: model, policy: () => true });
    await old.sample();
    expect(model.generate).toHaveBeenCalledTimes(1);
    await old.client.close();
    const replacement = await open(undefined, old.client);
    const writesBefore = replacement.writes.length;
    complete({ content: "retired answer" });
    await flush();
    expect(replacement.writes).toHaveLength(writesBefore);
    expect(old.reply("sample-1")).toBeUndefined();
    expect((await replacement.sample(params(), "current"))?.result).toMatchObject({ role: "assistant" });
  });

  it("does not call the model if the connection closes while policy is pending", async () => {
    const model = provider();
    let approve: (decision: boolean) => void = () => { throw new Error("policy not entered"); };
    const policy = vi.fn<Sampling["policy"]>(() => new Promise<boolean>((resolve) => { approve = resolve; }));
    const fixture = await open({ provider: model, policy });
    await fixture.sample();
    expect(policy).toHaveBeenCalledTimes(1);
    await fixture.client.close();
    approve(true);
    await flush();
    expect(model.generate).not.toHaveBeenCalled();
    expect(fixture.reply("sample-1")).toBeUndefined();
  });
});
