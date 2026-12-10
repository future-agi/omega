import { createServer } from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";

// The A2A mount's Studio calls carry only the front's own scope header. A filtered caller is refused before any Studio call (the
// A2A filter refusal), so what holds here is the unscoped caller: no scope header, and a client-sent one never passes. The fake
// Studio applies a scope the way Studio does. No provider or model is involved.
const TOKEN = Buffer.alloc(32, 5).toString("base64url");
const PRIVATE = Buffer.alloc(32, 6).toString("base64url");
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const v1Message = { role: "ROLE_USER", messageId: "m1", parts: [{ text: "Ada" }] };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const presets: Record<string, { owner: string; name: string }> = {
  preset_alice: { owner: "alice", name: "Alice greeter" },
  preset_bob: { owner: "bob", name: "Bob greeter" }
};
const SCOPED_OPS = ["getPreset", "createRun", "createThreadRun", "createRunStream", "createThreadRunStream"];
const aliceOnly: ServeAuthHandlers = { "*": (request) => SCOPED_OPS.includes(request.operationId) ? { allow: true, filter: { owner: "alice" } } : { allow: true } };

async function serve(auth: ServeAuthHandlers = {}) {
  const seen: Array<{ method: string; path: string; scope: string | undefined; body: Record<string, unknown> | null }> = [];
  const runs = new Map<string, Record<string, unknown>>();
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const pathname = req.url ?? "/";
      const body = text ? JSON.parse(text) as Record<string, unknown> : null;
      const scopeHeader = req.headers["x-omega-thread-scope"];
      seen.push({ method: req.method ?? "GET", path: pathname, scope: typeof scopeHeader === "string" ? scopeHeader : undefined, body });
      const scope = typeof scopeHeader === "string" ? JSON.parse(scopeHeader) as Record<string, string> : undefined;
      const covered = (id: string) => scope === undefined || presets[id]?.owner === scope.owner;
      const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const missing = () => reply(404, { error: { code: "preset_not_found", message: PRIVATE } });
      if (pathname === "/studio/v1/entries/greet") {
        return reply(200, { id: "greet", label: "Greet", status: "ready", runnable: true, kind: "workflow", source: { module: "fixture.ts", export: "workflow" },
          loadError: null, default: true, fingerprint: null });
      }
      const entryRoute = /^\/studio\/v1\/entries\/([^/]+)$/.exec(pathname)?.[1];
      if (entryRoute !== undefined && entryRoute !== "greet") return reply(404, { error: { code: "entry_not_found", message: PRIVATE } });
      const preset = /^\/studio\/v1\/presets\/([^/]+)$/.exec(pathname)?.[1];
      if (preset !== undefined) {
        if (!Object.hasOwn(presets, preset) || !covered(preset)) return missing();
        return reply(200, { id: preset, entryId: "greet", name: presets[preset]!.name, description: null, activeVersion: 1, latestVersion: 1, default: false,
          createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z", versions: [] });
      }
      if (pathname === "/studio/v1/threads" && req.method === "POST") {
        return reply(201, { id: "thread-1", entryId: "greet", name: "", metadata: {}, status: "idle", runs: [], runCount: 0,
          lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" });
      }
      if (/^\/studio\/v1\/threads\/[^/]+\/runs$/.test(pathname) && req.method === "POST") {
        const named = (body?.preset as { id: string } | undefined)?.id;
        if (named !== undefined && !covered(named)) return missing();
        const view = { id: "run-1", entryId: "greet", threadId: "thread-1", status: "running", output: null,
          ...(named ? { preset: { id: named, name: presets[named]!.name, version: 1 } } : {}) };
        runs.set("run-1", view);
        return reply(202, view);
      }
      const run = /^\/studio\/v1\/runs\/([^/]+)(\/join)?$/.exec(pathname);
      if (run && runs.has(run[1]!)) {
        const view = runs.get(run[1]!)!;
        if (run[2]) Object.assign(view, { status: "succeeded", output: { greeting: "Hello, Ada" } });
        return reply(200, view);
      }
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
    studioPage: false, auth, origins, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const sendTo = (id: string, extra: Record<string, string> = {}) => fetch(`http://127.0.0.1:${front.port}/a2a/${id}`, {
    method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: v1Message } }) });
  const runPosts = () => seen.filter((call) => call.method === "POST" && /\/runs$/.test(call.path));
  return { seen, sendTo, runPosts };
}

describe("A2A carries the caller's thread scope to Studio", () => {
  it("leaves an unscoped caller unchanged: no scope header, any preset", async () => {
    const f = await serve();
    expect((await (await f.sendTo("preset_bob")).json()).result.task.status.state).toBe("TASK_STATE_COMPLETED");
    for (const call of f.seen) expect(call.scope).toBeUndefined();
  });

  it("ignores a client-sent scope header from an unscoped caller", async () => {
    const unscoped = await serve();
    await unscoped.sendTo("preset_bob", { "x-omega-thread-scope": JSON.stringify({ owner: "alice" }) });
    expect(unscoped.runPosts().length).toBeGreaterThan(0);
    for (const call of unscoped.seen) expect(call.scope).toBeUndefined();
  });
});
