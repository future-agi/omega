import { describe, expect, it } from "vitest";
import { McpHttpClient, type McpHttpClientOptions } from "./mcp.js";

/**
 * McpHttpClient `authTokenProvider`: an OAuth access token that expires mid-session is refreshed
 * once on an HTTP 401 and the failed request is retried once, instead of forcing a re-login.
 * A scripted fetch stands in for the server; tokens are synthetic.
 */

type Reason = "initial" | "unauthorized";

interface Sent {
  readonly method: string;
  readonly authorization: string | null;
  readonly session: string | null;
}

interface FakeServer {
  readonly fetch: typeof fetch;
  readonly sent: Sent[];
  /** Tokens the server currently accepts. */
  readonly accepted: Set<string>;
  /** Sessions the server currently knows. */
  readonly sessions: Set<string>;
  /** Override a single method's reply (status or JSON-RPC error). */
  status: Partial<Record<string, number>>;
  rpcError: Partial<Record<string, string>>;
  /** Hold the reply of matching requests until released. */
  hold?: (sent: Sent) => Promise<void> | undefined;
  calls(method: string): Sent[];
}

function fakeServer(initialTokens: readonly string[], options: { sessions?: boolean } = {}): FakeServer {
  const server: FakeServer = {
    sent: [],
    accepted: new Set(initialTokens),
    sessions: new Set(),
    status: {},
    rpcError: {},
    calls: (method) => server.sent.filter((entry) => entry.method === method),
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> };
      const sent: Sent = { method: body.method, authorization: headers.get("authorization"), session: headers.get("mcp-session-id") };
      server.sent.push(sent);
      await server.hold?.(sent);
      const bearer = sent.authorization?.startsWith("Bearer ") ? sent.authorization.slice(7) : undefined;
      if (bearer === undefined || !server.accepted.has(bearer)) {
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer error=\"invalid_token\"" } });
      }
      const forced = server.status[body.method];
      if (forced !== undefined) return new Response("forced", { status: forced });
      const responseHeaders: Record<string, string> = { "content-type": "application/json" };
      if (options.sessions === true) {
        if (body.method === "initialize") {
          if (sent.session !== null) return new Response("initialize carries no session", { status: 400 });
          const session = `session-${server.calls("initialize").length}`;
          server.sessions.add(session);
          responseHeaders["mcp-session-id"] = session;
        } else if (sent.session === null || !server.sessions.has(sent.session)) {
          return new Response("unknown session", { status: 404 });
        }
      }
      if (body.id === undefined) return new Response(null, { status: 202, headers: responseHeaders });
      const message = server.rpcError[body.method];
      if (message !== undefined) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message } }), { status: 200, headers: responseHeaders });
      }
      const result = body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } }
        : body.method === "tools/list"
          ? { tools: [{ name: "search", inputSchema: { type: "object" } }] }
          : body.method === "resources/read"
            ? { contents: [{ uri: String(body.params?.uri), text: "ok" }] }
            : { content: [{ type: "text", text: `ok:${bearer}` }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: responseHeaders });
    }) as typeof fetch
  };
  return server;
}

function scriptedProvider(answers: Partial<Record<Reason, readonly (string | undefined | Error)[]>>) {
  const calls: Reason[] = [];
  const queues: Record<Reason, (string | undefined | Error)[]> = {
    initial: [...(answers.initial ?? [])],
    unauthorized: [...(answers.unauthorized ?? [])]
  };
  let gate: Promise<void> | undefined;
  const provider = async (ctx: { reason: Reason; signal?: AbortSignal }): Promise<string | undefined> => {
    calls.push(ctx.reason);
    if (ctx.reason === "unauthorized" && gate !== undefined) await gate;
    const next = queues[ctx.reason].shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return {
    provider,
    calls,
    holdUnauthorized(): () => void {
      let release!: () => void;
      gate = new Promise<void>((resolve) => { release = resolve; });
      return release;
    }
  };
}

function client(server: FakeServer, provider: McpHttpClientOptions["authTokenProvider"], extra: Partial<McpHttpClientOptions> = {}): McpHttpClient {
  return new McpHttpClient({ url: "https://mcp.example.test/mcp", fetch: server.fetch, authTokenProvider: provider, ...extra });
}

const STALE = "stale-access-token-synthetic-0001";
const FRESH = "fresh-access-token-synthetic-0002";
const OTHER = "other-access-token-synthetic-0003";

describe("McpHttpClient authTokenProvider", () => {
  it("asks once (initial) before the first request and reuses the answer", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE] });
    const c = client(server, p.provider);
    await c.listTools();
    await c.callTool("search", {});
    await c.callTool("search", {});
    expect(p.calls).toEqual(["initial"]);
    expect(server.sent.every((entry) => entry.authorization === `Bearer ${STALE}`)).toBe(true);
  });

  it("a 401 then a fresh token retries the failed request exactly once", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    const result = await c.callTool("search", { q: "x" });
    expect(result.isError).not.toBe(true);
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    const toolCalls = server.calls("tools/call");
    expect(toolCalls.map((entry) => entry.authorization)).toEqual([`Bearer ${STALE}`, `Bearer ${FRESH}`]);
    // Later requests keep the fresh token without asking again.
    await c.callTool("search", {});
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    expect(server.calls("tools/call").at(-1)?.authorization).toBe(`Bearer ${FRESH}`);
  });

  it("a 401 on the handshake itself is refreshed and retried once", async () => {
    const server = fakeServer([FRESH]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
    const c = client(server, p.provider);
    await expect(c.listTools()).resolves.toHaveLength(1);
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    expect(server.calls("initialize").map((entry) => entry.authorization)).toEqual([`Bearer ${STALE}`, `Bearer ${FRESH}`]);
  });

  it("a 401 twice surfaces the 401 after one refresh", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH, OTHER] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    await expect(c.readResource("file:///a")).rejects.toThrow(/status 401/u);
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    expect(server.calls("resources/read")).toHaveLength(2);
  });

  it("a provider returning the same token does not retry", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [STALE] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    await expect(c.readResource("file:///a")).rejects.toThrow(/status 401/u);
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    expect(server.calls("resources/read")).toHaveLength(1);
  });

  it("a provider returning undefined, or throwing, surfaces the original 401 without retrying", async () => {
    for (const answer of [undefined, new Error(`refresh failed for ${OTHER}`)]) {
      const server = fakeServer([STALE]);
      const p = scriptedProvider({ initial: [STALE], unauthorized: [answer] });
      const c = client(server, p.provider);
      await c.listTools();
      server.accepted.clear();
      const error = await c.readResource("file:///a").then(() => undefined, (caught: unknown) => caught as Error);
      expect(error?.message).toMatch(/status 401/u);
      expect(error?.message).not.toContain(OTHER);
      expect(server.calls("resources/read")).toHaveLength(1);
    }
  });

  it("concurrent 401s share a single provider call", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH, OTHER] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    const release = p.holdUnauthorized();
    let released = false;
    // Hold both first attempts until both are in flight, so both see the 401 for the stale token.
    let arrived = 0;
    let bothArrived!: () => void;
    const both = new Promise<void>((resolve) => { bothArrived = resolve; });
    server.hold = (sent) => {
      if (sent.method !== "resources/read" || sent.authorization !== `Bearer ${STALE}`) return undefined;
      arrived += 1;
      if (arrived === 2) bothArrived();
      return both;
    };
    const first = c.readResource("file:///a");
    const second = c.readResource("file:///b");
    await both;
    // Let both 401s reach the client before the refresh resolves.
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    released = true;
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(released).toBe(true);
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    expect(server.calls("resources/read").map((entry) => entry.authorization).sort()).toEqual(
      [`Bearer ${FRESH}`, `Bearer ${FRESH}`, `Bearer ${STALE}`, `Bearer ${STALE}`]
    );
  });

  it("a 401 that arrives after another request already refreshed reuses the new token", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH, OTHER] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    let releaseLate!: () => void;
    const late = new Promise<void>((resolve) => { releaseLate = resolve; });
    let held = false;
    server.hold = (sent) => {
      if (held || sent.method !== "resources/read" || sent.authorization !== `Bearer ${STALE}`) return undefined;
      held = true;
      return late;
    };
    const slow = c.readResource("file:///slow");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await c.readResource("file:///fast");
    releaseLate();
    await expect(slow).resolves.toBeDefined();
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    expect(server.calls("resources/read").map((entry) => entry.authorization)).toEqual(
      [`Bearer ${STALE}`, `Bearer ${STALE}`, `Bearer ${FRESH}`, `Bearer ${FRESH}`]
    );
  });

  it("never refreshes on a non-401 error", async () => {
    for (const status of [400, 403, 404, 500, 503]) {
      const server = fakeServer([STALE]);
      const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
      const c = client(server, p.provider);
      await c.listTools();
      server.status["resources/read"] = status;
      await expect(c.readResource("file:///a")).rejects.toThrow(new RegExp(`status ${status}`, "u"));
      expect(p.calls).toEqual(["initial"]);
      expect(server.calls("resources/read")).toHaveLength(1);
    }
  });

  it("does not refresh a 401 for a request that carried no provider token", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [undefined], unauthorized: [FRESH] });
    const c = client(server, p.provider);
    await expect(c.listTools()).rejects.toThrow(/status 401/u);
    expect(p.calls).toEqual(["initial"]);
    expect(server.calls("initialize")).toHaveLength(1);
    expect(server.calls("initialize")[0]?.authorization).toBeNull();
  });

  it("is mutually exclusive with authToken and authQueryParam (TypeError at construction)", () => {
    const provider = async () => STALE;
    expect(() => new McpHttpClient({ url: "https://mcp.example.test/mcp", authToken: STALE, authTokenProvider: provider })).toThrow(TypeError);
    expect(() => new McpHttpClient({ url: "https://mcp.example.test/mcp", authQueryParam: "key", authTokenProvider: provider })).toThrow(TypeError);
    expect(() => new McpHttpClient({
      url: "https://mcp.example.test/mcp", authQueryParam: "key", authToken: STALE, authTokenProvider: provider
    })).toThrow(TypeError);
    expect(() => new McpHttpClient({ url: "https://mcp.example.test/mcp", authTokenProvider: provider })).not.toThrow();
  });

  it("redacts the initial and the refreshed token from error messages", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    server.rpcError["resources/read"] = `token ${FRESH} (was ${STALE}) is not allowed here`;
    const error = await c.readResource("file:///a").then(() => undefined, (caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toMatch(/not allowed here/u);
    expect(error?.message).not.toContain(FRESH);
    expect(error?.message).not.toContain(STALE);
  });

  it("redacts a refreshed token from a tool failure result", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    server.rpcError["tools/call"] = `bad call with ${FRESH}`;
    const outcome = await c.callTool("search", {}).then((value) => JSON.stringify(value), (caught: unknown) => String((caught as Error).message));
    expect(outcome).not.toContain(FRESH);
  });

  for (const cacheToolsList of [false, true]) {
    it(`re-initializes a session the server dropped with the 401, then retries (cacheToolsList ${cacheToolsList})`, async () => {
      const server = fakeServer([STALE], { sessions: true });
      const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
      const c = client(server, p.provider, { cacheToolsList });
      await c.listTools();
      expect(server.calls("initialize")).toHaveLength(1);
      // The token expires and the server forgets the session bound to it.
      server.accepted.clear();
      server.accepted.add(FRESH);
      server.sessions.clear();
      const result = await c.callTool("search", {});
      expect(result.isError).not.toBe(true);
      expect(p.calls).toEqual(["initial", "unauthorized"]);
      const inits = server.calls("initialize");
      expect(inits).toHaveLength(2);
      expect(inits[1]).toMatchObject({ authorization: `Bearer ${FRESH}`, session: null });
      expect(server.calls("tools/call").at(-1)).toMatchObject({ authorization: `Bearer ${FRESH}`, session: "session-2" });
      // The new session is reused afterwards.
      await c.callTool("search", {});
      expect(server.calls("initialize")).toHaveLength(2);
      expect(server.calls("tools/call").at(-1)?.session).toBe("session-2");
    });
  }

  it("keeps the session when the server still knows it after the refresh", async () => {
    const server = fakeServer([STALE], { sessions: true });
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    await c.callTool("search", {});
    expect(server.calls("initialize")).toHaveLength(1);
    expect(server.calls("tools/call").map((entry) => entry.session)).toEqual(["session-1", "session-1"]);
  });

  it("passes the caller's abort signal to the provider", async () => {
    const server = fakeServer([STALE]);
    const seen: (AbortSignal | undefined)[] = [];
    const c = client(server, async (ctx) => { seen.push(ctx.signal); return ctx.reason === "initial" ? STALE : FRESH; });
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    const controller = new AbortController();
    await c.callTool("search", {}, { signal: controller.signal });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBeDefined();
  });
});

describe("McpHttpClient authTokenProvider: deadlines, shared asks and discovery", () => {
  const never = new Promise<string | undefined>(() => undefined);

  it("a provider that never settles cannot outlive the request's abort signal", async () => {
    const server = fakeServer([STALE]);
    const c = client(server, async ({ reason }) => (reason === "initial" ? STALE : await never));
    await c.listTools();
    server.accepted.clear();
    const controller = new AbortController();
    const call = c.callTool("search", {}, { signal: controller.signal }).then((value) => value, (caught: unknown) => caught as Error);
    setTimeout(() => controller.abort(), 20);
    const outcome = await Promise.race([call, new Promise((resolve) => setTimeout(() => resolve("HUNG"), 2000))]);
    expect(outcome).not.toBe("HUNG");
  });

  it("a provider that never settles cannot outlive requestTimeoutMs (initial and unauthorized)", async () => {
    const server = fakeServer([STALE]);
    const hangingInitial = client(server, async () => await never, { requestTimeoutMs: 50 });
    await expect(hangingInitial.listTools()).rejects.toThrow(/timed out/u);
    const hangingRefresh = client(server, async ({ reason }) => (reason === "initial" ? STALE : await never), { requestTimeoutMs: 50 });
    await hangingRefresh.listTools();
    server.accepted.clear();
    await expect(hangingRefresh.readResource("file:///a")).rejects.toThrow(/timed out/u);
  });

  it("one request's abort does not cancel a shared ask another request still waits on", async () => {
    const server = fakeServer([STALE]);
    const signals: AbortSignal[] = [];
    const c = client(server, async ({ reason, signal }) => {
      if (reason === "initial") return STALE;
      signals.push(signal!);
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (signal?.aborted) throw new Error("aborted");
      return FRESH;
    });
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    const controller = new AbortController();
    const first = c.callTool("search", {}, { signal: controller.signal }).then(() => "ok", (caught: unknown) => (caught as Error).message);
    const second = c.readResource("file:///b");
    setTimeout(() => controller.abort(), 20);
    expect(await first).toMatch(/cancelled/u);
    await expect(second).resolves.toBeDefined();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
  });

  it("the shared ask's signal aborts once every waiting request gave up", async () => {
    const server = fakeServer([STALE]);
    let seen: AbortSignal | undefined;
    let markAsked!: () => void;
    const asked = new Promise<void>((resolve) => { markAsked = resolve; });
    const c = client(server, async ({ reason, signal }) => {
      if (reason === "initial") return STALE;
      seen = signal;
      markAsked();
      return await never;
    });
    await c.listTools();
    server.accepted.clear();
    const controller = new AbortController();
    const call = c.callTool("search", {}, { signal: controller.signal }).catch(() => undefined);
    // Give up only once the refresh is being asked for: a fixed sleep raced the 401 round trip on a busy runner.
    await asked;
    controller.abort();
    await call;
    expect(seen?.aborted).toBe(true);
  });

  it("401s for requests sent before a failed refresh settled share it, even when they arrive later", async () => {
    const server = fakeServer([STALE]);
    const p = scriptedProvider({ initial: [STALE], unauthorized: [new Error("invalid_grant"), FRESH, FRESH, FRESH] });
    const c = client(server, p.provider);
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    const releases: (() => void)[] = [];
    server.hold = (sent) => {
      if (sent.method !== "resources/read" || sent.authorization !== `Bearer ${STALE}`) return undefined;
      return new Promise<void>((resolve) => { releases.push(resolve); });
    };
    const reads = ["a", "b", "c", "d"].map((name) => c.readResource(`file:///${name}`).then(() => "ok", (caught: unknown) => (caught as Error).message));
    while (releases.length < 4) await new Promise((resolve) => setTimeout(resolve, 1));
    for (const release of releases) {
      release();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const outcomes = await Promise.all(reads);
    expect(outcomes.every((outcome) => /status 401/u.test(outcome))).toBe(true);
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    // A request sent after the failed refresh asks again, so a transient failure can recover.
    server.hold = undefined;
    await expect(c.readResource("file:///e")).resolves.toBeDefined();
    expect(p.calls).toEqual(["initial", "unauthorized", "unauthorized"]);
  });

  it("listTools with cacheToolsList survives a 401 whose refresh finds the session dropped", async () => {
    const server = fakeServer([STALE], { sessions: true });
    const p = scriptedProvider({ initial: [STALE], unauthorized: [FRESH] });
    const c = client(server, p.provider, { cacheToolsList: true });
    await c.listTools();
    server.accepted.clear();
    server.accepted.add(FRESH);
    server.sessions.clear();
    c.invalidateToolsList();
    await expect(c.listTools()).resolves.toHaveLength(1);
    expect(p.calls).toEqual(["initial", "unauthorized"]);
    expect(server.calls("initialize")).toHaveLength(2);
    expect(server.calls("tools/list").at(-1)).toMatchObject({ authorization: `Bearer ${FRESH}`, session: "session-2" });
  });
});
