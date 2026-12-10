import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { mcpMount } from "./mcp.js";

// The MCP mount forwards the caller's thread scope (an authorization filter) as the front's own header. A `scope` that only
// exists on Object.prototype is not the caller's scope and must never reach Studio. No provider or model is involved.
const TOKEN = Buffer.alloc(32, 23).toString("base64url");
const PRIVATE = Buffer.alloc(32, 24).toString("base64url");
const REVISION = "2026-07-28";
const LIST_META = { "io.modelcontextprotocol/protocolVersion": REVISION, "io.modelcontextprotocol/clientCapabilities": {} };
const LIST_HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/list" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(auth: ServeAuthHandlers = {}) {
  const scopes: Array<string | undefined> = [];
  const entries = [{ id: "greet", label: "greet", kind: "workflow", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "greet" }, loadError: null, default: true, fingerprint: null }];
  const upstream = createServer((req, res) => {
    void (async () => {
      for await (const _chunk of req) void _chunk;
      const header = req.headers["x-omega-thread-scope"];
      scopes.push(typeof header === "string" ? header : undefined);
      const path = req.url ?? "/";
      const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (path === "/studio/v1/entries") return reply(200, { entries });
      const match = /^\/studio\/v1\/entries\/([^/]+)(\/schemas)?$/.exec(path);
      if (match) {
        return reply(200, match[2] ? { protocol: "studio-schemas/1", entryId: "greet", input: { source: "manifest", schema: { type: "string" } }, output: null, state: null, tools: [] } : entries[0]);
      }
      if (path === "/studio/v1/presets/search" && req.method === "POST") return reply(200, { presets: [], total: 0 });
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    auth, studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    mounts: [mcpMount],
  });
  cleanups.push(() => front.close(100));
  const list = () => fetch(`http://127.0.0.1:${front.port}/mcp/greet`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...LIST_HEADERS },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: LIST_META } }) });
  return { scopes, list };
}

describe("MCP reads the decided thread scope as an own property", () => {
  it("sends no scope header for an unscoped caller", async () => {
    const f = await fixture();
    expect((await f.list()).status).toBe(200);
    expect(f.scopes.length).toBeGreaterThan(0);
    for (const scope of f.scopes) expect(scope).toBeUndefined();
  });

  it("forwards an own scope exactly", async () => {
    const f = await fixture({ "*": () => ({ allow: true, filter: { owner: "alice" } }) });
    await f.list();
    const sent = f.scopes.filter((scope) => scope !== undefined);
    for (const scope of sent) expect(JSON.parse(scope!)).toEqual({ owner: "alice" });
  });

  it("does not honour a scope inherited from the prototype", async () => {
    const f = await fixture();
    Object.defineProperty(Object.prototype, "scope", { value: { owner: "mallory" }, configurable: true, writable: true, enumerable: false });
    try { await f.list(); } finally { delete (Object.prototype as { scope?: unknown }).scope; }
    expect(f.scopes.length).toBeGreaterThan(0);
    for (const scope of f.scopes) expect(scope).toBeUndefined();
  });
});
