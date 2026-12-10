import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const REFUSAL = "This deployment's A2A endpoint does not serve callers whose access is limited by a filter.";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const run = { id: "r1", entryId: "greet", threadId: "t1", status: "running", output: null, error: null, lastCheckpointId: null,
  updatedAt: "2026-11-16T00:00:00Z", checkpoints: [], steps: [] };
const scoped: ServeAuthHandlers = { assistants: (request) => request.principal.kind === "user" && request.principal.id === "alice"
  ? { allow: true, filter: { owner: "alice" } } : { allow: true }, "*": () => ({ allow: true }) };
const calls: Array<[string, unknown]> = [
  ["message/send", { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Ada" }] } }],
  ["message/stream", { message: { kind: "message", role: "user", messageId: "m2", parts: [{ kind: "text", text: "Ada" }] } }],
  ["tasks/get", { id: "r1" }],
  ["tasks/cancel", { id: "r1" }],
  ["tasks/pushNotificationConfig/set", { taskId: "r1", pushNotificationConfig: { url: "https://receiver.example/hook" } }],
  ["tasks/pushNotificationConfig/get", { id: "r1" }]
];

async function fixture(auth: ServeAuthHandlers | undefined) {
  const seen: Array<{ method: string; path: string; headers: Record<string, unknown> }> = [];
  const upstream = createServer((req, res) => {
    seen.push({ method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers });
    req.resume();
    const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const path = req.url ?? "/";
    if (path === "/studio/v1/entries/helper") return reply(404, { error: { code: "entry_not_found", message: "none" } });
    if (path === "/studio/v1/presets/helper") return reply(200, { id: "helper", entryId: "greet", name: "Helper", description: null });
    if (path === "/studio/v1/entries/greet") return reply(200, { id: "greet", status: "ready", runnable: true });
    if (path === "/studio/v1/runs/r1") return reply(200, run);
    if (path === "/studio/v1/threads/t1") return reply(200, { id: "t1", entryId: "greet" });
    reply(404, { error: { code: "not_found", message: PRIVATE } });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => false,
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    ...(auth === undefined ? {} : { auth, authenticate: ({ headers }) => ({ kind: "user", id: String(headers["x-fixture-user"]) }) })
  });
  cleanups.push(() => front.close(100));
  const rpc = (user: string, method: string, params: unknown, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${front.port}/a2a/helper`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user,
      "content-type": "application/json", ...(method.includes("stream") ? { accept: "text/event-stream" } : {}), ...extra },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) });
  return { rpc, seen, port: front.port };
}

describe("A2A endpoint and a caller whose assistants access is limited by a filter", () => {
  it.each(calls)("refuses %s with 403 before any upstream request", async (method, params) => {
    const f = await fixture(scoped);
    const response = await f.rpc("alice", method, params);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000, message: REFUSAL } });
    expect(f.seen).toEqual([]);
  });

  it("does not refuse a caller whose assistants decision carries no filter", async () => {
    const f = await fixture(scoped);
    const response = await f.rpc("bob", "tasks/get", { id: "r1" });
    expect(await response.text()).not.toContain(REFUSAL);
    expect(f.seen.length).toBeGreaterThan(0);
  });

  it("refuses a caller whose filter cannot be read as a scope, on any list", async () => {
    for (const operationId of ["listThreads", "listRuns", "searchPresets"]) {
      const f = await fixture({ "*": (request) => request.operationId === operationId ? { allow: true, filter: { owner: 5 } as never } : { allow: true } });
      const response = await f.rpc("alice", "tasks/get", { id: "r1" });
      expect(response.status, operationId).toBe(403);
      expect(await response.json()).toMatchObject({ error: { message: REFUSAL } });
      expect(f.seen).toEqual([]);
    }
  });
});
