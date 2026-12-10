import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const REVISION = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const META = { [VERSION_KEY]: REVISION, [CAPABILITIES_KEY]: {} };
const LEGACY = [undefined, "2025-03-26", "2025-06-18", "2025-11-25"];
const METHODS = ["resources/list", "resources/read", "prompts/list", "prompts/get"] as const;
type Method = typeof METHODS[number];
const paramsFor = (method: Method): Record<string, unknown> => method === "resources/read"
  ? { uri: "fixture://unsupported/item" } : method === "prompts/get" ? { name: "synthetic-prompt" } : {};
const headersFor = (method: Method): Record<string, string> => ({
  "MCP-Protocol-Version": REVISION, "Mcp-Method": method,
  ...(method === "resources/read" ? { "Mcp-Name": "fixture://unsupported/item" }
    : method === "prompts/get" ? { "Mcp-Name": "synthetic-prompt" } : {}),
});
const encoded = (value: string) => `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  const seen: Array<{ method: string; path: string }> = [];
  const state = { draining: false };
  const upstream = createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method ?? "GET", path: req.url ?? "/" });
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "unexpected_access", message: PRIVATE } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const origins = {
    decide: (req: { headers: { origin?: string } }) => req.headers.origin === "https://blocked.example"
      ? { kind: "refused", origin: req.headers.origin } : { kind: "cross", origin: "https://allowed.example" },
    corsHeaders: (origin: string) => ({ "access-control-allow-origin": origin }),
    preflight: (_req: unknown, res: { writeHead(status: number): void; end(): void }) => { res.writeHead(204); res.end(); },
  } as unknown as FrontServerOptions["origins"];
  // Exercise the default front mount list, not an MCP-only override.
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, origins, draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
  });
  cleanups.push(() => front.close(100));
  const post = (method: string, params: unknown, headers: Record<string, string> = {}, id: string | number = 0) =>
    fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }),
    });
  return { seen, state, post };
}

async function fault(response: Response, status: number, code: number, message: string, id: string | number | null = 0) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toEqual({ jsonrpc: "2.0", id, error: { code, message } });
  expect(Object.hasOwn(body, "result")).toBe(false);
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
  expect(response.headers.get("mcp-session-id")).toBeNull();
  expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
}
const missing = (response: Response, status: number, id: string | number = 0) =>
  fault(response, status, -32601, "Method not found", id);
const badHeaders = (response: Response) => fault(response, 400, -32020, "Invalid MCP request headers");
const badParams = (response: Response) => fault(response, 400, -32602, "Invalid parameters");

describe("unsupported deployment MCP resources and prompts", () => {
  it.each(METHODS)("returns exact legacy Method not found for %s with headerless and all supported revisions", async (method) => {
    const f = await fixture();
    for (const version of LEGACY) {
      for (const id of [0, "unsupported-request"]) {
        await missing(await f.post(method, paramsFor(method), version === undefined ? {} : { "MCP-Protocol-Version": version }, id), 200, id);
      }
    }
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("returns exact modern HTTP 404 / -32601 for %s with empty or form capabilities", async (method) => {
    const f = await fixture();
    for (const capabilities of [{}, { elicitation: { form: {} } }]) {
      for (const id of [0, "unsupported-request"]) {
        await missing(await f.post(method, { ...paramsFor(method), _meta: { ...META, [CAPABILITIES_KEY]: capabilities } }, headersFor(method), id), 404, id);
      }
    }
    expect(f.seen).toEqual([]);
  });

  // Migrate the old modern-list -32600 rows with their original request shapes intact.
  it.each(["resources/list", "prompts/list"] as const)("migrates modern-list rejection row %s to exact HTTP 404 / -32601", async (method) => {
    const f = await fixture();
    await missing(await f.post(method, {
      _meta: META, protocolVersion: REVISION, capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    }, headersFor(method)), 404);
    expect(f.seen).toEqual([]);
  });

  it.each(LEGACY)("keeps initialize capabilities exactly tools-only with header %j", async (version) => {
    const f = await fixture();
    const response = await f.post("initialize", {
      protocolVersion: version ?? "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    }, version === undefined ? {} : { "MCP-Protocol-Version": version });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 0, result: {
      protocolVersion: version ?? "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "omega serve", version: "1.0" },
    } });
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("enforces authentication and origin admission before dispatching %s", async (method) => {
    const f = await fixture();
    for (const headers of [{}, headersFor(method)]) {
      const params = { ...paramsFor(method), _meta: META };
      for (const authorization of ["", "Bearer wrong"]) {
        expect((await f.post(method, params, { ...headers, authorization })).status).toBe(401);
      }
      expect((await f.post(method, params, { ...headers, origin: "https://blocked.example" })).status).toBe(403);
    }
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("does no upstream work for %s even while draining", async (method) => {
    const f = await fixture(); f.state.draining = true;
    for (const version of LEGACY) {
      await missing(await f.post(method, paramsFor(method), version === undefined ? {} : { "MCP-Protocol-Version": version }), 200);
    }
    await missing(await f.post(method, { ...paramsFor(method), _meta: META }, headersFor(method)), 404);
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("rejects malformed required modern metadata for %s", async (method) => {
    const f = await fixture();
    for (const meta of [undefined, null, [], "invalid", {}, { [CAPABILITIES_KEY]: {} },
      { ...META, [VERSION_KEY]: null }, { ...META, [VERSION_KEY]: 20260728 }, { [VERSION_KEY]: REVISION },
      ...[null, [], "invalid", 0, true].map((capabilities) => ({ ...META, [CAPABILITIES_KEY]: capabilities })),
    ]) {
      await badParams(await f.post(method, { ...paramsFor(method), ...(meta === undefined ? {} : { _meta: meta }) }, headersFor(method)));
    }
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("rejects missing or conflicting modern headers for %s without a legacy fallback", async (method) => {
    const f = await fixture();
    const headers = headersFor(method), params = { ...paramsFor(method), _meta: META };
    const { "MCP-Protocol-Version": _version, ...withoutVersion } = headers;
    const { "Mcp-Method": _method, ...withoutMethod } = headers;
    for (const invalid of [{}, withoutVersion, withoutMethod,
      { ...headers, "MCP-Protocol-Version": "2025-11-25" },
      { ...headers, "Mcp-Method": "" }, { ...headers, "Mcp-Method": method.toUpperCase() },
    ]) await badHeaders(await f.post(method, params, invalid));
    for (const version of ["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28 ", "2099-01-01"]) {
      await badHeaders(await f.post(method, { ...params, _meta: { ...META, [VERSION_KEY]: version } }, headers));
    }
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("preserves unsupported protocol-version header rejection for %s", async (method) => {
    const f = await fixture();
    for (const version of ["2099-01-01", "2026-07-28x", ""]) {
      await fault(await f.post(method, { ...paramsFor(method), _meta: META }, { ...headersFor(method), "MCP-Protocol-Version": version }),
        400, -32600, "Unsupported MCP protocol version", null);
    }
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("accepts case-insensitive header names and optional clientInfo for %s", async (method) => {
    const f = await fixture();
    const headers = Object.fromEntries(Object.entries(headersFor(method)).map(([key, value]) => [key.toLowerCase(), value]));
    await missing(await f.post(method, { ...paramsFor(method), _meta: {
      ...META, "io.modelcontextprotocol/clientInfo": { name: "fixture", version: "1" },
    } }, headers), 404);
    expect(f.seen).toEqual([]);
  });

  it.each(["resources/list", "prompts/list"] as const)("does not require or interpret Mcp-Name for %s", async (method) => {
    const f = await fixture();
    await missing(await f.post(method, { _meta: META }, { ...headersFor(method), "Mcp-Name": "=?base64?not-base64?=" }), 404);
    expect(f.seen).toEqual([]);
  });

  it.each(["resources/read", "prompts/get"] as const)("compares decoded Mcp-Name to the exact %s target without dereferencing it", async (method) => {
    const f = await fixture(), key = method === "resources/read" ? "uri" : "name";
    // Synthetic identifiers only; no resource, filesystem or prompt store is supplied.
    for (const value of ["fixture://unsupported/naïve/日本語", "synthetic-prompt", "=?base64?literal?=", "﻿synthetic-name"]) {
      await missing(await f.post(method, { [key]: value, _meta: META }, { ...headersFor(method), "Mcp-Name": encoded(value) }), 404);
    }
    expect(f.seen).toEqual([]);
  });

  it.each(["resources/read", "prompts/get"] as const)("rejects missing, mismatched or malformed Mcp-Name for %s", async (method) => {
    const f = await fixture(), headers = headersFor(method), params = { ...paramsFor(method), _meta: META };
    const { "Mcp-Name": name, ...withoutName } = headers;
    await badHeaders(await f.post(method, params, withoutName));
    for (const value of ["", "other", name!.toUpperCase(), encoded("other"), "=?base64?%%%?=", "=?base64?/w==?="]) {
      await badHeaders(await f.post(method, params, { ...headers, "Mcp-Name": value }));
    }
    // A literal sentinel-looking target must itself be encoded, not decoded twice.
    const key = method === "resources/read" ? "uri" : "name", literal = encoded("synthetic-prompt");
    await badHeaders(await f.post(method, { [key]: literal, _meta: META }, { ...headers, "Mcp-Name": literal }));
    for (const value of [undefined, null, [], 0, true]) {
      await badParams(await f.post(method, { _meta: META, ...(value === undefined ? {} : { [key]: value }) }, headers));
    }
    expect(f.seen).toEqual([]);
  });

  it.each(METHODS)("preserves bounded transport admission for %s", async (method) => {
    const f = await fixture(), params = { ...paramsFor(method), _meta: META }, headers = headersFor(method);
    await fault(await f.post(method, params, { ...headers, "content-type": "text/plain" }), 415, -32600, "Expected application/json", null);
    await fault(await f.post(method, params, { ...headers, accept: "text/event-stream" }), 406, -32600, "Expected an Accept header permitting application/json", null);
    await badParams(await f.post(method, [], headers));
    await fault(await f.post(method, { ...params, padding: "x".repeat(1024 * 1024) }, headers), 413, -32600, "Request exceeds 1 MiB", null);
    expect(f.seen).toEqual([]);
  });
});
