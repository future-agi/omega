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
const isAlice = (request: { principal: { kind: string; id?: string } }) => request.principal.kind === "user" && request.principal.id === "alice";
// Only assistants:read (getPreset) decides differently; every other operation, assistants:search included, allows without a filter.
const readFiltered: ServeAuthHandlers = { "assistants:read": (request) => isAlice(request) ? { allow: true, filter: { owner: "alice" } } : { allow: true },
  "*": () => ({ allow: true }) };
const readPlain: ServeAuthHandlers = { "assistants:read": () => ({ allow: true }), "*": () => ({ allow: true }) };
const readRefused: ServeAuthHandlers = { "assistants:read": (request) => isAlice(request) ? { allow: false, status: 403 } : { allow: true }, "*": () => ({ allow: true }) };
const readThrows: ServeAuthHandlers = { "assistants:read": (request) => { if (isAlice(request)) throw new Error("policy backend unavailable"); return { allow: true }; },
  "*": () => ({ allow: true }) };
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

describe("A2A endpoint and a caller whose preset reads carry a filter", () => {
  it.each(calls)("refuses %s with 403 before any upstream request", async (method, params) => {
    const f = await fixture(readFiltered);
    const response = await f.rpc("alice", method, params);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000, message: REFUSAL } });
    expect(f.seen).toEqual([]);
  });

  it.each([["a refused preset read", readRefused], ["a throwing handler", readThrows]] as const)("keeps answering %s as before, not with the filter refusal", async (_name, handlers) => {
    const f = await fixture(handlers);
    const response = await f.rpc("alice", "tasks/get", { id: "r1" });
    // A JSON-RPC A2A error is HTTP 200 with the error in the body, not the filter refusal's 403.
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toHaveProperty("error");
    expect(text).not.toContain(REFUSAL);
    expect(f.seen.some((request) => request.method === "POST")).toBe(false);
  });

  it("does not refuse a plain preset read allow", async () => {
    const f = await fixture(readPlain);
    expect(await (await f.rpc("alice", "tasks/get", { id: "r1" })).text()).not.toContain(REFUSAL);
    expect(f.seen.length).toBeGreaterThan(0);
  });

  it("does not refuse an unfiltered caller of the same policy", async () => {
    const f = await fixture(readFiltered);
    expect(await (await f.rpc("bob", "tasks/get", { id: "r1" })).text()).not.toContain(REFUSAL);
    expect(f.seen.length).toBeGreaterThan(0);
  });

  it("does not refuse any call when the deployment has no auth handlers", async () => {
    const f = await fixture(undefined);
    expect(await (await f.rpc("alice", "tasks/get", { id: "r1" })).text()).not.toContain(REFUSAL);
    expect(f.seen.length).toBeGreaterThan(0);
  });
});
