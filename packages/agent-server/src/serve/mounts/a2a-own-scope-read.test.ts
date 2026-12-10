import { createServer } from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

// The A2A mount forwards the caller's thread scope (an authorization filter) as the front's own header. The decision it reads is
// a fresh object, so a `scope` that only exists on Object.prototype must never reach Studio as the caller's scope. No provider
// or model is involved.
const TOKEN = Buffer.alloc(32, 7).toString("base64url");
const PRIVATE = Buffer.alloc(32, 8).toString("base64url");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  const scopes: Array<string | undefined> = [];
  const upstream = createServer((req, res) => {
    void (async () => {
      for await (const _chunk of req) void _chunk;
      const header = req.headers["x-omega-thread-scope"];
      scopes.push(typeof header === "string" ? header : undefined);
      const pathname = req.url ?? "/";
      const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (pathname === "/studio/v1/entries/greet") {
        return reply(200, { id: "greet", label: "Greet", status: "ready", runnable: true, kind: "workflow", source: { module: "fixture.ts", export: "workflow" },
          loadError: null, default: true, fingerprint: null });
      }
      if (pathname === "/studio/v1/threads" && req.method === "POST") {
        return reply(201, { id: "thread-1", entryId: "greet", name: "", metadata: {}, status: "idle", runs: [], runCount: 0,
          lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" });
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth: {}, draining: () => false,
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const send = () => fetch(`http://127.0.0.1:${front.port}/a2a/greet`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: { role: "ROLE_USER", messageId: "m1", parts: [{ text: "Ada" }] } } }) });
  return { scopes, send };
}

describe("A2A reads the decided thread scope as an own property", () => {
  it("sends no scope header for an unscoped caller", async () => {
    const f = await serve();
    await f.send();
    expect(f.scopes.length).toBeGreaterThan(0);
    for (const scope of f.scopes) expect(scope).toBeUndefined();
  });

  it("does not honour a scope inherited from the prototype", async () => {
    const f = await serve();
    Object.defineProperty(Object.prototype, "scope", { value: { owner: "mallory" }, configurable: true, writable: true, enumerable: false });
    try { await f.send(); } finally { delete (Object.prototype as { scope?: unknown }).scope; }
    expect(f.scopes.length).toBeGreaterThan(0);
    for (const scope of f.scopes) expect(scope).toBeUndefined();
  });
});
