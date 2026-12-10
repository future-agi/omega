import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { A2AClientError, A2AHttpClient, createA2AAgentCardJwsSigningInput, type A2AClientRequestOptions, type JsonObject } from "./index.js";

const origin = "https://remote.example";
const binding = (version = "1.0", url = "/rpc") => ({ protocolBinding: "JSONRPC", protocolVersion: version, url });
const card = (supportedInterfaces = [binding()]) => ({ name: "Remote", supportedInterfaces });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
type Call = { url: string; init: RequestInit; body: JsonObject };
function peer(agentCard: JsonObject = card(), reply: (call: Call) => Response | Promise<Response> = () => json({})) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const call = { url: String(input), init, body: JSON.parse(String(init.body ?? "{}")) as JsonObject };
    calls.push(call);
    return init.method === "GET" ? json(agentCard) : reply(call);
  };
  return { calls, fetch: fetchImpl };
}
const ok = ({ body }: Call) => json({ jsonrpc: "2.0", id: body.id, result: { answer: "ready" } });

describe("A2AHttpClient requestV1", () => {
  it("1 selects the first JSONRPC 1.0 binding without a legacy fallback", async () => {
    for (const interfaces of [[binding("0.3", "/old"), binding("1.0.7", "/new"), binding("1.0", "/later")], [binding()]]) {
      const remote = peer(card(interfaces), ok);
      expect(await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("SendMessage", {})).toEqual({ answer: "ready" });
      expect(remote.calls[1]?.url).toBe(`${origin}${interfaces.length > 1 ? "/new" : "/rpc"}`);
    }
    for (const interfaces of [[], [binding("0.3")], [binding("1.1")], [binding("1.00")]]) {
      const remote = peer(card(interfaces), ok);
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("SendMessage", {})).rejects.toThrow();
      expect(remote.calls.map(({ init }) => init.method)).toEqual(["GET"]);
    }
  });

  it("2 resolves root and nested discovery and relative interfaces with version headers", async () => {
    for (const agentCardUrl of [undefined, `${origin}/a2a/entry/.well-known/agent-card.json`]) {
      const remote = peer(card([binding("1.0", "../rpc")]), ok);
      const client = new A2AHttpClient({ endpointUrl: origin, agentCardUrl, fetch: remote.fetch });
      await client.requestV1("GetTask", { id: "task-1" });
      const discovery = agentCardUrl ?? `${origin}/.well-known/agent-card.json`;
      expect(remote.calls.map(({ url }) => url)).toEqual([discovery, new URL("../rpc", discovery).href]);
      expect(remote.calls.every(({ init }) => new Headers(init.headers).get("A2A-Version") === "1.0")).toBe(true);
      expect(remote.calls[1]?.body).toMatchObject({ jsonrpc: "2.0", method: "GetTask", params: { id: "task-1" } });
    }
  });

  it("lens policy enforcement refuses unsigned or tampered v1 cards and unmet authentication before RPC", async () => {
    const key = "a2a-fixture-signature-key-32-bytes";
    const input = createA2AAgentCardJwsSigningInput(card(), { alg: "HS256", kid: "v1-key" });
    const signed = { ...card(), signatures: [{ protected: input.split(".")[0]!, signature: createHmac("sha256", key).update(input).digest("base64url") }] };
    const policies: A2AClientRequestOptions[] = [
      { signaturePolicy: { mode: "enforce", trustedKeys: { "v1-key": key } } },
      { signaturePolicy: { trustedKeys: { "v1-key": key } } },
      { authPolicy: { mode: "enforce", requireAuthentication: true } }
    ];
    for (const agentCard of [card(), { ...signed, supportedInterfaces: [binding("1.0", "/tampered")] }]) {
      for (const policy of policies) {
        for (const perCall of [false, true]) {
          const remote = peer(agentCard, ok);
          const client = new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, ...(perCall ? {} : policy) });
          const error = await client.requestV1("SendMessage", {}, perCall ? policy : {}).catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(A2AClientError);
          expect(error).toMatchObject({ details: { requestSent: false } });
          expect(remote.calls.filter(({ init }) => init.method === "POST")).toEqual([]);
        }
      }
    }
    const remote = peer(card(), ok);
    const client = new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, signaturePolicy: "enforce", authPolicy: "enforce" });
    await expect(client.requestV1("GetTask", {}, { signaturePolicy: "off", authPolicy: "off" })).resolves.toEqual({ answer: "ready" });
  });

  const signingKey = "fixture-".repeat(4);
  /** An HS256 signature over the card as given, built with the legacy signing input (no defaults removed). */
  const signCard = (unsigned: JsonObject, kid = "v1-key"): JsonObject => {
    const input = createA2AAgentCardJwsSigningInput(unsigned, { alg: "HS256", kid });
    return { ...unsigned, signatures: [{ protected: input.split(".")[0]!, signature: createHmac("sha256", signingKey).update(input).digest("base64url") }] };
  };
  const posts = (calls: Call[]) => calls.filter(({ init }) => init.method === "POST");

  it("enforce sends to a validly signed 1.0 card with a trusted key", async () => {
    const trusted = { trustedKeys: { "v1-key": signingKey } };
    for (const policy of [{ mode: "enforce" as const, ...trusted }, trusted]) {
      for (const perCall of [false, true]) {
        const remote = peer(signCard(card()), ok);
        const client = new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, ...(perCall ? {} : { signaturePolicy: policy }) });
        await expect(client.requestV1("SendMessage", {}, perCall ? { signaturePolicy: policy } : {})).resolves.toEqual({ answer: "ready" });
        expect(posts(remote.calls)).toHaveLength(1);
      }
    }
    const unknownKid = peer(signCard(card(), "other-key"), ok);
    await expect(new A2AHttpClient({ endpointUrl: origin, fetch: unknownKid.fetch, signaturePolicy: trusted }).requestV1("SendMessage", {}))
      .rejects.toMatchObject({ details: { requestSent: false } });
    expect(posts(unknownKid.calls)).toEqual([]);
    // A card served from the cache is checked again: a key it does not verify with refuses the call before RPC.
    const remote = peer(signCard(card()), ok);
    const client = new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, signaturePolicy: trusted });
    await expect(client.requestV1("GetTask", { id: "task-1" })).resolves.toEqual({ answer: "ready" });
    await expect(client.requestV1("GetTask", { id: "task-1" }, { signaturePolicy: { trustedKeys: { "v1-key": `${signingKey}-rotated` } } }))
      .rejects.toMatchObject({ details: { requestSent: false } });
    expect(remote.calls.map(({ init }) => init.method)).toEqual(["GET", "POST"]);
    // A per-call key that verifies nothing (an HS256 secret under 32 bytes) is refused before any request, the card fetch included.
    const misconfigured = peer(signCard(card()), ok);
    const refusal = await new A2AHttpClient({ endpointUrl: origin, fetch: misconfigured.fetch })
      .requestV1("SendMessage", {}, { signaturePolicy: { trustedKeys: { "v1-key": "short" } } }).catch((caught: unknown) => caught);
    expect(refusal).toBeInstanceOf(A2AClientError);
    expect(refusal).toMatchObject({ message: expect.stringMatching(/verify nothing/), details: { requestSent: false } });
    expect(misconfigured.calls).toEqual([]);
  });

  it("verifies a 1.0 card whose protected header carries typ JOSE, as the agent server signs it", async () => {
    const input = createA2AAgentCardJwsSigningInput(card(), { alg: "HS256", kid: "v1-key", typ: "JOSE" });
    const served = { ...card(), signatures: [{ protected: input.split(".")[0]!, signature: createHmac("sha256", signingKey).update(input).digest("base64url") }] };
    const remote = peer(served, ok);
    await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, signaturePolicy: { trustedKeys: { "v1-key": signingKey } } }).requestV1("SendMessage", {}))
      .resolves.toEqual({ answer: "ready" });
    expect(posts(remote.calls)).toHaveLength(1);
  });

  it("verifies a card whose empty optional fields were omitted before signing (proto presence)", async () => {
    const skill = { id: "quote", name: "Quote", description: "Quotes a rate.", tags: ["fx"] };
    const signedForm = { ...card(), capabilities: {}, skills: [skill] };
    const signatures = signCard(signedForm).signatures!;
    const served = {
      ...signedForm, securitySchemes: {}, securityRequirements: [], capabilities: { extensions: [] },
      skills: [{ ...skill, examples: [], inputModes: [], outputModes: [], securityRequirements: [] }], signatures
    };
    const signaturePolicy = { trustedKeys: { "v1-key": signingKey } };
    const remote = peer(served, ok);
    await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, signaturePolicy }).requestV1("SendMessage", {}))
      .resolves.toEqual({ answer: "ready" });
    expect(posts(remote.calls)).toHaveLength(1);
    // Only the listed implicit defaults are dropped: an empty value on a field with explicit presence is signed content.
    for (const altered of [{ ...served, documentationUrl: "" }, { ...served, capabilities: { extensions: [], streaming: false } }]) {
      const refused = peer(altered, ok);
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: refused.fetch, signaturePolicy }).requestV1("SendMessage", {}))
        .rejects.toMatchObject({ details: { requestSent: false } });
      expect(posts(refused.calls)).toEqual([]);
    }
  });

  it("inspect sends after a failed v1 check and records it", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const signaturePolicy = { mode: "inspect" as const, trustedKeys: { "v1-key": signingKey } };
    try {
      for (const agentCard of [{ ...signCard(card()), name: "Elsewhere" }, signCard(card(), "unknown-kid")]) {
        warn.mockClear();
        const remote = peer(agentCard, ok);
        await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, signaturePolicy }).requestV1("SendMessage", {}))
          .resolves.toEqual({ answer: "ready" });
        expect(posts(remote.calls)).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[1]).toMatchObject({ code: "OMEGA_A2A_SIGNATURE_INSPECT_SENT" });
        expect(String(warn.mock.calls[0]?.[0])).not.toContain("unknown-kid");
      }
      warn.mockClear();
      const verified = peer(signCard(card()), ok);
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: verified.fetch, signaturePolicy }).requestV1("SendMessage", {}))
        .resolves.toEqual({ answer: "ready" });
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it("lens discovery headers stay on discovery and RPC headers stay on RPC", async () => {
    for (const agentCardHeaders of [undefined, { Authorization: "Bearer card-only", "X-Card-Key": "card-key", "A2A-Version": "0.3" }]) {
      const remote = peer(card(), ok);
      const client = new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, agentCardHeaders,
        headers: { Authorization: "Bearer rpc-default", "X-Rpc-Key": "rpc-key", "A2A-Version": "0.3" } });
      await client.requestV1("GetTask", {}, { headers: { authorization: "Bearer rpc-call", "a2a-version": "0.2" } });
      const discovery = new Headers(remote.calls[0]?.init.headers);
      const rpc = new Headers(remote.calls[1]?.init.headers);
      expect(discovery.get("Authorization")).toBe(agentCardHeaders ? "Bearer card-only" : null);
      expect(discovery.get("X-Card-Key")).toBe(agentCardHeaders ? "card-key" : null);
      expect(discovery.get("X-Rpc-Key")).toBeNull();
      expect(rpc.get("Authorization")).toBe("Bearer rpc-call");
      expect(rpc.get("X-Rpc-Key")).toBe("rpc-key");
      expect(rpc.get("X-Card-Key")).toBeNull();
      expect(discovery.get("A2A-Version")).toBe("1.0");
      expect(rpc.get("A2A-Version")).toBe("1.0");
    }
  });

  it("lens JSON-object HTTP rejections keep status unless a complete valid RPC error envelope exists", async () => {
    for (const status of [401, 403]) {
      for (const payload of [
        { error: { code: "unauthorized" } },
        { error: { code: -32001, message: "not an envelope" } },
        { jsonrpc: "2.0", id: "fixed", error: { code: "unauthorized", message: "not numeric" } },
        { jsonrpc: "2.0", id: "other", error: { code: -32001, message: "wrong id" } },
        { jsonrpc: "2.0", id: "fixed", result: {}, error: { code: -32001, message: "bad union" } }
      ]) {
        const remote = peer(card(), () => json(payload, status));
        const error = await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch })
          .requestV1("SendMessage", {}, { rpcId: "fixed" }).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(A2AClientError);
        expect(error).toMatchObject({ details: { status, requestSent: true } });
        expect((error as A2AClientError).details.response).toBeUndefined();
      }
    }
    const remote = peer(card(), () => json({ jsonrpc: "2.0", id: "other", result: {} }));
    await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("GetTask", {}))
      .rejects.toMatchObject({ details: { status: 200, requestSent: true } });
  });

  it("2 refuses a missing v1 card without trying the legacy discovery path", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => { calls.push(String(url)); return json({}, 404); };
    await expect(new A2AHttpClient({ endpointUrl: origin, fetch: fetchImpl }).requestV1("GetTask", {})).rejects.toThrow();
    expect(calls).toEqual([`${origin}/.well-known/agent-card.json`]);
  });

  it("8 decodes a complete RPC error from a non-2xx body before diagnostic truncation", async () => {
    const remote = peer(card(), ({ body }) => json({
      jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "peer detail".repeat(400), data: { private: "hidden" } }
    }, 404));
    const error = await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("GetTask", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(A2AClientError);
    expect(error).toMatchObject({ details: { status: 404, response: { error: { code: -32001 } } } });
    expect(String(error)).not.toContain("peer detail");
    expect(JSON.stringify(error)).not.toContain("hidden");
  });

  it("8 rejects malformed envelopes and mismatched response ids", async () => {
    for (const payload of [
      { jsonrpc: "1.0", id: "fixed", result: {} },
      { jsonrpc: "2.0", id: "other", result: {} },
      { jsonrpc: "2.0", id: "fixed", result: {}, error: { code: -32001, message: "bad union" } },
      { jsonrpc: "2.0", id: "fixed" },
      { jsonrpc: "2.0", id: "fixed", error: { code: "-32001", message: "not numeric" } }
    ]) {
      const remote = peer(card(), () => json(payload));
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("GetTask", {}, { rpcId: "fixed" })).rejects.toThrow();
    }
  });

  it("9 honors caller cancellation and a deadline across discovery and response consumption", async () => {
    const stalled: typeof fetch = async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        const abort = () => controller.error(new Error("aborted"));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener("abort", abort, { once: true });
      }
    }));
    const controller = new AbortController();
    const cancelled = new A2AHttpClient({ endpointUrl: origin, fetch: stalled }).requestV1("GetTask", {}, { signal: controller.signal });
    const cancellationCheck = expect(cancelled).rejects.toThrow();
    controller.abort();
    await cancellationCheck;
    vi.useFakeTimers();
    try {
      const timed = new A2AHttpClient({ endpointUrl: origin, fetch: stalled, timeoutMs: 10 }).requestV1("GetTask", {});
      const timeoutCheck = expect(timed).rejects.toThrow(/timed out|transport/);
      await vi.advanceTimersByTimeAsync(11);
      await timeoutCheck;
    } finally { vi.useRealTimers(); }
  });

  it("9 bounds streamed discovery and RPC responses and cancels oversized bodies", async () => {
    for (const oversizedCard of [true, false]) {
      let cancelled = false;
      const oversized = () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(2048))); },
        cancel() { cancelled = true; }
      }));
      const fetchImpl: typeof fetch = async (_url, init) => init?.method === "GET" && !oversizedCard ? json(card()) : oversized();
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: fetchImpl, maxResponseBytes: 1024 }).requestV1("GetTask", {})).rejects.toThrow();
      expect(cancelled).toBe(true);
    }
  });

  it("11 withholds echoed credentials from errors and emits no v1 diagnostic traces", async () => {
    const secret = "q!";
    const events: unknown[] = [];
    const remote = peer(card(), ({ body }) => json({ jsonrpc: "2.0", id: body.id, error: { code: -32009, message: secret, data: secret } }, 400));
    const error = await new A2AHttpClient({
      endpointUrl: origin, fetch: remote.fetch, headers: { Authorization: `Bearer ${secret}` },
      trace: { record: (event) => { events.push(event); } }
    }).requestV1("SendMessage", {}).catch((caught: unknown) => caught);
    expect(`${String(error)} ${JSON.stringify(error)} ${JSON.stringify(events)}`).not.toContain(secret);
    expect(events).toEqual([]);
  });

  it("12 refuses unsafe cards, interfaces, extensions, tenants and redirects before credential egress", async () => {
    for (const agentCard of [
      card([binding("1.0", "https://other.example/rpc")]),
      card([binding("1.0", "http://remote.example/rpc")]),
      card([binding("1.0", "https://user:pass@remote.example/rpc")]),
      { ...card(), capabilities: { extensions: [{ uri: "urn:required", required: true }] } },
      { ...card(), supportedInterfaces: [{ ...binding(), tenant: "" }] },
      { ...card(), supportedInterfaces: [{ ...binding(), tenant: 7 }] }
    ]) {
      const remote = peer(agentCard, ok);
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, headers: { Authorization: "Bearer fixture" } }).requestV1("SendMessage", {})).rejects.toThrow();
      expect(remote.calls.every(({ url, init }) => new URL(url).origin === origin && init.method === "GET")).toBe(true);
    }
    for (const agentCardUrl of ["https://other.example/card", "https://user:pass@remote.example/card"]) {
      const remote = peer(card(), ok);
      await expect(new A2AHttpClient({ endpointUrl: origin, agentCardUrl, fetch: remote.fetch }).requestV1("SendMessage", {})).rejects.toThrow();
      expect(remote.calls).toEqual([]);
    }
    for (const redirectCard of [true, false]) {
      const calls: string[] = [];
      const fetchImpl: typeof fetch = async (url, init) => {
        calls.push(String(url));
        if (init?.method === "GET" && !redirectCard) return json(card());
        expect(init?.redirect).toBe("manual");
        return new Response(null, { status: 307, headers: { location: "https://other.example/redirect" } });
      };
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: fetchImpl }).requestV1("SendMessage", {})).rejects.toThrow();
      expect(calls.every((url) => new URL(url).origin === origin)).toBe(true);
    }
  });

  it("12 permits HTTP only for a configured localhost or 127.0.0.1 origin", async () => {
    for (const base of ["http://localhost:8787", "http://127.0.0.1:8787", "http://remote.example"]) {
      const remote = peer(card(), ok);
      const result = new A2AHttpClient({ endpointUrl: base, fetch: remote.fetch }).requestV1("GetTask", {});
      if (base.includes("remote.example")) {
        await expect(result).rejects.toThrow();
        expect(remote.calls).toEqual([]);
      } else await expect(result).resolves.toEqual({ answer: "ready" });
    }
  });

  it("14 preserves legacy methods, user message shape and discovery fallback", async () => {
    const calls: Call[] = [];
    const fetchImpl: typeof fetch = async (url, init = {}) => {
      const body = JSON.parse(String(init.body ?? "{}")) as JsonObject;
      calls.push({ url: String(url), init, body });
      if (init.method === "GET") return String(url).endsWith("agent-card.json") ? json({}, 404) : json({ name: "Legacy", url: `${origin}/old`, supportedInterfaces: [binding("0.3", `${origin}/old`)] });
      return json({ jsonrpc: "2.0", id: body.id, result: { kind: "task", id: "old-task", status: { state: "completed" } } });
    };
    const client = new A2AHttpClient({ agentCardUrl: `${origin}/.well-known/agent-card.json`, fetch: fetchImpl });
    await client.sendMessage({ content: "legacy" });
    await client.getTask({ taskId: "old-task" });
    expect(calls.slice(0, 2).map(({ url }) => url)).toEqual([`${origin}/.well-known/agent-card.json`, `${origin}/.well-known/agent.json`]);
    const posts = calls.filter(({ init }) => init.method === "POST");
    expect(posts.map(({ body }) => body.method)).toEqual(["message/send", "tasks/get"]);
    expect(posts[0]?.body.params).toMatchObject({ message: { role: "user", kind: "message", parts: [{ kind: "text", text: "legacy" }] } });
    expect(calls.every(({ init }) => new Headers(init.headers).get("A2A-Version") === null)).toBe(true);
  });
});

const reply = (result: unknown) => ({ body }: Call) => json({ jsonrpc: "2.0", id: body.id, result });
const v1Task = (state = "TASK_STATE_CANCELED", id = "task-1") => ({ id, contextId: "context-1", status: { state } });
type V1Method = Parameters<A2AHttpClient["requestV1"]>[0];
const settle = (promise: Promise<unknown>): { done: boolean; error?: unknown } => {
  const state: { done: boolean; error?: unknown } = { done: false };
  promise.then(() => { state.done = true; }, (error: unknown) => { state.done = true; state.error = error; });
  return state;
};

describe("A2AHttpClient requestV1 task operations", () => {
  it("requestV1 CancelTask posts the v1 method and returns the validated Task", async () => {
    const remote = peer(card(), reply(v1Task()));
    expect(await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("CancelTask", { id: "task-1" })).toEqual(v1Task());
    expect(remote.calls[1]?.body).toMatchObject({ jsonrpc: "2.0", method: "CancelTask", params: { id: "task-1" } });
    expect(new Headers(remote.calls[1]?.init.headers).get("A2A-Version")).toBe("1.0");
    expect(remote.calls[1]?.init.redirect).toBe("manual");
    for (const result of [{}, null, [], "canceled", { ...v1Task(), id: "" }, { ...v1Task(), id: 7 }, { id: "task-1" },
      { id: "task-1", status: "TASK_STATE_CANCELED" }, { id: "task-1", status: { state: "canceled" } },
      { id: "task-1", status: { state: "TASK_STATE_UNKNOWN" } }]) {
      const malformed = peer(card(), reply(result));
      const error = await new A2AHttpClient({ endpointUrl: origin, fetch: malformed.fetch })
        .requestV1("CancelTask", { id: "task-1" }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(A2AClientError);
      expect(error).toMatchObject({ message: "A2A v1 invalid CancelTask response.", details: { status: 200, requestSent: true } });
    }
  });

  it("requestV1 ListTasks returns tasks and nextPageToken and refuses a malformed list result", async () => {
    const page = { tasks: [v1Task("TASK_STATE_WORKING"), v1Task("TASK_STATE_COMPLETED", "task-2")], nextPageToken: "page-2", pageSize: 2, totalSize: 3 };
    const remote = peer(card(), reply(page));
    expect(await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("ListTasks", { pageSize: 2 })).toEqual(page);
    expect(remote.calls[1]?.body).toMatchObject({ method: "ListTasks", params: { pageSize: 2 } });
    const last = { tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 };
    expect(await new A2AHttpClient({ endpointUrl: origin, fetch: peer(card(), reply(last)).fetch }).requestV1("ListTasks", {})).toEqual(last);
    for (const result of [[], null, { ...page, tasks: undefined }, { ...page, tasks: {} }, { ...page, tasks: [null] },
      { ...page, tasks: [{ id: "task-1", status: { state: "working" } }] }, { ...page, nextPageToken: undefined },
      { ...page, nextPageToken: 2 }, { ...page, pageSize: undefined }, { ...page, pageSize: "2" }, { ...page, pageSize: 2.5 },
      { ...page, totalSize: undefined }, { ...page, totalSize: "3" }]) {
      const malformed = peer(card(), reply(result));
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: malformed.fetch }).requestV1("ListTasks", {}))
        .rejects.toMatchObject({ message: "A2A v1 invalid ListTasks response.", details: { status: 200, requestSent: true } });
    }
  });

  it("requestV1 push config create/get/list/delete use the v1 method names and validate each result", async () => {
    const config = { taskId: "task-1", id: "config-1", url: "https://hooks.remote.example/a2a" };
    const cases: [V1Method, JsonObject, unknown[], unknown[]][] = [
      ["CreateTaskPushNotificationConfig", { taskId: "task-1", url: config.url }, [config],
        [{}, null, [], { ...config, id: 1 }, { ...config, url: undefined }, { taskId: "task-1", pushNotificationConfig: { id: "config-1", url: config.url } }]],
      ["GetTaskPushNotificationConfig", { taskId: "task-1", id: "config-1" }, [config, { ...config, taskId: undefined }],
        [{ ...config, taskId: 7 }, { ...config, url: "" }, { ...config, url: undefined }, []]],
      ["ListTaskPushNotificationConfigs", { taskId: "task-1" }, [{ configs: [config], nextPageToken: "" }, {}, { configs: [config] }],
        [[config], { configs: [config], nextPageToken: 2 }, { configs: {}, nextPageToken: "" }, { configs: [{ ...config, url: 5 }], nextPageToken: "" }]],
      ["DeleteTaskPushNotificationConfig", { taskId: "task-1", id: "config-1" }, [{}], [null, [], "deleted", { deleted: true }]]
    ];
    for (const [method, params, accepted, malformed] of cases) {
      for (const result of accepted) {
        const remote = peer(card(), reply(result));
        expect(await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1(method, params)).toEqual(result);
        expect(remote.calls[1]?.body).toMatchObject({ jsonrpc: "2.0", method, params });
        expect(new Headers(remote.calls[1]?.init.headers).get("A2A-Version")).toBe("1.0");
      }
      for (const bad of malformed) {
        const refused = peer(card(), reply(bad));
        await expect(new A2AHttpClient({ endpointUrl: origin, fetch: refused.fetch }).requestV1(method, params))
          .rejects.toMatchObject({ message: `A2A v1 invalid ${method} response.`, details: { status: 200, requestSent: true } });
      }
    }
  });

  it("requestV1 and streamV1 default to the documented 120000 ms timeout and still honour a shorter per-call timeoutMs", async () => {
    const stalled: typeof fetch = async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        const abort = () => controller.error(new Error("aborted"));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener("abort", abort, { once: true });
      }
    }));
    const streaming = { ...card(), capabilities: { streaming: true } };
    const stream = (client: A2AHttpClient, options: A2AClientRequestOptions = {}) =>
      client.streamV1("SendStreamingMessage", {}, { rpcId: "rpc-1", ...options })[Symbol.asyncIterator]().next();
    vi.useFakeTimers();
    try {
      const request = settle(new A2AHttpClient({ endpointUrl: origin, fetch: stalled }).requestV1("GetTask", { id: "task-1" }));
      const streamed = settle(stream(new A2AHttpClient({ endpointUrl: origin, agentCard: streaming, fetch: stalled })));
      await vi.advanceTimersByTimeAsync(10_001);
      expect(request).toEqual({ done: false });
      expect(streamed).toEqual({ done: false });
      await vi.advanceTimersByTimeAsync(110_000);
      expect(request.done && streamed.done).toBe(true);
      expect(request.error).toBeInstanceOf(A2AClientError);
      expect(String(request.error)).toMatch(/timed out after 120000 ms/);
      expect(streamed.error).toBeInstanceOf(A2AClientError);
      expect(String(streamed.error)).toMatch(/timed out/);
      const shortRequest = settle(new A2AHttpClient({ endpointUrl: origin, fetch: stalled }).requestV1("ListTasks", {}, { timeoutMs: 50 }));
      const shortStream = settle(stream(new A2AHttpClient({ endpointUrl: origin, agentCard: streaming, fetch: stalled }), { timeoutMs: 50 }));
      await vi.advanceTimersByTimeAsync(51);
      expect(shortRequest.done && shortStream.done).toBe(true);
      expect(String(shortRequest.error)).toMatch(/timed out after 50 ms/);
      expect(String(shortStream.error)).toMatch(/timed out/);
    } finally { vi.useRealTimers(); }
  });

  it("the new requestV1 methods keep destination, auth-policy and credential-withholding refusals", async () => {
    const secret = "q!";
    const methods: V1Method[] = ["CancelTask", "ListTasks", "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig",
      "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig"];
    for (const method of methods) {
      for (const agentCard of [card([binding("1.0", "https://other.example/rpc")]), card([binding("1.0", "http://remote.example/rpc")])]) {
        const elsewhere = peer(agentCard, ok);
        await expect(new A2AHttpClient({ endpointUrl: origin, fetch: elsewhere.fetch, headers: { Authorization: "Bearer fixture" } })
          .requestV1(method, {})).rejects.toMatchObject({ message: "A2A v1 destination refused.", details: { requestSent: false } });
        expect(elsewhere.calls.every(({ init }) => init.method === "GET")).toBe(true);
      }
      const policies: A2AClientRequestOptions[] = [{ authPolicy: { mode: "enforce", requireAuthentication: true } }, { signaturePolicy: "enforce" }];
      for (const policy of policies) {
        const guarded = peer(card(), ok);
        await expect(new A2AHttpClient({ endpointUrl: origin, fetch: guarded.fetch }).requestV1(method, {}, policy))
          .rejects.toMatchObject({ details: { requestSent: false } });
        expect(guarded.calls.filter(({ init }) => init.method === "POST")).toEqual([]);
      }
      const rpcError = peer(card(), ({ body }) => json({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: secret, data: secret } }, 400));
      const rejected = await new A2AHttpClient({ endpointUrl: origin, fetch: rpcError.fetch, headers: { Authorization: `Bearer ${secret}` } })
        .requestV1(method, {}).catch((caught: unknown) => caught);
      expect(rejected).toBeInstanceOf(A2AClientError);
      expect(`${String(rejected)} ${JSON.stringify(rejected)}`).not.toContain(secret);
      const echoed = peer(card(), reply({ echoed: `Bearer ${secret}`, status: secret, tasks: secret, configs: secret }));
      const malformed = await new A2AHttpClient({ endpointUrl: origin, fetch: echoed.fetch, headers: { Authorization: `Bearer ${secret}` } })
        .requestV1(method, {}).catch((caught: unknown) => caught);
      expect(malformed).toBeInstanceOf(A2AClientError);
      expect(malformed).toMatchObject({ message: `A2A v1 invalid ${method} response.`, details: { status: 200, requestSent: true } });
      expect(`${String(malformed)} ${JSON.stringify(malformed)}`).not.toContain(secret);
    }
  });
});

const errorInfo = (reason: string, domain = "a2a-protocol.org") => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain });
const restBinding = (url = "/a2a/greet/v1") => ({ protocolBinding: "HTTP+JSON", protocolVersion: "1.0", url });
const restCard = (supportedInterfaces: JsonObject[] = [restBinding()]): JsonObject => ({ name: "Remote", supportedInterfaces });
type RestCall = { url: string; init: RequestInit };
/** A peer that answers only the discovery URL with its card, so GET task routes reach `reply`. */
function restPeer(agentCard: JsonObject, reply: (call: RestCall) => Response) {
  const calls: RestCall[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return call.url === `${origin}/.well-known/agent-card.json` ? json(agentCard) : reply(call);
  };
  return { calls, fetch: fetchImpl };
}
const sentTo = (calls: { url: string; init: RequestInit }[]) => calls.slice(1).map(({ url, init }) => `${String(init.method)} ${url}`);
const tenantCard = (tenant: JsonObject[string] = "acme") => ({ ...card(), supportedInterfaces: [{ ...binding(), tenant }] }) as JsonObject;

describe("A2AHttpClient requestV1 interface tenant", () => {
  it("a tenant interface sends params.tenant on SendMessage and GetTask", async () => {
    const message = { messageId: "m-1", role: "ROLE_USER", parts: [{ text: "hi" }] };
    const cases: [V1Method, JsonObject, unknown][] = [
      ["SendMessage", { message }, { answer: "ready" }],
      ["GetTask", { id: "task-1", historyLength: 2 }, v1Task("TASK_STATE_WORKING")],
      ["CancelTask", { id: "task-1" }, v1Task()],
      ["DeleteTaskPushNotificationConfig", { taskId: "task-1", id: "config-1" }, {}],
      ["GetTask", { id: "task-1", tenant: "acme" }, v1Task("TASK_STATE_WORKING")]
    ];
    for (const [method, params, result] of cases) {
      const given = structuredClone(params);
      const remote = peer(tenantCard(), reply(result));
      expect(await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1(method, params)).toEqual(result);
      expect(remote.calls[1]?.body).toEqual({ jsonrpc: "2.0", id: remote.calls[1]?.body.id, method, params: { ...params, tenant: "acme" } });
      expect(params).toEqual(given);
    }
  });

  it("a conflicting caller tenant is refused before egress", async () => {
    const givens: JsonObject[string][] = ["other", "", 7, null, { id: "acme" }];
    for (const given of givens) {
      const remote = peer(tenantCard(), ok);
      const error = await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, headers: { Authorization: "Bearer fixture" } })
        .requestV1("SendMessage", { tenant: given }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(A2AClientError);
      expect(error).toMatchObject({ message: "A2A v1 tenant refused.", details: { requestSent: false } });
      expect(remote.calls.map(({ init }) => init.method)).toEqual(["GET"]);
    }
    const calls: unknown[] = [];
    const preset = new A2AHttpClient({ endpointUrl: origin, agentCard: tenantCard(), fetch: async (url) => { calls.push(url); return json({}); } });
    await expect(preset.requestV1("GetTask", { id: "task-1", tenant: "other" }))
      .rejects.toMatchObject({ message: "A2A v1 tenant refused.", details: { requestSent: false } });
    expect(calls).toEqual([]);
  });
});

describe("A2AHttpClient requestV1 over HTTP+JSON", () => {
  it("an HTTP+JSON-only card sends POST /message:send and returns the task", async () => {
    const sent = { task: v1Task("TASK_STATE_SUBMITTED") };
    const message = { messageId: "m-1", role: "ROLE_USER", parts: [{ text: "hi" }] };
    const remote = restPeer(restCard(), () => new Response(JSON.stringify(sent), { headers: { "Content-Type": "application/a2a+json" } }));
    const client = new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, headers: { Authorization: "Bearer fixture" } });
    expect(await client.requestV1("SendMessage", { message })).toEqual(sent);
    expect(sentTo(remote.calls)).toEqual([`POST ${origin}/a2a/greet/v1/message:send`]);
    const headers = new Headers(remote.calls[1]?.init.headers);
    expect(headers.get("Content-Type")).toBe("application/a2a+json");
    expect(headers.get("A2A-Version")).toBe("1.0");
    expect(headers.get("Authorization")).toBe("Bearer fixture");
    expect(remote.calls[1]?.init.redirect).toBe("manual");
    expect(JSON.parse(String(remote.calls[1]?.init.body))).toEqual({ message });
    // The same origin, credential and HTTPS checks hold for the HTTP+JSON URL, before any credential leaves.
    for (const url of ["https://other.example/v1", "http://remote.example/v1", "https://user:pass@remote.example/v1"]) {
      const refused = restPeer(restCard([restBinding(url)]), () => json(sent));
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: refused.fetch, headers: { Authorization: "Bearer fixture" } }).requestV1("SendMessage", { message }))
        .rejects.toMatchObject({ message: "A2A v1 destination refused.", details: { requestSent: false } });
      expect(sentTo(refused.calls)).toEqual([]);
    }
  });

  it("the first A2A 1.0 interface in card order that passes the checks is used across JSONRPC and HTTP+JSON", async () => {
    const answer = (call: RestCall) => call.url.endsWith("/message:send") ? json({ task: v1Task("TASK_STATE_SUBMITTED") })
      : json({ jsonrpc: "2.0", id: (JSON.parse(String(call.init.body)) as JsonObject).id, result: { answer: "ready" } });
    const cases: [JsonObject[], string][] = [
      [[restBinding("/v1"), binding("1.0", "/rpc")], `POST ${origin}/v1/message:send`],
      [[binding("1.0", "/rpc"), restBinding("/v1")], `POST ${origin}/rpc`],
      [[binding("0.3", "/old"), { ...restBinding("/v1"), protocolVersion: "0.3" }, restBinding("/v1")], `POST ${origin}/v1/message:send`]
    ];
    for (const [interfaces, expected] of cases) {
      const remote = restPeer(restCard(interfaces), answer);
      await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("SendMessage", {});
      expect(sentTo(remote.calls)).toEqual([expected]);
    }
    // An entry that fails a check is skipped and gets nothing, the credential included; the next one that passes is used.
    const skipped: JsonObject[][] = [
      [restBinding("https://other.example/v1"), binding()],
      [{ ...restBinding(), tenant: "" }, binding()],
      [binding("1.0", "https://other.example/rpc"), { ...binding("1.0", "/old"), tenant: 7 }, binding()]
    ];
    for (const interfaces of skipped) {
      const remote = restPeer(restCard(interfaces), answer);
      await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, headers: { Authorization: "Bearer fixture" } }).requestV1("SendMessage", {});
      expect(sentTo(remote.calls)).toEqual([`POST ${origin}/rpc`]);
    }
    // When no entry passes, the first failing entry's refusal is thrown before anything is sent.
    const refused: [JsonObject[], string][] = [
      [[restBinding("https://other.example/v1"), { ...binding(), tenant: "" }], "A2A v1 destination refused."],
      [[{ ...restBinding(), tenant: "" }, binding("1.0", "https://other.example/rpc")], "A2A v1 interface refused."]
    ];
    for (const [interfaces, message] of refused) {
      const remote = restPeer(restCard(interfaces), answer);
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, headers: { Authorization: "Bearer fixture" } }).requestV1("SendMessage", {}))
        .rejects.toMatchObject({ message, details: { requestSent: false } });
      expect(sentTo(remote.calls)).toEqual([]);
    }
  });

  it("HTTP+JSON maps the task and push config methods onto their section 11.3 routes", async () => {
    const config = { taskId: "task-1", id: "config-1", url: "https://hooks.remote.example/a2a" };
    const page = { tasks: [v1Task("TASK_STATE_WORKING")], nextPageToken: "", pageSize: 2, totalSize: 1 };
    const cases: [V1Method, JsonObject, () => Response, string, JsonObject | undefined, unknown][] = [
      ["GetTask", { id: "task 1/a", historyLength: 2 }, () => json(v1Task("TASK_STATE_WORKING")), "GET /v1/tasks/task%201%2Fa?historyLength=2", undefined, v1Task("TASK_STATE_WORKING")],
      ["CancelTask", { id: "task-1", metadata: { reason: "stop" } }, () => json(v1Task()), "POST /v1/tasks/task-1:cancel", { metadata: { reason: "stop" } }, v1Task()],
      ["ListTasks", { contextId: "context-1", pageSize: 2, includeArtifacts: true }, () => json(page), "GET /v1/tasks?contextId=context-1&pageSize=2&includeArtifacts=true", undefined, page],
      ["CreateTaskPushNotificationConfig", { taskId: "task-1", url: config.url }, () => json(config), "POST /v1/tasks/task-1/pushNotificationConfigs", { url: config.url }, config],
      ["GetTaskPushNotificationConfig", { taskId: "task-1", id: "config-1" }, () => json(config), "GET /v1/tasks/task-1/pushNotificationConfigs/config-1", undefined, config],
      ["ListTaskPushNotificationConfigs", { taskId: "task-1", pageSize: 5 }, () => json({ configs: [config] }), "GET /v1/tasks/task-1/pushNotificationConfigs?pageSize=5", undefined, { configs: [config] }],
      ["DeleteTaskPushNotificationConfig", { taskId: "task-1", id: "config-1" }, () => new Response(null, { status: 204 }), "DELETE /v1/tasks/task-1/pushNotificationConfigs/config-1", undefined, {}]
    ];
    for (const [method, params, answer, route, body, result] of cases) {
      const remote = restPeer(restCard([restBinding("/v1/")]), answer);
      expect(await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1(method, params)).toEqual(result);
      expect(sentTo(remote.calls)).toEqual([route.replace(" ", ` ${origin}`)]);
      const init = remote.calls[1]!.init;
      expect(init.body === undefined ? undefined : JSON.parse(String(init.body))).toEqual(body);
      expect(new Headers(init.headers).get("Content-Type")).toBe(body === undefined ? null : "application/a2a+json");
    }
    // An interface tenant is the leading path segment of the proto's tenant binding, not a body or query field.
    const tenanted = restPeer(restCard([{ ...restBinding("/v1"), tenant: "acme/eu" }]), () => json(v1Task("TASK_STATE_WORKING")));
    await new A2AHttpClient({ endpointUrl: origin, fetch: tenanted.fetch }).requestV1("GetTask", { id: "task-1" });
    expect(sentTo(tenanted.calls)).toEqual([`GET ${origin}/v1/acme%2Feu/tasks/task-1`]);
    // A dot segment would leave the interface path once the URL is resolved.
    const dotted = restPeer(restCard([{ ...restBinding("/v1"), tenant: ".." }]), () => json(v1Task("TASK_STATE_WORKING")));
    await expect(new A2AHttpClient({ endpointUrl: origin, fetch: dotted.fetch }).requestV1("GetTask", { id: "task-1" }))
      .rejects.toMatchObject({ details: { requestSent: false } });
    expect(sentTo(dotted.calls)).toEqual([]);
    // A missing path field or a nested query value is refused before egress.
    const refusedParams: JsonObject[] = [{}, { id: "" }, { id: "." }, { id: ".." }, { id: "task-1", filter: { state: "working" } }];
    for (const params of refusedParams) {
      const remote = restPeer(restCard(), () => json(v1Task()));
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("GetTask", params))
        .rejects.toMatchObject({ message: "A2A v1 invalid request parameters.", details: { requestSent: false } });
      expect(sentTo(remote.calls)).toEqual([]);
    }
  });

  it("an HTTP+JSON 404 TASK_NOT_FOUND maps to the same client error as JSON-RPC -32001", async () => {
    const secret = "peer detail q!";
    const status = { error: { code: 404, status: "NOT_FOUND", message: secret, details: [{ ...errorInfo("TASK_NOT_FOUND"), metadata: { taskId: secret } }] } };
    const rest = restPeer(restCard(), () => new Response(JSON.stringify(status), { status: 404, headers: { "Content-Type": "application/a2a+json" } }));
    const rpc = peer(card(), ({ body }) => json({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: secret } }, 404));
    const [restError, rpcError] = await Promise.all([rest, rpc].map((remote) => new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch })
      .requestV1("GetTask", { id: "task-1" }, { rpcId: "fixed" }).then(() => undefined, (caught: unknown) => caught as A2AClientError)));
    expect(rpcError).toMatchObject({ message: "A2A v1 RPC error.", details: { status: 404, requestSent: true, response: { error: { code: -32001 } } } });
    expect(restError).toBeInstanceOf(A2AClientError);
    expect({ message: restError?.message, details: restError?.details }).toEqual({ message: rpcError?.message, details: rpcError?.details });
    expect(`${String(restError)} ${JSON.stringify(restError)}`).not.toContain("q!");
    const cases: [JsonObject, number, number | undefined][] = [
      [{ error: { code: 400, status: "FAILED_PRECONDITION", message: "x", details: [errorInfo("TASK_NOT_CANCELABLE")] } }, 400, -32002],
      [{ error: { code: 400, status: "FAILED_PRECONDITION", message: "x", details: [errorInfo("VERSION_NOT_SUPPORTED")] } }, 400, -32009],
      [{ error: { code: 501, status: "UNIMPLEMENTED", message: "x" } }, 501, -32601],
      [{ error: { code: 401, status: "UNAUTHENTICATED", message: "x" } }, 401, undefined],
      [{ error: { code: 404, status: "NOT_FOUND", message: "x", details: [errorInfo("TASK_NOT_FOUND", "example.com")] } }, 404, undefined],
      [{ error: { code: 400, status: "NOT_FOUND", message: "x", details: [errorInfo("TASK_NOT_FOUND")] } }, 404, undefined],
      [{ error: "TASK_NOT_FOUND" }, 404, undefined]
    ];
    for (const [body, httpStatus, code] of cases) {
      const remote = restPeer(restCard(), () => new Response(JSON.stringify(body), { status: httpStatus }));
      const error = await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("CancelTask", { id: "task-1" })
        .then(() => undefined, (caught: unknown) => caught as A2AClientError);
      expect(error).toMatchObject({ message: code === undefined ? "A2A v1 HTTP error." : "A2A v1 RPC error.", details: { status: httpStatus, requestSent: true } });
      expect(error?.details.response?.error?.code).toBe(code);
    }
  });

  it("an HTTP+JSON 2xx body that carries error is refused, not returned as the result", async () => {
    const secret = "peer detail q!";
    const status = { error: { code: 404, status: "NOT_FOUND", message: secret, details: [errorInfo("TASK_NOT_FOUND")] } };
    const methods: V1Method[] = ["GetTask", "SendMessage"];
    for (const method of methods) {
      const remote = restPeer(restCard(), () => json(status));
      const error = await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1(method, { id: "task-1" }, { rpcId: "fixed" })
        .then(() => undefined, (caught: unknown) => caught as A2AClientError);
      expect(error).toBeInstanceOf(A2AClientError);
      expect(error).toMatchObject({ message: "A2A v1 RPC error.", details: { status: 200, requestSent: true, response: { id: "fixed", error: { code: -32001 } } } });
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain("q!");
    }
    const bodies: JsonObject[] = [{ error: "TASK_NOT_FOUND" }, { ...v1Task("TASK_STATE_WORKING"), error: null }];
    for (const body of bodies) {
      const remote = restPeer(restCard(), () => json(body));
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("GetTask", { id: "task-1" }))
        .rejects.toMatchObject({ message: "A2A v1 HTTP error.", details: { status: 200, requestSent: true } });
    }
  });
});

describe("A2AHttpClient requestV1 extension negotiation", () => {
  const required = { ...card(), capabilities: { extensions: [{ uri: "urn:required", required: true }, { uri: "urn:optional" }] } };
  it("sends the declared extensions in A2A-Extensions on RPC and not on discovery", async () => {
    const remote = peer(card(), ok);
    await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, extensions: ["urn:one", "urn:two"] }).requestV1("SendMessage", {});
    expect(new Headers(remote.calls[0]?.init.headers).get("A2A-Extensions")).toBeNull();
    expect(new Headers(remote.calls[1]?.init.headers).get("A2A-Extensions")).toBe("urn:one, urn:two");
  });
  it("lets a per-call declaration replace the client's", async () => {
    const remote = peer(card(), ok);
    await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, extensions: ["urn:one"] })
      .requestV1("SendMessage", {}, { extensions: ["urn:call"] });
    expect(new Headers(remote.calls[1]?.init.headers).get("A2A-Extensions")).toBe("urn:call");
  });
  it("sends no A2A-Extensions header when none is declared", async () => {
    const remote = peer(card(), ok);
    await new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch }).requestV1("SendMessage", {});
    expect(new Headers(remote.calls[1]?.init.headers).has("A2A-Extensions")).toBe(false);
  });
  it("proceeds past a required peer extension the client declares, and still refuses an undeclared one", async () => {
    const accepted = peer(required, ok);
    await new A2AHttpClient({ endpointUrl: origin, fetch: accepted.fetch, extensions: ["urn:required"] }).requestV1("SendMessage", {});
    expect(accepted.calls).toHaveLength(2);
    expect(new Headers(accepted.calls[1]?.init.headers).get("A2A-Extensions")).toBe("urn:required");
    const refused = peer(required, ok);
    await expect(new A2AHttpClient({ endpointUrl: origin, fetch: refused.fetch, extensions: ["urn:optional"] }).requestV1("SendMessage", {})).rejects.toThrow();
    expect(refused.calls.map(({ init }) => init.method)).toEqual(["GET"]);
  });
  it("refuses a declared extension that is not one absolute URI before any request", async () => {
    for (const extensions of [["urn:one,urn:two"], ["urn:one two"], ["relative/path"]]) {
      const remote = peer(card(), ok);
      await expect(new A2AHttpClient({ endpointUrl: origin, fetch: remote.fetch, extensions }).requestV1("SendMessage", {})).rejects.toThrow(/A2A extensions refused/);
      expect(remote.calls).toHaveLength(0);
    }
  });
});
