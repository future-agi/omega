import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { SERVE_MOUNTS, type ServeMount } from "./index.js";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const REFUSAL = "This deployment's A2A endpoint does not serve callers whose access is limited by a filter.";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });


const run = { id: "r1", entryId: "greet", threadId: "t1", status: "running", output: null, error: null, lastCheckpointId: null,
  updatedAt: "2026-11-16T00:00:00Z", checkpoints: [], steps: [] };
const calls: Array<[string, unknown]> = [
  ["message/send", { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Ada" }] } }],
  ["message/stream", { message: { kind: "message", role: "user", messageId: "m2", parts: [{ kind: "text", text: "Ada" }] } }],
  ["tasks/get", { id: "r1" }],
  ["tasks/cancel", { id: "r1" }],
  ["tasks/pushNotificationConfig/set", { taskId: "r1", pushNotificationConfig: { url: "https://receiver.example/hook" } }],
  ["tasks/pushNotificationConfig/get", { id: "r1" }]
];

async function fixture(auth: ServeAuthHandlers | undefined, mounts?: FrontServerOptions["mounts"]) {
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
    ...(mounts === undefined ? {} : { mounts }), ...(auth === undefined ? {} : { auth, authenticate: ({ headers }) => ({ kind: "user", id: String(headers["x-fixture-user"]) }) })
  });
  cleanups.push(() => front.close(100));
  const rpc = (user: string, method: string, params: unknown, extra: Record<string, string> = {}, route = "helper") =>
    fetch(`http://127.0.0.1:${front.port}/a2a/${route}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user,
      "content-type": "application/json", ...(method.includes("stream") ? { accept: "text/event-stream" } : {}), ...extra },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) });
  return { rpc, seen, port: front.port, token: TOKEN };
}

const isAlice = (request: { principal: { kind: string; id?: string } }) => request.principal.kind === "user" && request.principal.id === "alice";
const throwing = (request: { principal: { kind: string; id?: string } }) => { if (isAlice(request)) throw new Error("policy backend unavailable"); return { allow: true as const }; };
const allowAll = () => ({ allow: true as const });
const throwsOnPresets: ServeAuthHandlers = { assistants: throwing, "assistants:read": throwing, "assistants:search": throwing, "*": allowAll };
const send = { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Ada" }] } };
const presetReads = (seen: Array<{ method: string; path: string }>) => seen.filter((r) => r.path.startsWith("/studio/v1/presets"));
const runStarts = (seen: Array<{ method: string; path: string }>) => seen.filter((r) => r.method === "POST" && /^\/studio\/v1\/(runs|threads(\/[^/]+\/runs)?)$/.test(r.path));
async function answer(response: Response, id: string) { return { status: response.status, body: (await response.text()).split(id).join("<id>") }; }

describe("a throwing preset policy on the A2A endpoint", () => {
  it.each([["message/send", send], ["tasks/get", { id: "r1" }]] as const)("%s answers exactly like an unknown id and reads no preset", async (method, params) => {
    const f = await fixture(throwsOnPresets);
    const known = await answer(await f.rpc("alice", method, params, {}, "helper"), "helper");
    const seenAfterKnown = [...f.seen];
    expect(presetReads(seenAfterKnown)).toEqual([]);
    expect(runStarts(seenAfterKnown)).toEqual([]);
    const unknown = await answer(await f.rpc("alice", method, params, {}, "nosuchpreset"), "nosuchpreset");
    expect(known.body).not.toContain(REFUSAL);
    expect(known).toEqual(unknown);
    expect(presetReads(f.seen)).toEqual([]);
    expect(runStarts(f.seen)).toEqual([]);
    // A JSON-RPC A2A error is HTTP 200 with the error in the body.
    expect(known.status).toBe(200);
    expect(JSON.parse(known.body)).toHaveProperty("error");
  });
});

describe("a plain deny is not a filter", () => {
  const probe: ServeMount = { name: "scope-probe", matches: ({ pathname }) => pathname === "/scope-probe", access: () => "token",
    handle: async (c) => {
      c.req.resume();
      const out: Record<string, unknown> = {};
      for (const [key, method, path] of [["threads", "GET", "/studio/v1/threads"], ["presets", "GET", "/studio/v1/entries/x/presets"]] as const) {
        const result = await c.authorizeScoped!(method, path);
        out[key] = { ...result, hasScope: Object.hasOwn(result, "scope") };
      }
      c.sendJson(200, out, false, {});
    } };
  const read = async (auth: ServeAuthHandlers) => {
    const f = await fixture(auth, [probe, ...SERVE_MOUNTS]);
    const response = await fetch(`http://127.0.0.1:${f.port}/scope-probe`, { headers: { authorization: `Bearer ${f.token}`, "x-fixture-user": "alice" } });
    expect(response.status).toBe(200);
    return await response.json() as Record<string, { refused?: number; scope?: unknown; hasScope: boolean }>;
  };

  it("a plain refusal reports refused 403 and no scope key", async () => {
    const out = await read({ "*": (request) => request.operationId === "listThreads" ? { allow: false, status: 403 } : { allow: true } });
    expect(out.threads).toEqual({ refused: 403, hasScope: false });
  });

  it("an allow with a filter on the preset list reports that scope, which the A2A refusal then answers", async () => {
    const out = await read({ "*": (request) => request.operationId === "listPresets" ? { allow: true, filter: { owner: "alice" } } : { allow: true } });
    expect(out.presets).toEqual({ scope: { owner: "alice" }, hasScope: true });
  });

  it("an allow with a malformed filter on the preset list reports refused 403 and scope null", async () => {
    const out = await read({ "*": (request) => request.operationId === "listPresets" ? { allow: true, filter: { owner: 5 } as never } : { allow: true } });
    expect(out.presets).toEqual({ refused: 403, scope: null, hasScope: true });
  });

  it("a malformed listThreads filter reports scope null", async () => {
    const out = await read({ "*": (request) => request.operationId === "listThreads" ? { allow: true, filter: { owner: 5 } as never } : { allow: true } });
    expect(out.threads).toMatchObject({ scope: null, hasScope: true });
  });

  it("an unfiltered caller that plain-denies only listRuns is not given the filter refusal", async () => {
    const f = await fixture({ "*": (request) => request.operationId === "listRuns" ? { allow: false, status: 403 } : { allow: true } });
    for (const [method, params] of [["tasks/get", { id: "r1" }], ["message/send", send]] as const) {
      const response = await f.rpc("alice", method, params, {}, "greet");
      expect(await response.text(), method).not.toContain(REFUSAL);
    }
  });
});
