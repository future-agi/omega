import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const MODEL = "fixture:alternate";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const state: { error?: { status: number; code: string; details: Record<string, unknown> } } = {};
  const entry = { id: "greet", label: "Greet", kind: "workflow", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "workflow" }, loadError: null, default: true, fingerprint: null };
  const run = { id: "r1", entryId: "greet", threadId: null, status: "succeeded", output: "Hello, Ada" };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/";
      seen.push({ method: req.method ?? "GET", path, body: text ? JSON.parse(text) : null });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (path === "/studio/v1/entries") return reply(200, { entries: [entry] });
      if (path === "/studio/v1/presets/search" && req.method === "POST") return reply(200, { presets: [], total: 0 });
      if (path === "/studio/v1/entries/greet") return reply(200, entry);
      if (path === "/studio/v1/entries/greet/schemas") return reply(200, { protocol: "studio-schemas/1", entryId: "greet",
        input: { source: "manifest", schema: { type: "string" } }, output: null, state: null, tools: [] });
      // A2A sends start a thread and run on it; MCP calls run statelessly.
      if (path === "/studio/v1/threads" && req.method === "POST") {
        return reply(201, { id: "t1", entryId: "greet", name: "t1", metadata: {}, createdAt: "2026-11-16T00:00:00.000Z", updatedAt: "2026-11-16T00:00:00.000Z" });
      }
      if ((path === "/studio/v1/runs" || path === "/studio/v1/threads/t1/runs") && req.method === "POST") {
        if (state.error) return reply(state.error.status, { error: { code: state.error.code, message: PRIVATE,
          details: { ...state.error.details, internal: PRIVATE } } });
        return reply(202, run);
      }
      if (path === "/studio/v1/runs/r1" || path === "/studio/v1/runs/r1/join") return reply(200, run);
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const origins = {
    decide: () => ({ kind: "cross", origin: "https://allowed.example" }),
    corsHeaders: (origin: string) => ({ "access-control-allow-origin": origin }),
    preflight: (_req: unknown, res: { writeHead(status: number): void; end(): void }) => { res.writeHead(204); res.end(); }
  } as unknown as FrontServerOptions["origins"];
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth: {}, origins, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const rpc = (path: string, method: string, params: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${front.port}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
        accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: "selection", method, params })
    });
  const rest = (path: string, body: unknown, accept = "application/a2a+json") =>
    fetch(`http://127.0.0.1:${front.port}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/a2a+json", accept },
      body: JSON.stringify(body)
    });
  return { state, seen, rpc, rest };
}

const methods = ["message/send", "message/stream", "SendMessage", "SendStreamingMessage"];
const message = (method: string) => method.includes("/")
  ? { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Ada" }] }
  : { role: "ROLE_USER", messageId: "m1", parts: [{ text: "Ada" }] };
const errors = [
  { status: 400, code: "model_unknown", details: { field: "model", model: MODEL } },
  { status: 422, code: "model_unavailable", details: { field: "model", model: MODEL, reason: "no_credentials" } }
];
const invalidModels = ["", " \t\n", null, false, 7, {}, []];
// A2A 1.0 §9.5: a v1 error's details are error.data, an array of objects with "@type" (google.rpc.ErrorInfo here).
const modelErrorInfo = (code: string, reason?: string) => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo",
  reason: code.toUpperCase(), domain: "omega.futureagi.com", metadata: { model: MODEL, ...(reason ? { reason } : {}) } });

describe("deployment protocol model selection", () => {
  it("A2A forwards omega.model for both send and stream method families", async () => {
    const f = await fixture();
    for (const method of methods) {
      f.seen.length = 0;
      const response = await f.rpc("/a2a/greet", method, { message: message(method), configuration: { "omega.model": MODEL } });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain('"error"');
      expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs")).map((request) => request.body))
        .toEqual([{ entry: "greet", input: "Ada", model: MODEL }]);
    }
    f.seen.length = 0;
    const omitted = await f.rpc("/a2a/greet", "message/send", { message: message("message/send"), configuration: { futureField: true } });
    expect(omitted.status).toBe(200);
    await omitted.text();
    expect(f.seen.find((request) => request.method === "POST" && request.path.endsWith("/runs"))?.body).toEqual({ entry: "greet", input: "Ada" });
  });

  it("A2A rejects blank and non-string omega.model before upstream work", async () => {
    const f = await fixture();
    for (const method of methods) for (const model of invalidModels) {
      const response = await f.rpc("/a2a/greet", method, { message: message(method), configuration: { "omega.model": model } });
      expect(response.status).toBe(200);
      expect((await response.json()).error.code).toBe(-32602);
      expect(f.seen).toEqual([]);
    }
  });

  it("A2A preserves typed model errors without disclosing upstream message or other details", async () => {
    const f = await fixture();
    // The 0.3 methods keep the object data; the v1 methods are covered by the ErrorInfo test below.
    for (const method of methods.filter((name) => name.includes("/"))) for (const error of errors) {
      // A default/preset model can fail too: no selector is required to preserve Studio's error.
      f.state.error = error;
      const response = await f.rpc("/a2a/greet", method, { message: message(method) });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
      const body = await response.json();
      expect(body).toEqual({ jsonrpc: "2.0", id: "selection", error: { code: -32000, message: "Model selection failed",
        data: { code: error.code, model: MODEL, ...(error.code === "model_unavailable" ? { reason: "no_credentials" } : {}) } } });
      expect(JSON.stringify(body)).not.toContain(PRIVATE);
    }
    for (const [status, code, expectedStatus, expectedCode] of [
      [400, "invalid_run", 200, -32602], [422, "other_unavailable", 200, -32603], [500, "model_unknown", 200, -32603]
    ] as const) {
      f.state.error = { status, code, details: { model: MODEL } };
      const response = await f.rpc("/a2a/greet", "message/send", { message: message("message/send") });
      expect(response.status).toBe(expectedStatus);
      const body = await response.json();
      expect(body.error.code).toBe(expectedCode);
      expect(body.error).not.toHaveProperty("data");
      expect(JSON.stringify(body)).not.toContain(PRIVATE);
    }
  });

  it("v1 methods carry model selection failures as an ErrorInfo array", async () => {
    const f = await fixture();
    for (const method of methods.filter((name) => !name.includes("/"))) for (const error of errors) {
      f.state.error = error;
      const response = await f.rpc("/a2a/greet", method, { message: message(method) });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      const body = await response.json();
      expect(body).toEqual({ jsonrpc: "2.0", id: "selection", error: { code: -32000, message: "Model selection failed",
        data: [modelErrorInfo(error.code, error.code === "model_unavailable" ? "no_credentials" : undefined)] } });
      expect(JSON.stringify(body)).not.toContain(PRIVATE);
      expect(JSON.stringify(body)).not.toContain('"field"');
    }
  });

  it("REST message:send with an unknown model answers 400 with ErrorInfo MODEL_UNKNOWN, not HTTP 200", async () => {
    const f = await fixture();
    f.state.error = errors[0]!;
    for (const [path, accept] of [["/a2a/greet/v1/message:send", "application/a2a+json"],
      ["/a2a/greet/v1/message:stream", "text/event-stream"]] as const) {
      const response = await f.rest(path, { message: message("SendMessage") }, accept);
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toContain("application/a2a+json");
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Model selection failed",
        details: [modelErrorInfo("model_unknown")] } });
      expect(text).not.toContain(PRIVATE);
    }
  });

  it("REST message:send with an unavailable model answers 400 FAILED_PRECONDITION with ErrorInfo MODEL_UNAVAILABLE", async () => {
    const f = await fixture();
    f.state.error = errors[1]!;
    const response = await f.rest("/a2a/greet/v1/message:send", { message: message("SendMessage") });
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: { code: 400, status: "FAILED_PRECONDITION", message: "Model selection failed",
      details: [modelErrorInfo("model_unavailable", "no_credentials")] } });
    expect(text).not.toContain(PRIVATE);
  });

  it("MCP lists an optional nonblank model string in legacy and modern schemas", async () => {
    const f = await fixture();
    for (const modern of [false, true]) {
      const response = await f.rpc("/mcp", "tools/list", modern ? { _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}
      } } : {}, modern ? { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list" } : {});
      expect(response.status).toBe(200);
      const schema = (await response.json()).result.tools[0].inputSchema;
      expect(schema.properties.model).toEqual({ type: "string", pattern: "\\S", description: expect.any(String) });
      expect(schema.required).toEqual(["input"]);
      expect(schema.additionalProperties).toBe(false);
      expect(schema.properties.input).toEqual({ $id: "urn:omega:entry:greet:input", type: "string" });
    }
  });

  it("MCP forwards model independently of input and application context", async () => {
    const f = await fixture();
    const response = await f.rpc("/mcp", "tools/call", { name: "greet", arguments: { input: "Ada", model: MODEL },
      context: { locale: "fr", model: "not-a-selector" } });
    expect(response.status).toBe(200);
    expect((await response.json()).result).toEqual({ content: [{ type: "text", text: JSON.stringify("Hello, Ada") }], isError: false });
    // MCP runs statelessly: exactly one POST, to /studio/v1/runs, and no thread is created.
    expect(f.seen.filter((request) => request.method === "POST").map((request) => [request.path, request.body])).toEqual([["/studio/v1/runs",
      { entry: "greet", input: "Ada", model: MODEL, metadata: { mcpContext: { locale: "fr", model: "not-a-selector" } } }]]);
    f.seen.length = 0;
    const omitted = await f.rpc("/mcp", "tools/call", { name: "greet", arguments: { input: "Ada" } });
    expect(omitted.status).toBe(200);
    await omitted.text();
    expect(f.seen.filter((request) => request.method === "POST").map((request) => [request.path, request.body]))
      .toEqual([["/studio/v1/runs", { entry: "greet", input: "Ada" }]]);
  });

  it("MCP validates model values while accepting a valid selector", async () => {
    const f = await fixture();
    for (const model of invalidModels) {
      const response = await f.rpc("/mcp", "tools/call", { name: "greet", arguments: { input: "Ada", model } });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe(-32602);
      expect(f.seen).toEqual([]);
    }
    const extra = await f.rpc("/mcp", "tools/call", { name: "greet", arguments: { input: "Ada", model: MODEL, metadata: {} } });
    expect(extra.status).toBe(400);
    await extra.text();
    expect(f.seen).toEqual([]);
    const valid = await f.rpc("/mcp", "tools/call", { name: "greet", arguments: { input: "Ada", model: MODEL } });
    expect(valid.status).toBe(200);
    expect((await valid.json()).result.isError).toBe(false);
    expect(f.seen.filter((request) => request.method === "POST").map((request) => [request.path, request.body]))
      .toEqual([["/studio/v1/runs", expect.objectContaining({ model: MODEL })]]);
  });

  it("MCP returns typed model errors as tool text and keeps other upstream failures generic", async () => {
    const f = await fixture();
    for (const error of errors) {
      f.state.error = error;
      const response = await f.rpc("/mcp", "tools/call", { name: "greet", arguments: { input: "Ada" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
      const body = await response.json();
      const expected = { code: error.code, model: MODEL, ...(error.code === "model_unavailable" ? { reason: "no_credentials" } : {}) };
      expect(body).toEqual({ jsonrpc: "2.0", id: "selection", result: {
        content: [{ type: "text", text: JSON.stringify(expected) }], isError: true
      } });
      expect(JSON.stringify(body)).not.toContain(PRIVATE);
    }
    for (const [status, code] of [[400, "invalid_run"], [422, "other_unavailable"], [500, "model_unknown"]] as const) {
      f.state.error = { status, code, details: { model: MODEL } };
      const response = await f.rpc("/mcp", "tools/call", { name: "greet", arguments: { input: "Ada" } });
      expect(response.status).toBe(502);
      const body = await response.json();
      expect(body.error.code).toBe(-32603);
      expect(body).not.toHaveProperty("result");
      expect(JSON.stringify(body)).not.toContain(PRIVATE);
    }
  });
});
