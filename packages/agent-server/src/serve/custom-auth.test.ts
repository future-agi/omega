// Boundary coverage: real HTTP admission/dispatch, with synthetic identities only.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "@omega/studio-protocol";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import type { ServeAuthRequest } from "./auth/actions.js";
import { SERVE_MOUNTS } from "./mounts/index.js";
import type { ServeMount, ServeMountContext } from "./mounts/types.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

// Structural types keep the RED executable on the base without importing missing symbols.
type User = { readonly kind: "user"; readonly id: string; readonly attributes?: Readonly<Record<string, unknown>> };
type Authenticate = (request: { readonly method: string; readonly pathname: string; readonly headers: Readonly<IncomingHttpHeaders> }) => User | null | undefined | Promise<User | null | undefined>;
type ActionRequest = { readonly operationId: string; readonly resource: "store" | "metrics"; readonly action: "read" };
type ExtendedContext = ServeMountContext & {
  readonly principal?: User | { readonly kind: "token" };
  authorizeAction(request: ActionRequest): Promise<403 | 404 | undefined>;
};
const TOKEN = "synthetic-deployment-token-000000000000000000000";
const PRIVATE_TOKEN = "synthetic-private-studio-token-0000000000000000";
const bearer = { authorization: `Bearer ${TOKEN}` };
const user = (id: string): User => ({ kind: "user", id, attributes: { team: "fixture" } });
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function front(extra: Partial<FrontServerOptions> & { authenticate?: Authenticate } = {}) {
  const upstreamCalls: Array<{ method: string; path: string; authorization: string | undefined; body: string }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    upstreamCalls.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const options: FrontServerOptions & { authenticate?: Authenticate } = {
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE_TOKEN },
    origins: new ServeOriginPolicy(["https://allowed.example"]), studioPage: true,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, ...extra
  };
  const server = await startFrontServer(options);
  cleanups.push(() => server.close(100));
  return { url: `http://127.0.0.1:${server.port}`, upstreamCalls };
}

function actionMount(operationId = "readFixture", access: "token" | "open" = "token"): ServeMount {
  return {
    name: "fixture-actions", matches: ({ pathname }) => pathname.startsWith("/fixture/"), access: () => access,
    handle: async (original) => {
      const context = original as ExtendedContext;
      const resource = context.pathname.endsWith("metrics") ? "metrics" : "store";
      // Even an untyped caller cannot override the request-local principal/method/path.
      const request = { operationId, resource, action: "read", principal: user("forged"), method: "DELETE", pathname: "/forged" } as const;
      const status = await context.authorizeAction(request);
      context.sendJson(status ?? 200, { principal: context.principal ?? null });
    }
  };
}
function delegatedMount(access: "token" | "open" = "token"): ServeMount {
  return {
    name: "fixture-delegated", matches: ({ pathname }) => pathname.startsWith("/delegated/"), access: () => access,
    handle: async (context) => {
      const route = context.pathname.endsWith("unknown") ? "/studio/v1/unknown-fixture" : "/studio/v1/runs";
      const status = await context.authorize("GET", route);
      context.sendJson(status ?? 200, { allowed: status === undefined });
    }
  };
}

describe("request-local custom authentication", () => {
  it("without a hook keeps deployment-token success/refusal and token principal", async () => {
    const seen: ServeAuthRequest[] = [];
    const server = await front({ auth: { "*": (request) => { seen.push(request); return { allow: true }; } } });
    expect((await fetch(server.url + "/studio/v1/runs")).status).toBe(401);
    expect((await fetch(server.url + "/studio/v1/runs", { headers: { authorization: "Bearer synthetic-wrong" } })).status).toBe(401);
    expect(seen).toEqual([]);
    expect((await fetch(server.url + "/studio/v1/runs", { headers: bearer })).status).toBe(200);
    // The second call is the run list's projects decision, asked for the same token principal.
    expect(seen.map((request) => request.principal)).toEqual([{ kind: "token" }, { kind: "token" }]);
    expect(seen.map((request) => request.operationId)).toEqual(["listRuns", "listProjects"]);
    expect(seen[1]).toEqual({ resource: "projects", action: "read", operationId: "listProjects", method: "GET", pathname: "/studio/v1/projects", principal: { kind: "token" } });
    expect(server.upstreamCalls).toHaveLength(1);
    expect(server.upstreamCalls[0]?.authorization).toBe(`Bearer ${PRIVATE_TOKEN}`);
  });

  it("passes method/path/headers without consuming the body and preserves per-resource precedence", async () => {
    const authenticated: unknown[] = [];
    const seen: ServeAuthRequest[] = [];
    const server = await front({
      authenticate: (request) => { authenticated.push(request); return user("alice"); },
      auth: {
        "runs:create": (request) => { seen.push(request); return { allow: true }; },
        runs: () => ({ allow: false, status: 403, reason: "resource fallback" }),
        "*": () => ({ allow: false, status: 404, reason: "wildcard fallback" })
      }
    });
    const response = await fetch(server.url + "/studio/v1/runs?trace=fixture", {
      method: "POST", headers: { "x-fixture-user": "alice", "content-type": "application/json" }, body: '{"input":"unchanged"}'
    });
    expect(response.status).toBe(200);
    expect(authenticated).toEqual([expect.objectContaining({ method: "POST", pathname: "/studio/v1/runs", headers: expect.objectContaining({ "x-fixture-user": "alice" }) })]);
    expect(Object.keys(authenticated[0] as object).sort()).toEqual(["headers", "method", "pathname"]);
    expect(seen).toEqual([expect.objectContaining({ operationId: "createRun", resource: "runs", action: "create", principal: user("alice") })]);
    expect(server.upstreamCalls[0]).toMatchObject({ body: '{"input":"unchanged"}', authorization: `Bearer ${PRIVATE_TOKEN}` });
  });

  it.each([
    ["null", () => null], ["undefined", () => undefined],
    ["throw", () => { throw new Error("synthetic-secret-exception"); }],
    ["reject", async () => { throw new Error("synthetic-secret-exception"); }],
    ["blank id", () => ({ kind: "user", id: "  " })],
    ["missing id", () => ({ kind: "user" })],
    ["number id", () => ({ kind: "user", id: 3 })],
    ["token kind", () => ({ kind: "token", id: "alice" })],
    ["invalid attributes", () => ({ kind: "user", id: "alice", attributes: [] })]
  ])("custom %s refuses without token fallback, policy dispatch or exception leakage", async (_label, authenticate) => {
    let policyCalls = 0;
    const server = await front({ authenticate: authenticate as Authenticate, auth: { "*": () => { policyCalls++; return { allow: true }; } } });
    const response = await fetch(server.url + "/studio/v1/runs", { headers: { ...bearer, "x-private-fixture": "synthetic-header-secret" } });
    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toContain("synthetic-secret-exception");
    expect(text).not.toContain("synthetic-header-secret");
    expect(text).not.toContain(TOKEN);
    expect(policyCalls).toBe(0);
    expect(server.upstreamCalls).toEqual([]);
  });

  it.each([403, 404] as const)("retains direct policy status %s and reason for a custom identity", async (status) => {
    const seen: unknown[] = [];
    const server = await front({ authenticate: async () => user("alice"), auth: { runs: (request) => {
      seen.push(request.principal); return { allow: false, status, reason: "fixture policy reason" };
    } } });
    const response = await fetch(server.url + "/studio/v1/runs");
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code: status === 404 ? "not_found" : "forbidden", message: "fixture policy reason" } });
    expect(seen).toEqual([user("alice")]);
    expect(server.upstreamCalls).toEqual([]);
  });

  it("two interleaved requests keep their own identity across awaited policy work", async () => {
    let releaseFirst!: () => void;
    let markFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => { markFirst = resolve; });
    const secondFinished = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const seen: Array<{ path: string; principal: unknown }> = [];
    const server = await front({
      authenticate: async ({ headers }) => user(String(headers["x-fixture-user"])),
      auth: { threads: async (request) => {
        if (request.pathname.endsWith("first")) { markFirst(); await secondFinished; }
        seen.push({ path: request.pathname, principal: request.principal });
        return { allow: true };
      } }
    });
    const first = fetch(server.url + "/studio/v1/threads/first", { headers: { ...bearer, "x-fixture-user": "alice" } });
    await firstEntered;
    let second: Response;
    try { second = await fetch(server.url + "/studio/v1/threads/second", { headers: { ...bearer, "x-fixture-user": "bob" } }); }
    finally { releaseFirst(); }
    expect(second.status).toBe(200);
    expect((await first).status).toBe(200);
    expect(seen).toEqual([
      { path: "/studio/v1/threads/second", principal: user("bob") },
      { path: "/studio/v1/threads/first", principal: user("alice") }
    ]);
  });

  it("additive store/metrics callbacks use the real request identity, method and pathname", async () => {
    const seen: ServeAuthRequest[] = [];
    const server = await front({ authenticate: () => user("alice"), mounts: [actionMount(), ...SERVE_MOUNTS],
      auth: { "*": (request) => { seen.push(request); return { allow: true }; } } });
    for (const resource of ["store", "metrics"] as const) {
      const response = await fetch(`${server.url}/fixture/${resource}`, { headers: bearer });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ principal: user("alice") });
    }
    expect(seen).toEqual(["store", "metrics"].map((resource) => ({
      operationId: "readFixture", resource, action: "read", method: "GET", pathname: `/fixture/${resource}`, principal: user("alice")
    })));
  });

  it.each([403, 404] as const)("additive policy denial returns %s without changing its identity", async (status) => {
    const seen: unknown[] = [];
    const server = await front({ authenticate: () => user("alice"), mounts: [actionMount(), ...SERVE_MOUNTS], auth: {
      "*": (request) => { seen.push(request.principal); return { allow: false, status, reason: "not exposed by callback" }; }
    } });
    expect((await fetch(server.url + "/fixture/metrics", { headers: bearer })).status).toBe(status);
    expect(seen).toEqual([user("alice")]);
  });

  it("the early additive seam also carries the default token principal", async () => {
    const seen: unknown[] = [];
    const server = await front({ mounts: [actionMount(), ...SERVE_MOUNTS], auth: {
      "*": (request) => { seen.push(request.principal); return { allow: true }; }
    } });
    expect((await fetch(server.url + "/fixture/store", { headers: bearer })).status).toBe(200);
    expect(seen).toEqual([{ kind: "token" }]);
  });

  it("delegated known routes carry custom identity while unknown routes fail closed", async () => {
    const seen: ServeAuthRequest[] = [];
    const server = await front({ authenticate: () => user("alice"), mounts: [delegatedMount(), ...SERVE_MOUNTS], auth: {
      runs: (request) => { seen.push(request); return { allow: false, status: 404, reason: "hidden" }; }
    } });
    expect((await fetch(server.url + "/delegated/known", { headers: bearer })).status).toBe(404);
    expect((await fetch(server.url + "/delegated/unknown", { headers: bearer })).status).toBe(403);
    expect(seen).toEqual([expect.objectContaining({ method: "GET", pathname: "/studio/v1/runs", principal: user("alice") })]);
  });

  it("unauthenticated open mounts cannot authorize delegated or additive actions", async () => {
    let calls = 0;
    const server = await front({ mounts: [actionMount("readFixture", "open"), delegatedMount("open"), ...SERVE_MOUNTS], auth: {
      "*": () => { calls++; return { allow: true }; }
    } });
    expect((await fetch(server.url + "/fixture/store")).status).toBe(403);
    expect((await fetch(server.url + "/delegated/known")).status).toBe(403);
    expect(calls).toBe(0);
  });

  it("dev-time refusals precede both direct and additive allow handlers", async () => {
    let calls = 0;
    const server = await front({ authenticate: () => user("alice"), mounts: [actionMount("getSamples"), ...SERVE_MOUNTS], auth: {
      "*": () => { calls++; return { allow: true }; }
    } });
    const paths = studioOpenApiDocument().paths as Record<string, { get?: { operationId?: string } }>;
    const route = Object.entries(paths).find(([, methods]) => methods.get?.operationId === "getSamples")?.[0];
    expect(route).toBeDefined();
    expect((await fetch(server.url + route!, { headers: bearer })).status).toBe(403);
    expect((await fetch(server.url + "/fixture/store", { headers: bearer })).status).toBe(403);
    expect(calls).toBe(0);
    expect(server.upstreamCalls).toEqual([]);
  });

  it("origin/preflight checks precede authentication and public/open paths stay open", async () => {
    let calls = 0;
    const server = await front({ authenticate: () => { calls++; throw new Error("must not run"); } });
    expect((await fetch(server.url + "/health", { headers: { origin: "https://foreign.example" } })).status).toBe(200);
    for (const route of ["/docs", "/studio/v1/openapi.json", "/", "/assets/fixture.js"]) {
      expect((await fetch(server.url + route)).status).toBe(200);
    }
    expect((await fetch(server.url + "/studio/v1/runs", { headers: { origin: "https://foreign.example", ...bearer } })).status).toBe(403);
    expect((await fetch(server.url + "/studio/v1/runs", { method: "OPTIONS", headers: {
      origin: "https://allowed.example", "access-control-request-method": "GET"
    } })).status).toBe(204);
    expect(calls).toBe(0);
    const refused = await fetch(server.url + "/studio/v1/runs", { headers: { origin: "https://allowed.example", ...bearer } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    expect(calls).toBe(1);
  });

  it("custom authentication does not bypass drain refusal", async () => {
    const server = await front({ authenticate: () => user("alice"), draining: () => true });
    expect((await fetch(server.url + "/studio/v1/runs", { method: "POST" })).status).toBe(503);
    expect((await fetch(server.url + "/studio/v1/runs")).status).toBe(200);
    expect(server.upstreamCalls).toHaveLength(1);
  });

  it("public AgentServerOptions forwards authentication once into Studio and existing cron dispatch", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-custom-auth-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const seen: ServeAuthRequest[] = [];
    let calls = 0;
    const options: AgentServerOptions & { authenticate: Authenticate } = {
      projectPath: fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), port: 0,
      token: TOKEN, storePath: path.join(dir, "auth.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
      authenticate: async () => { calls++; return user("alice"); },
      auth: { runs: (request) => {
        seen.push(request);
        return request.operationId === "listCrons" ? { allow: false, status: 404, reason: "custom cron policy" } : { allow: true };
      } }
    };
    const server = await startAgentServer(options);
    cleanups.push(() => server.close());
    expect((await fetch(server.url + "/studio/v1/runs")).status).toBe(200);
    const crons = await fetch(server.url + "/studio/v1/crons");
    expect(crons.status).toBe(404);
    expect(await crons.json()).toEqual({ error: { code: "not_found", message: "custom cron policy" } });
    expect(calls).toBe(2);
    expect(seen).toEqual([
      expect.objectContaining({ operationId: "listRuns", principal: user("alice") }),
      expect.objectContaining({ operationId: "listCrons", principal: user("alice") })
    ]);
  }, 60_000);
});

describe("request-local attribute snapshots", () => {
  it.each(["object", "array"] as const)("isolates a reused nested %s across overlapping policies", async (shape) => {
    const shared = { tenant: { role: "reader" }, roles: ["reader"] };
    let entered!: () => void;
    let release!: () => void;
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    const secondFinished = new Promise<void>((resolve) => { release = resolve; });
    const seen: Array<{ id: string; role: string }> = [];
    const server = await front({
      authenticate: ({ headers }) => {
        const id = String(headers["x-fixture-user"]);
        const role = id === "first" ? "reader" : "admin";
        shared.tenant.role = role;
        shared.roles[0] = role;
        return { ...user(id), attributes: shared };
      },
      auth: { threads: async (request) => {
        const principal = request.principal as User;
        if (principal.id === "first") { entered(); await secondFinished; }
        const attributes = principal.attributes as typeof shared;
        const role = shape === "object" ? attributes.tenant.role : attributes.roles[0]!;
        seen.push({ id: principal.id, role });
        return role === "admin" ? { allow: true } : { allow: false, status: 403, reason: "read-only fixture" };
      } }
    });
    const first = fetch(server.url + "/studio/v1/threads/first", { headers: { "x-fixture-user": "first" } });
    await firstEntered;
    let second: Response;
    try { second = await fetch(server.url + "/studio/v1/threads/second", { headers: { "x-fixture-user": "second" } }); }
    finally { release(); }
    expect(second.status).toBe(200);
    expect((await first).status).toBe(403);
    expect(seen).toEqual([{ id: "second", role: "admin" }, { id: "first", role: "reader" }]);
    expect(server.upstreamCalls).toHaveLength(1);
  });

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  it.each([
    ["function", () => true],
    ["shared memory", new SharedArrayBuffer(8)],
    ["cycle", cycle],
    ["date", new Date(0)]
  ])("refuses unsupported nested %s before policy or upstream dispatch", async (_name, value) => {
    let policyCalls = 0;
    const server = await front({
      authenticate: () => ({ ...user("alice"), attributes: { nested: value } }),
      auth: { "*": () => { policyCalls++; return { allow: true }; } }
    });
    const response = await fetch(server.url + "/studio/v1/runs", { headers: bearer });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "unauthorized", message: "No valid project identity. Keep the bearer token and send a valid user credential in x-omega-project-authorization; if you sent one, check that the project's authenticate hook accepts it.", details: { expects: "project_identity" } } });
    expect(policyCalls).toBe(0);
    expect(server.upstreamCalls).toEqual([]);
  });

  it("preserves supported plain attribute data without mutating the hook result", async () => {
    const attributes = { tenant: { name: "fixture", roles: ["reader", "writer"] }, flags: [false, null, 0, 1.5, ""], extra: {} };
    let seen: unknown;
    const server = await front({ authenticate: () => ({ ...user("alice"), attributes }), auth: {
      runs: (request) => { seen = request.principal; return { allow: true }; }
    } });
    expect((await fetch(server.url + "/studio/v1/runs")).status).toBe(200);
    expect(seen).toEqual({ kind: "user", id: "alice", attributes });
    expect(attributes.tenant.roles).toEqual(["reader", "writer"]);
  });
});

describe("new-thread cron custom authentication", () => {
  it.each(["create", "create_run"] as const)("passes the custom identity to threads:%s before storing the cron", async (checked) => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-custom-auth-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const seen: ServeAuthRequest[] = [];
    const server = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), port: 0,
      token: TOKEN, storePath: path.join(dir, "cron.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
      authenticate: () => user("alice"),
      auth: { threads: (request) => {
        seen.push(request);
        return request.action === checked && (request.principal.kind !== "user" || request.principal.id !== "alice")
          ? { allow: false, status: 403, reason: "A custom identity is required." } : { allow: true };
      } }
    });
    cleanups.push(() => server.close());
    const response = await fetch(server.url + "/studio/v1/crons", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ schedule: "@daily", entry: "greet", input: { name: "fixture" }, newThread: true })
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ newThread: true, threadId: null });
    expect(seen.map(({ resource, action, principal }) => ({ resource, action, principal }))).toEqual([
      { resource: "threads", action: "create", principal: user("alice") },
      { resource: "threads", action: "create_run", principal: user("alice") }
    ]);
    const listed = await fetch(server.url + "/studio/v1/crons");
    expect((await listed.json()).crons).toHaveLength(1);
  }, 60_000);
});
