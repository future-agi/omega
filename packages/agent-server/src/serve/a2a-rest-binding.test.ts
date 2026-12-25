import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { STUDIO_AUTH_CHALLENGE } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { INVALID_TOKEN_CHALLENGE, SERVE_TOKEN_FIX } from "./auth/credential-refusal.js";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";

const TOKEN = Buffer.alloc(32, 31).toString("base64url");
const PRIVATE = Buffer.alloc(32, 32).toString("base64url");
const bearer = { authorization: `Bearer ${TOKEN}` };
const allowedOrigin = "https://allowed.example";
const blockedOrigin = "https://private-origin.example";
const rpcPath = "/a2a/greet";
const restPath = `${rpcPath}/v1`;
const send = { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "Hello" }] } };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function front(extra: Partial<FrontServerOptions> = {}) {
  const calls: string[] = [];
  const entry = { id: "greet", label: "Greet", kind: "workflow", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "workflow" }, loadError: null, default: true, fingerprint: null };
  const run = { id: "r1", entryId: "greet", threadId: "thread-1", status: "succeeded", output: "Done" };
  const upstream = createServer((req, res) => {
    req.resume();
    calls.push(`${req.method} ${req.url}`);
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/studio/v1/entries/greet") return reply(200, entry);
    if (req.url === "/studio/v1/threads" && req.method === "POST") return reply(201, {
      id: "thread-1", entryId: "greet", name: "", metadata: {}, status: "idle", runs: [],
      runCount: 0, lastRunId: null, lastRunStatus: null,
      createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
    });
    if (req.url === "/studio/v1/threads/thread-1/runs" && req.method === "POST") return reply(202, run);
    if (req.url === "/studio/v1/runs/r1" || req.url === "/studio/v1/runs/r1/join") return reply(200, run);
    reply(404, { error: { code: "not_found", message: "Private upstream detail" } });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    origins: new ServeOriginPolicy([allowedOrigin]), studioPage: false, draining: () => false, env: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...extra
  });
  cleanups.push(() => server.close(100));
  return { url: `http://127.0.0.1:${server.port}`, calls };
}

const unauthorized = { error: { code: 401, status: "UNAUTHENTICATED", message: "Authentication required" } };
const forbidden = { error: { code: 403, status: "PERMISSION_DENIED", message: "Operation not permitted" } };
const legacyUnauthorized = JSON.stringify({ error: { code: "unauthorized",
  message: "This request carries no valid bearer token for this agent server.", details: { expects: "serve_token" } } });

const invalidToken = JSON.stringify({ error: { code: "invalid_token",
  message: `This request's bearer token is not accepted by this agent server. ${SERVE_TOKEN_FIX}`, details: { expects: "serve_token" } } });

function admissionHeaders(response: Response, status: number, challenge = STUDIO_AUTH_CHALLENGE) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  if (status === 401) expect(response.headers.get("www-authenticate")).toBe(challenge);
}

describe("A2A HTTP+JSON front admission", () => {
  it.each(["missing", "invalid"])("uses the binding envelope for a %s bearer before mount dispatch", async (kind) => {
    const server = await front();
    const response = await fetch(server.url + restPath + "/tasks/r1", { headers: {
      origin: allowedOrigin, ...(kind === "invalid" ? { authorization: "Bearer invalid-fixture" } : {})
    } });
    // The REST binding envelope is the same for both; the challenge tells a presented credential from none.
    admissionHeaders(response, 401, kind === "invalid" ? INVALID_TOKEN_CHALLENGE : STUDIO_AUTH_CHALLENGE);
    expect(response.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
    expect(await response.json()).toEqual(unauthorized);
    expect(server.calls).toEqual([]);
  });

  it("masks custom authentication exceptions with the binding envelope", async () => {
    const server = await front({ authenticate: () => { throw new Error("Private authentication detail"); } });
    const response = await fetch(server.url + restPath + "/message:send", { method: "POST", headers: bearer });
    admissionHeaders(response, 401);
    expect(await response.text()).toBe(JSON.stringify(unauthorized));
    expect(server.calls).toEqual([]);
  });

  it("uses a detail-free binding 403 for origin refusal before mount dispatch", async () => {
    const server = await front();
    const response = await fetch(server.url + restPath + "/tasks/r1", { headers: { ...bearer, origin: blockedOrigin } });
    admissionHeaders(response, 403);
    expect(await response.text()).toBe(JSON.stringify(forbidden));
    expect(server.calls).toEqual([]);
  });

  it("keeps an authenticated REST authorization denial detail-free", async () => {
    const server = await front({ auth: { entries: () => ({ allow: false, status: 403, reason: "Private policy detail" }) } });
    const response = await fetch(server.url + restPath + "/extendedAgentCard", { headers: bearer });
    admissionHeaders(response, 403);
    expect(await response.text()).toBe(JSON.stringify(forbidden));
    expect(server.calls).toEqual([]);
  });

  it("covers the mount's entire v1 namespace, including unknown REST routes", async () => {
    const server = await front();
    for (const route of [restPath, `${restPath}/`, `${restPath}/unknown`, `${restPath}/tasks/r1:subscribe`,
      `${restPath}/tasks/r1/pushNotificationConfigs/config-1`, `/a2a/${"a".repeat(64)}/v1/tasks/r1`]) {
      const response = await fetch(server.url + route);
      admissionHeaders(response, 401);
      expect(await response.json()).toEqual(unauthorized);
    }
    expect(server.calls).toEqual([]);
  });

  it("answers a missing bearer unauthorized and a presented invalid bearer invalid_token, exact body and challenge, outside the REST namespace", async () => {
    const server = await front();
    for (const route of [rpcPath, `${rpcPath}/.well-known/agent-card.json`, "/studio/v1/runs",
      `${rpcPath}/v10/tasks/r1`, "/a2a/_bad/v1/tasks/r1", `/a2a/${"a".repeat(65)}/v1/tasks/r1`]) {
      for (const headers of [{}, { authorization: "Bearer invalid-fixture" }] as Record<string, string>[]) {
        const response = await fetch(server.url + route, { headers });
        const presented = "authorization" in headers;
        admissionHeaders(response, 401, presented ? INVALID_TOKEN_CHALLENGE : STUDIO_AUTH_CHALLENGE);
        expect(await response.text()).toBe(presented ? invalidToken : legacyUnauthorized);
      }
    }
    expect(server.calls).toEqual([]);
  });

  it("preserves exact JSON-RPC and Studio origin-refusal bodies", async () => {
    const server = await front();
    const expected = JSON.stringify({ error: { code: "origin_forbidden",
      message: `Origin ${JSON.stringify(blockedOrigin)} is not this server or an allowed origin` } });
    for (const route of [rpcPath, "/studio/v1/runs"]) {
      const response = await fetch(server.url + route, { headers: { ...bearer, origin: blockedOrigin } });
      admissionHeaders(response, 403);
      expect(await response.text()).toBe(expected);
    }
    expect(server.calls).toEqual([]);
  });

  it("preserves exact JSON-RPC and Studio authorization-refusal bodies", async () => {
    const server = await front({ auth: { entries: () => ({ allow: false, status: 403, reason: "Private policy detail" }) } });
    const rpc = await fetch(server.url + rpcPath, { method: "POST", headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "GetExtendedAgentCard", params: {} }) });
    admissionHeaders(rpc, 403);
    expect(await rpc.text()).toBe(JSON.stringify({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: "Operation not permitted" } }));
    const studio = await fetch(server.url + "/studio/v1/entries/greet", { headers: bearer });
    admissionHeaders(studio, 403);
    expect(await studio.text()).toBe(JSON.stringify({ error: { code: "forbidden", message: "Private policy detail" } }));
    expect(server.calls).toEqual([]);
  });
});

function restMediaType(response: Response, status: number) {
  admissionHeaders(response, status);
  expect(response.headers.get("content-type")).toBe("application/a2a+json");
}

describe("A2A HTTP+JSON response media type", () => {
  it("labels REST GetTask success with application/a2a+json", async () => {
    const server = await front();
    const response = await fetch(server.url + restPath + "/tasks/r1", { headers: bearer });
    restMediaType(response, 200);
    expect(await response.json()).toEqual({ id: "r1", contextId: "thread-1", status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ artifactId: "r1:output", parts: [{ text: "Done" }] }] });
  });

  it("accepts application/a2a+json SendMessage and labels its success", async () => {
    const server = await front();
    const response = await fetch(server.url + restPath + "/message:send", { method: "POST",
      headers: { ...bearer, "content-type": "application/a2a+json" }, body: JSON.stringify(send) });
    restMediaType(response, 200);
    expect(await response.json()).toMatchObject({ task: { id: "r1", status: { state: "TASK_STATE_COMPLETED" } } });
    expect(server.calls).toContain("POST /studio/v1/threads/thread-1/runs");
    expect(server.calls).toContain("GET /studio/v1/runs/r1/join");
  });

  it("labels translated semantic REST errors with application/a2a+json", async () => {
    const server = await front();
    const response = await fetch(server.url + restPath + "/tasks/missing", { headers: bearer });
    restMediaType(response, 404);
    expect(await response.json()).toEqual({ error: { code: 404, status: "NOT_FOUND", message: "Entry or task not found",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] } });
  });

  it("labels route and host REST errors without losing status or Allow", async () => {
    const server = await front();
    const route = await fetch(server.url + restPath + "/message:send", { headers: bearer });
    restMediaType(route, 405);
    expect(route.headers.get("allow")).toBe("POST");
    expect(await route.json()).toEqual({ error: { code: 405, status: "METHOD_NOT_ALLOWED", message: "Use POST" } });
    const host = await fetch(server.url + restPath + "/message:send", {
      method: "POST", headers: { ...bearer, "content-type": "text/plain" }, body: "invalid"
    });
    restMediaType(host, 415);
    expect(await host.json()).toMatchObject({ error: { code: 415, status: "INVALID_ARGUMENT" } });
    expect(server.calls).toEqual([]);
  });

  it.each(["no Origin", "same-origin Origin"])("labels the early REST OPTIONS refusal with %s", async (kind) => {
    const server = await front();
    const headers: Record<string, string> = kind === "same-origin Origin" ? { origin: server.url } : {};
    const response = await fetch(server.url + restPath + "/tasks/r1", { method: "OPTIONS", headers });
    restMediaType(response, 405);
    // The front's preflight refusal has no route-specific Allow header; keep that unchanged.
    expect(response.headers.get("allow")).toBeNull();
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(await response.text()).toBe(JSON.stringify({ error: { code: 405, status: "METHOD_NOT_ALLOWED",
      message: "Only an allowed origin's preflight is answered" } }));
    expect(server.calls).toEqual([]);
  });

  it.each(["no Origin", "same-origin Origin"])("preserves exact non-REST OPTIONS refusals with %s", async (kind) => {
    const server = await front();
    const headers: Record<string, string> = kind === "same-origin Origin" ? { origin: server.url } : {};
    for (const route of [rpcPath, "/studio/v1/runs", `${rpcPath}/v10/tasks/r1`, "/a2a/_bad/v1/tasks/r1"]) {
      const response = await fetch(server.url + route, { method: "OPTIONS", headers });
      admissionHeaders(response, 405);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(response.headers.get("allow")).toBeNull();
      expect(await response.text()).toBe(JSON.stringify({ error: { code: "method_not_allowed",
        message: "Only an allowed origin's preflight is answered" } }));
    }
    expect(server.calls).toEqual([]);
  });

  it("preserves another mount's early OPTIONS refusal on a REST-looking path", async () => {
    const server = await front({ mounts: [{ name: "fixture", matches: () => true, access: () => "token",
      handle: (context) => context.sendJson(200, { ok: true }) }] });
    const response = await fetch(server.url + restPath + "/tasks/r1", { method: "OPTIONS" });
    admissionHeaders(response, 405);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("allow")).toBeNull();
    expect(await response.text()).toBe(JSON.stringify({ error: { code: "method_not_allowed",
      message: "Only an allowed origin's preflight is answered" } }));
    expect(server.calls).toEqual([]);
  });

  it("preserves allowed-origin preflights on REST, JSON-RPC and Studio routes", async () => {
    const server = await front();
    for (const route of [restPath + "/tasks/r1", rpcPath, "/studio/v1/runs"]) {
      const response = await fetch(server.url + route, { method: "OPTIONS",
        headers: { origin: allowedOrigin, "access-control-request-method": "GET" } });
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
      expect(response.headers.get("content-type")).toBeNull();
      expect(await response.text()).toBe("");
    }
    expect(server.calls).toEqual([]);
  });

  it("preserves route-specific Allow on REST method refusals", async () => {
    const server = await front();
    const response = await fetch(server.url + restPath + "/tasks/r1", { method: "PUT", headers: bearer });
    restMediaType(response, 405);
    expect(response.headers.get("allow")).toBe("GET");
    expect(await response.json()).toEqual({ error: { code: 405, status: "METHOD_NOT_ALLOWED", message: "Use GET" } });
    expect(server.calls).toEqual([]);
  });

  it("labels pre-mount authentication and origin refusals with application/a2a+json", async () => {
    const server = await front();
    const unauthenticated = await fetch(server.url + restPath + "/tasks/r1");
    restMediaType(unauthenticated, 401);
    expect(await unauthenticated.json()).toEqual(unauthorized);
    const denied = await fetch(server.url + restPath + "/tasks/r1", { headers: { ...bearer, origin: blockedOrigin } });
    restMediaType(denied, 403);
    expect(await denied.json()).toEqual(forbidden);
    expect(server.calls).toEqual([]);
  });

  it("labels masked authorization refusals with application/a2a+json", async () => {
    const server = await front({ auth: { entries: () => ({ allow: false, status: 403, reason: "Private policy detail" }) } });
    const response = await fetch(server.url + restPath + "/extendedAgentCard", { headers: bearer });
    restMediaType(response, 403);
    expect(await response.json()).toEqual(forbidden);
    expect(server.calls).toEqual([]);
  });

  it("keeps JSON-RPC success and refusal content types unchanged", async () => {
    const server = await front();
    for (const [method, params] of [["GetTask", { id: "r1" }], ["Unknown", {}]] as const) {
      const response = await fetch(server.url + rpcPath, { method: "POST",
        headers: { ...bearer, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: 1 });
    }
    for (const route of [rpcPath, "/studio/v1/runs"]) {
      const response = await fetch(server.url + route);
      admissionHeaders(response, 401);
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await response.text()).toBe(legacyUnauthorized);
    }
  });

  it("keeps both REST and JSON-RPC SSE content types unchanged", async () => {
    const server = await front();
    for (const rest of [true, false]) {
      const response = await fetch(server.url + (rest ? restPath + "/message:stream" : rpcPath), { method: "POST",
        headers: { ...bearer, "content-type": rest ? "application/a2a+json" : "application/json", accept: "text/event-stream" },
        body: JSON.stringify(rest ? send : { jsonrpc: "2.0", id: 3, method: "SendStreamingMessage", params: send }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect(text).toContain('"task":{"id":"r1"');
      expect(text.includes('"jsonrpc":"2.0"')).toBe(!rest);
    }
  });

  it("keeps other mounts' bodies and default media type even on a v1-looking path", async () => {
    const server = await front({ mounts: [{ name: "fixture", matches: () => true, access: () => "token",
      handle: (context) => context.sendJson(200, { ok: true }, false, { "content-type": "application/a2a+json" }) }] });
    const refused = await fetch(server.url + restPath + "/tasks/r1");
    admissionHeaders(refused, 401);
    expect(refused.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await refused.text()).toBe(legacyUnauthorized);
    const admitted = await fetch(server.url + restPath + "/tasks/r1", { headers: bearer });
    expect(admitted.status).toBe(200);
    expect(admitted.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await admitted.text()).toBe('{"ok":true}');
  });
});
