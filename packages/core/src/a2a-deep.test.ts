import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { A2AClientError, A2AHttpClient, resolveA2AAgentCardTrustProviders, InMemoryTraceSink, parseA2ASseResponses, streamA2ASseResponses, type JsonObject } from "./index.js";

/**
 * Hardening for the A2A client against a REAL HTTP peer (node:http on loopback): what the client does
 * with malformed cards, bad replies, every task state, SSE framing, limits, abort and concurrency.
 */

type Rpc = { id: string | number; method: string; params: JsonObject };
type Handler = (rpc: Rpc, request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); })));
});

async function peer(handler: Handler, card?: (host: string) => unknown): Promise<{ url: string; hits: Rpc[]; headers: Array<IncomingMessage["headers"]> }> {
  const hits: Rpc[] = [];
  const headers: Array<IncomingMessage["headers"]> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      headers.push(request.headers);
      const host = `http://${request.headers.host}`;
      if (request.method === "GET") {
        const body = card?.(host);
        if (body === undefined) return void response.writeHead(404).end("no card");
        return void response.writeHead(200, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Rpc;
      hits.push(rpc);
      void handler(rpc, request, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, headers };
}

const goodCard = (host: string): JsonObject => ({ name: "Peer", url: `${host}/a2a`, protocolVersion: "0.3.0", capabilities: { streaming: true }, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [] });
const reply = (response: ServerResponse, body: unknown, status = 200): void => void response.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
const ok = (rpc: Rpc, result: unknown) => ({ jsonrpc: "2.0", id: rpc.id, result });
const client = (url: string, extra: Record<string, unknown> = {}) => new A2AHttpClient({ endpointUrl: `${url}/a2a`, ...extra });

describe("A2A client against a real peer: replies", () => {
  it.each([
    ["submitted", "proposed"], ["working", "running"], ["input-required", "waiting"], ["auth-required", "waiting"],
    ["completed", "succeeded"], ["canceled", "cancelled"], ["failed", "failed"], ["rejected", "failed"], ["unknown", "accepted"]
  ])("task state %s becomes Omega task status %s in the interaction trace", async (state, expected) => {
    const p = await peer((rpc, _q, r) => reply(r, ok(rpc, { id: "t1", contextId: "c1", status: { state } })));
    const result = await client(p.url).sendMessage({ content: "go", contextId: "c1" });
    expect(result.interactionTrace.taskId).toBe("t1");
    expect(result.interactionTrace.events[0]?.task?.status).toBe(expected);
  });

  it("surfaces an HTTP error with its status and a bounded body, and records the failed exchange", async () => {
    const sink = new InMemoryTraceSink();
    const p = await peer((_rpc, _q, r) => reply(r, "x".repeat(50_000), 503));
    const error = await client(p.url, { trace: sink }).sendMessage({ content: "go" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(A2AClientError);
    expect((error as A2AClientError).details.status).toBe(503);
    expect((error as A2AClientError).details.body?.length).toBeLessThanOrEqual(2000);
    expect((error as Error).message).toContain("HTTP 503");
    expect(sink.events.map((event) => event.kind)).toEqual(["agent.task.delegated", "agent.task.completed"]);
  });

  it("raises a JSON-RPC error with its code and message, keeping the whole reply on the error", async () => {
    const p = await peer((rpc, _q, r) => reply(r, { jsonrpc: "2.0", id: rpc.id, error: { code: -32001, message: "task not found", data: { taskId: "zz" } } }));
    const error = await client(p.url).getTask({ taskId: "zz" }).catch((e: unknown) => e) as A2AClientError;
    expect(error).toBeInstanceOf(A2AClientError);
    expect(error.message).toMatch(/-32001.*task not found/);
    expect(error.details.response?.error?.data).toEqual({ taskId: "zz" });
  });

  it("accepts an error reply with a null id (the peer could not read the request) but still raises it", async () => {
    const p = await peer((_rpc, _q, r) => reply(r, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
    await expect(client(p.url).sendMessage({ content: "go" })).rejects.toThrow(/-32700.*parse error/);
  });

  it.each([
    ["a reply for another request id", (rpc: Rpc) => ({ jsonrpc: "2.0", id: `${rpc.id}-other`, result: { id: "t", status: { state: "completed" } } })],
    ["a reply with neither result nor error", (rpc: Rpc) => ({ jsonrpc: "2.0", id: rpc.id })],
    ["a reply whose id is a number where a string was sent", () => ({ jsonrpc: "2.0", id: 1, result: { id: "t", status: { state: "completed" } } })]
  ])("rejects %s instead of treating it as the answer", async (_name, build) => {
    const p = await peer((rpc, _q, r) => reply(r, build(rpc)));
    await expect(client(p.url).sendMessage({ content: "go" }, { rpcId: "mine" })).rejects.toBeInstanceOf(A2AClientError);
  });

  it.each([
    ["HTML", "<html>oops</html>"], ["an array", "[]"], ["a bare string", "\"ok\""], ["truncated JSON", "{\"jsonrpc\":\"2.0\",\"id\":"], ["an empty body", ""]
  ])("answers %s with an A2AClientError, never a raw parser error", async (_name, body) => {
    const p = await peer((_rpc, _q, r) => reply(r, body));
    await expect(client(p.url).sendMessage({ content: "go" })).rejects.toBeInstanceOf(A2AClientError);
  });

  it("refuses a reply larger than maxResponseBytes without buffering it all", async () => {
    const p = await peer((rpc, _q, r) => reply(r, ok(rpc, { id: "t", status: { state: "completed" }, big: "y".repeat(200_000) })));
    await expect(client(p.url, { maxResponseBytes: 10_000 }).sendMessage({ content: "go" })).rejects.toThrow(/larger than 10000 bytes/);
    const roomy = await client(p.url, { maxResponseBytes: 1_000_000 }).sendMessage({ content: "go" });
    expect((roomy.result as JsonObject).id).toBe("t");
  });

  it("times out a peer that never answers, and tells the caller which call", async () => {
    const p = await peer(() => undefined);
    const started = Date.now();
    await expect(client(p.url, { timeoutMs: 150 }).sendMessage({ content: "go" })).rejects.toThrow(/message\/send timed out after 150 ms/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("aborts on the caller's signal with the caller's own reason, and the peer sees the connection close", async () => {
    let closed = false;
    const p = await peer((_rpc, request) => void request.on("close", () => { closed = true; }));
    const controller = new AbortController();
    const pending = client(p.url).sendMessage({ content: "go" }, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 100));
    controller.abort(new Error("user stopped"));
    await expect(pending).rejects.toThrow(/user stopped/);
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(true);
  });

  it("refuses at once when the caller's signal is already aborted", async () => {
    const p = await peer((rpc, _q, r) => reply(r, ok(rpc, { id: "t", status: { state: "completed" } })));
    const controller = new AbortController();
    controller.abort(new Error("already"));
    await expect(client(p.url).sendMessage({ content: "go" }, { signal: controller.signal })).rejects.toThrow(/already/);
    expect(p.hits).toHaveLength(0);
  });

  it("keeps 25 parallel calls apart: each answer is for its own request, whatever order the peer replies in", async () => {
    const p = await peer(async (rpc, _q, r) => {
      const n = Number(String(rpc.params.message && (rpc.params.message as JsonObject).messageId).replace("m", ""));
      await new Promise((done) => setTimeout(done, (25 - n) * 4)); // later requests answer first
      reply(r, ok(rpc, { id: `task-${n}`, contextId: `ctx-${n}`, status: { state: "completed" } }));
    });
    const a2a = client(p.url);
    const results = await Promise.all(Array.from({ length: 25 }, (_, n) => a2a.sendMessage({ content: `q${n}`, messageId: `m${n}` }, { rpcId: `rpc-${n}` })));
    results.forEach((result, n) => {
      expect(result.request.id).toBe(`rpc-${n}`);
      expect((result.result as JsonObject).id).toBe(`task-${n}`);
      expect(result.interactionTrace.taskId).toBe(`task-${n}`);
    });
  });

  it("gives every call without an rpcId a different id", async () => {
    const p = await peer((rpc, _q, r) => reply(r, ok(rpc, { id: "t", status: { state: "completed" } })));
    const a2a = client(p.url);
    for (let i = 0; i < 20; i += 1) await a2a.sendMessage({ content: "go" });
    expect(new Set(p.hits.map((h) => h.id)).size).toBe(20);
  });

  it("sends the configured headers, lets a per-call header win, and never sends the card headers to the endpoint", async () => {
    const p = await peer((rpc, _q, r) => reply(r, ok(rpc, { id: "t", status: { state: "completed" } })));
    const a2a = client(p.url, { headers: { authorization: "Bearer base", "x-tenant": "t1" }, agentCardHeaders: { "x-card-only": "1" }, agentCard: goodCard(p.url) });
    await a2a.sendMessage({ content: "go" }, { headers: { authorization: "Bearer call" } });
    const sent = p.headers.at(-1)!;
    expect(sent.authorization).toBe("Bearer call");
    expect(sent["x-tenant"]).toBe("t1");
    expect(sent["x-card-only"]).toBeUndefined();
    expect(sent["content-type"]).toBe("application/json");
  });

  it("builds tasks/get, tasks/cancel and push-config params the peer can read, and refuses a delete without an id before any request", async () => {
    const p = await peer((rpc, _q, r) => reply(r, ok(rpc, { id: "t9", status: { state: "canceled" } })));
    const a2a = client(p.url);
    await a2a.getTask({ taskId: "t9", historyLength: 3 });
    await a2a.cancelTask({ taskId: "t9" });
    expect(p.hits.map((h) => h.method)).toEqual(["tasks/get", "tasks/cancel"]);
    expect(p.hits[0]?.params).toMatchObject({ id: "t9", historyLength: 3 });
    expect(p.hits[1]?.params).toMatchObject({ id: "t9" });
    await expect(a2a.deletePushNotificationConfig({ taskId: "t9" })).rejects.toThrow(/pushNotificationConfigId/);
    expect(p.hits).toHaveLength(2);
  });

  it("records a trace event stream for a success and the failed exchange for a refused reply", async () => {
    const sink = new InMemoryTraceSink();
    let fail = false;
    const p = await peer((rpc, _q, r) => reply(r, fail ? { jsonrpc: "2.0", id: rpc.id, error: { code: -1, message: "no" } } : ok(rpc, { id: "t", status: { state: "completed" } })));
    const a2a = client(p.url, { trace: sink });
    await a2a.sendMessage({ content: "go" }, { traceId: "trace-ok" });
    const before = sink.events.length;
    expect(before).toBeGreaterThan(0);
    fail = true;
    await expect(a2a.sendMessage({ content: "go" }, { traceId: "trace-bad" })).rejects.toBeInstanceOf(A2AClientError);
    expect(sink.events.slice(before).map((event) => event.kind)).toEqual(["agent.task.delegated", "agent.task.completed"]);
  });
});

describe("A2A client against a real peer: cards", () => {
  it.each([
    ["a JSON array", "[1,2]"], ["HTML", "<html>"], ["an empty body", ""], ["a bare number", "42"]
  ])("rejects an Agent Card that is %s", async (_name, body) => {
    const p = await peer(() => undefined, () => body);
    await expect(new A2AHttpClient({ agentCardUrl: `${p.url}/.well-known/agent-card.json` }).fetchAgentCard()).rejects.toBeInstanceOf(A2AClientError);
  });

  it("names the HTTP status when the card is missing at both the current and the legacy path", async () => {
    const p = await peer(() => undefined);
    const error = await new A2AHttpClient({ agentCardUrl: `${p.url}/.well-known/agent-card.json` }).fetchAgentCard().catch((e: unknown) => e) as A2AClientError;
    expect(error.details.status).toBe(404);
  });

  it("refuses to send when the card has no service URL and none is configured", async () => {
    const p = await peer(() => undefined, () => ({ name: "NoUrl", protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: [], defaultOutputModes: [], skills: [] }));
    await expect(new A2AHttpClient({ agentCardUrl: `${p.url}/.well-known/agent-card.json` }).sendMessage({ content: "go" })).rejects.toThrow(/endpoint URL is required/);
  });

  it("needs an agentCardUrl or an agentCard before discovery", async () => {
    await expect(new A2AHttpClient().fetchAgentCard()).rejects.toThrow(/agentCardUrl or agentCard is required/);
  });

  it("times out a card fetch against a host that never answers", async () => {
    const p = await peer(() => undefined, () => { throw new Error("unused"); });
    const hang = createServer(() => undefined);
    servers.push(hang);
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/.well-known/agent-card.json`;
    void p;
    await expect(new A2AHttpClient({ agentCardUrl: url, timeoutMs: 150 }).fetchAgentCard()).rejects.toThrow(/card fetch timed out/);
  });

  it("discovers the card, sends to the URL the card names, and reuses the cached card for the next call", async () => {
    let cardFetches = 0;
    const p = await peer((rpc, _q, r) => reply(r, ok(rpc, { id: "t", status: { state: "completed" } })), (host) => { cardFetches += 1; return goodCard(host); });
    const a2a = new A2AHttpClient({ agentCardUrl: `${p.url}/.well-known/agent-card.json` });
    await a2a.sendMessage({ content: "one" });
    await a2a.sendMessage({ content: "two" });
    expect(cardFetches).toBe(1);
    expect(p.hits).toHaveLength(2);
  });
});

describe("A2A client against a real peer: SSE streams", () => {
  const event = (value: unknown, extra = ""): string => `${extra}data: ${JSON.stringify(value)}\n\n`;
  const status = (id: string | number, state: string) => ({ jsonrpc: "2.0", id, result: { kind: "status-update", taskId: "t1", contextId: "c1", status: { state } } });
  const sse = (response: ServerResponse): void => void response.writeHead(200, { "content-type": "text/event-stream" });

  it("reads events however the bytes are cut: whole, one byte at a time, and 40 seeded random splits give the same replies", async () => {
    const frames = [status("s", "working"), status("s", "working"), { jsonrpc: "2.0", id: "s", result: { id: "t1", contextId: "c1", status: { state: "completed" } } }];
    const wire = frames.map((f) => event(f)).join("");
    const bytes = new TextEncoder().encode(wire);
    const stream = (cuts: number[]) => new Response(new ReadableStream<Uint8Array>({ start(c) { let at = 0; for (const cut of [...cuts, bytes.length]) { c.enqueue(bytes.slice(at, cut)); at = cut; } c.close(); } }));
    const reference = await parseA2ASseResponses(stream([]));
    expect(reference).toHaveLength(3);
    expect(await parseA2ASseResponses(stream(Array.from({ length: bytes.length - 1 }, (_, i) => i + 1)))).toEqual(reference);
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 40; round += 1) {
      const cuts = Array.from({ length: 1 + Math.floor(rand() * 8) }, () => 1 + Math.floor(rand() * (bytes.length - 1))).sort((a, b) => a - b);
      expect(await parseA2ASseResponses(stream(cuts))).toEqual(reference);
    }
  });

  it("does not cut a multi-byte character that spans two chunks", async () => {
    const bytes = new TextEncoder().encode(event({ jsonrpc: "2.0", id: "u", result: { text: "héllo 世界 🚀" } }));
    const at = bytes.indexOf(0xe4) + 1; // inside 世
    const response = new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.slice(0, at)); c.enqueue(bytes.slice(at)); c.close(); } }));
    expect(((await parseA2ASseResponses(response))[0]?.result as JsonObject).text).toBe("héllo 世界 🚀");
  });

  it("handles CRLF framing, comment and event-name lines, multi-line data, [DONE], and an unterminated final event", async () => {
    const text = [
      ": keep-alive\r\n\r\n",
      `event: message\r\nid: 1\r\ndata: ${JSON.stringify(status("x", "working"))}\r\n\r\n`,
      "data: {\"jsonrpc\":\"2.0\",\ndata: \"id\":\"x\",\"result\":{\"n\":2}}\n\n",
      "data: [DONE]\n\n",
      `data: ${JSON.stringify({ jsonrpc: "2.0", id: "x", result: { n: 3 } })}`
    ].join("");
    const items = await parseA2ASseResponses(new Response(text));
    expect(items.map((i) => (i.result as JsonObject).n ?? "status")).toEqual(["status", 2, 3]);
  });

  it("raises an A2AClientError for an event whose data is not JSON, and for a body-less response", async () => {
    await expect(parseA2ASseResponses(new Response("data: {oops\n\n"))).rejects.toBeInstanceOf(A2AClientError);
    const empty = { body: null, status: 200 } as unknown as Response;
    await expect((async () => { for await (const _ of streamA2ASseResponses(empty)) void _; })()).rejects.toThrow(/readable body/);
  });

  it("returns the final task from a streamed exchange and records its working and completed states", async () => {
    const p = await peer((rpc, _q, r) => { sse(r); r.write(event(status(rpc.id, "working"))); r.end(event({ jsonrpc: "2.0", id: rpc.id, result: { id: "t1", contextId: "c1", status: { state: "completed" }, history: [{ messageId: "m", role: "agent", parts: [{ kind: "text", text: "done" }] }] } })); });
    const result = await client(p.url).streamMessage({ content: "go", contextId: "c1" });
    expect(result.responses).toHaveLength(2);
    expect(result.interactionTrace.events.at(-1)?.kind).toBe("agent.task.completed");
    expect(p.headers[0]?.accept).toContain("text/event-stream");
  });

  it("stops at an error event in the middle of a stream and raises it", async () => {
    const p = await peer((rpc, _q, r) => { sse(r); r.write(event(status(rpc.id, "working"))); r.end(event({ jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: "agent crashed" } })); });
    await expect(client(p.url).streamMessage({ content: "go" })).rejects.toThrow(/-32603.*agent crashed/);
  });

  it("rejects a stream event that answers another request", async () => {
    const p = await peer((rpc, _q, r) => { sse(r); r.end(event(status(`${rpc.id}-x`, "working"))); });
    await expect(client(p.url).streamMessage({ content: "go" })).rejects.toThrow(/does not match the request id/);
  });

  it("answers a non-200 stream with its status", async () => {
    const p = await peer((_rpc, _q, r) => reply(r, "nope", 401));
    const error = await client(p.url).resubscribeTask({ taskId: "t1" }).catch((e: unknown) => e) as A2AClientError;
    expect(error.details.status).toBe(401);
  });

  it("times out a stream that goes quiet after its first event, and stops one that never ends past maxResponseBytes", async () => {
    const quiet = await peer((rpc, _q, r) => { sse(r); r.write(event(status(rpc.id, "working"))); });
    await expect(client(quiet.url, { timeoutMs: 200 }).streamMessage({ content: "go" })).rejects.toThrow(/timed out after 200 ms/);
    let timer: NodeJS.Timeout | undefined;
    const endless = await peer((rpc, _q, r) => { sse(r); timer = setInterval(() => r.write(event(status(rpc.id, "working"))), 2); r.on("close", () => clearInterval(timer)); });
    await expect(client(endless.url, { maxResponseBytes: 5_000, timeoutMs: 10_000 }).streamMessage({ content: "go" })).rejects.toThrow(/larger than 5000 bytes/);
    clearInterval(timer);
  });

  it("aborts a stream on the caller's signal and the peer sees the close", async () => {
    let closed = false;
    const p = await peer((rpc, request, r) => { sse(r); r.write(event(status(rpc.id, "working"))); request.on("close", () => { closed = true; }); });
    const controller = new AbortController();
    const pending = client(p.url).streamMessage({ content: "go" }, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 100));
    controller.abort(new Error("enough"));
    await expect(pending).rejects.toThrow(/enough/);
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(true);
  });
});

describe("trust-provider JWKS fetch limits", () => {
  async function jwksHost(handler: Handler2): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`;
  }
  type Handler2 = Parameters<typeof createServer>[1];
  const signed: JsonObject = { name: "x", signatures: [{ protected: "e30", signature: "AA" }] };

  it("a hanging JWKS host is reported within the client timeout, not 120 s", async () => {
    const url = await jwksHost(() => undefined);
    const started = Date.now();
    const report = await resolveA2AAgentCardTrustProviders(signed, { trustProviders: [{ id: "slow", url }], trustProviderTimeoutMs: 150 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(report.issues[0]).toMatchObject({ code: "trust_provider_fetch_failed" });
    expect(report.issues[0]?.message).toMatch(/timed out after 150 ms/);
  });

  it("an oversized JWKS body is cut at the byte cap", async () => {
    const url = await jwksHost((_req, res) => { res.end(JSON.stringify({ keys: [], pad: "x".repeat(50_000) })); });
    const report = await resolveA2AAgentCardTrustProviders(signed, { trustProviders: [{ id: "big", url }], trustProviderMaxBytes: 1000 });
    expect(report.issues[0]).toMatchObject({ code: "trust_provider_fetch_failed" });
    expect(report.issues[0]?.message).toMatch(/larger than 1000 bytes/);
  });

  it("the caller's signal aborts the JWKS fetch", async () => {
    const url = await jwksHost(() => undefined);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("caller gave up")), 80);
    const report = await resolveA2AAgentCardTrustProviders(signed, { trustProviders: [{ id: "s", url }], trustProviderSignal: controller.signal });
    expect(report.issues[0]?.message).toMatch(/caller gave up/);
  });

  it("the client hands its own timeoutMs to the JWKS fetch", async () => {
    const url = await jwksHost(() => undefined);
    const p = await peer(() => ({}), (host) => ({ ...goodCard(host), signatures: [{ protected: "e30", signature: "AA" }] }));
    const client = new A2AHttpClient({ agentCardUrl: `${p.url}/.well-known/agent-card.json`, timeoutMs: 200, signaturePolicy: { mode: "enforce", trustProviders: [{ id: "slow", url }] } } as never);
    const started = Date.now();
    await expect(client.fetchAgentCard()).rejects.toThrow(/trust_provider_fetch_failed|trust provider/i);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
