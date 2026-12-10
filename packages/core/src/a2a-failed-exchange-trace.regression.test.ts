import { describe, expect, it } from "vitest";
import { A2AClientError, A2AHttpClient, type A2AClientRequestOptions } from "./a2a-client.js";
import type { JsonObject, TraceEvent, TraceSink } from "./types.js";

const ENDPOINT = "https://trace-peer.example.invalid/a2a";
// Synthetic fixture only; deliberately contains characters with alternate URI spellings.
const SENT = "a2a-trace.synthetic-only/credential+";
const RPC_ID = "trace-rpc";
const TASK_ID = "trace-task";
const OPTIONS = { rpcId: RPC_ID, traceId: "trace-exchange", runId: "run-exchange" };

type Call = (client: A2AHttpClient, options: A2AClientRequestOptions) => Promise<unknown>;
const calls: Array<{ method: string; stream: boolean; call: Call }> = [
  { method: "message/send", stream: false, call: (client, options) => client.sendMessage({ content: "Question", taskId: TASK_ID }, options) },
  { method: "message/stream", stream: true, call: (client, options) => client.streamMessage({ content: "Question", taskId: TASK_ID }, options) },
  { method: "tasks/get", stream: false, call: (client, options) => client.getTask({ taskId: TASK_ID }, options) },
  { method: "tasks/cancel", stream: false, call: (client, options) => client.cancelTask({ taskId: TASK_ID }, options) },
  { method: "tasks/resubscribe", stream: true, call: (client, options) => client.resubscribeTask({ taskId: TASK_ID }, options) },
  { method: "tasks/pushNotificationConfig/set", stream: false, call: (client, options) => client.setPushNotificationConfig({ taskId: TASK_ID, pushNotificationConfig: { url: "https://callback.example.invalid" } }, options) },
  { method: "tasks/pushNotificationConfig/get", stream: false, call: (client, options) => client.getPushNotificationConfig({ taskId: TASK_ID }, options) },
  { method: "tasks/pushNotificationConfig/list", stream: false, call: (client, options) => client.listPushNotificationConfigs({ taskId: TASK_ID }, options) },
  { method: "tasks/pushNotificationConfig/delete", stream: false, call: (client, options) => client.deletePushNotificationConfig({ taskId: TASK_ID, pushNotificationConfigId: "config-1" }, options) },
  { method: "GetExtendedAgentCard", stream: false, call: (client, options) => client.fetchExtendedAgentCard({}, options) },
  { method: "agent/authenticatedExtendedCard", stream: false, call: (client, options) => client.fetchExtendedAgentCard({ mode: "legacy-json-rpc" }, options) }
];

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("Expected the RPC to reject.");
}

function exchange(event: TraceEvent | undefined): JsonObject {
  expect(event).toBeDefined();
  const task = event!.data.task as JsonObject;
  expect(task.status).toBe("failed");
  return (task.metadata as JsonObject).exchange as JsonObject;
}

function errorResponse(kind: "http" | "parse" | "json-rpc", stream: boolean): Response {
  if (kind === "http") return new Response(`Peer unavailable ${SENT}`, { status: 503 });
  const data = kind === "parse"
    ? `not JSON ${SENT}`
    : JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, error: { code: -32042, message: `Peer refused ${SENT}`, data: { retryable: false } } });
  return new Response(stream ? `data: ${data}\n\n` : data, { status: 200 });
}

describe("C04129: sent A2A RPC failures leave an exchange trace", () => {
  for (const entry of calls) {
    it.each(["http", "parse", "json-rpc"] as const)(`${entry.method} records %s failures before rejecting, without changing the error`, async (kind) => {
      const events: TraceEvent[] = [];
      let dispatches = 0;
      const makeClient = (trace?: TraceSink): A2AHttpClient => new A2AHttpClient({
        endpointUrl: ENDPOINT,
        headers: { Authorization: `Bearer ${SENT}` },
        ...(trace !== undefined ? { trace } : {}),
        fetch: async () => { dispatches += 1; return errorResponse(kind, entry.stream); }
      });
      const withoutTrace = await rejection(entry.call(makeClient(), OPTIONS));
      const withTrace = await rejection(entry.call(makeClient({ record: async (event) => { await Promise.resolve(); events.push(event); } }), OPTIONS));
      expect(withTrace).toBeInstanceOf(A2AClientError);
      expect(withTrace).toMatchObject({
        name: (withoutTrace as A2AClientError).name,
        message: (withoutTrace as A2AClientError).message,
        details: (withoutTrace as A2AClientError).details
      });
      expect(dispatches).toBe(2);
      expect(events.map((event) => event.kind)).toEqual(["agent.task.delegated", "agent.task.completed"]);
      for (const event of events) {
        expect(event).toMatchObject({ traceId: OPTIONS.traceId, runId: OPTIONS.runId });
        const diagnostic = exchange(event);
        expect(JSON.parse(diagnostic.request as string)).toMatchObject({ jsonrpc: "2.0", id: RPC_ID, method: entry.method });
        expect(diagnostic).toMatchObject({ response: { status: kind === "http" ? 503 : 200 }, error: { kind } });
        expect((diagnostic.response as JsonObject).body).toContain("[redacted]");
      }
      expect(JSON.stringify(events)).not.toContain(SENT);
    });
  }

  it.each([false, true])("masks before truncation and bounds request and response diagnostics (stream=%s)", async (stream) => {
    const events: TraceEvent[] = [];
    const body = `${"x".repeat(1990)}${SENT} ${encodeURIComponent(SENT)} ${"z".repeat(3000)}`;
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      headers: { Authorization: `Bearer ${SENT}` },
      trace: { record(event) { events.push(event); } },
      fetch: async () => new Response(body, { status: 502 })
    });
    const input = { content: `${SENT} ${"q".repeat(4000)}`, taskId: TASK_ID };
    const error = await rejection(stream ? client.streamMessage(input, OPTIONS) : client.sendMessage(input, OPTIONS));
    expect(error).toMatchObject({ message: "A2A message/" + (stream ? "stream" : "send") + " failed with HTTP 502.", details: { status: 502 } });
    const diagnostic = exchange(events.at(-1));
    expect((diagnostic.request as string).length).toBe(2000);
    expect(((diagnostic.response as JsonObject).body as string).length).toBe(2000);
    expect((diagnostic.response as JsonObject).body).toBe(`${"x".repeat(1990)}[redacted]`);
    expect(JSON.stringify(events)).not.toContain(SENT);
    expect(JSON.stringify(events)).not.toContain(encodeURIComponent(SENT));
    expect(events.at(-1)?.data.task).toMatchObject({ id: TASK_ID });
  });

  it.each([false, true])("records the failing frame, not a successful completion, after a partial stream (malformed=%s)", async (malformed) => {
    const events: TraceEvent[] = [];
    const first = JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, result: { kind: "status-update", taskId: TASK_ID, status: { state: "working" } } });
    const last = malformed ? "broken-frame" : JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, error: { code: -32001, message: "last-frame-refused" } });
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      trace: { record(event) { events.push(event); } },
      fetch: async () => new Response(`data: ${first}\n\ndata: ${last}`, { status: 200 })
    });
    const error = await rejection(client.resubscribeTask({ taskId: TASK_ID }, OPTIONS));
    expect(error).toBeInstanceOf(A2AClientError);
    expect(events).toHaveLength(2);
    expect(exchange(events.at(-1))).toMatchObject({
      response: { status: 200, body: last },
      error: { kind: malformed ? "parse" : "json-rpc" }
    });
  });

  it.each([false, true])("retains the invalid non-object body (stream=%s)", async (stream) => {
    const events: TraceEvent[] = [];
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      trace: { record(event) { events.push(event); } },
      fetch: async () => new Response(stream ? "data: []\n\n" : "[]", { status: 200 })
    });
    const error = await rejection(stream ? client.streamMessage({ content: "question" }, OPTIONS) : client.sendMessage({ content: "question" }, OPTIONS));
    expect(error).toBeInstanceOf(A2AClientError);
    expect(exchange(events.at(-1))).toMatchObject({ response: { status: 200, body: "[]" }, error: { kind: "parse" } });
  });

  it("keeps JSON-RPC diagnostics bounded without changing complete thrown error details", async () => {
    const events: TraceEvent[] = [];
    const message = "genuine reason ".repeat(500);
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      trace: { record(event) { events.push(event); } },
      fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, error: { code: -32000, message } }), { status: 201 })
    });
    const error = await rejection(client.getTask({ taskId: TASK_ID }, { rpcId: RPC_ID }));
    expect(error).toMatchObject({ details: { response: { error: { message } } } });
    const diagnostic = exchange(events.at(-1));
    expect(diagnostic).toMatchObject({ response: { status: 201 }, error: { kind: "json-rpc" } });
    expect(((diagnostic.response as JsonObject).body as string).length).toBe(2000);
    expect(events.every((event) => event.runId === RPC_ID)).toBe(true);
    expect(new Set(events.map((event) => event.traceId)).size).toBe(1);
  });

  it.each([false, true])("preserves the exact thrown transport error even if the sink fails (sinkFails=%s)", async (sinkFails) => {
    const original = new TypeError("Synthetic network failure");
    const events: TraceEvent[] = [];
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      trace: { async record(event) { events.push(event); if (sinkFails) throw new Error("Synthetic sink failure"); } },
      fetch: async () => { throw original; }
    });
    const error = await rejection(client.getTask({ taskId: TASK_ID }, OPTIONS));
    expect(error).toBe(original);
    expect(events).toHaveLength(sinkFails ? 1 : 2);
    expect(exchange(events[0])).toMatchObject({ response: {}, error: { kind: "transport" } });
  });

  it("does not relabel a successful exchange when its trace sink throws", async () => {
    const original = new Error("Synthetic success sink failure");
    const events: TraceEvent[] = [];
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      trace: { record(event) { events.push(event); throw original; } },
      fetch: async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, result: { id: TASK_ID, status: { state: "completed" } } }))
    });
    expect(await rejection(client.getTask({ taskId: TASK_ID }, OPTIONS))).toBe(original);
    expect(events).toHaveLength(1);
    expect(events[0]?.data.task).toMatchObject({ status: "succeeded" });
  });

  it.each([false, true])("retains response-size enforcement without re-reading or logging an oversized body (stream=%s)", async (stream) => {
    const events: TraceEvent[] = [];
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      maxResponseBytes: 32,
      trace: { record(event) { events.push(event); } },
      fetch: async () => new Response("x".repeat(100), { status: 200 })
    });
    const error = await rejection(stream ? client.streamMessage({ content: "question" }, OPTIONS) : client.getTask({ taskId: TASK_ID }, OPTIONS));
    expect(error).toBeInstanceOf(A2AClientError);
    expect(String(error)).toContain("32 bytes");
    expect(exchange(events.at(-1))).toMatchObject({ response: { status: 200 }, error: { kind: "parse" } });
    expect((exchange(events.at(-1)).response as JsonObject).body).toBeUndefined();
  });

  it("keeps concurrent status, request identifiers and bodies local to each failed exchange", async () => {
    const events: TraceEvent[] = [];
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const client = new A2AHttpClient({
      endpointUrl: ENDPOINT,
      trace: { record(event) { events.push(event); } },
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as JsonObject;
        if (request.id === "first") { entered(); await waiting; return new Response("first-body", { status: 502 }); }
        return new Response("second-body", { status: 503 });
      }
    });
    const first = rejection(client.getTask({ taskId: "first-task" }, { rpcId: "first", traceId: "first-trace" }));
    await started;
    try { await rejection(client.getTask({ taskId: "second-task" }, { rpcId: "second", traceId: "second-trace" })); }
    finally { release(); }
    await first;
    expect(events).toHaveLength(4);
    for (const event of events) {
      const isFirst = event.traceId === "first-trace";
      expect(event.runId).toBe(isFirst ? "first" : "second");
      expect(exchange(event)).toMatchObject({ response: { status: isFirst ? 502 : 503, body: isFirst ? "first-body" : "second-body" } });
      expect(JSON.parse(exchange(event).request as string)).toMatchObject({ id: isFirst ? "first" : "second" });
    }
  });

  it("does not record an exchange for a request rejected before dispatch", async () => {
    const events: TraceEvent[] = [];
    let dispatches = 0;
    const client = new A2AHttpClient({ endpointUrl: ENDPOINT, trace: { record(event) { events.push(event); } }, fetch: async () => { dispatches += 1; return new Response(); } });
    await expect(client.deletePushNotificationConfig({ taskId: TASK_ID }, OPTIONS)).rejects.toThrow("requires pushNotificationConfigId");
    expect(events).toEqual([]);
    expect(dispatches).toBe(0);
  });
});
