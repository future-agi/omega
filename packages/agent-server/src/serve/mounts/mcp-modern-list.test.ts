import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";

const TOKEN = Buffer.alloc(32, 21).toString("base64url");
const PRIVATE = Buffer.alloc(32, 22).toString("base64url");
const PRESET_SEARCH = "/studio/v1/presets/search";
const REVISION = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
const META = { [VERSION_KEY]: REVISION, [CAPABILITIES_KEY]: {} };
const HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/list" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(auth: ServeAuthHandlers = {}) {
  const seen: Array<{ method: string; path: string; authorization?: string }> = [];
  const state = { draining: false, reverse: false, schema: { type: "string" } as Record<string, unknown> };
  const entries = ["greet", "a-b", "a_b", "a.b", "broken"].map((id) => ({
    id, label: id, description: id === "greet" ? "Greeting fixture" : undefined, kind: "workflow",
    status: id === "broken" ? "error" : "ready", runnable: id !== "broken",
    source: { module: "fixture.ts", export: id }, loadError: null, default: id === "greet", fingerprint: null,
  }));
  const upstream = createServer((req, res) => {
    req.resume();
    const path = req.url ?? "/";
    seen.push({ method: req.method ?? "GET", path, authorization: req.headers.authorization });
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
    };
    if (req.method === "POST" && path === PRESET_SEARCH) return reply(200, { presets: [], total: 0 });
    if (req.method !== "GET") return reply(500, { error: { code: "unexpected_write", message: PRIVATE } });
    if (path === "/studio/v1/entries") return reply(200, { entries: state.reverse ? [...entries].reverse() : entries });
    const match = /^\/studio\/v1\/entries\/([^/]+)\/schemas$/.exec(path);
    const entry = match && entries.find((item) => item.id === match[1]);
    if (entry) return reply(200, { protocol: "studio-schemas/1", entryId: entry.id,
      input: { source: "manifest", schema: state.schema }, output: null, state: null, tools: [] });
    reply(404, { error: { code: "not_found", message: PRIVATE } });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const origins = {
    decide: (req: { headers: { origin?: string } }) => req.headers.origin === "https://blocked.example"
      ? { kind: "refused", origin: req.headers.origin } : { kind: "cross", origin: "https://allowed.example" },
    corsHeaders: (origin: string) => ({ "access-control-allow-origin": origin }),
    preflight: (_req: unknown, res: { writeHead(status: number): void; end(): void }) => { res.writeHead(204); res.end(); },
  } as unknown as FrontServerOptions["origins"];
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth, origins, draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
  });
  cleanups.push(() => front.close(100));
  const post = (params: unknown = { _meta: META }, headers: Record<string, string> = HEADERS, method = "tools/list") =>
    fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method, ...(params === undefined ? {} : { params }) }),
    });
  return { state, seen, post };
}

const catalogPaths = ["/studio/v1/entries", PRESET_SEARCH, ...["a-b", "a.b", "a_b", "greet"].flatMap((id) => [`/studio/v1/entries/${id}/schemas`, `/studio/v1/entries/${id}/presets`])];
// An unscoped tools/list also pages assistants through this read-through POST; it is not a write.
const isReadOnly = (request: { method: string; path: string }) => request.method === "GET" || request.path === PRESET_SEARCH;
async function refused(response: Response, code: number) {
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body.error.code).toBe(code);
  expect(body.result).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
}

describe("bounded modern deployment MCP catalog", () => {
  it("lists without initialize, clientInfo, elicitation or Mcp-Name and adds only the modern completion envelope", async () => {
    const f = await fixture();
    const response = await f.post();
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    const body = await response.json();
    const tools = ["a-b", "a.b", "a_b", "broken", "greet"].map((name) => ({
      name, description: name === "greet" ? "Greeting fixture" : name,
      inputSchema: { type: "object", properties: { input: { $id: `urn:omega:entry:${name}:input`, ...(name === "broken" ? {} : { type: "string" }) }, model: { type: "string", pattern: "\\S", description: expect.any(String) } },
        required: ["input"], additionalProperties: false },
    }));
    expect(body).toEqual({ jsonrpc: "2.0", id: 0, result: { resultType: "complete", tools,
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "omega serve", version: "1.0" } } } });
    expect(f.seen.map((request) => request.path)).toEqual(catalogPaths);
    expect(f.seen.every((request) => (request.method === "GET" || request.path === PRESET_SEARCH) && request.authorization === `Bearer ${PRIVATE}`)).toBe(true);
  });

  it("accepts optional clientInfo, unrelated capabilities and an extraneous Mcp-Name", async () => {
    const f = await fixture();
    const response = await f.post({ _meta: { ...META,
      "io.modelcontextprotocol/clientInfo": { name: "fixture", version: "1" }, [CAPABILITIES_KEY]: { roots: {} } } },
    { ...HEADERS, "Mcp-Name": "not-a-tool" });
    expect(response.status).toBe(200);
    expect((await response.json()).result.resultType).toBe("complete");
    expect(f.seen.map((request) => request.path)).toEqual(catalogPaths);
  });

  it("accepts case-insensitive header names without changing case-sensitive method values", async () => {
    const f = await fixture();
    expect((await f.post({ _meta: META }, { "mCp-pRoToCoL-vErSiOn": REVISION, "mCP-mETHOD": "tools/list" })).status).toBe(200);
    f.seen.length = 0;
    await refused(await f.post({ _meta: META }, { ...HEADERS, "Mcp-Method": "Tools/List" }), -32020);
    expect(f.seen).toEqual([]);
  });

  it.each([
    {}, { _meta: null }, { _meta: [] }, { _meta: "invalid" }, { _meta: {} },
    { _meta: { [CAPABILITIES_KEY]: {} } },
    ...[null, 20260728].map((version) => ({ _meta: { ...META, [VERSION_KEY]: version } })),
    { _meta: { [VERSION_KEY]: REVISION } },
    ...[null, [], "invalid", 0, true].map((capabilities) => ({ _meta: { ...META, [CAPABILITIES_KEY]: capabilities } })),
  ])("refuses missing or invalid required body metadata case %# before upstream access", async (params) => {
    const f = await fixture();
    await refused(await f.post(params), -32602);
    expect(f.seen).toEqual([]);
  });

  it.each(["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28 ", "2099-01-01"])("classifies conflicting body revision %j as a header mismatch", async (version) => {
    const f = await fixture();
    await refused(await f.post({ _meta: { ...META, [VERSION_KEY]: version } }), -32020);
    expect(f.seen).toEqual([]);
  });

  it.each([
    {}, { "Mcp-Method": "tools/list" }, { "MCP-Protocol-Version": REVISION },
    { ...HEADERS, "MCP-Protocol-Version": "2025-11-25" },
    { ...HEADERS, "Mcp-Method": "tools/call" }, { ...HEADERS, "Mcp-Method": "" },
  ])("refuses missing or mismatched required headers case %# without falling back to legacy", async (headers) => {
    const f = await fixture();
    await refused(await f.post({ _meta: META }, headers as Record<string, string>), -32020);
    expect(f.seen).toEqual([]);
  });

  it("checks header conflicts before malformed body metadata", async () => {
    const f = await fixture();
    await refused(await f.post({}, { "MCP-Protocol-Version": REVISION }), -32020);
    await refused(await f.post({ _meta: { [VERSION_KEY]: "2025-11-25" } }), -32020);
    expect(f.seen).toEqual([]);
  });

  it.each(["2099-01-01", "2026-07-28x", ""]) ("preserves the existing unsupported-version rejection for %j", async (version) => {
    const f = await fixture();
    await refused(await f.post({ _meta: META }, { ...HEADERS, "MCP-Protocol-Version": version }), -32600);
    expect(f.seen).toEqual([]);
  });

  it.each([undefined, "2025-03-26", "2025-06-18", "2025-11-25"]) ("preserves exact legacy tools, schema wrapping and order for version %j", async (version) => {
    const f = await fixture();
    const modern = await (await f.post()).json();
    f.state.reverse = true;
    const legacy = await f.post({}, version === undefined ? {} : { "MCP-Protocol-Version": version });
    expect(legacy.status).toBe(200);
    expect((await legacy.json()).result).toEqual({ tools: modern.result.tools });
    expect((await (await f.post()).json()).result).toEqual(modern.result);
    expect(f.seen.every((request) => isReadOnly(request) && !request.path.includes("/runs"))).toBe(true);
  });

  it("retains local schema references and an explicit entry schema id", async () => {
    const f = await fixture();
    for (const schema of [
      { $defs: { Value: { type: "string" } }, $ref: "#/$defs/Value" },
      { $id: "https://schemas.example/entry", $defs: { Value: { type: "string" } }, $ref: "#/$defs/Value" },
    ]) {
      f.state.schema = schema;
      const response = await f.post();
      expect(response.status).toBe(200);
      const tools = (await response.json()).result.tools;
      const wrapped = tools.find((tool: { name: string }) => tool.name === "greet").inputSchema;
      expect(wrapped.$defs).toBeUndefined();
      expect(wrapped.properties.input).toEqual({ $id: "urn:omega:entry:greet:input", ...schema });
      expect((await (await f.post({}, {})).json()).result).toEqual({ tools });
    }
  });

  it.each(["entries:search", "entries:read"] as const)("reauthorizes %s and refuses the entire catalog before a denied read", async (permission) => {
    const asked: string[] = [];
    let deny = false;
    const f = await fixture({ [permission]: (request: ServeAuthRequest) => {
      asked.push(request.operationId);
      return deny ? { allow: false, status: 403, reason: PRIVATE } as const : { allow: true } as const;
    } });
    expect((await f.post()).status).toBe(200);
    deny = true; asked.length = 0; f.seen.length = 0;
    const response = await f.post();
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.result).toBeUndefined();
    expect(body.error.code).toBe(-32001);
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
    expect(asked).toHaveLength(1);
    expect(f.seen.map((request) => request.path)).toEqual(permission === "entries:search" ? [] : ["/studio/v1/entries", PRESET_SEARCH]);
  });

  it("authenticates and enforces the origin policy before modern catalog reads", async () => {
    const f = await fixture();
    for (const authorization of ["", "Bearer wrong"]) {
      expect((await f.post({ _meta: META }, { ...HEADERS, authorization })).status).toBe(401);
    }
    expect((await f.post({ _meta: META }, { ...HEADERS, origin: "https://blocked.example" })).status).toBe(403);
    expect(f.seen).toEqual([]);
  });

  it("allows catalog reads while draining without any run creation, join or resume", async () => {
    const f = await fixture(); f.state.draining = true;
    const response = await f.post();
    expect(response.status).toBe(200);
    expect((await response.json()).result.resultType).toBe("complete");
    expect(f.seen.map((request) => request.path)).toEqual(catalogPaths);
    expect(f.seen.every(isReadOnly)).toBe(true);
  });

  it.each(["", "next", null, 0])("explicitly refuses cursor %j on modern and legacy lists", async (cursor) => {
    const f = await fixture();
    await refused(await f.post({ _meta: META, cursor }), -32602);
    await refused(await f.post({ cursor }, {}), -32602);
    expect(f.seen).toEqual([]);
  });

  it.each(["server/discover", "ping", "initialize"])("does not admit modern %s", async (method) => {
    const f = await fixture();
    await refused(await f.post({ _meta: META, protocolVersion: REVISION, capabilities: {}, clientInfo: { name: "fixture", version: "1" } },
      { ...HEADERS, "Mcp-Method": method }, method), -32600);
    expect(f.seen).toEqual([]);
  });

  // Slice 4: a modern tools/call without a form declaration is no longer refused up front; the
  // -32021 capability error is raised only when an approval is reached (mcp-approval.test.ts).
  it("admits a modern tools/call without a form declaration instead of refusing it up front", async () => {
    const f = await fixture();
    const response = await f.post({ _meta: META, name: "greet", arguments: { input: "Ada" } },
      { ...HEADERS, "Mcp-Method": "tools/call", "Mcp-Name": "greet" }, "tools/call");
    const body = await response.json();
    expect(body.error?.code).not.toBe(-32600);
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
    expect(f.seen.length).toBeGreaterThan(0);
  });
});
