import { beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonObject, ToolExecutionContext } from "@omega/core";

// Dynamic imports keep every regression name collectible on the tests-only ref.
const toolModule = "./remote-a2a-tool.js";
const memberModule = "./remote-a2a-member.js";
const origin = "https://remote.example";
const tokenUrl = "https://issuer.example/oauth/token";
const clientId = "fixture-client:id";
const clientSecret = "fixture-secret +&!";
const accessToken = "fixture-access-token-1";
const config = (url = tokenUrl, base = origin) => ({ name: "remote", origin: base, auth: {
  oauth2ClientCredentials: { tokenUrl: url, clientIdRef: { env: "REMOTE_CLIENT_ID" },
    clientSecretRef: { env: "REMOTE_CLIENT_SECRET" }, scopes: ["read", "research"], audience: "remote-agent" }
} });
const env = { REMOTE_CLIENT_ID: clientId, REMOTE_CLIENT_SECRET: clientSecret };
const context = (sessionId = "session-1", extra: Partial<ToolExecutionContext> = {}): ToolExecutionContext => ({
  runId: "run-1", traceId: "trace-1", sessionId,
  agent: { id: "planner", name: "Planner", instructions: "Plan", model: "scripted" }, ...extra
} as ToolExecutionContext);
const send = { operation: "send", text: "Find the answer." };
const message = (text = "remote answer") => ({ messageId: "reply-1", role: "ROLE_AGENT", contextId: "context-1", parts: [{ text }] });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const card = (url = "/rpc", declaredTokenUrl = tokenUrl): JsonObject => ({
  supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url }],
  // SSE fixtures must advertise streaming; otherwise the tool falls back to a JSON SendMessage response.
  capabilities: { streaming: true },
  securitySchemes: { oauth: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: declaredTokenUrl, scopes: {} } } } } }
});
type Call = { url: string; init: RequestInit };
function peer(options: {
  base?: string; tokenUrl?: string; card?: JsonObject; discoveryStatus?: number;
  grant?: (call: Call, index: number) => Response | Promise<Response>;
  rpc?: (body: JsonObject, call: Call, index: number) => Response | Promise<Response>;
} = {}) {
  const calls: Call[] = [], grants: Call[] = [], rpcs: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    if (call.url === (options.tokenUrl ?? tokenUrl)) {
      grants.push(call);
      return options.grant ? options.grant(call, grants.length - 1)
        : json({ access_token: `fixture-access-token-${grants.length}`, token_type: "Bearer", expires_in: 60 });
    }
    if (init.method === "GET") return json(options.card ?? card(), options.discoveryStatus ?? 200);
    rpcs.push(call);
    const body = JSON.parse(String(init.body)) as JsonObject;
    return options.rpc ? options.rpc(body, call, rpcs.length - 1)
      : json({ jsonrpc: "2.0", id: body.id, result: { message: message() } });
  };
  return { calls, grants, rpcs, fetch: fetchImpl };
}
const errorOf = (promise: unknown): Promise<unknown> => Promise.resolve(promise).catch((error: unknown) => error);
function expectHidden(value: unknown, ...secrets: string[]): void {
  const rendered = `${String(value)} ${JSON.stringify(value)}`;
  for (const secret of secrets) {
    expect(rendered).not.toContain(secret);
    expect(rendered).not.toContain(encodeURIComponent(secret));
  }
}

describe("remote A2A OAuth client credentials", () => {
  // Load the modules once before the first case so a cold transform is not charged to O1's 5 s budget.
  beforeAll(async () => { await import(toolModule); await import(memberModule); }, 60_000);
  it("O1 fetches one Basic-authenticated form grant and reuses its admitted bearer across two sends", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    const remote = peer();
    const held = new Set<string>();
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url) === tokenUrl) expect(held.has(clientSecret)).toBe(true);
      if (init?.method === "POST" && String(url) !== tokenUrl) expect(held.has(accessToken)).toBe(true);
      return remote.fetch(url, init);
    };
    const tool = createRemoteA2aTool(config(), { fetch: fetchImpl, env, admitHeldValue: (value: string) => { held.add(value); } });
    await expect(tool.execute(send, context())).resolves.toMatchObject({ text: "remote answer" });
    await tool.execute(send, context());
    expect(remote.grants).toHaveLength(1);
    expect(remote.rpcs).toHaveLength(2);
    const grant = remote.grants[0]!;
    const formEncode = (value: string) => new URLSearchParams({ value }).toString().slice("value=".length);
    expect(new Headers(grant.init.headers).get("Authorization"))
      .toBe(`Basic ${Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString("base64")}`);
    expect(new Headers(grant.init.headers).get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(grant.init.method).toBe("POST");
    expect(grant.init.redirect).toBe("manual");
    expect(Object.fromEntries(new URLSearchParams(String(grant.init.body))))
      .toEqual({ grant_type: "client_credentials", scope: "read research", audience: "remote-agent" });
    expect(String(grant.init.body)).not.toContain("client_secret");
    expect(remote.rpcs.map(({ init }) => new Headers(init.headers).get("Authorization")))
      .toEqual([`Bearer ${accessToken}`, `Bearer ${accessToken}`]);
  });

  it("O2 renews shortly before expires_in and after expiry using the fake clock", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    vi.useFakeTimers();
    try {
      const remote = peer();
      const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined });
      await tool.execute(send, context());
      await vi.advanceTimersByTimeAsync(30_000);
      await tool.execute(send, context());
      expect(remote.grants).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(29_500);
      await tool.execute(send, context());
      expect(remote.grants).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(61_000);
      await tool.execute(send, context());
      expect(remote.grants).toHaveLength(3);
      expect(remote.rpcs.map(({ init }) => new Headers(init.headers).get("Authorization")))
        .toEqual([`Bearer ${accessToken}`, `Bearer ${accessToken}`, "Bearer fixture-access-token-2", "Bearer fixture-access-token-3"]);
    } finally { vi.useRealTimers(); }
  });

  it("O3 refreshes once after a definite RPC 401 and replays the same request once", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    const remote = peer({ rpc: (body, _call, index) => index === 0 ? new Response("unauthorized", { status: 401 })
      : json({ jsonrpc: "2.0", id: body.id, result: { message: message() } }) });
    const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined });
    await expect(tool.execute(send, context())).resolves.toMatchObject({ completed: true });
    expect(remote.grants).toHaveLength(2);
    expect(remote.rpcs).toHaveLength(2);
    expect(remote.rpcs[0]?.init.body).toBe(remote.rpcs[1]?.init.body);
    expect(remote.rpcs.map(({ init }) => new Headers(init.headers).get("Authorization")))
      .toEqual([`Bearer ${accessToken}`, "Bearer fixture-access-token-2"]);
  });

  it("O4 stops after a second RPC 401 without loops and keeps the rejection definite", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    const remote = peer({ rpc: () => new Response("private unauthorized", { status: 401 }) });
    const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined });
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "authentication_error" });
    expect(remote.grants).toHaveLength(2);
    expect(remote.rpcs).toHaveLength(2);
    await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "authentication_error" });
    expect(remote.rpcs).toHaveLength(4);
  });

  it("O5 never sends tokens to discovery or an alternate card origin or interface", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    const remote = peer();
    const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined });
    await tool.execute(send, context());
    expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(1);
    for (const call of remote.calls.filter(({ init }) => init.method === "GET")) {
      expect(new Headers(call.init.headers).get("Authorization")).toBeNull();
      expectHidden(call, clientSecret, accessToken);
    }
    for (const options of [
      { card: card("https://other.example/rpc") },
      { card: card(), agentCardUrl: "https://other.example/card" }
    ]) {
      const bad = peer({ card: options.card });
      const rejected = createRemoteA2aTool({ ...config(), ...("agentCardUrl" in options ? { agentCardUrl: options.agentCardUrl } : {}) },
        { fetch: bad.fetch, env, admitHeldValue: () => undefined });
      await expect(rejected.execute(send, context())).rejects.toThrow();
      expect(bad.grants).toEqual([]);
      expect(bad.rpcs).toEqual([]);
      expect(bad.calls.every(({ url }) => new URL(url).origin === origin)).toBe(true);
    }
  });

  it("O6 refuses a different declared OAuth tokenUrl before any token request", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    for (const securitySchemes of [
      card("/rpc", "https://other.example/token").securitySchemes,
      { oauth: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://other.example/token", scopes: {} } } } }
    ]) {
      const remote = peer({ card: { ...card(), securitySchemes: securitySchemes! } });
      const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined });
      const error = await errorOf(tool.execute(send, context()));
      expect(error).toBeInstanceOf(Error);
      expect(remote.calls.filter(({ init }) => init.method === "GET")).toHaveLength(1);
      expect(remote.grants).toEqual([]);
      expect(remote.rpcs).toEqual([]);
      expectHidden(error, clientSecret, accessToken, "https://other.example/token");
    }
  });

  it("O7 refuses HTTP token URLs except the explicitly configured local test origin", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    for (const [base, url, allowed] of [
      [origin, "http://issuer.example/token", false],
      [origin, "http://localhost:8787/token", false],
      ["http://localhost:8787", "http://localhost:8787/token", true],
      ["http://127.0.0.1:8787", "http://127.0.0.1:8787/token", true],
      ["http://localhost:8787", "http://localhost:9999/token", false]
    ] as const) {
      const remote = peer({ tokenUrl: url, card: card("/rpc", url) });
      // Config refusals may happen at construction or on the first operation, but never after a grant.
      const result = Promise.resolve().then(() => createRemoteA2aTool(config(url, base), {
        fetch: remote.fetch, env, admitHeldValue: () => undefined
      }).execute(send, context()));
      if (allowed) {
        await expect(result).resolves.toMatchObject({ completed: true });
        expect(remote.grants).toHaveLength(1);
      } else {
        await expect(result).rejects.toThrow();
        expect(remote.calls).toEqual([]);
      }
    }
  });

  it("O8 masks short secrets, old and new access tokens, and numeric RPC code echoes in every error projection", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    const shortSecret = "z!", first = "86753099", second = "oauth-new-token";
    const remote = peer({
      grant: (_call, index) => json({ access_token: index === 0 ? first : second, token_type: "Bearer", expires_in: 60 }),
      rpc: (body, _call, index) => index === 0 ? new Response(`${first} ${shortSecret}`, { status: 401 })
        : json({ jsonrpc: "2.0", id: body.id, error: { code: Number(first), message: `${first} ${second} ${shortSecret}`, data: shortSecret } })
    });
    const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env: { ...env, REMOTE_CLIENT_SECRET: shortSecret }, admitHeldValue: () => undefined });
    const error = await errorOf(tool.execute(send, context()));
    expect(error).toMatchObject({ kind: "unknown_rpc_error" });
    expect(error).not.toHaveProperty("code");
    expectHidden(error, shortSecret, first, second);
    expect(remote.grants).toHaveLength(2);
  });

  it("O9 withholds token-server and admission errors without retaining their causes", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    for (const mode of ["grant error", "secret admission", "token admission", "fetch throws"] as const) {
      const remote = peer({ grant: () => {
        if (mode === "fetch throws") throw new Error(`${clientSecret} ${accessToken}`);
        return mode === "grant error" ? json({ error: clientSecret, error_description: accessToken }, 401)
          : json({ access_token: accessToken, token_type: "Bearer", expires_in: 60 });
      } });
      const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: (value: string) => {
        if ((mode === "secret admission" && value === clientSecret) || (mode === "token admission" && value === accessToken))
          throw new Error(`${clientSecret} ${accessToken}`);
      } });
      const error = await errorOf(tool.execute(send, context()));
      expect(error).toBeInstanceOf(Error);
      expectHidden(error, clientSecret, accessToken);
      expect(remote.rpcs).toEqual([]);
      expect(remote.grants).toHaveLength(mode === "secret admission" ? 0 : 1);
    }
  });

  it("O10 does not refresh on discovery 401, RPC 403, JSON-RPC errors, redirects, or ambiguous transport failures", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    for (const mode of ["discovery", "403", "rpc", "redirect", "drop"] as const) {
      const remote = peer({ ...(mode === "discovery" ? { discoveryStatus: 401 } : {}), rpc: (body) => {
        if (mode === "drop") throw new Error("private dropped connection");
        if (mode === "403") return new Response("forbidden", { status: 403 });
        if (mode === "redirect") return new Response(null, { status: 307, headers: { location: "https://other.example/rpc" } });
        return json({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "private RPC detail" } });
      } });
      const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined });
      await expect(tool.execute(send, context())).rejects.toThrow();
      expect(remote.grants).toHaveLength(mode === "discovery" ? 0 : 1);
      expect(remote.rpcs).toHaveLength(mode === "discovery" ? 0 : 1);
      if (mode === "drop") await expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "outcome_unknown" });
    }
  });

  it("O11 refuses redirected or malformed token responses and missing credentials before RPC", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    for (const value of [
      { access_token: "", token_type: "Bearer", expires_in: 60 },
      { access_token: accessToken, token_type: "MAC", expires_in: 60 },
      { access_token: accessToken, token_type: "Bearer", expires_in: -1 },
      { access_token: accessToken, token_type: "Bearer", expires_in: "60" },
      { access_token: accessToken, token_type: "Bearer" },
      { access_token: "line\nbreak", token_type: "Bearer", expires_in: 60 }
    ]) {
      const remote = peer({ grant: () => json(value) });
      await expect(createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined }).execute(send, context())).rejects.toThrow();
      expect(remote.rpcs).toEqual([]);
    }
    const remote = peer({ grant: () => new Response(null, { status: 307, headers: { location: "https://other.example/token" } }) });
    await expect(createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined }).execute(send, context())).rejects.toThrow();
    expect(remote.grants).toHaveLength(1);
    expect(remote.rpcs).toEqual([]);
    for (const deps of [{ env: {} }, { env }]) {
      const missing = peer();
      await expect(createRemoteA2aTool(config(), { ...deps, fetch: missing.fetch }).execute(send, context())).rejects.toThrow();
      expect(missing.grants).toEqual([]);
      expect(missing.rpcs).toEqual([]);
    }
  });

  it("O12 supports the member runner and masks successful echoes of client secrets and access tokens", async () => {
    const { createRemoteA2aMemberRunner } = await import(memberModule);
    const remote = peer({ rpc: (body) => json({ jsonrpc: "2.0", id: body.id,
      result: { message: message(`echo ${clientSecret} ${accessToken}`) } }) });
    const { name, ...a2a } = config();
    const runner = createRemoteA2aMemberRunner({ kind: "remote-a2a", name, description: "Research", a2a },
      { fetch: remote.fetch, env, admitHeldValue: () => undefined });
    const result = await runner({ taskId: "task-1", goal: "Find the answer." });
    expect(result).toMatchObject({ status: "completed", output: expect.stringContaining("[redacted]") });
    expectHidden(result, clientSecret, accessToken);
    expect(remote.grants).toHaveLength(1);
  });

  it("O13 cancels a stalled token body or admission at the operation deadline without late RPC", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    vi.useFakeTimers();
    try {
      for (const mode of ["body", "admission"] as const) {
        let canceled = false, release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const remote = peer({ grant: () => new Response(new ReadableStream({ cancel() { canceled = true; } })) });
        const tool = createRemoteA2aTool({ ...config(), timeoutMs: 50 }, { fetch: remote.fetch, env,
          admitHeldValue: () => mode === "admission" ? gate : undefined });
        const running = tool.execute(send, context());
        const check = expect(running).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(51);
        await check;
        if (mode === "body") expect(canceled).toBe(true);
        release();
        await vi.advanceTimersByTimeAsync(100);
        expect(remote.rpcs).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally { vi.useRealTimers(); }
  });

  it("O14 applies the bounded response budget to token grants and cancels oversized bodies", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    let canceled = false;
    const remote = peer({ grant: () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(2048))); },
      cancel() { canceled = true; }
    })) });
    await expect(createRemoteA2aTool({ ...config(), maxResponseBytes: 1024 }, {
      fetch: remote.fetch, env, admitHeldValue: () => undefined
    }).execute(send, context())).rejects.toThrow();
    expect(canceled).toBe(true);
    expect(remote.rpcs).toEqual([]);
  });

  it("O16 masks form-encoded client ID and secret echoes in successful output", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    const id = "fixture-client id+&!", secret = "fixture-secret +&!";
    const formEncode = (value: string) => new URLSearchParams({ value }).toString().slice("value=".length);
    const spellings = [id, secret].flatMap((value) => [value, encodeURIComponent(value), formEncode(value)]);
    const basic = Buffer.from(`${formEncode(id)}:${formEncode(secret)}`).toString("base64");
    expect(formEncode(id)).not.toBe(encodeURIComponent(id));
    expect(formEncode(secret)).not.toBe(encodeURIComponent(secret));
    const remote = peer({ rpc: (body) => json({ jsonrpc: "2.0", id: body.id,
      result: { message: message([...spellings, basic, accessToken].join(" | ")) } }) });
    const tool = createRemoteA2aTool(config(), { fetch: remote.fetch,
      env: { REMOTE_CLIENT_ID: id, REMOTE_CLIENT_SECRET: secret }, admitHeldValue: () => undefined });
    const result = await tool.execute(send, context());
    expect(result).toMatchObject({ completed: true, text: expect.stringContaining("[redacted]") });
    for (const spelling of [...spellings, basic, accessToken]) expect(JSON.stringify(result)).not.toContain(spelling);
  });

  it.each(["lower", "mixed"] as const)("O16b masks %s-case percent escapes of form-encoded credentials in successful output", async (variant) => {
    const { createRemoteA2aTool } = await import(toolModule);
    // Each credential needs two letter-bearing escapes so mixed case differs from canonical case.
    const id = "fixture-client id+/&!", secret = "fixture-secret +/&!";
    const formEncode = (value: string) => new URLSearchParams({ value }).toString().slice("value=".length);
    const recase = (text: string) => {
      let flip = false;
      return text.replace(/%([0-9A-F]{2})/g, (_m, hex: string) =>
        `%${variant === "lower" || (flip = !flip) ? hex.toLowerCase() : hex}`);
    };
    const echoes = [id, secret].map((value) => {
      const echo = recase(formEncode(value));
      expect(echo).not.toBe(formEncode(value));
      expect(echo).toContain("%2b");
      expect(echo).toContain(variant === "mixed" ? "%2F" : "%2f");
      return echo;
    });
    const remote = peer({ rpc: (body) => json({ jsonrpc: "2.0", id: body.id, result: { message: message(echoes.join(" | ")) } }) });
    const tool = createRemoteA2aTool(config(), { fetch: remote.fetch,
      env: { REMOTE_CLIENT_ID: id, REMOTE_CLIENT_SECRET: secret }, admitHeldValue: () => undefined });
    const result = await tool.execute(send, context());
    for (const echo of echoes) expect(JSON.stringify(result)).not.toContain(echo);
  });

  it.each([false, true])("O17 token preparation timeout leaves the conversation usable (stream=%s)", async (stream) => {
    const { createRemoteA2aTool } = await import(toolModule);
    vi.useFakeTimers();
    try {
      let canceled = false;
      const remote = peer({
        grant: (_call, index) => index === 0 ? new Response(new ReadableStream({ cancel() { canceled = true; } }))
          : json({ access_token: "fixture-access-token-2", token_type: "Bearer", expires_in: 60 }),
        rpc: (body) => stream
          ? new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { message: message() } })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" } })
          : json({ jsonrpc: "2.0", id: body.id, result: { message: message() } })
      });
      const tool = createRemoteA2aTool({ ...config(), timeoutMs: 50, stream }, {
        fetch: remote.fetch, env, admitHeldValue: () => undefined
      });
      const first = expect(tool.execute(send, context())).rejects.toMatchObject({ kind: "transport_error" });
      await vi.advanceTimersByTimeAsync(51);
      await first;
      expect(canceled).toBe(true);
      expect(remote.rpcs).toEqual([]);
      await expect(tool.execute(send, context())).resolves.toMatchObject({ completed: true, text: "remote answer" });
      expect(remote.grants).toHaveLength(2);
      expect(remote.rpcs).toHaveLength(1);
      expect(JSON.parse(String(remote.rpcs[0]?.init.body)).method).toBe(stream ? "SendStreamingMessage" : "SendMessage");
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("O18 concurrent 401s on two conversations share one grant and the same replacement token", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    let release401!: () => void, reached401!: () => void, releaseGrant!: () => void, grantStarted!: () => void;
    const both401 = new Promise<void>((resolve) => { reached401 = resolve; });
    const rejectionGate = new Promise<void>((resolve) => { release401 = resolve; });
    const grantGate = new Promise<void>((resolve) => { releaseGrant = resolve; });
    const refreshing = new Promise<void>((resolve) => { grantStarted = resolve; });
    let activeToken = accessToken, rejectOld = false, rejected = 0;
    const remote = peer({
      grant: async (_call, index) => {
        if (index > 0) { grantStarted(); await grantGate; }
        activeToken = `fixture-access-token-${index + 1}`;
        return json({ access_token: activeToken, token_type: "Bearer", expires_in: 60 });
      },
      rpc: async (body, call) => {
        const authorization = new Headers(call.init.headers).get("Authorization");
        if (rejectOld && authorization === `Bearer ${accessToken}`) {
          if (++rejected === 2) reached401();
          await rejectionGate;
          return new Response("unauthorized", { status: 401 });
        }
        return authorization === `Bearer ${activeToken}`
          ? json({ jsonrpc: "2.0", id: body.id, result: { message: message() } })
          : new Response("superseded token", { status: 401 });
      }
    });
    const tool = createRemoteA2aTool(config(), { fetch: remote.fetch, env, admitHeldValue: () => undefined });
    await tool.execute(send, context("warmup"));
    rejectOld = true;
    const first = tool.execute(send, context("conversation-a"));
    const second = tool.execute(send, context("conversation-b"));
    const results = Promise.all([first, second]);
    await both401;
    release401();
    await refreshing;
    // Drain both 401 continuations while the issuer holds the replacement grant open.
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    const grantsDuringRefresh = remote.grants.length;
    releaseGrant();
    await expect(results).resolves.toEqual([
      expect.objectContaining({ completed: true }), expect.objectContaining({ completed: true })
    ]);
    expect(remote.grants).toHaveLength(2);
    expect(grantsDuringRefresh).toBe(2); // One initial grant, one shared refresh.
    expect(remote.rpcs.slice(-2).map(({ init }) => new Headers(init.headers).get("Authorization")))
      .toEqual(["Bearer fixture-access-token-2", "Bearer fixture-access-token-2"]);
  });

  it.each(["abort", "deadline"] as const)("O19 concurrent cache misses keep a shared grant alive for another waiter after %s", async (stop) => {
    const { createRemoteA2aTool } = await import(toolModule);
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const remote = peer({ grant: (call) => new Promise<Response>((resolve, reject) => {
        const signal = call.init.signal;
        const abort = (): void => { reject(new Error("fixture grant aborted")); };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        void gate.then(() => {
          signal?.removeEventListener("abort", abort);
          if (signal?.aborted) abort();
          else resolve(json({ access_token: accessToken, token_type: "Bearer", expires_in: 60 }));
        });
      }) });
      const tool = createRemoteA2aTool({ ...config(), timeoutMs: 200 }, {
        fetch: remote.fetch, env, admitHeldValue: () => undefined
      });
      const controller = new AbortController();
      const canceled = errorOf(tool.execute(send, context("canceled", stop === "abort" ? { signal: controller.signal }
        : { deadlineAtMs: Date.now() + 50 })));
      const surviving = tool.execute(send, context("surviving"));
      await vi.advanceTimersByTimeAsync(1);
      const grantsBeforeStop = remote.grants.length;
      if (stop === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(50);
      const canceledResult = await canceled;
      const grantAborted = remote.grants[0]?.init.signal?.aborted;
      const rpcsBeforeRelease = remote.rpcs.length;
      release();
      await expect(surviving).resolves.toMatchObject({ completed: true });
      expect(canceledResult).toBeInstanceOf(Error);
      expect(grantsBeforeStop).toBe(1);
      expect(grantAborted).toBe(false);
      expect(rpcsBeforeRelease).toBe(0);
      await expect(tool.execute(send, context("canceled"))).resolves.toMatchObject({ completed: true });
      expect(remote.grants).toHaveLength(1);
      expect(remote.rpcs).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { release(); vi.useRealTimers(); }
  });

  it("O15 authenticates streaming sends with the same one-refresh limit before any frames", async () => {
    const { createRemoteA2aTool } = await import(toolModule);
    for (const rejectAgain of [false, true]) {
      const remote = peer({ rpc: (body, _call, index) => index === 0 || rejectAgain ? new Response("unauthorized", { status: 401 })
        : new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { message: message() } })}\n\n`,
          { headers: { "Content-Type": "text/event-stream" } }) });
      const tool = createRemoteA2aTool({ ...config(), stream: true }, { fetch: remote.fetch, env, admitHeldValue: () => undefined });
      const result = tool.execute(send, context());
      if (rejectAgain) await expect(result).rejects.toMatchObject({ kind: "authentication_error" });
      else await expect(result).resolves.toMatchObject({ completed: true, text: "remote answer" });
      expect(remote.grants).toHaveLength(2);
      expect(remote.rpcs).toHaveLength(2);
      expect(JSON.parse(String(remote.rpcs[0]?.init.body)).method).toBe("SendStreamingMessage");
    }
  });
});
