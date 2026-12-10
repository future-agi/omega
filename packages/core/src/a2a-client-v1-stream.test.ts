import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { A2AClientError, A2AHttpClient, createA2AAgentCardJwsSigningInput, type JsonObject } from "./index.js";

const origin = "https://remote.example";
const card = { supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }], capabilities: { streaming: true } };
const task = (state = "TASK_STATE_SUBMITTED") => ({ id: "task-1", contextId: "context-1", status: { state } });
const status = (state = "TASK_STATE_WORKING") => ({ taskId: "task-1", contextId: "context-1", status: { state } });
const artifact = { taskId: "task-1", contextId: "context-1", artifact: { artifactId: "output", parts: [{ text: "answer" }] } };
const message = { messageId: "reply-1", role: "ROLE_AGENT", contextId: "context-1", parts: [{ text: "direct answer" }] };
const json = (value: unknown) => new Response(JSON.stringify(value));
const frame = (result: unknown, id: unknown = "rpc-1") => `data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`;
const sse = (text: string) => new Response(text, { headers: { "Content-Type": "text/event-stream" } });
async function collect(items: AsyncIterable<JsonObject>): Promise<JsonObject[]> {
  const results: JsonObject[] = [];
  for await (const item of items) results.push(item);
  return results;
}
function clientFor(reply: (init: RequestInit) => Response | Promise<Response>, options = {}) {
  const calls: RequestInit[] = [];
  const client = new A2AHttpClient({ endpointUrl: origin, agentCard: card, ...options, fetch: async (_url, init = {}) => {
    calls.push(init);
    return reply(init);
  } });
  return { client, calls };
}
const sendOptions = { rpcId: "rpc-1" };

describe("A2AHttpClient streamV1", () => {
  it("S1 streams task, working status, artifact and terminal status with v1 headers", async () => {
    const results = [{ task: task() }, { statusUpdate: status() }, { artifactUpdate: artifact }, { statusUpdate: status("TASK_STATE_COMPLETED") }];
    const calls: { url: string; init: RequestInit }[] = [];
    const client = new A2AHttpClient({ endpointUrl: origin, fetch: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return init.method === "GET" ? json(card) : sse(results.map((result) => frame(result)).join(""));
    } });
    expect(await collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).toEqual(results);
    expect(calls.map(({ url }) => url)).toEqual([`${origin}/.well-known/agent-card.json`, `${origin}/rpc`]);
    expect(calls.every(({ init }) => new Headers(init.headers).get("A2A-Version") === "1.0")).toBe(true);
    expect(new Headers(calls[1]?.init.headers).get("Accept")).toBe("text/event-stream");
    expect(new Headers(calls[1]?.init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(calls[1]?.init.body))).toMatchObject({ jsonrpc: "2.0", id: "rpc-1", method: "SendStreamingMessage", params: {} });
    expect(calls[1]?.init.redirect).toBe("manual");
  });

  it("streamV1 verifies a signed card before opening the stream", async () => {
    const key = "fixture-".repeat(4);
    const input = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: "v1-key" });
    const signed = { ...card, signatures: [{ protected: input.split(".")[0]!, signature: createHmac("sha256", key).update(input).digest("base64url") }] };
    const results = [{ task: task() }, { statusUpdate: status() }, { artifactUpdate: artifact }, { statusUpdate: status("TASK_STATE_COMPLETED") }];
    const cases: [JsonObject, boolean][] = [[signed, true], [{ ...signed, name: "Elsewhere" }, false], [card, false]];
    for (const [agentCard, opens] of cases) {
      const posts: RequestInit[] = [];
      const client = new A2AHttpClient({ endpointUrl: origin, signaturePolicy: { trustedKeys: { "v1-key": key } }, fetch: async (_url, init = {}) => {
        if (init.method === "GET") return json(agentCard);
        posts.push(init);
        return sse(results.map((result) => frame(result)).join(""));
      } });
      if (opens) expect(await collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).toEqual(results);
      else await expect(collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).rejects.toMatchObject({ details: { requestSent: false } });
      expect(posts).toHaveLength(opens ? 1 : 0);
    }
  });

  it("streamV1 refuses a card without streaming before any inspect warning", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const posts: RequestInit[] = [];
      const client = new A2AHttpClient({ endpointUrl: origin, signaturePolicy: { mode: "inspect", requireSignature: true, trustedKeys: { "v1-key": "fixture-".repeat(4) } }, fetch: async (_url, init = {}) => {
        if (init.method === "GET") return json({ ...card, capabilities: {} });
        posts.push(init);
        return sse("");
      } });
      await expect(collect(client.streamV1("SendStreamingMessage", {}, sendOptions)))
        .rejects.toMatchObject({ message: "A2A v1 streaming not supported.", details: { requestSent: false } });
      expect(posts).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it("S2 handles split UTF-8, CRLF and multiline data while ignoring SSE comments", async () => {
    const result = { message: { ...message, parts: [{ text: "answer π" }] } };
    const wire = `: heartbeat\r\nevent: message\r\nid: ignored\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":"rpc-1","result":${JSON.stringify(result)}}\r\n\r\n`;
    const bytes = new TextEncoder().encode(wire);
    const { client } = clientFor(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); }
    })), { agentCard: card });
    expect(await collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).toEqual([result]);
  });

  it("S3 subscribes to the requested task and validates the initial snapshot", async () => {
    const { client, calls } = clientFor(() => sse(frame({ task: task() }) + frame({ statusUpdate: status("TASK_STATE_COMPLETED") })));
    await collect(client.streamV1("SubscribeToTask", { id: "task-1" }, sendOptions));
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({ method: "SubscribeToTask", params: { id: "task-1" } });
    await expect(collect(client.streamV1("SubscribeToTask", { id: "other-task" }, sendOptions))).rejects.toThrow(/invalid/);
  });

  it.each([
    ["two arms", { task: task(), statusUpdate: status() }],
    ["no arm", {}],
    ["null arm", { task: null }],
    ["missing task id", { task: { ...task(), id: "" } }],
    ["missing context", { task: { ...task(), contextId: "" } }],
    ["unknown state", { task: task("TASK_STATE_UNKNOWN") }],
    ["malformed message", { message: { ...message, messageId: "" } }],
    ["update before snapshot", { statusUpdate: status() }],
    ["artifact before snapshot", { artifactUpdate: artifact }]
  ])("S4 rejects %s stream results", async (_name, result) => {
    const { client } = clientFor(() => sse(frame(result)));
    await expect(collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).rejects.toMatchObject({ details: { requestSent: true } });
  });

  it.each([
    ["task", { statusUpdate: { ...status(), taskId: "other-task" } }],
    ["context", { statusUpdate: { ...status(), contextId: "other-context" } }],
    ["artifact task", { artifactUpdate: { ...artifact, taskId: "other-task" } }],
    ["artifact context", { artifactUpdate: { ...artifact, contextId: "other-context" } }],
    ["nested message context", { statusUpdate: { ...status(), status: { state: "TASK_STATE_WORKING", message: { ...message, contextId: "other" } } } }],
    ["second task", { task: task() }],
    ["message after task", { message }]
  ])("S5 rejects mismatched or out-of-order %s", async (_name, result) => {
    const { client } = clientFor(() => sse(frame({ task: task() }) + frame(result)));
    await expect(collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).rejects.toThrow(/invalid/);
  });

  it("S6 checks caller context and JSON-RPC envelope ids and unions", async () => {
    const { client } = clientFor(() => sse(frame({ task: task() })));
    await expect(collect(client.streamV1("SendStreamingMessage", { message: { contextId: "other" } }, sendOptions))).rejects.toThrow(/invalid/);
    for (const payload of [
      { jsonrpc: "1.0", id: "rpc-1", result: { task: task() } },
      { jsonrpc: "2.0", id: "other", result: { task: task() } },
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "private" } },
      { jsonrpc: "2.0", id: "rpc-1", result: {}, error: { code: -32001, message: "private" } },
      { jsonrpc: "2.0", id: "rpc-1", error: { code: "-32001", message: "private" } },
      { jsonrpc: "2.0", id: "rpc-1" }
    ]) {
      const remote = clientFor(() => sse(`data: ${JSON.stringify(payload)}\n\n`));
      await expect(collect(remote.client.streamV1("SendStreamingMessage", {}, sendOptions))).rejects.toThrow(/invalid/);
    }
  });

  it("S7 decodes error frames and non-2xx JSON errors without leaking remote values", async () => {
    for (const httpError of [false, true]) {
      const payload = { jsonrpc: "2.0", id: "rpc-1", error: { code: -32009, message: "private q!", data: "private q!" } };
      const { client } = clientFor(() => httpError ? new Response(JSON.stringify(payload), { status: 400 }) : sse(`data: ${JSON.stringify(payload)}\n\n`));
      const error = await collect(client.streamV1("SendStreamingMessage", {}, sendOptions)).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(A2AClientError);
      expect(error).toMatchObject({ details: { response: { error: { code: -32009 } }, requestSent: true } });
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain("private");
    }
  });

  it.each(["frame", "total"])("S8 enforces the %s byte cap and cancels the body", async (mode) => {
    let cancelled = false;
    const prefix = frame({ task: task() });
    const data = mode === "frame" ? `data: ${"x".repeat(1500)}` : prefix + frame({ statusUpdate: status() }).repeat(12);
    const { client } = clientFor(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(data);
        for (let offset = 0; offset < bytes.length; offset += 100) controller.enqueue(bytes.slice(offset, offset + 100));
      },
      cancel() { cancelled = true; }
    })), { maxResponseBytes: 1024 });
    await expect(collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).rejects.toThrow(/larger|bytes/);
    expect(cancelled).toBe(true);
  });

  it("S9 aborts a stalled body on the caller signal even when the body ignores it", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    let cancelled = false;
    const { client } = clientFor(() => new Response(new ReadableStream({
      start() { started(); }, cancel() { cancelled = true; }
    })));
    const controller = new AbortController();
    const result = collect(client.streamV1("SendStreamingMessage", {}, { ...sendOptions, signal: controller.signal }));
    const check = expect(result).rejects.toThrow();
    await ready;
    controller.abort(new Error("private reason"));
    await check;
    expect(cancelled).toBe(true);
  });

  it("S10 enforces its deadline throughout stalled body consumption", async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const { client } = clientFor(() => new Response(new ReadableStream({ cancel() { cancelled = true; } })), { timeoutMs: 10 });
      const result = collect(client.streamV1("SendStreamingMessage", {}, sendOptions));
      const check = expect(result).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(11);
      await check;
      expect(cancelled).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("S11 cancels on early consumer return and rejects malformed or empty SSE", async () => {
    let cancelled = false;
    const { client } = clientFor(() => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame({ task: task() }))); },
      cancel() { cancelled = true; }
    })));
    for await (const _result of client.streamV1("SendStreamingMessage", {}, sendOptions)) break;
    expect(cancelled).toBe(true);
    for (const wire of ["data: invalid-private-json\n\n", ": heartbeat\n\n", "data: [DONE]\n\n"]) {
      const remote = clientFor(() => sse(wire));
      const error = await collect(remote.client.streamV1("SendStreamingMessage", {}, sendOptions)).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(A2AClientError);
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain("private");
    }
  });

  it("S12 refuses streaming before POST when the card disables it", async () => {
    const { client, calls } = clientFor(() => sse(""), { agentCard: { ...card, capabilities: { streaming: false } } });
    await expect(collect(client.streamV1("SendStreamingMessage", {}, sendOptions))).rejects.toMatchObject({
      message: "A2A v1 streaming not supported.", details: { requestSent: false }
    });
    expect(calls).toEqual([]);
  });
});

describe("A2AHttpClient streamV1 interfaces", () => {
  const restCard = { supportedInterfaces: [{ protocolBinding: "HTTP+JSON", protocolVersion: "1.0", url: "/a2a/greet/v1" }], capabilities: { streaming: true } };
  const restFrame = (result: unknown) => `data: ${JSON.stringify(result)}\n\n`;
  const errorBody = { error: { code: 404, status: "NOT_FOUND", message: "private q!", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] } };
  function restClient(reply: (init: RequestInit) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = new A2AHttpClient({ endpointUrl: origin, fetch: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return init.method === "GET" ? json(restCard) : reply(init);
    } });
    return { client, calls };
  }

  it("streamV1 over HTTP+JSON yields StreamResponse frames", async () => {
    const results = [{ task: task() }, { statusUpdate: status() }, { artifactUpdate: artifact }, { statusUpdate: status("TASK_STATE_COMPLETED") }];
    const sent = { message: { messageId: "m-1", role: "ROLE_USER", parts: [{ text: "hi" }] } };
    const { client, calls } = restClient(() => sse(results.map(restFrame).join("")));
    expect(await collect(client.streamV1("SendStreamingMessage", sent, sendOptions))).toEqual(results);
    expect(calls.map(({ url, init }) => `${String(init.method)} ${url}`)).toEqual([`GET ${origin}/.well-known/agent-card.json`, `POST ${origin}/a2a/greet/v1/message:stream`]);
    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get("Accept")).toBe("text/event-stream");
    expect(headers.get("Content-Type")).toBe("application/a2a+json");
    expect(headers.get("A2A-Version")).toBe("1.0");
    expect(calls[1]?.init.redirect).toBe("manual");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual(sent);
    const subscribed = restClient(() => sse([{ task: task("TASK_STATE_WORKING") }, { statusUpdate: status("TASK_STATE_COMPLETED") }].map(restFrame).join("")));
    await collect(subscribed.client.streamV1("SubscribeToTask", { id: "task-1" }, sendOptions));
    expect(subscribed.calls[1]?.url).toBe(`${origin}/a2a/greet/v1/tasks/task-1:subscribe`);
    expect(JSON.parse(String(subscribed.calls[1]?.init.body))).toEqual({});
    // A section 11.6 error, in a frame or before the headers, maps onto the JSON-RPC code without the peer's text.
    for (const reply of [() => sse(restFrame(errorBody)), () => new Response(JSON.stringify(errorBody), { status: 404, headers: { "Content-Type": "application/a2a+json" } })]) {
      const failed = restClient(reply);
      const error = await collect(failed.client.streamV1("SendStreamingMessage", sent, sendOptions)).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(A2AClientError);
      expect(error).toMatchObject({ message: "A2A v1 RPC error.", details: { response: { error: { code: -32001 } }, requestSent: true } });
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain("private");
    }
  });

  it("streamV1 sends the interface tenant in params", async () => {
    const tenantCard = { ...card, supportedInterfaces: [{ ...card.supportedInterfaces[0]!, tenant: "acme" }] };
    const { client, calls } = clientFor(() => sse(frame({ task: task("TASK_STATE_WORKING") }) + frame({ statusUpdate: status("TASK_STATE_COMPLETED") })), { agentCard: tenantCard });
    await collect(client.streamV1("SubscribeToTask", { id: "task-1" }, sendOptions));
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({ method: "SubscribeToTask", params: { id: "task-1", tenant: "acme" } });
    await expect(collect(client.streamV1("SubscribeToTask", { id: "task-1", tenant: "other" }, sendOptions)))
      .rejects.toMatchObject({ message: "A2A v1 tenant refused.", details: { requestSent: false } });
    expect(calls).toHaveLength(1);
  });
});
