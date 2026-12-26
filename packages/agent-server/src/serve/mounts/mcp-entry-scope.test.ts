import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";

const TOKEN = Buffer.alloc(32, 21).toString("base64url");
const PRIVATE = Buffer.alloc(32, 22).toString("base64url");
const REVISION = "2026-07-28";
const SERVER_INFO = { name: "omega serve", version: "1.0" };
const LIST_META = {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": {},
};
const CALL = { name: "greet", arguments: { input: "Ada" } };
const MODERN_CALL = { ...CALL, _meta: { ...LIST_META,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
} };
const LIST_HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/list" };
const CALL_HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" };
const INITIALIZE = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function waiting() {
  return {
    id: "run-1", status: "waiting", lastCheckpointId: "checkpoint-1", output: null,
    checkpoints: [{ id: "checkpoint-1", phase: "waiting", nextNodeIds: ["approve"] }],
    approvals: [{ runId: "run-1", checkpointId: "checkpoint-1", nodeId: "approve", approvalId: "approve", reason: PRIVATE, input: PRIVATE }],
  };
}

async function fixture() {
  let catalogAuthorizations = 0;
  const seen: Array<{ method: string; path: string; body: unknown; authorization?: string; prefer?: string }> = [];
  const entries = ["other", "greet", "broken"].map((id) => ({
    id, label: id, kind: "workflow", status: id === "broken" ? "error" : "ready", runnable: id !== "broken",
    source: { module: "fixture.ts", export: id }, loadError: null, default: id === "greet", fingerprint: null,
  }));
  const state = { run: { id: "run-1", status: "succeeded", output: { greeting: "Hello, Ada" } } as Record<string, unknown> };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null,
        authorization: req.headers.authorization, prefer: req.headers.prefer });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (path === "/studio/v1/entries") return reply(200, { entries });
      const match = /^\/studio\/v1\/entries\/([^/]+)(\/schemas)?$/.exec(path);
      if (match) {
        const entry = entries.find((item) => item.id === decodeURIComponent(match[1]!));
        if (!entry) return reply(404, { error: { code: "entry_not_found", message: PRIVATE } });
        return reply(200, match[2] ? { protocol: "studio-schemas/1", entryId: entry.id,
          input: { source: "manifest", schema: { type: "string" } }, output: null, state: null, tools: [] } : entry);
      }
      if (path === "/studio/v1/presets/search" && method === "POST") return reply(200, { presets: [], total: 0 });
      if (path === "/studio/v1/runs" && method === "POST") return reply(202, { id: "run-1", status: "running" });
      if (method === "GET" && ["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/join"].includes(path)) return reply(200, state.run);
      if (path === "/studio/v1/runs/run-1/resume" && method === "POST") {
        state.run = { id: "run-1", status: "succeeded", output: { approved: true } };
        return reply(202, { id: "run-1", status: "running" });
      }
      if (path === "/studio/v1/runs/run-1/cancel" && method === "POST") {
        state.run = { id: "run-1", status: "cancelled", output: null };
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
    auth: { "entries:search": () => { catalogAuthorizations++; return { allow: true }; } },
    studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    // Keep the real matcher: a test-only route override would conceal the base regression.
    mounts: [mcpMount],
  });
  cleanups.push(() => front.close(100));
  const rpc = (path: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${front.port}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
        accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  // Preset search is a read-through-POST (unscoped tools/list lists assistants), not a write.
  const writes = () => seen.filter((request) => request.method === "POST" && request.path !== "/studio/v1/presets/search");
  return { seen, state, rpc, writes, catalogAuthorizations: () => catalogAuthorizations };
}

async function issued(f: Awaited<ReturnType<typeof fixture>>) {
  f.state.run = waiting();
  const response = await f.rpc("/mcp/greet", "tools/call", MODERN_CALL, CALL_HEADERS);
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const token = result.requestState as string;
  expect(result).toEqual({
    resultType: "input_required", requestState: token,
    inputRequests: { "checkpoint-1": { method: "elicitation/create", params: {
      mode: "form", message: "Workflow approval is required.",
      requestedSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"], additionalProperties: false },
    } } },
    _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
  });
  expect(JSON.stringify(result)).not.toContain(PRIVATE);
  return { result, token };
}

const protocols: Array<{
  label: "legacy" | "modern";
  listParams: Record<string, unknown>;
  listHeaders: Record<string, string>;
  callParams: Record<string, unknown>;
  callHeaders: Record<string, string>;
}> = [
  { label: "legacy", listParams: {}, listHeaders: {}, callParams: CALL, callHeaders: {} },
  { label: "modern", listParams: { _meta: LIST_META }, listHeaders: LIST_HEADERS, callParams: MODERN_CALL, callHeaders: CALL_HEADERS },
];

describe("entry-scoped deployment MCP routes", () => {
  it.each(["/mcp", "/mcp/a", "/mcp/0", "/mcp/greet", "/mcp/A-b_c.d", `/mcp/${"a".repeat(64)}`])(
    "matches %s and retains token access", (pathname) => {
      const request = { pathname, method: "POST", studioPage: false };
      expect(mcpMount.matches(request)).toBe(true);
      expect(mcpMount.access(request)).toBe("token");
    });

  it.each(["/mcp/", "/mcp/a/b", "/mcp//greet", "/mcp/greet/", "/mcp/_greet", "/mcp/-greet", "/mcp/.greet",
    "/mcp/a+b", "/mcp/é", "/mcp/%67reet", "/mcp/a%2Fb", `/mcp/${"a".repeat(65)}`, "/mcpx/greet"])(
    "does not claim invalid, empty or deeper path %s", (pathname) => {
      expect(mcpMount.matches({ pathname, method: "POST", studioPage: false })).toBe(false);
    });

  it.each(protocols)("lists exactly the scoped tool with the $label protocol", async ({ label, listParams, listHeaders }) => {
    const f = await fixture();
    const response = await f.rpc("/mcp/greet", "tools/list", listParams, listHeaders);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
      tools: [{ name: "greet", description: "greet", inputSchema: {
        // The optional model selector is offered on scoped endpoints too (deployment model selection).
        type: "object", properties: { input: { $id: "urn:omega:entry:greet:input", type: "string" }, model: { type: "string", pattern: "\\S", description: expect.any(String) } },
        required: ["input"], additionalProperties: false,
      } }],
      ...(label === "modern" ? { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } } : {}),
    } });
    expect(f.seen.some((request) => request.path === "/studio/v1/entries/greet/schemas")).toBe(true);
    expect(f.seen.some((request) => /\/entries\/(other|broken)(\/|$)/.test(request.path))).toBe(false);
    expect(f.writes()).toEqual([]);
  });

  it.each(protocols)("leaves /mcp listing every entry with the $label protocol", async ({ label, listParams, listHeaders }) => {
    const f = await fixture();
    const response = await f.rpc("/mcp", "tools/list", listParams, listHeaders);
    expect(response.status).toBe(200);
    const { result } = await response.json();
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual(["broken", "greet", "other"]);
    expect(result.tools[0]).toMatchObject({ name: "broken", inputSchema: { properties: { input: { $id: "urn:omega:entry:broken:input" } } } });
    if (label === "modern") expect(result).toMatchObject({ resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } });
    else expect(Object.keys(result)).toEqual(["tools"]);
    expect(f.writes()).toEqual([]);
  });

  it("keeps initialization, ping and token authentication on the scoped endpoint", async () => {
    const f = await fixture();
    for (const authorization of ["", "Bearer wrong"]) {
      expect((await f.rpc("/mcp/greet", "tools/list", {}, { authorization })).status).toBe(401);
    }
    expect(f.seen).toEqual([]);
    const initialized = await f.rpc("/mcp/greet", "initialize", INITIALIZE);
    expect(initialized.status).toBe(200);
    expect(initialized.headers.get("mcp-session-id")).toBeNull();
    expect(await initialized.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
      protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: SERVER_INFO,
    } });
    const ping = await f.rpc("/mcp/greet", "ping");
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(f.writes()).toEqual([]);
  });

  const requests: Array<{ label: string; method: string; params: Record<string, unknown>; headers: Record<string, string> }> = [
    { label: "initialize", method: "initialize", params: INITIALIZE, headers: {} },
    { label: "ping", method: "ping", params: {}, headers: {} },
    { label: "legacy list", method: "tools/list", params: {}, headers: {} },
    { label: "modern list", method: "tools/list", params: { _meta: LIST_META }, headers: LIST_HEADERS },
    { label: "legacy call", method: "tools/call", params: CALL, headers: {} },
    { label: "modern call", method: "tools/call", params: MODERN_CALL, headers: CALL_HEADERS },
    { label: "approval re-ask", method: "tools/call", params: { ...MODERN_CALL, requestState: "not-issued" }, headers: CALL_HEADERS },
    ...["accept", "decline", "cancel"].map((action) => ({ label: `approval ${action}`, method: "tools/call",
      params: { ...MODERN_CALL, requestState: "not-issued", inputResponses: { "checkpoint-1": {
        action, ...(action === "accept" ? { content: { approved: true } } : {}),
      } } }, headers: CALL_HEADERS })),
    { label: "unsupported method", method: "unknown", params: {}, headers: {} },
  ];
  it.each(["absent", "broken"].flatMap((entryId) => requests.map((request) => ({ entryId, ...request }))))(
    "refuses $entryId for $label as 404/-32601 with at most one authorized catalog read and no writes", async ({ entryId, method, params, headers }) => {
      const f = await fixture();
      // Keep the tool name consistent with the route so this tests entry admission, not a name mismatch.
      const scopedParams = method === "tools/call" ? { ...params, name: entryId } : params;
      const scopedHeaders = method === "tools/call" && headers["Mcp-Name"] ? { ...headers, "Mcp-Name": entryId } : headers;
      const response = await f.rpc(`/mcp/${entryId}`, method, scopedParams, scopedHeaders);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32601 } });
      // An unknown or unavailable entry permits only the existing authorized tools/list catalog read.
      expect(f.seen.length).toBeLessThanOrEqual(1);
      expect(f.seen.every((request) => request.method === "GET" && request.path === "/studio/v1/entries" &&
        request.body === null && request.authorization === `Bearer ${PRIVATE}`)).toBe(true);
      expect(f.catalogAuthorizations()).toBe(f.seen.length);
      expect(f.writes()).toEqual([]);
    });

  it.each(protocols)("refuses another tool name before creating a run with the $label protocol", async ({ label, callParams, callHeaders }) => {
    const f = await fixture();
    const response = await f.rpc("/mcp/greet", "tools/call", { ...callParams, name: "other" },
      label === "modern" ? { ...callHeaders, "Mcp-Name": "other" } : callHeaders);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid parameters" } });
    expect(f.writes()).toEqual([]);
  });

  it.each(protocols)("creates and joins the scoped tool run with the $label protocol", async ({ callParams, callHeaders }) => {
    const f = await fixture();
    const response = await f.rpc("/mcp/greet", "tools/call", callParams, callHeaders);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {
      content: [{ type: "text", text: JSON.stringify({ greeting: "Hello, Ada" }) }], isError: false,
    } });
    expect(f.writes()).toEqual([expect.objectContaining({ method: "POST", path: "/studio/v1/runs",
      prefer: "respond-async", body: { entry: "greet", input: "Ada" } })]);
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/run-1/join");
    expect(f.seen.every((request) => request.authorization === `Bearer ${PRIVATE}`)).toBe(true);
  });
});

describe("entry-scoped MCP approval continuation", () => {
  it("re-asks the identical requestState and accepts under the same scoped path and run", async () => {
    const f = await fixture(), { result, token } = await issued(f);
    for (const extra of [{}, { inputResponses: {} }]) {
      const offset = f.seen.length;
      const reasked = await f.rpc("/mcp/greet", "tools/call", { ...MODERN_CALL, requestState: token, ...extra }, CALL_HEADERS);
      expect(reasked.status).toBe(200);
      expect((await reasked.json()).result).toEqual(result);
      expect(f.seen.slice(offset).filter((request) => request.path.startsWith("/studio/v1/runs")))
        .toEqual([expect.objectContaining({ method: "GET", path: "/studio/v1/runs/run-1" })]);
    }
    const completed = await f.rpc("/mcp/greet", "tools/call", { ...MODERN_CALL, requestState: token,
      inputResponses: { "checkpoint-1": { action: "accept", content: { approved: true } } },
    }, CALL_HEADERS);
    expect(completed.status).toBe(200);
    expect((await completed.json()).result).toEqual({ content: [{ type: "text", text: '{"approved":true}' }], isError: false });
    expect(f.writes()).toEqual([
      expect.objectContaining({ path: "/studio/v1/runs", body: { entry: "greet", input: "Ada" } }),
      expect.objectContaining({ path: "/studio/v1/runs/run-1/resume", prefer: "respond-async",
        body: { checkpointId: "checkpoint-1", approval: { nodeId: "approve", approved: true } } }),
    ]);
    expect(f.seen.at(-1)?.path).toBe("/studio/v1/runs/run-1/join");
  });

  it.each(["decline", "cancel"])("handles %s on the scoped path without a resume or a second run", async (action) => {
    const f = await fixture(), { token } = await issued(f), offset = f.seen.length;
    const response = await f.rpc("/mcp/greet", "tools/call", { ...MODERN_CALL, requestState: token,
      inputResponses: { "checkpoint-1": { action } },
    }, CALL_HEADERS);
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ resultType: "complete", isError: false,
      content: [{ type: "text", text: JSON.stringify({ status: action === "decline" ? "declined" : "cancelled", runId: "run-1" }) }],
    });
    expect(f.writes().map((request) => request.path)).toEqual(["/studio/v1/runs", "/studio/v1/runs/run-1/cancel"]);
    expect(f.seen.slice(offset).filter((request) => request.path.startsWith("/studio/v1/runs")).map((request) => [request.method, request.path]))
      .toEqual([["GET", "/studio/v1/runs/run-1"], ["POST", "/studio/v1/runs/run-1/cancel"], ["GET", "/studio/v1/runs/run-1"]]);
  });

  it("rejects a continuation for another path's tool before consuming the original state", async () => {
    const f = await fixture(), { token } = await issued(f);
    const params = { ...MODERN_CALL, requestState: token,
      inputResponses: { "checkpoint-1": { action: "accept", content: { approved: true } } },
    };
    const offset = f.seen.length;
    const refused = await f.rpc("/mcp/other", "tools/call", params, CALL_HEADERS);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid parameters" } });
    expect(f.seen.slice(offset).some((request) => request.path.startsWith("/studio/v1/runs"))).toBe(false);
    const completed = await f.rpc("/mcp/greet", "tools/call", params, CALL_HEADERS);
    expect(completed.status).toBe(200);
    expect((await completed.json()).result.isError).toBe(false);
    expect(f.writes().map((request) => request.path)).toEqual(["/studio/v1/runs", "/studio/v1/runs/run-1/resume"]);
  });
});
