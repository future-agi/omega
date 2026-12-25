// Cloud-only integration: real uvicorn/Starlette, no mocked process or proxy.
import { existsSync, readFileSync } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { mintServeToken, serveTokenDigest } from "../token.js";
import { createCustomMount } from "./custom.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

type OwnedMount = ServeMount & { close?: () => Promise<void> };
type Inspection = { pid: number; server: [string, number]; root_path: string; path: string; headers: Record<string, string> };
const FIXTURE = fileURLToPath(new URL("../../../../studio-adapter-bridge/fixtures/asgi/app.py", import.meta.url));
const operation = { method: "GET", path: "/studio/v1/info" };
const asgi = (extra: Record<string, unknown> = {}) => ({ prefix: "/python/", asgi: "app:app", authorize: operation, ...extra });
const dirs: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
const recordedFixture = `
# Test-only observations: admission must not reach the app, and rollback must reap every child.
with Path("fixture-pids").open("a") as log:
    log.write(str(os.getpid()) + "\\n")
def recorded(application):
    async def wrapped(scope, receive, send):
        if scope["type"] == "http":
            with Path("fixture-requests").open("a") as log:
                log.write(scope["path"] + "\\n")
            if scope["path"].endswith("/large"):
                await send({"type": "http.response.start", "status": 200, "headers": []})
                await send({"type": "http.response.body", "body": b"x" * 1048577})
                return
            if scope["path"].endswith("/headers"):
                await send({"type": "http.response.start", "status": 201, "headers": [
                    (b"set-cookie", b"private=x"), (b"www-authenticate", b"Basic"),
                    (b"access-control-allow-origin", b"*"), (b"x-fixture", b"kept")]})
                await send({"type": "http.response.body", "body": b"ok"})
                return
        await application(scope, receive, send)
    return wrapped
app = recorded(app)
broken = recorded(broken)
`;

afterEach(async () => {
  try { for (const close of closers.splice(0).reverse()) await close(); }
  finally { await Promise.all(dirs.splice(0).map(root => rm(root, { recursive: true, force: true }))); }
});
async function project(http: unknown = { mounts: [asgi()] }, prerequisite = "ASGI_TEST_VENV") {
  const venv = process.env[prerequisite];
  expect(Boolean(venv), `NOT_RUN: ${prerequisite} must name the prepared cloud venv; absence is not a skipped pass`).toBe(true);
  if (!venv) throw new Error(`NOT_RUN: missing ${prerequisite}`);
  expect(existsSync(path.join(venv, "bin/python")), `${prerequisite} contains Python`).toBe(true);
  // As in custom.test.ts, Vite must be able to import generated JavaScript modules.
  const root = await mkdtemp(path.join(process.cwd(), "omega-custom-asgi-"));
  dirs.push(root);
  await copyFile(FIXTURE, path.join(root, "app.py"));
  await appendFile(path.join(root, "app.py"), recordedFixture);
  await symlink(venv, path.join(root, ".venv"), "dir");
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http }));
  await writeFile(path.join(root, "routes.mjs"), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(path.join(root, "js-imported"))}, 'yes');
export const calls = [];
export const handler = req => { calls.push('handler'); return new Response(new URL(req.url).pathname); };
export async function around(req, next) { calls.push('in'); const response = await next(); calls.push('out'); return response; }
`);
  return root;
}
function requests(root: string): string[] {
  const file = path.join(root, "fixture-requests");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}
function pids(root: string): number[] {
  const file = path.join(root, "fixture-pids");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(Number) : [];
}
function expectGone(pid: number) {
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  let code: string | undefined;
  try { process.kill(pid, 0); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
  expect(code, "the actual Python child is reaped").toBe("ESRCH");
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
function raw(port: number) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/inspect", agent: false }, response => {
      response.resume(); response.on("end", () => resolve(response.statusCode!));
    });
    req.setTimeout(2_000, () => req.destroy(new Error("fixture HTTP deadline")));
    req.on("error", reject); req.end();
  });
}
async function owned(root: string): Promise<OwnedMount> {
  const pending = (createCustomMount as (root: string, dataRoot?: string) => Promise<OwnedMount>)(root, path.join(root, "state"));
  // The base has this module/export: RED is a rejected ASGI configuration assertion, not an import error.
  await expect(pending).resolves.toMatchObject({ name: "custom", close: expect.any(Function) });
  const mount = await pending;
  closers.push(() => mount.close!());
  return mount;
}
async function serve(root: string, auth: ServeAuthHandlers = {}) {
  const mount = await owned(root);
  const upstreamCalls: string[] = [];
  const port = await listen(createServer((req, res) => { upstreamCalls.push(req.url!); res.end("builtin"); }));
  const token = mintServeToken();
  let draining = false;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
    upstream: { host: "127.0.0.1", port, token: "PRIVATE_UPSTREAM_SENTINEL" },
    origins: new ServeOriginPolicy([]), studioPage: false, auth,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => draining, mounts: [mount, ...SERVE_MOUNTS] });
  closers.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}`;
  const get = (pathname: string, init: RequestInit = {}) => fetch(url + pathname, {
    ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  return { get, url, mount, upstreamCalls, drain: () => { draining = true; } };
}
async function composed(root: string) {
  const token = mintServeToken();
  const pending = startAgentServer({ projectPath: root, token, port: 0, storePath: path.join(root, "state/runs.sqlite") });
  await expect(pending).resolves.toMatchObject({ close: expect.any(Function) });
  const server = await pending;
  closers.push(() => server.close());
  return { server, get: (pathname: string) => fetch(server.url + pathname, { headers: { authorization: `Bearer ${token}` } }) };
}

describe("custom Python ASGI mounts on real uvicorn", () => {
  it("preserves GET query, status, headers and binary bytes through the authenticated front", async () => {
    const s = await serve(await project());
    const response = await s.get("/python/query?q=a%2Fb&repeat=1&repeat=2", { headers: { "x-client": "kept" } });
    expect(response.status).toBe(207);
    expect(response.headers.get("x-fixture")).toBe("query");
    expect(response.headers.get("x-client")).toBe("kept");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.concat([
      Buffer.from([0, 128, 255]), Buffer.from("query:q=a%2Fb&repeat=1&repeat=2")
    ]));
    expect(s.upstreamCalls).toEqual([]);
  }, 20_000);

  it("never reaches the app or middleware on missing/wrong tokens or declared denial", async () => {
    const root = await project({ mounts: [asgi()], middleware: [{ module: "./routes.mjs", export: "around" }] });
    let asked = 0;
    const s = await serve(root, { "server:read": () => { asked++; return { allow: false, status: 403 }; } });
    expect((await fetch(s.url + "/python/query")).status).toBe(401);
    expect((await s.get("/python/query", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect(asked).toBe(0);
    expect((await s.get("/python/query")).status).toBe(403);
    expect(asked).toBe(1);
    expect(requests(root)).toEqual([]);
    expect((await importUserModule("./routes.mjs", root)).calls).toEqual([]);
  }, 20_000);

  it("wraps ASGI, Fetch and exact routes once and preserves Studio wrapping", async () => {
    const root = await project({ mounts: [asgi(), { prefix: "/fetch/", module: "./routes.mjs", export: "handler", authorize: operation }],
      routes: [{ method: "GET", path: "/custom/exact", module: "./routes.mjs", export: "handler", authorize: operation }],
      middleware: [{ module: "./routes.mjs", export: "around" }] });
    const s = await serve(root);
    expect((await s.get("/python/state")).status).toBe(200);
    expect(await (await s.get("/fetch/child")).text()).toBe("/fetch/child");
    expect(await (await s.get("/custom/exact")).text()).toBe("/custom/exact");
    expect(await (await s.get("/studio/v1/info")).text()).toBe("builtin");
    expect((await importUserModule("./routes.mjs", root)).calls).toEqual([
      "in", "out", "in", "handler", "out", "in", "handler", "out", "in", "out"
    ]);
    expect(requests(root)).toEqual(["/python/state"]);
    expect(s.upstreamCalls).toEqual(["/studio/v1/info"]);
  }, 20_000);

  it("sets root_path without doubling the mount prefix and retains header filtering", async () => {
    const s = await serve(await project());
    const response = await s.get("/python/inspect", { headers: { cookie: "private=x", "x-forwarded-host": "private.invalid", "x-client": "kept" } });
    expect(response.status).toBe(200);
    const seen = await response.json() as Inspection;
    expect(seen.root_path).toBe("/python");
    expect(seen.path).toBe("/python/inspect");
    expect(seen.headers).toMatchObject({ "x-client": "kept" });
    for (const name of ["authorization", "cookie", "x-forwarded-host", "x-omega-asgi-token"]) expect(seen.headers).not.toHaveProperty(name);
    const headers = await s.get("/python/headers");
    expect(headers.status).toBe(201);
    expect(headers.headers.get("x-fixture")).toBe("kept");
    for (const name of ["set-cookie", "www-authenticate", "access-control-allow-origin"]) expect(headers.headers.get(name)).toBeNull();
  }, 20_000);

  it("round trips binary POST, enforces both 1 MiB limits and refuses mutations while draining", async () => {
    const root = await project();
    const s = await serve(root);
    for (const body of [new Uint8Array([0, 255, 128, 13, 10, 0]), new Uint8Array(1048576).fill(128)]) {
      const response = await s.get("/python/echo", { method: "POST", body });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-method")).toBe("POST");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
    }
    const before = requests(root);
    expect((await s.get("/python/echo", { method: "POST", body: new Uint8Array(1048577) })).status).toBe(413);
    expect(requests(root)).toEqual(before);
    const large = await s.get("/python/large");
    expect(large.status).toBe(500);
    expect(await large.text()).toContain("Custom HTTP request failed");
    s.drain();
    const drained = requests(root);
    expect((await s.get("/python/echo", { method: "POST", body: "no" })).status).toBe(503);
    expect(requests(root)).toEqual(drained);
    expect((await s.get("/python/state")).status).toBe(200);
  }, 20_000);

  it.each([
    { asgi: "app:app", module: "./routes.mjs", export: "handler" },
    { asgi: "app:app", module: "./routes.mjs" }, { asgi: "app:app", export: "handler" },
    {}, { asgi: "app" }, { asgi: "app:app()" }, { asgi: "../app:app" }, { asgi: "app:app\n" },
    { asgi: 123 }, { asgi: "missing:app" }
  ])("validates %j before any import or child start", async declaration => {
    const root = await project({ mounts: [asgi(), { prefix: "/bad/", authorize: operation, ...declaration }],
      middleware: [{ module: "./routes.mjs", export: "around" }] });
    await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    expect(pids(root)).toEqual([]);
    expect(existsSync(path.join(root, "js-imported"))).toBe(false);
  }, 20_000);

  it.each([
    { mounts: [asgi({ prefix: "/studio/" })] },
    { mounts: [asgi(), asgi({ prefix: "/python/nested/" })] },
    { mounts: [asgi({ prefix: "/custom/" })], routes: [{ method: "GET", path: "/custom/exact", module: "./routes.mjs", export: "handler", authorize: operation }] },
    { mounts: [asgi({ authorize: undefined })] },
    { mounts: [asgi({ authorize: { method: "GET", path: "/studio/v1/info", extra: true } })] }
  ])("retains prefix, overlap and authorization validation for ASGI: %j", async http => {
    const root = await project(http);
    await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    expect(pids(root)).toEqual([]);
    expect(existsSync(path.join(root, "js-imported"))).toBe(false);
  }, 20_000);

  it.each(["file", "package"])("refuses a Python %s outside the project before starting earlier mounts", async kind => {
    const root = await project({ mounts: [asgi(), asgi({ prefix: "/outside/", asgi: "outside:app" })],
      middleware: [{ module: "./routes.mjs", export: "around" }] });
    const outside = await project();
    await symlink(kind === "file" ? path.join(outside, "app.py") : outside,
      path.join(root, kind === "file" ? "outside.py" : "outside"), kind === "file" ? "file" : "dir");
    await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    expect(pids(root)).toEqual([]);
    expect(pids(outside)).toEqual([]);
    expect(existsSync(path.join(root, "js-imported"))).toBe(false);
  }, 20_000);

  it("accepts a project-contained dotted Python package", async () => {
    const root = await project({ mounts: [asgi({ asgi: "pkg.nested:app" })] });
    await mkdir(path.join(root, "pkg"));
    await writeFile(path.join(root, "pkg/__init__.py"), "");
    await copyFile(path.join(root, "app.py"), path.join(root, "pkg/nested.py"));
    const s = await serve(root);
    expect(await (await s.get("/python/state")).json()).toEqual({ started: true });
  }, 20_000);

  it("names the no-uvicorn prerequisite and leaves no tracked bridge child", async () => {
    const root = await project(undefined, "ASGI_NOUVICORN_VENV");
    const exitListeners = process.listenerCount("exit");
    await expect(createCustomMount(root)).rejects.toThrow("Custom ASGI mount /python/ failed to start: uvicorn is not installed; add uvicorn to your project's requirements");
    expect(pids(root)).toEqual([]);
    expect(existsSync(path.join(root, "fixture-pid"))).toBe(false);
    expect(process.listenerCount("exit")).toBe(exitListeners);
  }, 20_000);

  it("rolls back earlier ASGI children if a later child fails startup", async () => {
    const root = await project({ mounts: [asgi(), asgi({ prefix: "/broken/", asgi: "app:broken" })] });
    await expect(createCustomMount(root)).rejects.toThrow("Custom ASGI mount /broken/ failed to start:");
    expect(pids(root)).toHaveLength(2);
    for (const pid of pids(root)) expectGone(pid);
  }, 25_000);

  it("owns child shutdown through startAgentServer and makes a second close harmless", async () => {
    const root = await project();
    const { server, get } = await composed(root);
    const seen = await (await get("/python/inspect")).json() as Inspection;
    expect(await raw(seen.server[1])).toBe(403);
    expect(existsSync(path.join(root, "state/asgi"))).toBe(true);
    await Promise.all([server.close(), server.close()]);
    await server.close();
    expectGone(seen.pid);
    expect(readFileSync(path.join(root, "fixture-stopped"), "utf8")).toBe("stopped");
    await expect(raw(seen.server[1])).rejects.toMatchObject({ code: "ECONNREFUSED" });
  }, 30_000);

  it("closes ASGI children if the public front cannot listen", async () => {
    const root = await project();
    const port = await listen(createServer());
    await expect(startAgentServer({ projectPath: root, host: "127.0.0.1", port,
      token: mintServeToken(), storePath: path.join(root, "state/runs.sqlite") })).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(pids(root)).toHaveLength(1);
    expectGone(pids(root)[0]!);
  }, 30_000);

  it("does not restart an exited child and returns the existing generic custom error", async () => {
    const root = await project();
    const s = await serve(root);
    const seen = await (await s.get("/python/inspect")).json() as Inspection;
    process.kill(seen.pid, "SIGTERM");
    await s.mount.close!();
    await s.mount.close!();
    expectGone(seen.pid);
    const response = await s.get("/python/query");
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("Custom HTTP request failed");
    expect(pids(root)).toEqual([seen.pid]);
  }, 20_000);
});

// Repair regressions are additive: retain every prior integration case above.
const streamingFixture = `
from starlette.responses import StreamingResponse
async def overflowing_chunks():
    try:
        while True:
            yield b"x" * 65536
            await asyncio.sleep(0.01)
    finally:
        Path("overflow-disconnected").write_text("closed")
def with_overflow(application):
    async def wrapped(scope, receive, send):
        if scope["type"] == "http" and scope["path"].endswith("/overflow"):
            await StreamingResponse(overflowing_chunks())(scope, receive, send)
            return
        await application(scope, receive, send)
    return wrapped
app = with_overflow(app)
`;

describe("ASGI mount repair regressions", () => {
  it("rejects an endless response promptly at 1 MiB and continues serving", async () => {
    const root = await project();
    await appendFile(path.join(root, "app.py"), streamingFixture);
    const s = await serve(root);
    const started = Date.now();
    const response = await s.get("/python/overflow", { signal: AbortSignal.timeout(3_000) });
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("Custom HTTP request failed");
    expect(Date.now() - started).toBeLessThan(3_000);
    await expect.poll(() => existsSync(path.join(root, "overflow-disconnected")), { timeout: 2_000 }).toBe(true);
    expect(await (await s.get("/python/state")).json()).toEqual({ started: true });
    expect(pids(root)).toHaveLength(1);
  }, 20_000);

  it("never exposes an import exception's path or secret in the public startup error", async () => {
    const root = await project({ mounts: [asgi({ asgi: "fails_import:app" })] });
    const pathSentinel = "/PRIVATE_PATH_SENTINEL/project/application.py";
    const secretSentinel = "SYNTHETIC_SECRET_SENTINEL_30B";
    await writeFile(path.join(root, "fails_import.py"), `from pathlib import Path\nimport os\nPath("failed-import-pid").write_text(str(os.getpid()))\nraise RuntimeError(${JSON.stringify(`${pathSentinel} ${secretSentinel}`)})\n`);
    const exitListeners = process.listenerCount("exit");
    const error: unknown = await createCustomMount(root).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Custom ASGI mount /python/ failed to start: fails_import:app raised RuntimeError while it started. "
      + "To see its error, run this in the project's folder with the Python it uses: python -m uvicorn fails_import:app");
    expect(String(error)).not.toContain(pathSentinel);
    expect(String(error)).not.toContain(secretSentinel);
    expectGone(Number(readFileSync(path.join(root, "failed-import-pid"), "utf8")));
    expect(process.listenerCount("exit")).toBe(exitListeners);
  }, 20_000);

  it.each(["namespace", "external-initializer", "directory-initializer", "directory-module"])(
    "refuses %s before importing JavaScript or starting an earlier valid Python mount", async kind => {
      const reference = kind === "directory-module" ? "invalid:app" : "invalid.nested:app";
      const root = await project({ mounts: [asgi(), asgi({ prefix: "/invalid/", asgi: reference })],
        middleware: [{ module: "./routes.mjs", export: "around" }] });
      const outside = await project();
      if (kind === "directory-module") {
        await mkdir(path.join(root, "invalid.py"));
      } else {
        await mkdir(path.join(root, "invalid"));
        await copyFile(path.join(root, "app.py"), path.join(root, "invalid/nested.py"));
        if (kind === "external-initializer") {
          await symlink(path.join(outside, "app.py"), path.join(root, "invalid/__init__.py"), "file");
        } else if (kind === "directory-initializer") {
          await mkdir(path.join(root, "invalid/__init__.py"));
        }
      }
      const exitListeners = process.listenerCount("exit");
      await expect(createCustomMount(root)).rejects.toThrow(/^Invalid custom HTTP configuration$/);
      expect(pids(root)).toEqual([]);
      expect(pids(outside)).toEqual([]);
      expect(existsSync(path.join(root, "fixture-pid"))).toBe(false);
      expect(existsSync(path.join(root, "js-imported"))).toBe(false);
      expect(process.listenerCount("exit")).toBe(exitListeners);
    }, 20_000);
});
