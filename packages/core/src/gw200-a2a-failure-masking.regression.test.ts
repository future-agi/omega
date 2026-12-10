import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  A2AClientError, A2AHttpClient, createInteractionTraceFromA2aExchange,
  parseA2ASseResponses, recordInteractionTraceToTraceSink, streamA2ASseResponses,
  type A2AClientExchangeResult, type A2AClientRequestOptions, type A2AJsonRpcResponse
} from "./a2a-client.js";
import { createAgentEndpoint } from "./agent-communication.js";
import { oneKeyGatewayRoute } from "./one-key-gateway.js";
import { knownSecretValuesNow, registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { JsonObject, JsonValue, TraceEvent, TraceSink } from "./types.js";

// Synthetic, deliberately non-production values. No environment credential is read by this suite.
const REGISTERED = ["sk", "gw200", "registered.ONLY.synthetic/quote\"slash\\+"].join("-");
const SENT = ["sk", "gw200", "sent.ONLY.synthetic/quote\"slash\\+"].join("-");
const HEADER = ["sk", "gw200", "header.ONLY.synthetic/+"].join("-");
const COOKIE = ["sk", "gw200", "cookie.ONLY.synthetic/+"].join("-");
const CUSTOM = ["sk", "gw200", "declared.ONLY.synthetic/+"].join("-");
const OLD_WATCHED = ["sk", "agentcc", "old.synthetic.only.0001"].join("-");
const NEW_WATCHED = ["sk", "agentcc", "new.synthetic.only.0002"].join("-");
const UNKNOWN = ["sk", "upstream", "unregisteredSyntheticValue000000000"].join("-");
const SHORT = "q7Z!";
const GENUINE = "genuine explanation; retry after maintenance";
const ENDPOINT = "https://a2a.example.invalid/rpc";

function spellings(value: string): string[] {
  const out = [value];
  let escaped = value;
  for (let i = 0; i < 3; i += 1) {
    escaped = JSON.stringify(escaped).slice(1, -1);
    out.push(escaped);
  }
  const encoded = encodeURIComponent(value);
  out.push(encoded, encoded.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()));
  let position = 0;
  out.push(encoded.replace(/%[0-9A-F]{2}/g, (part) => position++ % 2 === 0 ? part.toLowerCase() : part));
  return [...new Set(out)];
}

function diagnostic(values: readonly string[]): string {
  return [GENUINE, UNKNOWN, ...values.flatMap(spellings)].join(" | ");
}

function noKnown(value: unknown, values: readonly string[]): void {
  // Inspect includes non-enumerable Error fields; walk causes and leaves as well as rendered JSON.
  const seen = new Set<object>();
  const strings: string[] = [];
  const walk = (item: unknown): void => {
    if (typeof item === "string") { strings.push(item); return; }
    if (item === null || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    strings.push(String(item), inspect(item, { depth: null, showHidden: true }));
    const json = JSON.stringify(item);
    if (json !== undefined) strings.push(json);
    for (const name of Object.getOwnPropertyNames(item)) walk(Reflect.get(item, name));
  };
  walk(value);
  for (const text of strings) {
    for (const secret of values.flatMap(spellings)) expect(text).not.toContain(secret);
  }
}

function task(text: string, state = "failed"): JsonObject {
  const message = { kind: "message", messageId: "failure-message", role: "agent", parts: [{ kind: "text", text }], metadata: { diagnostic: text } };
  return {
    kind: "task", id: "task-1", contextId: "ctx-1",
    status: { state, timestamp: "2026-11-07T00:00:00Z", message },
    history: [message], artifacts: [{ artifactId: "artifact-1", parts: [{ kind: "text", text }], metadata: { diagnostic: text } }],
    metadata: { diagnostic: text, nested: [{ text }], retryable: false, retryAfterMs: 1234, code: "UPSTREAM_REFUSED", status: 200, nullable: null }
  };
}

function responseFor(payloads: readonly JsonObject[], sse: boolean): Response {
  if (!sse) return new Response(JSON.stringify(payloads[0]), { status: 200, headers: { "Content-Type": "application/json" } });
  // Split inside JSON strings and percent spellings; final block has no terminating newline.
  const bytes = new TextEncoder().encode(payloads.map((payload) => `data: ${JSON.stringify(payload)}`).join("\n\n"));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function sinkFor(values: readonly string[]): { sink: TraceSink; events: TraceEvent[]; stored: string[] } {
  const events: TraceEvent[] = [];
  const stored: string[] = [];
  return {
    events, stored,
    sink: { record(event) { noKnown(event, values); events.push(event); stored.push(JSON.stringify(event)); } }
  };
}

type Method = "sendMessage" | "getTask" | "cancelTask" | "streamMessage" | "resubscribeTask";
function call(client: A2AHttpClient, method: Method, options: A2AClientRequestOptions = {}): Promise<A2AClientExchangeResult> {
  return method === "sendMessage" || method === "streamMessage"
    ? client[method]({ content: "ordinary user question", taskId: "task-1" }, { rpcId: "rpc-1", ...options })
    : client[method]({ taskId: "task-1" }, { rpcId: "rpc-1", ...options });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("Expected rejection, but the exchange resolved.");
}

beforeEach(() => { resetKnownSecretValuesSourcesForTests(); });
afterEach(() => { resetKnownSecretValuesSourcesForTests(); });

describe("GW200 F2: failed A2A diagnostics are masked before returns, yields and tracing", () => {
  it.each<Method>(["sendMessage", "getTask", "cancelTask", "streamMessage", "resubscribeTask"])("%s masks every failed task copy without throwing or retrying", async (method) => {
    registerKnownSecretValuesSource(() => [REGISTERED]);
    const values = [REGISTERED, SENT, HEADER, COOKIE, CUSTOM, SHORT];
    const text = diagnostic(values);
    const original = task(text);
    const trace = sinkFor(values);
    let calls = 0;
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      agentCard: { name: "Synthetic peer", url: ENDPOINT, capabilities: { streaming: true }, securitySchemes: { declared: { type: "apiKey", in: "header", name: "X-Route-Access" } } },
      headers: { Authorization: `Bearer ${SENT}`, "X-Api-Key": HEADER, Cookie: `session=${COOKIE}; other=public`, "X-Route-Access": CUSTOM, "X-Tiny-Token": SHORT, "X-Request-Label": "operator-label" },
      trace: trace.sink,
      fetch: async (_input, init) => {
        calls += 1;
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${SENT}`);
        const request = JSON.parse(String(init?.body)) as JsonObject;
        return responseFor([{ jsonrpc: "2.0", id: request.id!, result: original }], method === "streamMessage" || method === "resubscribeTask");
      }
    });
    const result = await call(client, method);
    expect(calls).toBe(1);
    expect(result.result).toMatchObject({ kind: "task", id: "task-1", contextId: "ctx-1", status: { state: "failed" }, metadata: { retryable: false, retryAfterMs: 1234, code: "UPSTREAM_REFUSED", status: 200, nullable: null } });
    noKnown(result, values);
    noKnown(trace.events, values);
    noKnown(trace.stored, values);
    expect(trace.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(trace.events)).toContain(GENUINE);
    expect(JSON.stringify(result)).toContain(UNKNOWN);
    expect(JSON.stringify(result)).toContain("[redacted]");
    expect(original).toEqual(task(text));
  });

  it.each<Method>(["streamMessage", "resubscribeTask"])("%s masks failed status updates before raw responses and synthesized traces", async (method) => {
    registerKnownSecretValuesSource(() => [REGISTERED]);
    const text = diagnostic([REGISTERED, SENT]);
    const trace = sinkFor([REGISTERED, SENT]);
    const update: JsonObject = { kind: "status-update", taskId: "task-1", contextId: "ctx-1", final: true, status: { state: "failed", message: { role: "agent", messageId: "status-msg", parts: [{ kind: "text", text }] } }, metadata: { diagnostic: text, retryable: false } };
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, trace: trace.sink, headers: { Authorization: `Bearer ${SENT}` }, fetch: async () => responseFor([{ jsonrpc: "2.0", id: "rpc-1", result: update }], true) });
    const result = await call(client, method);
    noKnown(result, [REGISTERED, SENT]);
    noKnown(trace.stored, [REGISTERED, SENT]);
    expect(result.result).toMatchObject({ final: true, status: { state: "failed" }, metadata: { retryable: false } });
    expect(JSON.stringify(result)).toContain(UNKNOWN);
  });

  it.each(["parse", "yield"] as const)("the exported SSE %s boundary never exposes failed task values", async (mode) => {
    registerKnownSecretValuesSource(() => [REGISTERED]);
    const response = responseFor([{ jsonrpc: "2.0", id: "rpc-1", result: task(diagnostic([REGISTERED])) }], true);
    const items: A2AJsonRpcResponse[] = [];
    if (mode === "parse") items.push(...await parseA2ASseResponses(response));
    else for await (const item of streamA2ASseResponses(response)) { noKnown(item, [REGISTERED]); items.push(item); }
    noKnown(items, [REGISTERED]);
    expect(JSON.stringify(items)).toContain(UNKNOWN);
    expect(items[0]?.result).toMatchObject({ status: { state: "failed" } });
  });

  it("masks the exported exchange-to-trace mapping before a persistent sink receives data", async () => {
    registerKnownSecretValuesSource(() => [REGISTERED]);
    const local = createAgentEndpoint({ id: "local", kind: "agent" });
    const remote = createAgentEndpoint({ id: "remote", kind: "remote_agent" });
    const trace = createInteractionTraceFromA2aExchange({ request: { jsonrpc: "2.0", id: "rpc-1", method: "tasks/get" }, responses: [{ jsonrpc: "2.0", id: "rpc-1", result: task(diagnostic([REGISTERED])) }], local, remote });
    noKnown(trace, [REGISTERED]);
    const storage = sinkFor([REGISTERED]);
    const events = await recordInteractionTraceToTraceSink(trace, storage.sink);
    noKnown(events, [REGISTERED]);
    noKnown(storage.stored, [REGISTERED]);
    expect(storage.stored.length).toBeGreaterThan(0);
  });

  it.each([false, true])("JSON-RPC errors are sanitized including details and the full cause chain (SSE=%s)", async (sse) => {
    registerKnownSecretValuesSource(() => [REGISTERED]);
    const values = [REGISTERED, SENT];
    const text = diagnostic(values);
    let calls = 0;
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, headers: { Authorization: `Bearer ${SENT}` }, fetch: async () => { calls += 1; return responseFor([{ jsonrpc: "2.0", id: "rpc-1", error: { code: -32042, message: text, data: { diagnostic: text, retryable: false, retryAfterMs: 1234 } } }], sse); } });
    const error = await rejection(call(client, sse ? "streamMessage" : "sendMessage"));
    expect(error).toBeInstanceOf(A2AClientError);
    noKnown(error, values);
    expect(String(error)).toContain(GENUINE);
    expect(String(error)).toContain(UNKNOWN);
    expect((error as A2AClientError).details.response?.error).toMatchObject({ code: -32042, data: { retryable: false, retryAfterMs: 1234 } });
    expect(calls).toBe(1);
  });

  it.each([false, true])("mismatched failed replies still reject with sanitized details (SSE=%s)", async (sse) => {
    registerKnownSecretValuesSource(() => [REGISTERED]);
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: async () => responseFor([{ jsonrpc: "2.0", id: "wrong-id", result: task(diagnostic([REGISTERED])) }], sse) });
    const error = await rejection(call(client, sse ? "streamMessage" : "sendMessage"));
    expect(error).toBeInstanceOf(A2AClientError);
    expect(String(error)).toContain("does not match the request id");
    noKnown(error, [REGISTERED]);
  });

  it.each([false, true])("keeps complete genuine successful content unchanged (SSE=%s)", async (sse) => {
    registerKnownSecretValuesSource(() => [REGISTERED]);
    const successful = task(diagnostic([REGISTERED, SENT]), "completed");
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, headers: { Authorization: `Bearer ${SENT}` }, fetch: async () => responseFor([{ jsonrpc: "2.0", id: "rpc-1", result: successful }], sse) });
    const result = await call(client, sse ? "streamMessage" : "sendMessage");
    expect(result.result).toEqual(successful);
    expect(JSON.stringify(result.interactionTrace)).toContain(REGISTERED.replaceAll("\\", "\\\\").replaceAll('"', '\\"'));
  });

  it.each([false, true])("combines request-local sent snapshots with the currently watched key (SSE=%s)", async (sse) => {
    const env: Record<string, string | undefined> = { AGENTCC_API_KEY: OLD_WATCHED, AGENTCC_BASE_URL: "https://gateway.example.invalid/v1" };
    expect(oneKeyGatewayRoute("futureagi:synthetic-model", { env }, () => undefined)).toBeDefined();
    const headers = { Authorization: `Bearer ${SENT}` };
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, headers, fetch: async () => {
      headers.Authorization = "Bearer replacement.ONLY.synthetic";
      env.AGENTCC_API_KEY = NEW_WATCHED;
      // The in-flight header snapshot must never become a process-global credential source.
      expect(knownSecretValuesNow({})).not.toContain(SENT);
      expect(knownSecretValuesNow({})).not.toContain(OLD_WATCHED);
      return responseFor([{ jsonrpc: "2.0", id: "rpc-1", result: task(diagnostic([SENT, OLD_WATCHED, NEW_WATCHED])) }], sse);
    } });
    const result = await call(client, sse ? "streamMessage" : "sendMessage");
    noKnown(result, [SENT, OLD_WATCHED, NEW_WATCHED]);
    expect(knownSecretValuesNow({})).not.toContain(SENT);
  });

  it("does not contaminate a concurrent exchange or a later exchange with another request's headers", async () => {
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== null) { started(); await waiting; }
      return responseFor([{ jsonrpc: "2.0", id: "rpc-1", result: task(SENT) }], false);
    } });
    const first = call(client, "sendMessage", { headers: { Authorization: `Bearer ${SENT}` } });
    await entered;
    try {
      const other = await call(client, "sendMessage");
      expect((other.result as JsonObject).metadata).toMatchObject({ diagnostic: SENT });
    } finally { release(); }
    noKnown(await first, [SENT]);
    const later = await call(client, "sendMessage");
    expect((later.result as JsonObject).metadata).toMatchObject({ diagnostic: SENT });
  });

  it.each([false, true])("incomplete/throwing credential sources refuse without attaching secret causes (throw=%s)", async (throws) => {
    registerKnownSecretValuesSource(() => {
      if (throws) throw new Error(REGISTERED, { cause: new Error(SENT) });
      return { complete: false, values: [REGISTERED] };
    });
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, fetch: async () => responseFor([{ jsonrpc: "2.0", id: "rpc-1", result: task(diagnostic([REGISTERED, SENT])) }], false) });
    const error = await rejection(call(client, "sendMessage"));
    expect(error).toBeInstanceOf(Error);
    noKnown(error, [REGISTERED, SENT]);
  });
});
