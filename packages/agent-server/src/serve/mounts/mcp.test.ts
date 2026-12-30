import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, type AgentWorkflow, type Sandbox } from "@omega/core";
import { startStudioServer } from "@omega/studio";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";

const TOKEN = Buffer.alloc(32, 1).toString("base64url");
const PRIVATE = Buffer.alloc(32, 2).toString("base64url");
const VERSION = "2025-03-26";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(auth: ServeAuthHandlers = {}, realUpstream?: FrontServerOptions["upstream"]) {
  const seen: Array<{ method: string; path: string; authorization?: string; body: unknown }> = [];
  const state = { draining: false, outcome: "succeeded", upstreamError: false, reverse: false,
    schema: { type: "string" } as Record<string, unknown>,
    schemaFail: {} as Record<string, { status: number; code: string }> };
  const entries = ["greet", "a-b", "a_b", "a.b", "broken"].map((id) => ({
    id, label: id, kind: "workflow", status: id === "broken" ? "error" : "ready",
    runnable: id !== "broken", source: { module: "fixture.ts", export: id },
    loadError: null, default: id === "greet", fingerprint: null
  }));
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/";
      seen.push({ method: req.method ?? "GET", path, authorization: req.headers.authorization, body: text ? JSON.parse(text) : null });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (state.upstreamError) return reply(500, { error: { code: "internal", message: PRIVATE } });
      if (path === "/studio/v1/entries") return reply(200, { entries: state.reverse ? [...entries].reverse() : entries });
      const match = /^\/studio\/v1\/entries\/([^/]+)(\/schemas)?$/.exec(path);
      if (match) {
        const entry = entries.find((item) => item.id === decodeURIComponent(match[1]!));
        if (!entry) return reply(404, { error: { code: "not_found", message: PRIVATE } });
        const fail = match[2] ? state.schemaFail[entry.id] : undefined;
        if (fail) return reply(fail.status, { error: { code: fail.code, message: PRIVATE } });
        return reply(200, match[2] ? { protocol: "studio-schemas/1", entryId: entry.id,
          input: { source: "manifest", schema: state.schema }, output: null, state: null, tools: [] } : entry);
      }
      if (path === "/studio/v1/presets/search" && req.method === "POST") return reply(200, { presets: [], total: 0 });
      if (path === "/studio/v1/runs" && req.method === "POST") return reply(202, { id: "r1", status: "running" });
      if (path === "/studio/v1/runs/r1/join") return reply(200, {
        id: "r1", status: state.outcome, output: state.outcome === "succeeded" ? { greeting: "Hello, Ada" } : null,
        error: { message: PRIVATE }
      });
      reply(404, { error: { code: "not_found", message: "Unknown fake route" } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  // A deterministic policy seam: assert the front still decides origins before dispatching MCP.
  const origins = {
    decide: (req: { headers: { origin?: string } }) => req.headers.origin === "https://blocked.example"
      ? { kind: "refused", origin: req.headers.origin }
      : { kind: "cross", origin: "https://allowed.example" },
    corsHeaders: (origin: string) => ({ "access-control-allow-origin": origin }),
    preflight: (_req: unknown, res: { writeHead(status: number): void; end(): void }) => { res.writeHead(204); res.end(); }
  } as unknown as FrontServerOptions["origins"];
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: realUpstream ?? { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth, origins, draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}/mcp`;
  const post = (value: unknown, headers: Record<string, string> = {}) => fetch(url, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", ...headers }, body: typeof value === "string" ? value : JSON.stringify(value)
  });
  const rpc = (method: string, params?: unknown) => post({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) });
  return { seen, state, url, post, rpc };
}

const call = { name: "greet", arguments: { input: "Ada" } };
describe("deployment MCP over real HTTP", () => {
  it("authenticates before upstream reads and retains origin decisions", async () => {
    const f = await serve();
    for (const authorization of ["", "Bearer wrong"]) {
      expect((await f.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization })).status).toBe(401);
    }
    expect((await f.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "https://blocked.example" })).status).toBe(403);
    expect(f.seen).toEqual([]);
    const response = await f.rpc("tools/list");
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    expect(f.seen.every((request) => request.authorization === `Bearer ${PRIVATE}`)).toBe(true);
  });

  it("negotiates explicitly without sessions, accepts notifications, pings and refuses GET", async () => {
    const f = await serve();
    const response = await f.rpc("initialize", { protocolVersion: "future", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect((await response.json()).result).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
    const notification = await f.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
    expect((await (await f.rpc("ping")).json()).result).toEqual({});
    expect((await fetch(f.url, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
    expect((await f.post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "future" })).status).toBe(400);
    expect(f.seen).toEqual([]);
  });

  it.each([VERSION, "2025-06-18", "2025-11-25"])("echoes supported initialization and serves calls with %s", async (version) => {
    const f = await serve();
    const initialized = await f.rpc("initialize", {
      protocolVersion: version, capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    });
    expect(initialized.status).toBe(200);
    expect((await initialized.json()).result).toEqual({
      protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "omega serve", version: "1.0" },
    });
    expect(initialized.headers.get("mcp-session-id")).toBeNull();
    expect(f.seen).toEqual([]);
    const headers = { "MCP-Protocol-Version": version };
    const listed = await f.post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, headers);
    expect(listed.status).toBe(200);
    expect((await listed.json()).result.tools).toHaveLength(5);
    f.seen.length = 0;
    const called = await f.post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: call }, headers);
    expect(called.status).toBe(200);
    expect((await called.json()).result).toEqual({ content: [{ type: "text", text: JSON.stringify({ greeting: "Hello, Ada" }) }], isError: false });
    expect(f.seen.map((request) => request.path)).toEqual([
      "/studio/v1/entries/greet", "/studio/v1/runs", "/studio/v1/runs/r1/join",
    ]);
    expect(f.seen[1]?.body).toEqual({ entry: "greet", input: "Ada" });
  });

  it.each(["2024-11-05", "2099-01-01"])("negotiates an unsupported requested revision %s to the newest implemented revision", async (version) => {
    const f = await serve();
    const response = await f.rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
    expect(response.status).toBe(200);
    expect((await response.json()).result.protocolVersion).toBe("2025-11-25");
    expect(f.seen).toEqual([]);
  });

  // The 2026 approval extension requires per-request metadata; a version header alone is not a negotiated session.
  it.each(["2024-11-05", "2026-07-28", "2025-06-18, 2025-11-25", "2025-06-18x", ""])("refuses unsupported or malformed version header %j before any upstream call", async (version) => {
    const f = await serve();
    const response = await f.post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: call }, { "MCP-Protocol-Version": version });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32600);
    expect(f.seen).toEqual([]);
  });

  it("does not retain one caller's negotiated version as another caller's state", async () => {
    const f = await serve();
    for (const version of ["2025-11-25", VERSION, "2025-06-18", VERSION]) {
      const initialized = await f.rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: version, version: "1" } });
      expect((await initialized.json()).result.protocolVersion).toBe(version);
      const response = await f.post({ jsonrpc: "2.0", id: 5, method: "ping" }, { "MCP-Protocol-Version": version });
      expect(response.status).toBe(200);
      expect((await response.json()).result).toEqual({});
    }
    expect(f.seen).toEqual([]);
  });

  it.each(["2025-06-18", "2025-11-25"])("preserves authorization and draining checks with %s", async (version) => {
    const f = await serve({ "runs:create": () => ({ allow: false, status: 403, reason: PRIVATE }) });
    const response = await f.post({ jsonrpc: "2.0", id: 6, method: "tools/call", params: call }, { "MCP-Protocol-Version": version });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(PRIVATE);
    expect(f.seen.some((request) => request.method === "POST")).toBe(false);
    const g = await serve(); g.state.draining = true;
    const drained = await g.post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: call }, { "MCP-Protocol-Version": version });
    expect(drained.status).toBe(503);
    expect(g.seen).toEqual([]);
  });

  it.each(["requestState", "inputResponses"])("refuses unsupported top-level %s parameters", async (key) => {
    const f = await serve();
    const response = await f.post({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { ...call, [key]: {} } }, { "MCP-Protocol-Version": "2025-11-25" });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32602);
    expect(f.seen).toEqual([]);
  });

  it("lists every entry with unique stable legal names and wrapped primitive schemas", async () => {
    const f = await serve();
    const first = (await (await f.rpc("tools/list")).json()).result.tools;
    expect(first.map((tool: { name: string }) => tool.name).sort()).toEqual(["a-b", "a.b", "a_b", "broken", "greet"]);
    expect(first.every((tool: { name: string }) => /^[A-Za-z0-9_.-]{1,64}$/.test(tool.name))).toBe(true);
    expect(first.find((tool: { name: string }) => tool.name === "greet").inputSchema).toEqual({
      type: "object", properties: { input: { $id: "urn:omega:entry:greet:input", type: "string" }, model: { type: "string", pattern: "\\S", description: expect.any(String) } }, required: ["input"], additionalProperties: false
    });
    f.state.reverse = true;
    expect((await (await f.rpc("tools/list")).json()).result.tools).toEqual(first);
  });

  it("retains an entry schema resource boundary for local references", async () => {
    const f = await serve();
    f.state.schema = { $defs: { Value: { type: "string" } }, $ref: "#/$defs/Value" };
    const tools = (await (await f.rpc("tools/list")).json()).result.tools;
    const wrapped = tools.find((tool: { name: string }) => tool.name === "greet").inputSchema;
    expect(wrapped.$defs).toBeUndefined();
    expect(wrapped.properties.input).toEqual({ $id: "urn:omega:entry:greet:input", ...f.state.schema });
    expect(wrapped.properties.input.$defs.Value).toEqual({ type: "string" });
    f.state.schema = { $id: "https://schemas.example/entry", ...f.state.schema };
    const next = (await (await f.rpc("tools/list")).json()).result.tools;
    expect(next.find((tool: { name: string }) => tool.name === "greet").inputSchema.properties.input.$id)
      .toBe("https://schemas.example/entry");
  });

  it("rejects missing arguments before upstream reads and accepts an own arguments object", async () => {
    const f = await serve();
    const missing = await f.rpc("tools/call", { name: "greet" });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32602, message: "Invalid parameters" } });
    expect(f.seen).toEqual([]);
    const valid = await f.rpc("tools/call", { name: "greet", arguments: { input: "Ada" } });
    expect(valid.status).toBe(200);
    expect((await valid.json()).result.isError).toBe(false);
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/runs", "/studio/v1/runs/r1/join"]);
    expect(f.seen[1]?.body).toEqual({ entry: "greet", input: "Ada" });
  });

  it.each([{}, { locale: "fr", nested: { flags: [true, null, 3] } }])("maps only sibling params.context to namespaced run metadata: %j", async (context) => {
    const f = await serve();
    const response = await f.rpc("tools/call", { ...call, context });
    expect(response.status).toBe(200);
    expect((await response.json()).result.isError).toBe(false);
    expect(f.seen[1]?.body).toEqual({ entry: "greet", input: "Ada", metadata: { mcpContext: context } });
    expect(f.seen.every((request) => request.authorization === `Bearer ${PRIVATE}`)).toBe(true);
  });

  it.each([null, [], "locale", 3, true].map((context) => [context]))("rejects non-object context %j before upstream access", async (context) => {
    const f = await serve();
    const response = await f.rpc("tools/call", { ...call, context });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32602);
    expect(f.seen).toEqual([]);
  });

  it("validates nested context as JSON-safe and preserves the total request byte limit", async () => {
    const f = await serve();
    const nonFinite = await f.post('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"greet","arguments":{"input":"Ada"},"context":{"value":1e400}}}');
    expect(nonFinite.status).toBe(400);
    expect((await nonFinite.json()).error.code).toBe(-32602);
    expect(f.seen.some((request) => request.method === "POST")).toBe(false);
    f.seen.length = 0;
    const tooLarge = await f.rpc("tools/call", { ...call, context: { data: "é".repeat(600_000) } });
    expect(tooLarge.status).toBe(413);
    expect((await tooLarge.json()).error.code).toBe(-32600);
    expect(f.seen).toEqual([]);
  });

  it.each(["context", "entry", "metadata", "userId", "sessionId", "orgId", "workspaceId", "token", "baseUrl", "workflowBudget", "requestState", "inputResponses"])("still refuses argument override %s beside context", async (key) => {
    const f = await serve();
    const response = await f.rpc("tools/call", { ...call, context: {}, arguments: { input: "Ada", [key]: {} } });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32602);
    expect(f.seen).toEqual([]);
  });

  it("cannot bypass authentication, authorization or drain through context", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ "runs:create": (request) => { asked.push(request); return { allow: false, status: 403, reason: PRIVATE }; } });
    const params = { ...call, context: { token: "pretend-token", principal: { kind: "user", id: "other" }, allow: true } };
    expect((await f.post({ jsonrpc: "2.0", id: 1, method: "tools/call", params }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect(f.seen).toEqual([]);
    const denied = await f.rpc("tools/call", params);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(PRIVATE);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.principal).toEqual({ kind: "token" });
    expect(f.seen.some((request) => request.method === "POST")).toBe(false);
    let beginDrain = () => {};
    const g = await serve({ "runs:create": () => { beginDrain(); return { allow: true }; } });
    g.state.draining = true;
    expect((await g.rpc("tools/call", params)).status).toBe(503);
    expect(g.seen).toEqual([]);
    g.state.draining = false;
    beginDrain = () => { g.state.draining = true; };
    expect((await g.rpc("tools/call", params)).status).toBe(503);
    expect(g.seen.some((request) => request.method === "POST")).toBe(false);
  });

  it("delivers isolated context through real Studio execution to the core tool runtime", async () => {
    const observed: Array<Record<string, unknown>> = [];
    // No model, filesystem or shell work: only the real workflow/Studio execution pipeline.
    const unavailable = () => { throw new Error("Sandbox I/O is not part of this fixture"); };
    const sandbox: Sandbox = { mode: "local", run: unavailable, readFile: unavailable, writeFile: unavailable, listFiles: unavailable };
    const runtime = new OmegaRuntime({
      autoTracing: false, providers: new ProviderRegistry(), sandboxFactory: () => sandbox,
      tools: new ToolRegistry().register(defineTool({
        name: "inspect-context", description: "Observe the actual tool runtime context.",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        execute(input, context) {
          observed.push({ runId: context.runId, sessionId: context.sessionId, userId: context.userId,
            orgId: context.orgId, workspaceId: context.workspaceId, metadata: context.metadata });
          return { name: input.name ?? null, hasContext: Object.hasOwn(context.metadata ?? {}, "mcpContext") };
        }
      }))
    });
    const workflow: AgentWorkflow = {
      id: "greet", name: "Context probe", entryNodeIds: ["probe"], outputNodeId: "final",
      nodes: [
        { id: "probe", kind: "tool", config: { tool: "inspect-context" } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.probe.content" } }
      ],
      edges: [{ id: "probe-final", source: "probe", target: "final" }]
    };
    const store = new InMemoryWorkflowRunStore();
    const studio = await startStudioServer({ fixture: { workflow, runnerOptions: { runtime } }, store, token: PRIVATE, port: 0 });
    cleanups.push(() => studio.close());
    const asked: ServeAuthRequest[] = [];
    const f = await serve({ "*": (request) => { asked.push(request); return { allow: true }; } },
      { host: studio.host, port: studio.port, token: PRIVATE });
    const context = {
      locale: "fr", nested: { choices: [true, null, 7] }, entry: "other", input: { name: "Mallory" },
      userId: "other-user", sessionId: "other-session", orgId: "other-org", workspaceId: "other-workspace",
      token: "pretend-token", baseUrl: "http://invalid.example", principal: { kind: "user", id: "other" },
      metadata: { workflowApprovals: { probe: true } }, workflowApprovals: { probe: true },
      workflowResumes: { probe: {} }, workflowBudget: { maxDurationMs: -1 }, subagentBudget: { maxDurationMs: -1 },
      workflow: { workflowId: "other", workflowRunId: "other", workflowNodeId: "other" }
    };
    for (const value of [context, {}, undefined]) {
      const response = await f.rpc("tools/call", { name: "greet", arguments: { input: { name: "Ada" } }, ...(value === undefined ? {} : { context: value }) });
      expect(response.status).toBe(200);
      const result = (await response.json()).result;
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.content[0].text)).toEqual({ name: "Ada", hasContext: value !== undefined });
      const actual = observed.at(-1)!;
      expect(actual).toMatchObject({ sessionId: actual.runId, userId: undefined, orgId: undefined, workspaceId: undefined });
      expect(actual.metadata).toEqual({ ...(value === undefined ? {} : { mcpContext: value }),
        workflow: { workflowId: "greet", workflowRunId: actual.runId, workflowNodeId: "probe", workflowNodeKind: "tool" } });
      const stored = await store.get(String(actual.runId));
      expect(stored?.input.input).toEqual({ name: "Ada" });
      expect(stored?.input.metadata).toEqual(value === undefined ? undefined : { mcpContext: value });
      expect(stored?.workflowId).toBe("greet");
    }
    expect(observed).toHaveLength(3);
    expect(new Set(observed.map((item) => item.runId)).size).toBe(3);
    expect((await store.list())).toHaveLength(3);
    expect(asked.map((request) => request.operationId)).toEqual(Array.from({ length: 3 }, () => ["getEntry", "createRun", "joinRun"]).flat());
    expect(asked.every((request) => request.principal.kind === "token")).toBe(true);
    expect(f.seen).toEqual([]); // No fake Studio response supplied this proof.
  });

  it("creates and joins the existing run, returning completed output rather than an id", async () => {
    const f = await serve();
    const response = await f.rpc("tools/call", call);
    expect((await response.json()).result).toEqual({ content: [{ type: "text", text: JSON.stringify({ greeting: "Hello, Ada" }) }], isError: false });
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/runs", "/studio/v1/runs/r1/join"]);
    expect(f.seen[1]?.body).toEqual({ entry: "greet", input: "Ada" });
  });

  it.each(["failed", "cancelled", "interrupted", "running", "waiting", "paused"])("reports %s truthfully and never leaks upstream error text", async (outcome) => {
    const f = await serve(); f.state.outcome = outcome;
    const body = await (await f.rpc("tools/call", call)).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain(outcome);
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
  });

  it.each(["entries:search", "entries:read", "runs:create", "runs:read"] as const)("enforces custom %s denial before its upstream operation", async (key) => {
    const asked: string[] = [];
    const f = await serve({ [key]: (request: ServeAuthRequest) => { asked.push(request.operationId); return { allow: false, status: 403, reason: PRIVATE } as const; } });
    const response = await f.rpc(key === "entries:search" ? "tools/list" : "tools/call", key === "entries:search" ? undefined : call);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(PRIVATE);
    expect(asked).toHaveLength(1);
    const deniedPaths = { "entries:search": "/studio/v1/entries", "entries:read": "/studio/v1/entries/greet",
      "runs:create": "/studio/v1/runs", "runs:read": "/studio/v1/runs/r1/join" };
    expect(f.seen.some((request) => request.path === deniedPaths[key])).toBe(false);
  });

  it("refuses draining calls before createRun, including a drain begun during authorization", async () => {
    const f = await serve(); f.state.draining = true;
    expect((await f.rpc("tools/call", call)).status).toBe(503);
    expect(f.seen.some((request) => request.method === "POST")).toBe(false);
    expect((await f.rpc("tools/list")).status).toBe(200);
    let beginDrain = () => {};
    const g = await serve({ "runs:create": () => { beginDrain(); return { allow: true }; } });
    beginDrain = () => { g.state.draining = true; };
    expect((await g.rpc("tools/call", call)).status).toBe(503);
    expect(g.seen.some((request) => request.method === "POST")).toBe(false);
  });

  it("bounds protocol failures and refuses credential/configuration overrides", async () => {
    const f = await serve();
    for (const [value, code] of [["{", -32700], [[], -32600], [{ jsonrpc: "2.0", id: 1, method: "unknown" }, -32601],
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: [] }, -32602],
      [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, -32602],
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { ...call, arguments: { input: "Ada", apiKey: "synthetic" } } }, -32602]] as const) {
      const body = await (await f.post(value)).json(); expect(body.error.code).toBe(code);
      expect(JSON.stringify(body).length).toBeLessThan(300);
    }
    expect(f.seen).toEqual([]);
    expect((await f.post("x".repeat(1024 * 1024 + 1))).status).toBe(413);
    const missing = await (await f.rpc("tools/call", { name: "absent", arguments: { input: "Ada" } })).text();
    expect(missing).not.toContain(PRIVATE);
    expect(f.seen.some((request) => request.method === "POST")).toBe(false);
    expect((await (await f.rpc("tools/call", { name: "broken", arguments: { input: "Ada" } })).json()).result.isError).toBe(true);
    f.state.upstreamError = true;
    expect(await (await f.rpc("tools/list")).text()).not.toContain(PRIVATE);
  });
});

describe("MCP tools/list per-entry schema failure isolation (A1-MCP-036)", () => {
  const MODERN = "2026-07-28";
  const modernList = (f: Awaited<ReturnType<typeof serve>>) => f.post({ jsonrpc: "2.0", id: 9, method: "tools/list", params: { _meta: {
    "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } } },
  { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/list" });

  it("omits only entries whose schema read is classifiably unavailable and keeps healthy tools in stable order", async () => {
    const f = await serve();
    const all = (await (await f.rpc("tools/list")).json()).result.tools;
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
    try {
      f.state.schemaFail = { "a-b": { status: 409, code: "entry_unavailable" }, a_b: { status: 404, code: "entry_not_found" } };
      for (const response of [await f.rpc("tools/list"), await modernList(f)]) {
        expect(response.status).toBe(200);
        const tools = (await response.json()).result.tools;
        expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["a.b", "broken", "greet"]);
        expect(tools).toEqual(all.filter((tool: { name: string }) => !["a-b", "a_b"].includes(tool.name)));
      }
    } finally { spy.mockRestore(); }
    const log = written.join("");
    expect(log).toContain("a-b");
    expect(log).toContain("entry_unavailable");
    expect(log).toContain("entry_not_found");
    expect(log).not.toContain(PRIVATE);
  });

  it.each([
    { status: 500, code: "internal" }, { status: 409, code: "entry_busy" }, { status: 400, code: "invalid_request" }
  ])("still fails the whole catalog for an unclassified schema failure $status $code", async (fail) => {
    const f = await serve();
    f.state.schemaFail = { "a-b": fail };
    const response = await f.rpc("tools/list");
    const body = await response.json();
    expect(body.result).toBeUndefined();
    expect(body.error).toBeDefined();
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
  });

  it("still fails the whole catalog when a schema read is not authorized", async () => {
    const deny = vi.fn(() => ({ allow: false as const, status: 403 as const }));
    const f = await serve({ "entries:read": deny });
    const response = await f.rpc("tools/list");
    const body = await response.json();
    expect(body.result).toBeUndefined();
    expect(body.error).toBeDefined();
  });
});

describe("MCP legacy human-input pause explanation (A1-HITL-157)", () => {
  const MODERN = "2026-07-28";
  const EXPLANATION = "This tool paused to ask for human input, and this client can't answer it.";
  const sensitive = {
    principal: "synthetic-private-person", tenant: "synthetic-private-tenant",
    reason: "synthetic-pending-reason", input: "synthetic-pending-payload",
    exception: "synthetic-upstream-exception", runtime: "synthetic-runtime-state",
    requestState: "synthetic-upstream-request-state",
  };
  const humanPause = () => ({
    id: "r1", status: "waiting", lastCheckpointId: "checkpoint-1",
    output: { privateState: sensitive.runtime }, error: { message: sensitive.exception },
    metadata: { principal: { id: sensitive.principal, attributes: { tenant: sensitive.tenant } } },
    requestState: sensitive.requestState,
    checkpoints: [{ id: "checkpoint-1", phase: "waiting", nextNodeIds: ["approve"], state: { privateState: sensitive.runtime } }],
    approvals: [{ runId: "r1", checkpointId: "checkpoint-1", nodeId: "approve", approvalId: "approve",
      reason: sensitive.reason, input: { privateInput: sensitive.input } }],
  });

  // A current approval identifies human input; a waiting/paused status alone does not.
  async function pauseFixture() {
    const state = { run: humanPause() as Record<string, unknown>, failJoin: false, holdJoin: false };
    const seen: Array<{ method: string; path: string; body: unknown }> = [];
    const upstream = createServer((req, res) => {
      void (async () => {
        let text = "";
        for await (const chunk of req) text += String(chunk);
        const path = req.url ?? "/", method = req.method ?? "GET";
        seen.push({ method, path, body: text ? JSON.parse(text) : null });
        const reply = (status: number, value: unknown) => {
          res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
        };
        if (path === "/studio/v1/entries/greet") return reply(200, { id: "greet", status: "ready", runnable: true });
        if (path === "/studio/v1/runs" && method === "POST") return reply(202, { id: "r1", status: "running" });
        if (path === "/studio/v1/runs/r1/join" && state.failJoin) {
          return reply(500, { error: { code: "internal", message: sensitive.exception, data: state.run } });
        }
        if (path === "/studio/v1/runs/r1/join" && state.holdJoin) return;
        if (path === "/studio/v1/runs/r1" || path === "/studio/v1/runs/r1/join") return reply(200, state.run);
        if (path === "/studio/v1/runs/r1/cancel" && method === "POST") {
          state.run = { id: "r1", status: "cancelled" };
          return reply(200, state.run);
        }
        reply(404, { error: { code: "not_found", message: PRIVATE } });
      })().catch(() => { res.writeHead(500); res.end(); });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
    const front = await startFrontServer({
      host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
      upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
      studioPage: false, draining: () => false,
      authenticate: () => ({ kind: "user", id: sensitive.principal, attributes: { tenant: sensitive.tenant } }),
      origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    });
    cleanups.push(() => front.close(100));
    const post = (version?: string, continuation: Record<string, unknown> = {}) => fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST", headers: {
        authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
        ...(version === undefined ? {} : { "MCP-Protocol-Version": version }),
        ...(version === MODERN ? { "Mcp-Method": "tools/call", "Mcp-Name": "greet" } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        ...call, ...(version === MODERN ? { _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
        } } : {}), ...continuation,
      } }),
    });
    return { state, seen, post };
  }

  it.each([undefined, VERSION, "2025-06-18", "2025-11-25"])(
    "explains a current human approval before sanitized status for legacy revision %s", async (version) => {
      const f = await pauseFixture();
      const response = await f.post(version);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
        content: [{ type: "text", text: EXPLANATION }, { type: "text", text: '{"status":"waiting"}' }], isError: true,
      } });
      expect(f.seen.map(({ method, path }) => ({ method, path }))).toEqual([
        { method: "GET", path: "/studio/v1/entries/greet" },
        { method: "POST", path: "/studio/v1/runs" },
        { method: "GET", path: "/studio/v1/runs/r1/join" },
      ]);
    });

  it("never includes credentials, principal attributes, pending payloads, exceptions or runtime state in the pause response", async () => {
    const f = await pauseFixture();
    const response = await f.post();
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text).result.content[0]).toEqual({ type: "text", text: EXPLANATION });
    for (const value of [TOKEN, PRIVATE, ...Object.values(sensitive)]) expect(text).not.toContain(value);
    expect(JSON.parse(text).result.content[1]).toEqual({ type: "text", text: '{"status":"waiting"}' });
  });

  it.each(["failed", "cancelled", "interrupted", "running"])(
    "keeps %s status-only even when old approval details remain on the run", async (status) => {
      const f = await pauseFixture(); f.state.run = { ...humanPause(), status };
      for (const version of [undefined, MODERN]) {
        const response = await f.post(version);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
          content: [{ type: "text", text: JSON.stringify({ status }) }], isError: true,
        } });
      }
    });

  it.each([
    { name: "a bare waiting status", run: { id: "r1", status: "waiting" } },
    { name: "a bare paused status", run: { id: "r1", status: "paused" } },
    { name: "a non-waiting checkpoint", run: { ...humanPause(), approvals: [],
      checkpoints: [{ id: "checkpoint-1", phase: "after_superstep", nextNodeIds: ["approve"] }] } },
  ])("does not invent a human-input or thread diagnosis for $name", async ({ run }) => {
    const f = await pauseFixture(); f.state.run = run;
    const response = await f.post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
      content: [{ type: "text", text: JSON.stringify({ status: run.status }) }], isError: true,
    } });
  });

  it.each([undefined, MODERN])("keeps successful output unchanged for revision %s", async (version) => {
    const f = await pauseFixture();
    const output = { greeting: "Hello, Ada", approved: true };
    f.state.run = { ...humanPause(), status: "succeeded", output };
    const response = await f.post(version);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
      content: [{ type: "text", text: JSON.stringify(output) }], isError: false,
    } });
  });

  it("says that a tool call inside the run waits in Studio before the request would end with an error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(async () => { vi.useRealTimers(); });
    const f = await pauseFixture(); f.state.holdJoin = true; f.state.run = { id: "r1", status: "waiting" };
    const answer = f.post();
    while (!f.seen.some(({ path }) => path.endsWith("/join"))) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await (await answer).json()).toEqual({ jsonrpc: "2.0", id: 1, result: { content: [
      { type: "text", text: "This needs an approval first. It is waiting in Studio, where someone can still decide. Calling the tool again starts a second run." },
      { type: "text", text: JSON.stringify({ status: "waiting" }) },
    ], isError: true } });
  });

  it("keeps an upstream join failure sanitized instead of presenting it as a human-input pause", async () => {
    const f = await pauseFixture(); f.state.failJoin = true;
    const response = await f.post();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32603, message: "Upstream operation failed" } });
  });

  it("preserves the modern approval form exactly instead of prepending the legacy explanation", async () => {
    const f = await pauseFixture();
    const response = await f.post(MODERN);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body).toEqual({ jsonrpc: "2.0", id: 1, result: {
      resultType: "input_required", requestState: body.result.requestState,
      inputRequests: { "checkpoint-1": { method: "elicitation/create", params: {
        mode: "form", message: "Workflow approval is required.",
        requestedSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"], additionalProperties: false },
      } } },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "omega serve", version: "1.0" } },
    } });
    expect(f.seen.filter((request) => request.method === "POST").map((request) => request.path)).toEqual(["/studio/v1/runs"]);
  });

  it.each(["decline", "cancel"] as const)("preserves the shipped %s completion shape without a pause explanation", async (action) => {
    const f = await pauseFixture();
    const initial = await f.post(MODERN);
    expect(initial.status).toBe(200);
    const { result } = await initial.json();
    expect(result.resultType).toBe("input_required");
    const response = await f.post(MODERN, { requestState: result.requestState,
      inputResponses: { "checkpoint-1": { action } } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
      resultType: "complete", content: [{ type: "text", text: JSON.stringify({
        status: action === "decline" ? "declined" : "cancelled", runId: "r1",
      }) }], isError: false,
    } });
    expect(f.seen.filter((request) => request.method === "POST").map((request) => request.path))
      .toEqual(["/studio/v1/runs", "/studio/v1/runs/r1/cancel"]);
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/r1");
  });
});
