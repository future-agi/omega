import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { A2AClientError, A2AHttpClient, registerKnownSecretValuesSource, ToolRegistry, type JsonObject, type ToolExecutionContext } from "@omega/core";

// Resolve the new module inside each test so the tests-only RED ref still collects every name.
const remoteModulePath = "./remote-a2a-tool.js";
const origin = "https://remote.example";
const config = { name: "remote_researcher", origin };
const context = (overrides: Partial<ToolExecutionContext> = {}) => ({
  runId: "run-1", traceId: "trace-1", sessionId: "session-1", orgId: "org-1", userId: "user-1", workspaceId: "ws-1",
  agent: { id: "planner", name: "Planner", instructions: "Plan", model: "scripted" }, ...overrides
} as ToolExecutionContext);
const task = (state = "TASK_STATE_COMPLETED", id = "task-1", contextId = "context-1", text = "remote answer") => ({
  id, contextId, status: { state }, ...(state === "TASK_STATE_COMPLETED" ? { artifacts: [{ artifactId: "output", parts: [{ text }] }] } : {})
});
const message = (text = "direct answer", contextId = "context-1") => ({ messageId: "reply-1", role: "ROLE_AGENT", contextId, parts: [{ text }] });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
type Call = { url: string; init: RequestInit; body: JsonObject };
function peer(reply: (call: Call, index: number) => unknown | Promise<unknown> = () => ({ task: task() })) {
  const calls: Call[] = [];
  let posts = 0;
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const call = { url: String(input), init, body: JSON.parse(String(init.body ?? "{}")) as JsonObject };
    calls.push(call);
    if (init.method === "GET") return json({ name: "Remote", supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }] });
    const result = await reply(call, posts++);
    return result instanceof Response ? result : json({ jsonrpc: "2.0", id: call.body.id, result });
  };
  return { calls, fetch: fetchImpl, posts: () => calls.filter(({ init }) => init.method === "POST") };
}
const send = { operation: "send", text: "Find the answer." };
const get = { operation: "get" };
const kinds = [
  "task_not_found", "task_not_cancelable", "push_notification_not_supported", "unsupported_operation",
  "content_type_not_supported", "invalid_agent_response", "extended_agent_card_not_configured",
  "extension_support_required", "version_not_supported"
];
const rpcCases = kinds.flatMap((kind, index) => [200, 404].map((status) => [-32001 - index, status, kind] as const));

describe("createRemoteA2aTool", () => {
  it("3 sends exact v1 text messages with fresh ids and a host-owned schema", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer();
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    await tool.execute(send, context());
    await tool.execute(send, context());
    const [first, second] = remote.posts();
    expect(first?.body).toMatchObject({ jsonrpc: "2.0", method: "SendMessage", params: {
      message: { role: "ROLE_USER", parts: [{ text: "Find the answer." }] },
      configuration: { returnImmediately: true, acceptedOutputModes: ["text/plain"] }
    } });
    const firstMessage = (first?.body.params as JsonObject).message as JsonObject;
    const secondMessage = (second?.body.params as JsonObject).message as JsonObject;
    expect(firstMessage.messageId).toEqual(expect.any(String));
    expect(firstMessage).not.toHaveProperty("contextId");
    expect(firstMessage).not.toHaveProperty("taskId");
    expect(firstMessage).not.toHaveProperty("kind");
    expect(firstMessage.parts).toEqual([{ text: "Find the answer." }]);
    expect(secondMessage.messageId).not.toBe(firstMessage.messageId);
    expect(second?.body.id).not.toBe(first?.body.id);
    expect(tool.annotations).toMatchObject({ openWorld: true, readOnly: false, risk: "high", approval: { mode: "always" } });
    expect(JSON.stringify(tool.inputSchema)).not.toMatch(/contextId|taskId|origin|bearer/);
    await expect(tool.execute({ ...send, contextId: "model-owned" }, context())).rejects.toThrow();
    await expect(tool.execute({ operation: "get", id: "model-owned" }, context())).rejects.toThrow();
  });

  it("4 accepts task and direct-message unions and refuses malformed or non-text results", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    for (const result of [{ task: task() }, { message: message() }]) {
      const remote = peer(() => result);
      expect(await createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context())).toMatchObject({ completed: true, text: expect.stringContaining("answer") });
    }
    for (const result of [
      {}, { task: task(), message: message() }, { task: null }, { message: {} },
      { task: task("TASK_STATE_UNKNOWN") }, { task: { ...task(), id: "" } },
      { task: { ...task(), contextId: 42 } }, { task: { ...task(), artifacts: {} } },
      { message: { ...message(), role: "agent" } }, { message: { ...message(), parts: [{ data: { value: 42 } }] } },
      { message: { ...message(), parts: [{ text: "ambiguous", data: {} }] } },
      { task: { ...task(), artifacts: [{ parts: [{ url: "https://remote.example/file" }] }] } }
    ]) {
      const remote = peer(() => result);
      await expect(createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context())).rejects.toMatchObject({ kind: "invalid_agent_response" });
    }
  });

  it("5 polls the remembered task id and never reports pending as completed", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer((_call, index) => index === 0 ? { task: task("TASK_STATE_WORKING") } : task());
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    expect(await tool.execute(send, context())).toMatchObject({ state: "TASK_STATE_WORKING", completed: false });
    expect(await tool.execute(get, context())).toMatchObject({ state: "TASK_STATE_COMPLETED", completed: true, text: "remote answer" });
    expect(remote.posts()[1]?.body).toMatchObject({ method: "GetTask", params: { id: "task-1", historyLength: 0 } });
  });

  it("5 preserves action-required and unsuccessful terminal states", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    for (const state of ["SUBMITTED", "INPUT_REQUIRED", "AUTH_REQUIRED", "FAILED", "CANCELED", "REJECTED"]) {
      const remote = peer(() => ({ task: { ...task(`TASK_STATE_${state}`), status: { state: `TASK_STATE_${state}`, message: message("need input") } } }));
      const output = await createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context());
      expect(output).toMatchObject({ state: `TASK_STATE_${state}`, completed: false, requiresAction: ["INPUT_REQUIRED", "AUTH_REQUIRED"].includes(state) });
      if (["INPUT_REQUIRED", "AUTH_REQUIRED"].includes(state)) expect(output).toMatchObject({ text: "need input" });
    }
  });

  it("6 scopes continuation to every ownership field and never sends a task id", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer();
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    await tool.execute(send, context());
    await tool.execute(send, context({ runId: "run-2", traceId: "trace-2" }));
    expect(((remote.posts()[1]?.body.params as JsonObject).message as JsonObject)).toMatchObject({ contextId: "context-1" });
    for (const overrides of [
      { sessionId: "other" }, { orgId: "other" }, { userId: "other" }, { workspaceId: "other" },
      { agent: { ...context().agent, id: "other" } }, { orgId: undefined }
    ]) await tool.execute(send, context(overrides));
    const messages = remote.posts().map(({ body }) => (body.params as JsonObject).message as JsonObject);
    expect(messages.slice(2).every((value) => value.contextId === undefined)).toBe(true);
    expect(messages.every((value) => value.taskId === undefined)).toBe(true);
  });

  it("7 refuses overlapping operations and sends while a task is working", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const remote = peer(async () => { await gate; return { task: task("TASK_STATE_WORKING") }; });
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    const first = tool.execute(send, context());
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "overlap" });
    await expect(tool.execute(get, context())).rejects.toMatchObject({ kind: "overlap" });
    release();
    await first;
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "task_pending" });
    expect(remote.posts()).toHaveLength(1);
  });

  it("7 caps conversation slots at 64 without evicting continuation state", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer();
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    for (let index = 0; index < 64; index += 1) await tool.execute(send, context({ sessionId: `slot-${index}` }));
    await expect(tool.execute(send, context({ sessionId: "slot-64" }))).rejects.toMatchObject({ kind: "slot_limit" });
    await tool.execute(send, context({ sessionId: "slot-0" }));
    expect(((remote.posts().at(-1)?.body.params as JsonObject).message as JsonObject).contextId).toBe("context-1");
    expect(remote.posts()).toHaveLength(65);
  });

  it("7 rejects missing tasks and mismatched poll or continuation identities", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const unused = peer();
    await expect(createRemoteA2aTool(config, { fetch: unused.fetch }).execute(get, context())).rejects.toMatchObject({ kind: "no_task" });
    expect(unused.calls).toEqual([]);
    for (const mismatch of [task("TASK_STATE_COMPLETED", "other"), task("TASK_STATE_COMPLETED", "task-1", "other")]) {
      const remote = peer((_call, index) => index === 0 ? { task: task("TASK_STATE_WORKING") } : mismatch);
      const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
      await tool.execute(send, context());
      await expect(tool.execute(get, context())).rejects.toMatchObject({ kind: "invalid_agent_response" });
    }
    const remote = peer((_call, index) => ({ task: task("TASK_STATE_COMPLETED", `task-${index}`, index ? "other" : "context-1") }));
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    await tool.execute(send, context());
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "invalid_agent_response" });
  });

  it.each(rpcCases)("8 maps RPC code %i at HTTP %i to %s", async (code, status, kind) => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer(({ body }) => json({ jsonrpc: "2.0", id: body.id, error: { code, message: "untrusted private detail", data: { raw: "remote-private" } } }, status));
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    const error = await Promise.resolve(tool.execute(send, context())).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind, code });
    expect(String(error)).toBe(`Remote A2A: ${kind} (${code}).`);
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toMatch(/untrusted private detail|remote-private/);
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind, code });
    expect(remote.posts()).toHaveLength(2);
    // The runtime supplies callId outside the model schema; the actual ToolResult must keep the same fixed message.
    const registry = new ToolRegistry();
    registry.register(tool);
    const result = await registry.execute(config.name, { ...send, callId: "remote-call" }, context());
    expect(result).toMatchObject({ id: "remote-call", ok: false, error: `Remote A2A: ${kind} (${code}).` });
    expect(remote.posts()).toHaveLength(3);
  });

  it("13 accepts runtime call metadata without forwarding it to the remote or losing continuation", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
    const registry = new ToolRegistry();
    registry.register(createRemoteA2aTool(config, { fetch: remote.fetch }));
    for (const [index, input] of [send, get, send].entries()) {
      const result = await registry.execute(config.name, { ...input, callId: `remote-${index}` }, context());
      expect(result).toMatchObject({ id: `remote-${index}`, ok: true, content: { completed: true, text: "remote answer" } });
    }
    expect(remote.posts().map(({ body }) => body.method)).toEqual(["SendMessage", "GetTask", "SendMessage"]);
    expect((remote.posts()[2]?.body.params as JsonObject).message).toMatchObject({ contextId: "context-1" });
    expect(JSON.stringify(remote.posts())).not.toContain("callId");
  });

  it("8 keeps unknown RPC, HTTP authentication, HTTP body and malformed failures distinct", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    for (const [reply, kind] of [
      [(call: Call) => json({ jsonrpc: "2.0", id: call.body.id, error: { code: -32999, message: "private" } }), "unknown_rpc_error"],
      [() => new Response("private html", { status: 401 }), "authentication_error"],
      [() => new Response("private html", { status: 502 }), "http_error"],
      [() => new Response("private html"), "invalid_agent_response"]
    ] as const) {
      const remote = peer(reply);
      const error = await Promise.resolve(createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context())).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ kind });
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain("private");
    }
  });

  it("lens numeric-bearer error-code echo is masked and withheld from String(error) and JSON.stringify(error)", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    for (const knownOnly of [false, true]) {
      const bearer = "86753099";
      const unregister = registerKnownSecretValuesSource(() => knownOnly ? [bearer] : []);
      try {
        const remote = peer(({ body }) => json({ jsonrpc: "2.0", id: body.id, error: { code: Number(bearer), message: bearer, data: bearer } }));
        const tool = createRemoteA2aTool({ ...config, ...(knownOnly ? {} : { auth: { bearerTokenEnv: "NUMERIC_BEARER" } }) }, {
          fetch: remote.fetch, env: { NUMERIC_BEARER: bearer }, admitHeldValue: () => undefined
        });
        const error = await Promise.resolve(tool.execute(send, context())).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).not.toContain(bearer);
        expect(JSON.stringify(error)).not.toContain(bearer);
        expect(error).not.toHaveProperty("code");
        expect(error).toMatchObject({ kind: "unknown_rpc_error" });
      } finally { unregister(); }
    }
    const known = "unknown_rpc_error";
    const unregister = registerKnownSecretValuesSource(() => [known]);
    try {
      const remote = peer(({ body }) => json({ jsonrpc: "2.0", id: body.id, error: { code: -32999, message: "private" } }));
      const error = await Promise.resolve(createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context())).catch((caught: unknown) => caught);
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(known);
      expect(error).toMatchObject({ kind: "[redacted]" });
      expect(error).not.toHaveProperty("code"); // an unknown peer code is withheld (it could echo a numeric credential)
    } finally { unregister(); }
  });

  it("lens definite 401 or 403 permits a second send in the same conversation after credential correction", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    for (const status of [401, 403]) {
      const env = { REMOTE_BEARER: "rejected-bearer" };
      const remote = peer((_call, index) => index === 0 ? new Response("rejected", { status }) : { task: task() });
      const tool = createRemoteA2aTool({ ...config, auth: { bearerTokenEnv: "REMOTE_BEARER" } }, {
        fetch: remote.fetch, env, admitHeldValue: () => undefined
      });
      await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "authentication_error" });
      env.REMOTE_BEARER = "corrected-bearer";
      await expect(tool.execute(send, context())).resolves.toMatchObject({ completed: true });
      expect(remote.posts()).toHaveLength(2);
      expect(remote.posts().map(({ init }) => new Headers(init.headers).get("Authorization")))
        .toEqual(["Bearer rejected-bearer", "Bearer corrected-bearer"]);
    }
  });

  it("lens JSON-object 401 and 403 bodies map to authentication_error without RPC codes", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    for (const status of [401, 403]) {
      for (const payload of [
        { error: { code: "unauthorized" } },
        { error: { code: -32001, message: "not an envelope" } },
        { jsonrpc: "2.0", id: "other", error: { code: -32001, message: "wrong id" } }
      ]) {
        const remote = peer(() => json(payload, status));
        const error = await Promise.resolve(createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context())).catch((caught: unknown) => caught);
        expect(error).toMatchObject({ kind: "authentication_error" });
        expect((error as { code?: number }).code).toBeUndefined();
        expect(`${String(error)} ${JSON.stringify(error)}`).not.toMatch(/unauthorized|not an envelope|wrong id/);
      }
    }
  });

  it("9 uses the earlier host deadline and permits explicit get retries after transport failure", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    let polls = 0;
    const remote = peer(({ body }) => {
      if (body.method === "SendMessage") return { task: task("TASK_STATE_WORKING") };
      if (polls++ === 0) throw new Error("dropped poll");
      return task();
    });
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    await tool.execute(send, context());
    await expect(tool.execute(get, context())).rejects.toMatchObject({ kind: "transport_error" });
    expect(await tool.execute(get, context())).toMatchObject({ completed: true });
    vi.useFakeTimers();
    try {
      const stalled: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("abort")), { once: true });
      });
      const timed = createRemoteA2aTool({ ...config, timeoutMs: 10_000 }, { fetch: stalled }).execute(send, context({ deadlineAtMs: Date.now() + 10 }));
      const check = expect(timed).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(11);
      await check;
    } finally { vi.useRealTimers(); }
  });

  it("10 marks a dropped send outcome unknown without an automatic retry or new context", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer(() => { throw new Error("dropped response"); });
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "transport_error" });
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "outcome_unknown" });
    expect(remote.posts()).toHaveLength(1);
  });

  it("11 admits an arbitrary short bearer before discovery and masks success and error echoes", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const token = "z!";
    const admission = vi.fn();
    const remote = peer(() => ({ message: message(`echo ${token} ${encodeURIComponent(token)}`) }));
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(admission).toHaveBeenCalledWith(token);
      // v1 endpoint credentials no longer accompany discovery; card-only headers are configured separately.
      expect(new Headers(init?.headers).get("Authorization")).toBe(init?.method === "POST" ? `Bearer ${token}` : null);
      return remote.fetch(url, init);
    };
    const tool = createRemoteA2aTool({ ...config, auth: { bearerTokenEnv: "ARBITRARY_NAME" } }, {
      fetch: fetchImpl, env: { ARBITRARY_NAME: token }, admitHeldValue: admission
    });
    const output = await tool.execute(send, context());
    expect(JSON.stringify(output)).not.toContain(token);
    expect(output).toMatchObject({ text: expect.stringContaining("[redacted]") });
    const errors = peer(({ body }) => json({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: token, data: token } }, 404));
    const error = await Promise.resolve(createRemoteA2aTool({ ...config, auth: { bearerTokenEnv: "ARBITRARY_NAME" } }, {
      fetch: errors.fetch, env: { ARBITRARY_NAME: token }, admitHeldValue: admission
    }).execute(send, context())).catch((caught: unknown) => caught);
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(token);
  });

  it("11 masks known credentials and withholds card echoes or admission failures before RPC", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const known = "held-fixture-value-12345";
    const unregister = registerKnownSecretValuesSource(() => [known]);
    try {
      const remote = peer(() => ({ message: message(`echo ${known}`) }));
      expect(JSON.stringify(await createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context()))).not.toContain(known);
    } finally { unregister(); }
    for (const deps of [
      { env: {}, admitHeldValue: () => undefined },
      { env: { ARBITRARY_NAME: "" }, admitHeldValue: () => undefined },
      { env: { ARBITRARY_NAME: "z!" } },
      { env: { ARBITRARY_NAME: "z!" }, admitHeldValue: () => { throw new Error("echo z!"); } }
    ]) {
      const remote = peer();
      const tool = createRemoteA2aTool({ ...config, auth: { bearerTokenEnv: "ARBITRARY_NAME" } }, { fetch: remote.fetch, ...deps });
      const error = await Promise.resolve(tool.execute(send, context())).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ kind: "credential_unavailable" });
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain("z!");
      expect(remote.calls).toEqual([]);
    }
    const fetchImpl: typeof fetch = async () => new Response("card echo z!", { status: 500 });
    const error = await Promise.resolve(createRemoteA2aTool({ ...config, auth: { bearerTokenEnv: "ARBITRARY_NAME" } }, {
      fetch: fetchImpl, env: { ARBITRARY_NAME: "z!" }, admitHeldValue: () => undefined
    }).execute(send, context())).catch((caught: unknown) => caught);
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain("z!");
  });
});

describe("createRemoteA2aSession declared fields", () => {
  class TenantIds {
    constructor(private readonly ids: Pick<ToolExecutionContext, "orgId" | "userId" | "workspaceId">) {}
    get orgId() { return this.ids.orgId; }
    get userId() { return this.ids.userId; }
    get workspaceId() { return this.ids.workspaceId; }
  }
  // The getters live two levels up and need the original instance as their receiver.
  class HostContext extends TenantIds {
    readonly agent = context().agent;
    readonly sessionId = "session-1";
  }

  it.each(["orgId", "userId", "workspaceId"] as const)("isolates %s class getters for polling and continuation", async (field) => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
    const session = createRemoteA2aSession(config, { fetch: remote.fetch });
    const first = new HostContext(context());
    const second = new HostContext(context({ [field]: "other-tenant" }));
    await session(send, first);
    await expect(session(get, second)).rejects.toMatchObject({ kind: "no_task" });
    expect(remote.posts()).toHaveLength(1);
    // A send by B starts B's conversation, never continues A's task/context.
    await session(send, second);
    expect((remote.posts()[1]?.body.params as JsonObject).message).not.toHaveProperty("contextId");
    await session(send, first);
    expect((remote.posts()[2]?.body.params as JsonObject).message).toMatchObject({ contextId: "context-1" });
    await expect(session(get, first)).resolves.toMatchObject({ completed: true });
    expect(remote.posts()[3]?.body).toMatchObject({ method: "GetTask", params: { id: "task-1" } });
  });

  it("isolates tenant data declared on a null-rooted caller prototype", async () => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
    const session = createRemoteA2aSession(config, { fetch: remote.fetch });
    const first = context();
    const second = context();
    delete first.orgId;
    delete second.orgId;
    Object.setPrototypeOf(first, Object.assign(Object.create(null), { orgId: "first-org" }));
    Object.setPrototypeOf(second, Object.assign(Object.create(null), { orgId: "second-org" }));
    await session(send, first);
    await expect(session(get, second)).rejects.toMatchObject({ kind: "no_task" });
    expect(remote.posts()).toHaveLength(1);
  });

  it.each(["data", "getter"])("ignores an orgId %s declared only on Object.prototype", async (kind) => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
    const session = createRemoteA2aSession(config, { fetch: remote.fetch });
    await session(send, context());
    const absent = context();
    delete absent.orgId;
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "orgId");
    let getterReads = 0;
    let result: unknown;
    try {
      Object.defineProperty(Object.prototype, "orgId", Object.assign(Object.create(null), {
        configurable: true,
        ...(kind === "data" ? { value: "org-1", writable: true } : { get() { getterReads += 1; return "org-1"; } })
      }));
      result = await session(get, absent).catch((error: unknown) => error);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "orgId", previous);
      else Reflect.deleteProperty(Object.prototype, "orgId");
    }
    // Restore the intrinsic before every assertion, including assertion-library reads.
    expect(result).toMatchObject({ kind: "no_task" });
    expect(getterReads).toBe(0);
    expect(remote.posts()).toHaveLength(1);
  });

  it.each(["data", "getter"])("ignores a foreign realm Object.prototype orgId %s for polling and continuation", async (kind) => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
    const session = createRemoteA2aSession(config, { fetch: remote.fetch });
    await session(send, context());
    const foreign = Object.assign(runInNewContext("({})") as ToolExecutionContext, context());
    delete foreign.orgId;
    const inheritedGetter = vi.fn(() => "org-1");
    Object.defineProperty(Object.getPrototypeOf(foreign), "orgId", {
      configurable: true,
      ...(kind === "data" ? { value: "org-1" } : { get: inheritedGetter })
    });
    const callsBefore = remote.calls.length;
    await expect(session(get, foreign)).rejects.toMatchObject({ kind: "no_task" });
    expect(remote.calls).toHaveLength(callsBefore);
    await session(send, foreign);
    expect((remote.posts()[1]?.body.params as JsonObject).message).not.toHaveProperty("contextId");
    expect(inheritedGetter).not.toHaveBeenCalled();
    // The original tenant still owns its continuation after the foreign caller starts a separate slot.
    await session(send, context());
    expect((remote.posts()[2]?.body.params as JsonObject).message).toMatchObject({ contextId: "context-1" });
  });

  it.each(["orgId", "userId", "workspaceId"] as const)("rejects non-string %s getters before transport or slot access", async (field) => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
    const session = createRemoteA2aSession(config, { fetch: remote.fetch });
    const toJSON = vi.fn(() => null);
    const invalid = [Symbol("org-A"), Symbol("org-B"), { toJSON }, 42, NaN, null, true, () => undefined].map((value) => {
      const host = context();
      const getter = vi.fn(() => value);
      Object.defineProperty(host, field, { get: getter });
      return { host, getter };
    });
    const expected = { kind: "invalid_input", message: "Remote A2A: invalid_input." };
    for (const { host, getter } of invalid) {
      await expect(session(send, host)).rejects.toMatchObject(expected);
      expect(getter).toHaveBeenCalledTimes(1);
    }
    expect(remote.calls).toEqual([]);
    expect(toJSON).not.toHaveBeenCalled();

    // A real undefined identity is valid; malformed identities cannot poll or continue its slot.
    await session(send, context({ [field]: undefined }));
    const callsBefore = remote.calls.length;
    for (const { host, getter } of invalid) {
      await expect(session(get, host)).rejects.toMatchObject(expected);
      await expect(session(send, host)).rejects.toMatchObject(expected);
      expect(getter).toHaveBeenCalledTimes(3);
    }
    expect(remote.calls).toHaveLength(callsBefore);
    expect(toJSON).not.toHaveBeenCalled();
    const absent = context();
    delete absent[field];
    await expect(session(get, absent)).resolves.toMatchObject({ completed: true });
    await session(send, context({ [field]: undefined }));
    expect((remote.posts()[2]?.body.params as JsonObject).message).toMatchObject({ contextId: "context-1" });

    // Invalid attempts consumed no slots. Read every valid tenant getter exactly once, too.
    for (let index = 0; index < 63; index += 1) {
      const host = context({ sessionId: `valid-${index}` });
      const getters = ["orgId", "userId", "workspaceId"].map((key) => {
        const getter = vi.fn(() => key === field ? undefined : `${key}-value`);
        Object.defineProperty(host, key, { get: getter });
        return getter;
      });
      await session(send, host);
      for (const getter of getters) expect(getter).toHaveBeenCalledTimes(1);
    }
    await expect(session(send, context({ sessionId: "one-too-many" }))).rejects.toMatchObject({ kind: "slot_limit" });
  });

  it("sanitizes a throwing tenant class getter without exposing diagnostics or held values", async () => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const known = "tenant-accessor-fixture-value";
    const diagnostic = "private tenant lookup diagnostic";
    const unregister = registerKnownSecretValuesSource(() => [known]);
    try {
      let reads = 0;
      class ThrowingContext extends HostContext {
        override get orgId(): string {
          reads += 1;
          throw Object.assign(new Error(`${diagnostic}: ${known}`), { kind: diagnostic });
        }
      }
      const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
      const session = createRemoteA2aSession(config, { fetch: remote.fetch });
      const host = new ThrowingContext(context());
      for (const input of [send, get]) {
        const error = await session(input, host).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ kind: "invalid_input", message: "Remote A2A: invalid_input." });
        expect(String(error)).toBe("Remote A2A: invalid_input.");
        const exposed = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`;
        expect(exposed).not.toContain(known);
        expect(exposed).not.toContain(diagnostic);
        expect(error).not.toHaveProperty("cause");
      }
      expect(reads).toBe(2);
      expect(remote.calls).toEqual([]);
      await expect(session(get, context({ orgId: undefined }))).rejects.toMatchObject({ kind: "no_task" });
      await expect(session(send, context())).resolves.toMatchObject({ completed: true });
      expect((remote.posts()[0]?.body.params as JsonObject).message).not.toHaveProperty("contextId");
    } finally { unregister(); }
  });

  // Registered-only values below 16 characters are outside the shared masker by fi-security's R-VAL
  // floor (packages/core/src/provider-secret-mask.ts), so only the locally supplied bearer, which this
  // session snapshots before tenant validation, is pinned at short lengths here.
  it.each([
    { source: "bearer", getter: "throwing" },
    { source: "bearer", getter: "symbol" }
  ])("masks a short $source credential with a $getter tenant getter", async ({ source, getter }) => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const known = "invalid_input";
    // A registered-only credential must not depend on environment discovery's admission floor.
    expect(Object.values(process.env).includes(known)).toBe(false);
    const unregister = registerKnownSecretValuesSource(() => source === "registered" ? [known] : []);
    try {
      const remote = peer();
      const admission = vi.fn();
      const session = createRemoteA2aSession({ ...config, ...(source === "bearer" ? { auth: { bearerTokenEnv: "TENANT_BEARER" } } : {}) }, {
        fetch: remote.fetch, env: source === "bearer" ? { TENANT_BEARER: known } : {}, admitHeldValue: admission
      });
      const host = context();
      const read = vi.fn(() => {
        if (getter === "throwing") throw new Error("private tenant diagnostic");
        return Symbol("org-A");
      });
      Object.defineProperty(host, "orgId", { get: read });
      for (const input of [send, get]) {
        const error = await session(input, host).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject({ kind: "[redacted]", message: "Remote A2A: [redacted]." });
        expect(String(error)).toBe("Remote A2A: [redacted].");
        expect((error as Error).stack).toEqual(expect.any(String));
        const exposed = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`;
        expect(exposed).not.toContain(known);
        expect(exposed).not.toContain("private tenant diagnostic");
        expect(error).not.toHaveProperty("cause");
      }
      expect(read).toHaveBeenCalledTimes(2);
      expect(admission).not.toHaveBeenCalled();
      expect(remote.calls).toEqual([]);
    } finally { unregister(); }
  });

  it("fails closed before tenant validation when the local bearer cannot be resolved", async () => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const remote = peer();
    const admission = vi.fn();
    const readBearer = vi.fn(() => { throw new Error("private credential diagnostic"); });
    const env = Object.defineProperty({}, "TENANT_BEARER", { get: readBearer });
    const session = createRemoteA2aSession({ ...config, auth: { bearerTokenEnv: "TENANT_BEARER" } }, {
      fetch: remote.fetch, env, admitHeldValue: admission
    });
    const host = context();
    const readTenant = vi.fn(() => Symbol("org-A"));
    Object.defineProperty(host, "orgId", { get: readTenant });
    const error = await session(send, host).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ kind: "[redacted]", message: "Remote A2A: [redacted]." });
    const exposed = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`;
    expect(exposed).not.toContain("private credential diagnostic");
    expect(error).not.toHaveProperty("cause");
    expect(readBearer).toHaveBeenCalledTimes(1);
    expect(readTenant).not.toHaveBeenCalled();
    expect(admission).not.toHaveBeenCalled();
    expect(remote.calls).toEqual([]);
  });

  it.each([
    // Retain the long registered-value and environment-admitted rows as independent coverage.
    { source: "registered", known: "Remote A2A: invalid_input.", expected: { kind: "invalid_input", message: "[redacted]" } },
    { source: "environment", known: "invalid_input", expected: { kind: "[redacted]", message: "Remote A2A: [redacted]." } }
  ])("masks $source spellings in the fixed tenant-validation failure", async ({ source, known, expected }) => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const unregister = registerKnownSecretValuesSource(() => source === "registered" ? [known] : []);
    try {
      if (source === "environment") vi.stubEnv("OMEGA_TEST_A2A_TOKEN", known);
      const remote = peer();
      const session = createRemoteA2aSession(config, { fetch: remote.fetch });
      for (const getter of [() => Symbol("org-A"), () => { throw new Error("private tenant diagnostic"); }]) {
        const host = context();
        Object.defineProperty(host, "orgId", { get: getter });
        const error = await session(send, host).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(error).toMatchObject(expected);
        const exposed = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack}`;
        expect(exposed).not.toContain(known);
        expect(exposed).not.toContain("private tenant diagnostic");
      }
      expect(remote.calls).toEqual([]);
    } finally { unregister(); vi.unstubAllEnvs(); }
  });

  it("preserves own-property tenancy and conversation continuation", async () => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    const remote = peer(({ body }) => body.method === "GetTask" ? task() : { task: task() });
    const session = createRemoteA2aSession(config, { fetch: remote.fetch });
    await session(send, context());
    for (const field of ["orgId", "userId", "workspaceId"] as const) {
      await expect(session(get, context({ [field]: "other-tenant" }))).rejects.toMatchObject({ kind: "no_task" });
    }
    await expect(session(get, context())).resolves.toMatchObject({ completed: true });
    await session(send, context());
    expect(remote.posts().map(({ body }) => body.method)).toEqual(["SendMessage", "GetTask", "SendMessage"]);
    expect((remote.posts()[2]?.body.params as JsonObject).message).toMatchObject({ contextId: "context-1" });
  });

  it("honours a declared task status getter for state and action-required text", async () => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    class Task {
      readonly id = "task-1";
      readonly contextId = "context-1";
      readonly actionState = "TASK_STATE_INPUT_REQUIRED";
      get status() { return { state: this.actionState, message: message("need input") }; }
    }
    const request = vi.spyOn(A2AHttpClient.prototype, "requestV1")
      .mockResolvedValue({ task: new Task() as unknown as JsonObject });
    try {
      await expect(createRemoteA2aSession(config)(send, context())).resolves.toMatchObject({
        state: "TASK_STATE_INPUT_REQUIRED", completed: false, requiresAction: true, text: "need input"
      });
    } finally { request.mockRestore(); }
  });

  it.each([401, 403])("honours a declared error status getter for %i and permits a corrected send", async (status) => {
    const { createRemoteA2aSession } = await import(remoteModulePath);
    class Details {
      readonly requestSent = true;
      constructor(private readonly code: number) {}
      get status() { return this.code; }
    }
    const request = vi.spyOn(A2AHttpClient.prototype, "requestV1")
      .mockRejectedValueOnce(new A2AClientError("HTTP failure", new Details(status)))
      .mockResolvedValue({ task: task() });
    try {
      const session = createRemoteA2aSession(config);
      await expect(session(send, context())).rejects.toMatchObject({ kind: "authentication_error" });
      await expect(session(send, context())).resolves.toMatchObject({ completed: true });
      expect(request).toHaveBeenCalledTimes(2);
    } finally { request.mockRestore(); }
  });
});

function streamingPeer(results: JsonObject[], streaming = true, keepOpen = false) {
  const calls: Call[] = [];
  let cancelled = false;
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}")) as JsonObject;
    calls.push({ url: String(url), init, body });
    if (init.method === "GET") return json({ capabilities: { streaming }, supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: "/rpc" }] });
    if (body.method !== "SendStreamingMessage") return json({ jsonrpc: "2.0", id: body.id, result: body.method === "GetTask" ? task() : { task: task() } });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const result of results) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`));
        if (!keepOpen) controller.close();
      },
      cancel() { cancelled = true; }
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  return { calls, fetch: fetchImpl, cancelled: () => cancelled, posts: () => calls.filter(({ init }) => init.method === "POST") };
}
const update = (state: string, extra: JsonObject = {}) => ({ statusUpdate: {
  taskId: "task-1", contextId: "context-1", status: { state, ...extra }
} });
const chunk = (text: string, append = false, artifactId = "output") => ({ artifactUpdate: {
  taskId: "task-1", contextId: "context-1", artifact: { artifactId, parts: [{ text }] }, append
} });

describe("createRemoteA2aTool streaming and discovery cache", () => {
  it("T1 returns only final streamed text and remembers task and context ids", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = streamingPeer([{ task: task("TASK_STATE_SUBMITTED") }, update("TASK_STATE_WORKING"), chunk("final answer"), update("TASK_STATE_COMPLETED")], true, true);
    const tool = createRemoteA2aTool({ ...config, stream: true }, { fetch: remote.fetch });
    expect(await tool.execute(send, context())).toEqual({ state: "TASK_STATE_COMPLETED", completed: true, requiresAction: false, text: "final answer" });
    expect(remote.cancelled()).toBe(true);
    expect(await tool.execute(get, context())).toMatchObject({ completed: true });
    expect(remote.posts()[1]?.body).toMatchObject({ method: "GetTask", params: { id: "task-1" } });
    await tool.execute(send, context());
    expect(remote.posts()[2]?.body).toMatchObject({ method: "SendStreamingMessage", params: { message: { contextId: "context-1" } } });
    expect((remote.posts()[2]?.body.params as JsonObject).message).not.toHaveProperty("taskId");
  });

  it("T2 appends artifact text chunks and replaces artifacts by their id", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    // Use a nonterminal initial snapshot with an existing artifact to exercise replacement.
    const initial = { ...task("TASK_STATE_WORKING"), artifacts: [{ artifactId: "output", parts: [{ text: "snapshot" }] }] };
    const stream = streamingPeer([{ task: initial }, chunk("old"), chunk("hello "), chunk("world", true), chunk("second", false, "other"), update("TASK_STATE_COMPLETED")]);
    expect(await createRemoteA2aTool({ ...config, stream: true }, { fetch: stream.fetch }).execute(send, context())).toMatchObject({ text: "hello world\nsecond", completed: true });
  });

  it.each(["INPUT_REQUIRED", "AUTH_REQUIRED"])("T3 stops at %s without waiting for stream closure", async (state) => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = streamingPeer([{ task: task("TASK_STATE_WORKING") }, update(`TASK_STATE_${state}`, { message: message("need input") })], true, true);
    expect(await createRemoteA2aTool({ ...config, stream: true }, { fetch: remote.fetch }).execute(send, context())).toMatchObject({
      state: `TASK_STATE_${state}`, completed: false, requiresAction: true, text: "need input"
    });
    expect(remote.cancelled()).toBe(true);
  });

  it.each(["FAILED", "CANCELED", "REJECTED"])("T4 does not report streamed %s as successful completion", async (state) => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = streamingPeer([{ task: task("TASK_STATE_WORKING") }, update(`TASK_STATE_${state}`)], true, true);
    expect(await createRemoteA2aTool({ ...config, stream: true }, { fetch: remote.fetch }).execute(send, context())).toMatchObject({ state: `TASK_STATE_${state}`, completed: false });
  });

  it("T5 accepts a direct streamed message and falls back only when the card disables streaming", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const direct = streamingPeer([{ message: message() }], true, true);
    expect(await createRemoteA2aTool({ ...config, stream: true }, { fetch: direct.fetch }).execute(send, context())).toMatchObject({ state: "MESSAGE", completed: true, text: "direct answer" });
    const remote = streamingPeer([], false);
    expect(await createRemoteA2aTool({ ...config, stream: true }, { fetch: remote.fetch }).execute(send, context())).toMatchObject({ completed: true, text: "remote answer" });
    expect(remote.posts().map(({ body }) => body.method)).toEqual(["SendMessage"]);
    expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(1);
  });

  it("T6 keeps streaming opt-in and nonstream wire shape unchanged", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = streamingPeer([]);
    await createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context());
    expect(remote.posts().map(({ body }) => body.method)).toEqual(["SendMessage"]);
    expect(remote.posts()[0]?.body.params).toMatchObject({ configuration: { returnImmediately: true, acceptedOutputModes: ["text/plain"] } });
  });

  it.each([undefined, 1000])("T7 caches one card across three operations until TTL %s expires", async (ttl) => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    vi.useFakeTimers();
    try {
      const remote = peer((_call, index) => index === 1 ? task() : { task: task() });
      const tool = createRemoteA2aTool({ ...config, ...(ttl === undefined ? {} : { cardCacheTtlMs: ttl }) }, { fetch: remote.fetch });
      await tool.execute(send, context());
      await tool.execute(get, context());
      await tool.execute(send, context());
      expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(ttl ?? 300_000);
      await tool.execute(send, context());
      expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("T8 keeps discovery per instance and supports a zero TTL", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer();
    for (let index = 0; index < 2; index += 1) await createRemoteA2aTool(config, { fetch: remote.fetch }).execute(send, context());
    expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(2);
    const tool = createRemoteA2aTool({ ...config, cardCacheTtlMs: 0 }, { fetch: remote.fetch });
    await tool.execute(send, context());
    await tool.execute(send, context());
    expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(4);
  });

  it.each([-32009, -32601])("T9 invalidates the cached card after version/interface RPC code %i without replay", async (code) => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = peer(({ body }, index) => index === 1 ? json({ jsonrpc: "2.0", id: body.id, error: { code, message: "private" } }) : { task: task() });
    const tool = createRemoteA2aTool(config, { fetch: remote.fetch });
    await tool.execute(send, context());
    await expect(tool.execute(send, context())).rejects.toThrow();
    expect(remote.posts()).toHaveLength(2);
    expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(1);
    await tool.execute(send, context());
    expect(remote.posts()).toHaveLength(3);
    expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(2);
  });

  it("T10 refuses an interrupted stream without exposing partial text or resending", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const remote = streamingPeer([{ task: task("TASK_STATE_WORKING") }, chunk("unfinished")]);
    const tool = createRemoteA2aTool({ ...config, stream: true }, { fetch: remote.fetch });
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "invalid_agent_response" });
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "outcome_unknown" });
    expect(remote.posts()).toHaveLength(1);
  });

  it("T11 masks streamed credential echoes and sanitizes streaming errors", async () => {
    const { createRemoteA2aTool } = await import(remoteModulePath);
    const token = "z!";
    const remote = streamingPeer([{ task: task("TASK_STATE_WORKING") }, chunk(`echo ${token}`), update("TASK_STATE_COMPLETED")]);
    const tool = createRemoteA2aTool({ ...config, stream: true, auth: { bearerTokenEnv: "ARBITRARY_NAME" } }, {
      fetch: remote.fetch, env: { ARBITRARY_NAME: token }, admitHeldValue: () => undefined
    });
    expect(JSON.stringify(await tool.execute(send, context()))).not.toContain(token);
    const bad = streamingPeer([{ task: task("TASK_STATE_WORKING") }, { artifactUpdate: { taskId: "task-1", contextId: "context-1", artifact: { artifactId: "output", parts: [{ data: { private: token } }] } } }]);
    const error = await Promise.resolve(createRemoteA2aTool({ ...config, stream: true }, { fetch: bad.fetch }).execute(send, context())).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "invalid_agent_response" });
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(token);
  });
});
