import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { importUserModule } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { mintServeToken, serveTokenDigest } from "../token.js";
import type { ServeMount } from "./types.js";
async function createCustomMount(root: string): Promise<ServeMount> {
  const filename = "./custom.js";
  const loaded = await import(filename).catch(() => undefined);
  expect(loaded, "custom HTTP mount must be implemented").toBeDefined();
  return loaded.createCustomMount(root);
}
import { SERVE_MOUNTS } from "./index.js";

const dirs: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
const operation = { method: "GET", path: "/studio/v1/info" };
const route = (extra: Record<string, unknown> = {}) => ({ method: "GET", path: "/custom/echo", module: "./routes.mjs", export: "handler", authorize: operation, ...extra });
const middleware = (name: string) => ({ module: "./routes.mjs", export: name });
const source = `export const calls = [];
export async function handler(req) {
  calls.push('handler');
  return Response.json({ method: req.method, body: await req.text(), headers: Object.fromEntries(req.headers),
    args: arguments.length, privateContext: ['upstream','token','authorize','env','context'].some(k => k in req) });
}
export async function first(req, next) { calls.push('first:in'); const r = await next(); calls.push('first:out'); return r; }
export async function second(req, next) { calls.push('second:in'); const r = await next(); calls.push('second:out'); return r; }
export function stop() { calls.push('stop'); return new Response('stopped'); }
export async function twice(req, next) { await next(); return next(); }
export function unawaited(req, next) { next(); next(); return new Response('ignored'); }
export async function swallowed(req, next) { await next(); try { await next(); } catch {} return new Response('hidden'); }
export function broken() { throw new Error('PRIVATE_SENTINEL'); }
export function huge() { return new Response('x'.repeat(1048577)); }
export function exact() { return new Response('x'.repeat(1048576)); }
export function unsafe() { return new Response('ok', { headers: { 'set-cookie':'secret=x', 'connection':'upgrade',
  'access-control-allow-origin':'*', 'authorization':'Bearer PRIVATE_SENTINEL' } }); }
export async function size(req) { calls.push('handler'); return Response.json((await req.arrayBuffer()).byteLength); }
export function invalidResponse() { return { status: 200, body: 'PRIVATE_SENTINEL' }; }
export function credential() { return new Response('PRIVATE_UPSTREAM_SENTINEL'); }
export function credentialHeader() { return new Response('x', { headers: { 'content-type': 'text/plain; secret=PRIVATE_UPSTREAM_SENTINEL' } }); }
`;
afterEach(async () => {
  try { for (const close of closers.splice(0).reverse()) await close(); }
  finally { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); }
});
async function project(http: unknown = { routes: [route()], middleware: [] }, code = source) {
  // Vite's module loader admits workspace files, not dynamically created /tmp modules.
  const root = await mkdtemp(path.join(process.cwd(), "omega-custom-"));
  dirs.push(root);
  await writeFile(path.join(root, "routes.mjs"), code);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http }));
  return root;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
async function serve(root: string, auth: ServeAuthHandlers = {}) {
  const mount = await createCustomMount(root);
  const upstreamCalls: string[] = [];
  const upstream = createServer((req, res) => { upstreamCalls.push(req.url!); res.end("builtin"); });
  const port = await listen(upstream);
  const token = mintServeToken();
  let draining = false;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
    upstream: { host: "127.0.0.1", port, token: "PRIVATE_UPSTREAM_SENTINEL" },
    origins: new ServeOriginPolicy(["https://allowed.example"]), studioPage: false, auth,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => draining, mounts: [mount, ...SERVE_MOUNTS] });
  closers.push(() => front.close(100));
  const module = await importUserModule("./routes.mjs", root);
  const calls = module.calls as string[];
  const url = `http://127.0.0.1:${front.port}`;
  const get = (pathname = "/custom/echo", init: RequestInit = {}) => fetch(url + pathname, {
    ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  return { get, url, token, calls, upstreamCalls, drain: () => { draining = true; } };
}
async function raw(url: string, pathname: string, token = "invalid") {
  return await new Promise<number>((resolve, reject) => {
    const req = httpRequest(url, { path: pathname, headers: { authorization: `Bearer ${token}` } }, res => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject);
    req.end();
  });
}

describe("custom project routes", () => {
  it("loads the synthetic module through the existing trusted importer", async () => {
    const root = await project();
    const loaded = await importUserModule("./routes.mjs", root);
    expect(typeof loaded.handler).toBe("function");
    expect(typeof loaded.first).toBe("function");
  });

  it("orders middleware, strips credentials and passes only a Fetch Request", async () => {
    const s = await serve(await project({ routes: [route()], middleware: [middleware("first"), middleware("second")] }));
    const response = await s.get(undefined, { headers: { cookie: "session=PRIVATE", "x-provider-key": "PRIVATE", origin: "https://allowed.example" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    const received = await response.json();
    expect(received).toMatchObject({ method: "GET", args: 1, privateContext: false });
    expect(Object.keys(received.headers).filter(name => !["accept", "content-type"].includes(name))).toEqual([]);
    expect(JSON.stringify(received)).not.toContain("PRIVATE");
    expect(s.calls).toEqual(["first:in", "second:in", "handler", "second:out", "first:out"]);
  });
  it("checks missing/wrong tokens and origins before middleware or declared authorization", async () => {
    let asked = 0;
    const s = await serve(await project({ routes: [route()], middleware: [middleware("first")] }), {
      "server:read": () => { asked++; return { allow: true }; } });
    expect((await fetch(s.url + "/custom/echo")).status).toBe(401);
    expect((await s.get(undefined, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await s.get(undefined, { headers: { origin: "https://denied.example" } })).status).toBe(403);
    expect(asked).toBe(0);
    expect(s.calls).toEqual([]);
  });
  it.each([403, 404] as const)("enforces declared operation denial %s before user code", async status => {
    const s = await serve(await project({ routes: [route()], middleware: [middleware("first")] }), {
      "server:read": () => ({ allow: false, status, reason: "PRIVATE_SENTINEL" }) });
    const response = await s.get();
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("PRIVATE_SENTINEL");
    expect(s.calls).toEqual([]);
  });
  it("fails unknown declared operations closed", async () => {
    const s = await serve(await project({ routes: [route({ authorize: { method: "GET", path: "/unknown" } })] }));
    expect((await s.get()).status).toBe(403);
    expect(s.calls).toEqual([]);
  });
  it("short-circuits without calling later middleware or handler", async () => {
    const s = await serve(await project({ routes: [route()], middleware: [middleware("stop"), middleware("second")] }));
    expect(await (await s.get()).text()).toBe("stopped");
    expect(s.calls).toEqual(["stop"]);
  });
  it.each(["twice", "swallowed", "unawaited"])("refuses %s next calls even if user code catches the error", async name => {
    const s = await serve(await project({ routes: [route()], middleware: [middleware(name)] }));
    expect((await s.get()).status).toBe(500);
    expect(s.calls).toEqual(["handler"]);
  });
  it("leaves health and docs unwrapped but wraps admitted Studio API routes", async () => {
    const s = await serve(await project({ routes: [route()], middleware: [middleware("first")] }));
    expect((await fetch(s.url + "/health")).status).toBe(200);
    expect(await (await fetch(s.url + "/docs")).text()).toBe("builtin");
    expect(await (await s.get("/studio/v1/info")).text()).toBe("builtin");
    expect(s.calls).toEqual(["first:in", "first:out"]);
    expect(s.upstreamCalls).toEqual(["/docs", "/studio/v1/info"]);
  });
  it("bounds request bytes before middleware, including chunked requests", async () => {
    const s = await serve(await project({ routes: [route({ method: "POST" })], middleware: [middleware("first")] }));
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("x".repeat(1048577))); c.close(); } });
    const response = await s.get(undefined, { method: "POST", body, duplex: "half" } as RequestInit);
    expect(response.status).toBe(413);
    expect(s.calls).toEqual([]);
  });
  it("accepts exactly 1 MiB and refuses oversized responses before sending headers", async () => {
    const s = await serve(await project({ routes: [route({ export: "exact" }), route({ path: "/custom/huge", export: "huge" })] }));
    expect((await (await s.get()).arrayBuffer()).byteLength).toBe(1048576);
    const response = await s.get("/custom/huge");
    expect(response.status).toBe(500);
    expect((await response.text()).length).toBeLessThan(200);
  });
  it("returns fixed errors and owns response CORS/cookie/hop-by-hop headers", async () => {
    const s = await serve(await project({ routes: [route({ export: "broken" }), route({ path: "/custom/headers", export: "unsafe" })] }));
    const error = await s.get();
    expect(error.status).toBe(500);
    expect(await error.text()).not.toContain("PRIVATE_SENTINEL");
    const response = await s.get("/custom/headers", { headers: { origin: "https://allowed.example" } });
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("authorization")).toBeNull();
    expect(response.headers.get("connection")).not.toBe("upgrade");
  });
  it("blocks mutations during drain, including drain beginning inside authorization", async () => {
    const root = await project({ routes: [route({ method: "POST" }), route()] });
    const s = await serve(root);
    s.drain();
    expect((await s.get(undefined, { method: "POST", body: "x" })).status).toBe(503);
    expect(s.calls).toEqual([]);
    expect((await s.get()).status).toBe(200);
    const t = await serve(await project({ routes: [route({ method: "POST" })] }), {
      "server:read": () => { t.drain(); return { allow: true }; } });
    expect((await t.get(undefined, { method: "POST", body: "x" })).status).toBe(503);
    expect(t.calls).toEqual([]);
  });
  it("keeps module state separate between different project roots", async () => {
    const a = await serve(await project());
    const b = await serve(await project());
    await a.get();
    expect(a.calls).toEqual(["handler"]);
    expect(b.calls).toEqual([]);
  });
  it.each(["/health", "/docs", "/studio/v1/info", "/mcp", "/custom/a%2fb", "/custom/a\\b", "/custom/a?x", "/custom/a#x", "/custom/a/../b", "/custom//x", "/custom/:id", "/custom/*", "/custom/" + String.fromCharCode(0x212a)])("rejects nonliteral/reserved route %s before any imports", async pathname => {
    const root = await project({ routes: [route(), route({ path: pathname })] });
    const marker = path.join(root, "imported");
    await writeFile(path.join(root, "routes.mjs"), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes'); export const handler = () => new Response('x');`);
    await expect(createCustomMount(root)).rejects.toThrow("Invalid custom HTTP configuration");
    expect(existsSync(marker)).toBe(false);
  });
  it.each(["OPTIONS", "TRACE", "CONNECT", "get"])("rejects unsupported method %s", async method => {
    await expect(createCustomMount(await project({ routes: [route({ method })] }))).rejects.toThrow("Invalid custom HTTP configuration");
  });
  it.each(["../outside.mjs", "/tmp/outside.mjs", "file:///tmp/outside.mjs", "https://invalid.example/x.mjs", "bare-package", "./a/../../x.mjs"])("rejects module reference %s", async module => {
    await expect(createCustomMount(await project({ routes: [route({ module })] }))).rejects.toThrow("Invalid custom HTTP configuration");
  });
  it("checks every real path before importing any module, including middleware symlinks", async () => {
    const root = await project();
    const outside = await project();
    const marker = path.join(root, "imported");
    await writeFile(path.join(root, "routes.mjs"), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes'); export const handler = () => new Response('x');`);
    await symlink(path.join(outside, "routes.mjs"), path.join(root, "link.mjs"));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: { routes: [route()], middleware: [{ module: "./link.mjs", export: "first" }] } }));
    await expect(createCustomMount(root)).rejects.toThrow("Invalid custom HTTP configuration");
    expect(existsSync(marker)).toBe(false);
  });
  it.each([{ routes: [route(), route()] }, { routes: [route({ export: "missing" })] }, { routes: [route({ public: true })] }, { routes: [route({ authorize: null })] }, { routes: [route()], middleware: [{}] }])("refuses invalid declarations with fixed startup errors", async http => {
    await expect(createCustomMount(await project(http))).rejects.toThrow(/^Invalid custom HTTP configuration$/);
  });
  it.each([
    ["authorize", undefined], ["method", { path: "/studio/v1/info" }], ["path", { method: "GET" }]
  ])("requires the ordinary authorization %s field at startup without invoking handlers", async (_field, authorize) => {
    const root = await project({ routes: [route({ authorize })] });
    await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
  });
  it("accepts ordinary own authorization data at startup without invoking handlers", async () => {
    const root = await project({ routes: [route({ authorize: { method: "GET", path: "/studio/v1/info" } })] });
    const mount = await createCustomMount(root);
    expect(mount.name).toBe("custom");
    const loaded = await importUserModule("./routes.mjs", root);
    expect(loaded.calls).toEqual([]);
  });
  it("does not accidentally admit raw encoded paths without a token", async () => {
    const s = await serve(await project());
    expect(await raw(s.url, "/custom/%65cho")).toBe(401);
  });
  it.each(["POST", "PUT", "PATCH", "DELETE"])("accepts exact request limit for %s", async method => {
    const s = await serve(await project({ routes: [route({ method, export: "size" })] }));
    const response = await s.get(undefined, { method, body: "x".repeat(1048576) });
    expect(response.status).toBe(200);
    expect(await response.json()).toBe(1048576);
    expect(s.calls).toEqual(["handler"]);
  });
  it("serves explicit HEAD without sending its response body", async () => {
    const s = await serve(await project({ routes: [route({ method: "HEAD" })] }));
    const response = await s.get(undefined, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(s.calls).toEqual(["handler"]);
  });
  it.each(["invalidResponse", "credential", "credentialHeader"])("does not forward %s", async name => {
    const s = await serve(await project({ routes: [route({ export: name })] }));
    const response = await s.get();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("PRIVATE");
  });
  it("refuses raw path normalization and query aliases before user code", async () => {
    const s = await serve(await project());
    expect(await raw(s.url, "/custom/a/../echo", s.token)).toBe(400);
    expect(await raw(s.url, "/custom/echo?x=1", s.token)).toBe(400);
    expect(s.calls).toEqual([]);
  });
  it.each([{ routes: null }, { middleware: null }, { middleware: {} }, { extra: true }])("validates HTTP shape", async http => {
    await expect(createCustomMount(await project(http))).rejects.toThrow(/^Invalid custom HTTP configuration$/);
  });
  it("does not echo an import failure or accept a non-function export", async () => {
    await expect(createCustomMount(await project(undefined, "throw new Error('PRIVATE_SENTINEL')"))).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    await expect(createCustomMount(await project(undefined, "export const handler = 123"))).rejects.toThrow(/^Invalid custom HTTP configuration$/);
  });
  it("loads manifest routes through startAgentServer (registration integration)", async () => {
    const root = await project();
    await mkdir(path.join(root, "state"));
    const token = mintServeToken();
    const server = await startAgentServer({ projectPath: root, token, port: 0, storePath: path.join(root, "state", "runs.sqlite") });
    closers.push(() => server.close());
    expect((await fetch(server.url + "/custom/echo", { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  });
});

const app = (extra: Record<string, unknown> = {}) => ({ prefix: "/apps/billing/", module: "./routes.mjs", export: "application", authorize: operation, ...extra });
const appSource = source + `
export async function application(req) {
  calls.push('application');
  return Response.json({ url: req.url, method: req.method, body: await req.text(), headers: Object.fromEntries(req.headers), args: arguments.length });
}
export function applicationHeaders() {
  return new Response('created', { status: 201, headers: {
    'content-type': 'text/plain', 'location': '/apps/billing/receipt?paid=1', 'etag': '"receipt-1"',
    'x-app-id': 'billing', 'cache-control': 'private, max-age=60', 'vary': 'accept',
    'set-cookie': 'session=hidden', 'connection': 'x-internal', 'x-internal': 'hidden',
    'keep-alive': 'timeout=1', 'transfer-encoding': 'chunked', 'upgrade': 'websocket',
    'te': 'trailers', 'trailer': 'x-checksum', 'proxy-authenticate': 'Basic', 'proxy-authorization': 'Basic hidden',
    'access-control-allow-origin': '*', 'access-control-expose-headers': '*', 'www-authenticate': 'Basic',
    'content-length': '999', 'x-content-type-options': 'invalid'
  } });
}
export function applicationSecret(req) {
  return new Response('ok', { headers: { [new URL(req.url).searchParams.get('header') || 'x-app-secret']: 'PRIVATE_UPSTREAM_SENTINEL' } });
}
export async function applicationEcho(req) { return new Response(await req.text()); }
`;

describe("custom project application mounts", () => {
  it("accepts a configured Fetch application mount", async () => {
    const root = await project({ mounts: [app()] }, appSource);
    // Assertion-based RED: the base rejects http.mounts during startup.
    await expect(createCustomMount(root)).resolves.toMatchObject({ name: "custom" });
  });
  it.each(["/apps/billing", "/apps/billing/", "/apps/billing/invoices/42?tag=a%2Fb&tag=c+ d".replace(" ", "%20"), "/apps/billing?empty=&encoded=%23"])("preserves the full path and query for %s", async pathname => {
    const s = await serve(await project({ mounts: [app()] }, appSource));
    const response = await s.get(pathname);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ url: `http://custom.invalid${pathname}`, method: "GET", args: 1, body: "" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(s.upstreamCalls).toEqual([]);
  });
  it.each(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])("matches %s without separate method declarations", async method => {
    const s = await serve(await project({ mounts: [app()] }, appSource));
    const body = ["GET", "HEAD"].includes(method) ? undefined : "payload";
    const response = await s.get("/apps/billing/child?x=1", { method, body });
    expect(response.status).toBe(200);
    if (method === "HEAD") expect(await response.text()).toBe("");
    else expect(await response.json()).toMatchObject({ method, body: body ?? "" });
    expect(s.calls).toEqual(["application"]);
  });
  it("keeps segment boundaries, separate mounts and exact routes distinct", async () => {
    const root = await project({ mounts: [app(), app({ prefix: "/apps/billing-v2/", export: "stop" })], routes: [route()] }, appSource);
    const mount = await createCustomMount(root);
    for (const pathname of ["/apps", "/apps/billing-extra", "/apps/billingish/child"]) {
      expect(mount.matches({ method: "GET", pathname, studioPage: true })).toBe(false);
    }
    for (const method of ["OPTIONS", "TRACE", "CONNECT", "get"]) {
      expect(mount.matches({ method, pathname: "/apps/billing/", studioPage: false })).toBe(false);
    }
    const s = await serve(root);
    expect(await (await s.get("/apps/billing-v2/child")).text()).toBe("stopped");
    expect((await s.get("/custom/echo")).status).toBe(200);
    expect(s.calls).toEqual(["stop", "handler"]);
  });
  it.each([
    "/studio/", "/studio/v1/", "/health/", "/metrics/", "/metrics/runtime/", "/mcp/", "/a2a/",
    "/docs/", "/openapi/", "/threads/", "/runs/", "/crons/", "/store/", "/assistants/", "/assets/", "/index.html/",
    "/", "apps/billing/", "/apps/billing", "/apps//billing/", "/apps/../billing/", "/apps/./billing/",
    "/apps/%62illing/", "/apps/:id/", "/apps/*/", "/apps/billing/?x=1", "/apps/billing/#x", "/apps/a\\b/"
  ])("rejects reserved or nonliteral prefix %s before importing user modules", async prefix => {
    const root = await project({ mounts: [app({ prefix })] }, appSource);
    const marker = path.join(root, "imported");
    await writeFile(path.join(root, "routes.mjs"), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes'); export const application = () => new Response('x');`);
    await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    expect(existsSync(marker)).toBe(false);
  });
  it.each([
    { mounts: [app(), app()] },
    { mounts: [app(), app({ prefix: "/apps/" })] },
    { mounts: [app({ prefix: "/apps/" }), app()] },
    { mounts: [app({ prefix: "/custom/echo/" })], routes: [route()] },
    { mounts: [app({ prefix: "/custom/" })], routes: [route()] },
    { mounts: [app({ prefix: "/custom/echo/" })], routes: [route({ path: "/custom/echo/child", method: "POST" })] },
    { mounts: null }, { mounts: {} }, { mounts: [null] },
    { mounts: [app({ method: "GET" })] }, { mounts: [app({ prefix: null })] },
    { mounts: [app({ authorize: undefined })] }, { mounts: [app({ authorize: { method: "GET" } })] },
    { mounts: [app({ authorize: { path: "/studio/v1/info" } })] },
    { mounts: [app({ authorize: { ...operation, extra: true } })] },
    { mounts: [app({ module: "../outside.mjs" })] }, { mounts: [app({ export: "missing" })] }
  ])("rejects overlapping or invalid mount declarations", async http => {
    await expect(createCustomMount(await project(http, appSource))).rejects.toThrow(/^Invalid custom HTTP configuration$/);
  });
  it("forwards application headers but removes credentials, forwarding and hop-by-hop headers", async () => {
    const s = await serve(await project({ mounts: [app()] }, appSource));
    const received = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(s.url + "/apps/billing/", { method: "POST", headers: {
        authorization: `Bearer ${s.token}`, cookie: "session=hidden", "proxy-authorization": "Basic hidden", host: "caller.invalid",
        connection: "close, x-internal", "x-internal": "hidden", "keep-alive": "timeout=1", "transfer-encoding": "chunked",
        upgrade: "websocket", te: "trailers", trailer: "x-checksum", "x-forwarded-for": "192.0.2.1", "x-forwarded-custom": "hidden",
        accept: "application/json", "content-type": "text/plain", "x-app-id": "billing", "idempotency-key": "receipt-1"
      } }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      });
      req.on("error", reject);
      req.end("payload");
    });
    expect(received.status).toBe(200);
    expect(JSON.parse(received.body)).toMatchObject({ body: "payload", headers: {
      accept: "application/json", "content-type": "text/plain", "x-app-id": "billing", "idempotency-key": "receipt-1"
    } });
    expect(Object.keys(JSON.parse(received.body).headers).sort()).toEqual(["accept", "content-type", "idempotency-key", "x-app-id"]);
  });
  it("passes response status and application headers while retaining front-owned headers", async () => {
    const s = await serve(await project({ mounts: [app({ export: "applicationHeaders" })] }, appSource));
    const response = await s.get("/apps/billing/", { headers: { origin: "https://allowed.example" } });
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("created");
    expect(response.headers.get("location")).toBe("/apps/billing/receipt?paid=1");
    expect(response.headers.get("etag")).toBe('"receipt-1"');
    expect(response.headers.get("x-app-id")).toBe("billing");
    expect(response.headers.get("cache-control")).toBe("private, max-age=60");
    expect(response.headers.get("content-length")).toBe("7");
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    expect(response.headers.get("access-control-expose-headers")).not.toBe("*");
    expect(response.headers.get("vary")?.toLowerCase()).toContain("origin");
    expect(response.headers.get("vary")?.toLowerCase()).toContain("accept");
    for (const header of ["set-cookie", "x-internal", "transfer-encoding", "upgrade", "te", "trailer", "proxy-authenticate", "proxy-authorization", "www-authenticate"]) {
      expect(response.headers.get(header), header).toBeNull();
    }
    expect(response.headers.get("connection")).not.toBe("x-internal");
    expect(response.headers.get("keep-alive")).not.toBe("timeout=1");
  });
  it.each(["x-app-secret", "location", "set-cookie"])("refuses upstream-token-bearing %s before sending a response", async header => {
    const s = await serve(await project({ mounts: [app({ export: "applicationSecret" })] }, appSource));
    const response = await s.get(`/apps/billing/?header=${header}`);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("PRIVATE_UPSTREAM_SENTINEL");
    expect(JSON.stringify([...response.headers])).not.toContain("PRIVATE_UPSTREAM_SENTINEL");
  });
  it("refuses a deployment token in the buffered response", async () => {
    const s = await serve(await project({ mounts: [app({ export: "applicationEcho" })] }, appSource));
    const response = await s.get("/apps/billing/", { method: "POST", body: s.token });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(s.token);
  });
  it("checks authentication and origins before declared authorization or application code", async () => {
    let asked = 0;
    const s = await serve(await project({ mounts: [app()], middleware: [middleware("first")] }, appSource), {
      "server:read": () => { asked++; return { allow: true }; }
    });
    expect((await fetch(s.url + "/apps/billing/")).status).toBe(401);
    expect((await s.get("/apps/billing/", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await s.get("/apps/billing/", { headers: { origin: "https://denied.example" } })).status).toBe(403);
    expect(asked).toBe(0);
    expect(s.calls).toEqual([]);
  });
  it.each([403, 404] as const)("enforces declared denial %s before mounted middleware or handler", async status => {
    const s = await serve(await project({ mounts: [app()], middleware: [middleware("first")] }, appSource), {
      "server:read": () => ({ allow: false, status, reason: "PRIVATE_SENTINEL" })
    });
    const response = await s.get("/apps/billing/?x=1");
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("PRIVATE_SENTINEL");
    expect(s.calls).toEqual([]);
  });
  it("uses each mount's own declared operation and wraps only custom requests", async () => {
    const s = await serve(await project({ mounts: [app(), app({ prefix: "/apps/other/", authorize: { method: "GET", path: "/unknown" } })],
      routes: [route()], middleware: [middleware("first"), middleware("second")] }, appSource));
    expect((await s.get("/apps/other/")).status).toBe(403);
    expect(s.calls).toEqual([]);
    expect((await s.get("/apps/billing/?x=1")).status).toBe(200);
    expect(s.calls).toEqual(["first:in", "second:in", "application", "second:out", "first:out"]);
    expect((await s.get("/custom/echo?x=1")).status).toBe(400);
    expect((await fetch(s.url + "/health")).status).toBe(200);
    expect(await (await fetch(s.url + "/docs")).text()).toBe("builtin");
    expect(s.calls).toHaveLength(5);
  });
  it("retains body limits, generic failures and read-only draining for mounts", async () => {
    const s = await serve(await project({ mounts: [app()], middleware: [middleware("first")] }, appSource));
    expect((await s.get("/apps/billing/", { method: "POST", body: "x".repeat(1048577) })).status).toBe(413);
    expect(s.calls).toEqual([]);
    s.drain();
    expect((await s.get("/apps/billing/", { method: "POST", body: "x" })).status).toBe(503);
    expect(s.calls).toEqual([]);
    expect((await s.get("/apps/billing/")).status).toBe(200);
    for (const name of ["huge", "broken", "invalidResponse", "credential"]) {
      const t = await serve(await project({ mounts: [app({ export: name })] }, appSource));
      const response = await t.get("/apps/billing/");
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("PRIVATE");
    }
    const t = await serve(await project({ mounts: [app({ export: "exact" })] }, appSource));
    expect((await (await t.get("/apps/billing/")).arrayBuffer()).byteLength).toBe(1048576);
  });
  it("retains raw path checks while allowing query data", async () => {
    const s = await serve(await project({ mounts: [app()] }, appSource));
    expect(await raw(s.url, "/apps/other/../billing/?x=1", s.token)).toBe(400);
    expect(s.calls).toEqual([]);
    expect(await raw(s.url, "/apps/billing/?path=%2Fapps%2Fother", s.token)).toBe(200);
  });
});

const builtinSource = appSource + `
export const snapshots = [], responses = [];
export let lateNext;
export async function observe(req, next) {
  calls.push('observe:in');
  snapshots.push({ method: req.method, url: req.url, headers: Object.fromEntries(req.headers),
    body: req.body, args: arguments.length, request: req instanceof Request,
    privateContext: ['req','res','upstream','token','principal','authorize','context'].some(k => k in req) });
  req.headers.set('authorization', 'Bearer mutated');
  req.headers.set('x-app-id', 'mutated');
  const response = await next();
  responses.push({ status: response.status, headers: Object.fromEntries(response.headers), body: response.body });
  calls.push('observe:out');
  response.headers.set('x-after-next', 'ignored');
  return new Response('replacement ignored', { status: 418 });
}
export async function guardedNext(req, next) {
  const response = await next();
  try { await next(); calls.push('twice:accepted'); } catch { calls.push('twice:rejected'); }
  lateNext = next;
  return response;
}
export function lateStop(req, next) { lateNext = next; return new Response('stopped'); }
export function requestCredential(req) { return new Response(new URL(req.url).searchParams.get('credential')); }
`;

// Dedicated upstream only where serve()'s fixed "builtin" reply cannot express the contract.
async function builtinUpstream(root: string,
  respond: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
  extra: ServeMount[] = [], studioPage = false) {
  const custom = await createCustomMount(root);
  const upstreamCalls: string[] = [];
  const port = await listen(createServer((req, res) => { upstreamCalls.push(req.url!); respond(req, res); }));
  const token = mintServeToken();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
    upstream: { host: "127.0.0.1", port, token: "PRIVATE_UPSTREAM_SENTINEL" },
    origins: new ServeOriginPolicy([]), studioPage,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, mounts: [custom, ...extra, ...SERVE_MOUNTS] });
  closers.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}`;
  const loaded = await importUserModule("./routes.mjs", root);
  const get = (pathname = "/studio/v1/info") => fetch(url + pathname, { headers: { authorization: `Bearer ${token}` } });
  return { get, loaded, upstreamCalls };
}

describe("middleware around admitted built-ins", () => {
  it("rejects missing/wrong tokens and refused origins before middleware or upstream dispatch", async () => {
    let authorized = 0;
    const s = await serve(await project({ middleware: [middleware("first")] }), {
      "server:read": () => { authorized++; return { allow: true }; } });
    expect((await fetch(s.url + "/studio/v1/info")).status).toBe(401);
    expect((await s.get("/studio/v1/info", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await s.get("/studio/v1/info", { headers: { origin: "https://denied.example" } })).status).toBe(403);
    expect(authorized).toBe(0);
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it.each([403, 404] as const)("enforces built-in authorization denial %s before middleware", async status => {
    const s = await serve(await project({ middleware: [middleware("first")] }), {
      "server:read": () => ({ allow: false, status, reason: "denied" }) });
    expect((await s.get("/studio/v1/info")).status).toBe(status);
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it("refuses run starts during drain before middleware and dispatch", async () => {
    const s = await serve(await project({ middleware: [middleware("first")] }));
    s.drain();
    expect((await s.get("/studio/v1/runs", { method: "POST", body: "{}" })).status).toBe(503);
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it("runs in declaration order once and keeps the built-in body despite a replacement response", async () => {
    const root = await project({ middleware: [middleware("first"), middleware("observe"), middleware("second")] }, builtinSource);
    const s = await serve(root);
    const response = await s.get("/studio/v1/info");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("builtin");
    expect(response.headers.get("x-after-next")).toBeNull();
    expect(s.upstreamCalls).toEqual(["/studio/v1/info"]);
    expect(s.calls).toEqual(["first:in", "observe:in", "second:in", "second:out", "observe:out", "first:out"]);
    const loaded = await importUserModule("./routes.mjs", root);
    expect(loaded.responses).toEqual([{ status: 200, headers: expect.objectContaining({ "content-length": "7" }), body: null }]);
  });
  it("short-circuits POST before dispatch and uses the mount response header filter", async () => {
    const root = await project({ middleware: [middleware("applicationHeaders"), middleware("second")] }, builtinSource);
    const s = await serve(root);
    const response = await s.get("/studio/v1/runs", { method: "POST", body: "unused inbound body", headers: { origin: "https://allowed.example" } });
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("created");
    expect(response.headers.get("location")).toBe("/apps/billing/receipt?paid=1");
    expect(response.headers.get("etag")).toBe('"receipt-1"');
    expect(response.headers.get("content-length")).toBe("7");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    for (const name of ["set-cookie", "www-authenticate", "x-internal", "proxy-authorization"]) {
      expect(response.headers.get(name)).toBeNull();
    }
    // The front owns CORS: the application's "*" is withheld, the front's own expose list remains.
    expect(response.headers.get("access-control-expose-headers")).not.toBe("*");
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual([]);
    expect((await s.get("/health")).status).toBe(200);
  });
  it.each(["broken", "huge", "credential", "credentialHeader", "applicationSecret", "invalidResponse"])("returns a generic 500 for %s before dispatch", async name => {
    const s = await serve(await project({ middleware: [middleware(name)] }, builtinSource));
    const response = await s.get("/studio/v1/info");
    expect(response.status).toBe(500);
    expect(await response.text()).toBe('{"error":{"code":"custom_http_error","message":"Custom HTTP request failed"}}');
    expect(s.upstreamCalls).toEqual([]);
  });
  it("accepts exactly 1 MiB and scans short-circuit responses for the incoming token", async () => {
    const s = await serve(await project({ middleware: [middleware("exact")] }));
    expect((await (await s.get("/studio/v1/info")).arrayBuffer()).byteLength).toBe(1048576);
    expect(s.upstreamCalls).toEqual([]);
    const t = await serve(await project({ middleware: [middleware("requestCredential")] }, builtinSource));
    const response = await t.get("/studio/v1/info?credential=" + encodeURIComponent(t.token));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(t.token);
    expect(t.upstreamCalls).toEqual([]);
  });
  it("rejects a second and late next call without dispatching a second time", async () => {
    const root = await project({ middleware: [middleware("guardedNext")] }, builtinSource);
    const s = await serve(root);
    expect(await (await s.get("/studio/v1/info")).text()).toBe("builtin");
    expect(s.calls).toEqual(["twice:rejected"]);
    const loaded = await importUserModule("./routes.mjs", root);
    expect(typeof loaded.lateNext).toBe("function");
    await expect(loaded.lateNext()).rejects.toThrow();
    expect(s.upstreamCalls).toEqual(["/studio/v1/info"]);
  });
  it("closes next even when middleware short-circuits", async () => {
    const root = await project({ middleware: [middleware("lateStop")] }, builtinSource);
    const s = await serve(root);
    expect(await (await s.get("/studio/v1/info")).text()).toBe("stopped");
    const loaded = await importUserModule("./routes.mjs", root);
    expect(typeof loaded.lateNext).toBe("function");
    await expect(loaded.lateNext()).rejects.toThrow();
    expect(s.upstreamCalls).toEqual([]);
  });
  it("passes a bodyless sanitized snapshot without allowing request mutations to redirect dispatch", async () => {
    const root = await project({ middleware: [middleware("observe")] }, builtinSource);
    const s = await serve(root);
    const pathname = "/studio/v1/runs?tag=a%2Fb&tag=c+z";
    expect(await (await s.get(pathname, { method: "POST", body: "PRIVATE_BODY", headers: {
      cookie: "PRIVATE_COOKIE", "proxy-authorization": "PRIVATE_PROXY", "x-forwarded-for": "PRIVATE_FORWARD",
      "x-forwarded-custom": "PRIVATE_FORWARD", accept: "application/json", "content-type": "text/plain", "x-app-id": "original"
    } })).text()).toBe("builtin");
    const loaded = await importUserModule("./routes.mjs", root);
    expect(loaded.snapshots).toEqual([expect.objectContaining({ method: "POST", url: `http://custom.invalid${pathname}`,
      body: null, args: 2, request: true, privateContext: false, headers: expect.objectContaining({
        accept: "application/json", "content-type": "text/plain", "x-app-id": "original"
      }) })]);
    const headers = loaded.snapshots[0].headers;
    for (const name of ["authorization", "cookie", "proxy-authorization", "host", "connection", "x-forwarded-for", "x-forwarded-custom"]) {
      expect(headers).not.toHaveProperty(name);
    }
    expect(JSON.stringify(loaded.snapshots)).not.toContain("PRIVATE");
    expect(JSON.stringify(loaded.snapshots)).not.toContain(s.token);
    expect(s.upstreamCalls).toEqual([pathname]);
  });
  it("leaves custom routes and mounts with exactly their existing single middleware chain", async () => {
    const s = await serve(await project({ routes: [route()], mounts: [app()], middleware: [middleware("first"), middleware("second")] }, appSource));
    expect((await s.get()).status).toBe(200);
    expect((await s.get("/apps/billing/item")).status).toBe(200);
    expect(s.calls).toEqual(["first:in", "second:in", "handler", "second:out", "first:out",
      "first:in", "second:in", "application", "second:out", "first:out"]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it("leaves public health and allowed preflight unwrapped", async () => {
    const s = await serve(await project({ middleware: [middleware("stop")] }));
    expect((await fetch(s.url + "/health", { headers: { origin: "https://denied.example" } })).status).toBe(200);
    expect((await fetch(s.url + "/studio/v1/info", { method: "OPTIONS", headers: {
      origin: "https://allowed.example", "access-control-request-method": "GET"
    } })).status).toBe(204);
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it("installs no wrapper when no middleware is declared", async () => {
    const root = await project();
    expect(await createCustomMount(root)).not.toHaveProperty("wrapBuiltin");
    const s = await serve(root);
    expect(await (await s.get("/studio/v1/info")).text()).toBe("builtin");
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual(["/studio/v1/info"]);
  });
  it("captures the upstream's real non-default status and explicit headers", async () => {
    const root = await project({ middleware: [middleware("observe")] }, builtinSource);
    const s = await builtinUpstream(root, (_req, res) => { res.writeHead(207, { "x-builtin-id": "real" }); res.end("unaltered"); });
    const response = await s.get();
    expect(response.status).toBe(207);
    expect(await response.text()).toBe("unaltered");
    expect(s.loaded.responses).toEqual([{ status: 207, headers: expect.objectContaining({ "x-builtin-id": "real" }), body: null }]);
    expect(s.upstreamCalls).toEqual(["/studio/v1/info"]);
  });
  it("captures implicit headers on this response instance", async () => {
    const root = await project({ middleware: [middleware("observe")] }, builtinSource);
    let dispatched = 0;
    const s = await builtinUpstream(root, (_req, res) => res.end("unused"), [{ name: "studio", matches: () => true,
      access: () => "token", handle: ({ res }) => { dispatched++; res.statusCode = 202; res.setHeader("x-implicit", "yes"); res.end("implicit"); } }]);
    expect(await (await s.get()).text()).toBe("implicit");
    expect(dispatched).toBe(1);
    expect(s.loaded.responses).toEqual([{ status: 202, headers: { "x-implicit": "yes" }, body: null }]);
  });
  it("does not wrap open Studio pages or assets even with a valid token", async () => {
    const root = await project({ middleware: [middleware("stop")] });
    const s = await builtinUpstream(root, (_req, res) => res.end("open"), [], true);
    for (const pathname of ["/", "/assets/app.js", "/docs", "/studio/v1/openapi.json"]) {
      expect(await (await s.get(pathname)).text()).toBe("open");
    }
    expect(s.loaded.calls).toEqual([]);
  });
  it("streams the first SSE chunk before upstream ends and resolves next at header commitment", async () => {
    const root = await project({ middleware: [middleware("observe")] }, builtinSource);
    let ended = false;
    let finish = () => {};
    const s = await builtinUpstream(root, (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-stream": "live" });
      res.write("data: first\n\n");
      finish = () => { ended = true; res.end("data: last\n\n"); };
    });
    const timer = setTimeout(() => finish(), 3000);
    try {
      const response = await s.get();
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
      expect(ended).toBe(false);
      expect(s.loaded.responses).toEqual([{ status: 200, headers: expect.objectContaining({ "x-stream": "live" }), body: null }]);
      finish();
      let rest = "";
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; rest += new TextDecoder().decode(chunk.value); }
      expect(rest).toBe("data: last\n\n");
      expect(s.upstreamCalls).toEqual(["/studio/v1/info"]);
    } finally { clearTimeout(timer); if (!ended) finish(); }
  });
});


describe("Studio-only middleware dispatch ownership", () => {
  it.each([false, true])("leaves metrics authorization in its mount without invoking middleware (allow=%s)", async allow => {
    let authorized = 0;
    const s = await serve(await project({ middleware: [middleware("stop")] }), {
      "metrics:read": () => { authorized++; return allow ? { allow: true } : { allow: false, status: 403, reason: "denied" }; }
    });
    const response = await s.get("/metrics/runtime", { headers: { accept: "application/json" } });
    expect(response.status).toBe(allow ? 200 : 403);
    await response.json();
    expect(authorized).toBe(1);
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it.each([["/mcp", 405], ["/a2a", 404]] as const)("reaches the %s mount without invoking middleware", async (pathname, status) => {
    const s = await serve(await project({ middleware: [middleware("stop")] }));
    const response = await s.get(pathname);
    expect(response.status).toBe(status);
    await response.json();
    expect(s.calls).toEqual([]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it.each(["throwAfterNext", "rejectAfterNext", "invalidAfterNext"])("preserves the delayed upstream response after %s and keeps serving", async name => {
    const root = await project({ middleware: [middleware(name)] }, builtinSource + `
export function throwAfterNext(req, next) { calls.push('next'); void next(); throw new Error('PRIVATE_SENTINEL'); }
export async function rejectAfterNext(req, next) { calls.push('next'); void next(); throw new Error('PRIVATE_SENTINEL'); }
export function invalidAfterNext(req, next) { calls.push('next'); void next(); return null; }
`);
    let arrived!: () => void;
    const upstreamStarted = new Promise<void>(resolve => { arrived = resolve; });
    let release = () => {};
    let replies = 0;
    const s = await builtinUpstream(root, (_req, res) => {
      const reply = () => { res.writeHead(207, { "x-builtin-id": "delayed" }); res.end("unaltered"); };
      if (replies++ === 0) { release = reply; arrived(); }
      else reply();
    });
    const pending = s.get();
    await upstreamStarted;
    release();
    const response = await pending;
    expect(response.status).toBe(207);
    expect(response.headers.get("x-builtin-id")).toBe("delayed");
    expect(await response.text()).toBe("unaltered");
    // Vitest also fails this test on uncaught errors, including ERR_HTTP_HEADERS_SENT.
    const following = await s.get();
    expect(following.status).toBe(207);
    expect(following.headers.get("x-builtin-id")).toBe("delayed");
    expect(await following.text()).toBe("unaltered");
    expect(s.loaded.calls).toEqual(["next", "next"]);
    expect(s.upstreamCalls).toEqual(["/studio/v1/info", "/studio/v1/info"]);
    expect(replies).toBe(2);
  });
  it("settles a gated inner middleware before an outer failure answers, without dispatching", async () => {
    const root = await project({ middleware: [middleware("outerThrows"), middleware("innerGated")] }, builtinSource + `
let releaseGate;
const gate = new Promise(resolve => { releaseGate = resolve; });
export function openGate() { releaseGate(); }
export function outerThrows(req, next) { calls.push('outer'); void next(); throw new Error('PRIVATE_SENTINEL'); }
export async function innerGated(req, next) {
  calls.push('inner');
  await gate;
  calls.push('inner:next');
  try { return await next(); } catch { calls.push('inner:rejected'); return new Response('inner'); }
}
`);
    const s = await serve(root);
    const loaded = await importUserModule("./routes.mjs", root);
    const pending = s.get("/studio/v1/info");
    for (let i = 0; i < 200 && !s.calls.includes("inner"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(s.calls).toContain("inner");
    loaded.openGate();
    const response = await pending;
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("PRIVATE_SENTINEL");
    for (let i = 0; i < 200 && !s.calls.includes("inner:next"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(s.upstreamCalls).toEqual([]);
    expect(s.calls).toEqual(["outer", "inner", "inner:next", "inner:rejected"]);
    // Vitest also fails on an uncaught ERR_HTTP_HEADERS_SENT from a late dispatch.
    expect((await s.get("/studio/v1/info")).status).toBe(500);
    expect(s.upstreamCalls).toEqual([]);
  });
  it.each([["Studio", "/studio/v1/info"], ["custom route", "/custom/echo"]] as const)("answers 500 promptly for a %s while an inner middleware never settles", async (_kind, pathname) => {
    const root = await project({ routes: [route()], middleware: [middleware("outerThrowsPending"), middleware("innerNever")] }, builtinSource + `
export function outerThrowsPending(req, next) { calls.push('outer'); void next(); throw new Error('PRIVATE_SENTINEL'); }
export async function innerNever(req, next) { calls.push('inner'); await new Promise(() => {}); return next(); }
`);
    const s = await serve(root);
    const response = await Promise.race([s.get(pathname),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no response while the inner middleware is pending")), 2000))]);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("PRIVATE_SENTINEL");
    expect(s.calls).toEqual(["outer", "inner"]);
    expect(s.upstreamCalls).toEqual([]);
  });
  it("closes next synchronously before a queued microtask can dispatch after a short-circuit", async () => {
    const root = await project({ middleware: [middleware("queuedStop")] }, builtinSource + `
export let queuedNext;
export function queuedStop(req, next) {
  calls.push('stop');
  queueMicrotask(() => { queuedNext = next(); void queuedNext.catch(() => { calls.push('queued:rejected'); }); });
  return new Response('stopped');
}
`);
    const s = await serve(root);
    const response = await s.get("/studio/v1/info");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("stopped");
    const loaded = await importUserModule("./routes.mjs", root);
    await expect(loaded.queuedNext).rejects.toThrow();
    expect(s.calls).toEqual(["stop", "queued:rejected"]);
    expect(s.upstreamCalls).toEqual([]);
  });
});

describe("middleware around a built-in that fails before headers", () => {
  const failing = (mode: "throw" | "reject"): ServeMount => ({ name: "studio", matches: () => true, access: () => "token",
    handle: mode === "throw" ? () => { throw new Error("PRIVATE_SENTINEL"); } : async () => { await Promise.resolve(); throw new Error("PRIVATE_SENTINEL"); } });
  const within = async <T>(pending: Promise<T>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([pending, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no response after the built-in failed")), 2000); })]);
    } finally { clearTimeout(timer); }
  };
  it.each([["first", "throw"], ["first", "reject"], ["recoverNext", "throw"], ["recoverNext", "reject"],
    ["pendingAfterNext", "throw"], ["pendingAfterNext", "reject"], ["pendingAfterCatch", "reject"]] as const)(
    "answers a generic 500 promptly when %s wraps a built-in that fails (%s)", async (name, mode) => {
      const root = await project({ middleware: [middleware(name)] }, builtinSource + `
export async function recoverNext(req, next) { calls.push('recover:in'); try { return await next(); } catch { calls.push('recover:caught'); return new Response('fallback'); } }
export function pendingAfterNext(req, next) { calls.push('pending:in'); void next().catch(() => undefined); return new Promise(() => {}); }
export async function pendingAfterCatch(req, next) { try { await next(); } catch { calls.push('pending:caught'); } return new Promise(() => {}); }
`);
      const s = await builtinUpstream(root, (_req, res) => res.end("unused"), [failing(mode)]);
      const response = await within(s.get());
      expect(response.status).toBe(500);
      expect(await within(response.text())).not.toContain("PRIVATE_SENTINEL");
      expect(s.upstreamCalls).toEqual([]);
      const again = await within(s.get());
      expect(again.status).toBe(500);
      await within(again.text());
    });
});
