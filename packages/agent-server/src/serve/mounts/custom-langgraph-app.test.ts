// Cloud-only integration: langgraph.json `http.app` served on real uvicorn/Starlette through the existing ASGI mount.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { mintServeToken, serveTokenDigest } from "../token.js";
import { createCustomMount } from "./custom.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMount } from "./types.js";

type OwnedMount = ServeMount & { close(): Promise<void> };
const dirs: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  try { for (const close of closers.splice(0).reverse()) await close(); }
  finally { await Promise.all(dirs.splice(0).map(root => rm(root, { recursive: true, force: true }))); }
});

const GRAPH = "raise RuntimeError('the custom mount never imports graph modules')\n";
const WEBAPP = `from pathlib import Path
from starlette.applications import Starlette
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Mount, Route

Path("webapp-imported").write_text("yes")

async def hello(request):
    return JSONResponse({"path": request.url.path, "root_path": request.scope.get("root_path"), "query": request.url.query,
                         "method": request.method, "authorization": request.headers.get("authorization"),
                         "body": (await request.body()).decode()})

async def item(request):
    return PlainTextResponse("item:" + request.path_params["item_id"], status_code=201, headers={"x-app": "kept"})

async def env(request):
    import os
    return PlainTextResponse(os.environ.get("APP_SETTING", "missing"))

sub = Starlette(routes=[Route("/x", hello)])
EXTRA = []
`;
const APP_LINE = 'app = Starlette(routes=[Route("/hello", hello, methods=["GET", "POST"]), Route("/items/{item_id}", item), Route("/files/{rest:path}", hello), Route("/env", env), Route("/caf\u00e9 au lait", hello), Mount("/sub", app=sub), *EXTRA])\n';

async function project(options: { http?: unknown; webapp?: string; files?: Record<string, string>; manifest?: unknown; env?: Record<string, string> } = {}) {
  const venv = process.env.ASGI_TEST_VENV;
  expect(Boolean(venv), "NOT_RUN: ASGI_TEST_VENV must name the prepared cloud venv; absence is not a skipped pass").toBe(true);
  if (!venv) throw new Error("NOT_RUN: missing ASGI_TEST_VENV");
  const root = await mkdtemp(path.join(process.cwd(), "omega-langgraph-app-"));
  dirs.push(root);
  await symlink(venv, path.join(root, ".venv"), "dir");
  await mkdir(path.join(root, "state"));
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "graph.py"), GRAPH);
  await writeFile(path.join(root, "src/webapp.py"), options.webapp ?? WEBAPP + APP_LINE);
  for (const [relative, text] of Object.entries(options.files ?? {})) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), text);
  }
  await writeFile(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { agent: "./graph.py:graph" },
    http: options.http ?? { app: "./src/webapp.py:app" }, ...(options.env === undefined ? {} : { env: options.env }) }));
  if (options.manifest !== undefined) await writeFile(path.join(root, "omega.studio.json"), JSON.stringify(options.manifest));
  return root;
}
async function owned(root: string): Promise<OwnedMount> {
  const mount = await createCustomMount(root, path.join(root, "state"));
  closers.push(() => mount.close());
  return mount;
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}
async function serve(root: string) {
  const mount = await owned(root);
  const upstreamCalls: string[] = [];
  const port = await listen(createServer((req, res) => { upstreamCalls.push(req.url!); res.end("builtin"); }));
  const token = mintServeToken();
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
    upstream: { host: "127.0.0.1", port, token: "PRIVATE_UPSTREAM_SENTINEL" },
    origins: new ServeOriginPolicy([]), studioPage: false, auth: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, mounts: [mount, ...SERVE_MOUNTS] });
  closers.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}`;
  const get = (pathname: string, init: RequestInit = {}) => fetch(url + pathname, {
    ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  return { get, url, mount, upstreamCalls };
}
const refusal = async (root: string) => {
  const pending = createCustomMount(root, path.join(root, "state"));
  void pending.then(mount => closers.push(() => mount.close()), () => undefined);
  return pending.then(() => "started", (error: unknown) => error instanceof Error ? error.message : String(error));
};

describe("langgraph.json http.app on the deployment", () => {
  it("serves the app's routes next to the built-in API, with the deployment token", async () => {
    const s = await serve(await project());
    const hello = await s.get("/hello?q=a%2Fb", { method: "POST", body: "payload" });
    expect(hello.status).toBe(200);
    expect(await hello.json()).toEqual({ path: "/hello", root_path: "", query: "q=a%2Fb", method: "POST", authorization: null, body: "payload" });
    const item = await s.get("/items/7");
    expect(item.status).toBe(201);
    expect(item.headers.get("x-app")).toBe("kept");
    expect(await item.text()).toBe("item:7");
    expect((await (await s.get("/files/a/b.txt")).json()).path).toBe("/files/a/b.txt");
    expect((await (await s.get("/sub/x")).json()).path).toBe("/sub/x");
    expect(await (await s.get("/studio/v1/info")).text()).toBe("builtin");
    expect(await (await s.get("/hello/more")).text(), "an undeclared path stays with the built-in API").toBe("builtin");
    expect(s.upstreamCalls).toEqual(["/studio/v1/info", "/hello/more"]);
    expect((await fetch(s.url + "/hello")).status).toBe(401);
  }, 30_000);

  it("gives the app the config's inline env and matches the decoded path", async () => {
    const s = await serve(await project({ env: { APP_SETTING: "from-langgraph-json" } }));
    expect(await (await s.get("/env")).text()).toBe("from-langgraph-json");
    const decoded = await s.get("/caf%C3%A9%20au%20lait");
    expect(decoded.status).toBe(200);
    expect((await decoded.json()).path).toBe("/caf\u00e9 au lait");
    expect(s.upstreamCalls).toEqual([]);
  }, 30_000);

  it("matches only the app's declared routes", async () => {
    const mount = await owned(await project());
    const hit = (pathname: string, method = "GET") => mount.matches({ method, pathname, studioPage: false });
    for (const pathname of ["/hello", "/items/7", "/files/a/b", "/sub", "/sub/x"]) expect(hit(pathname), pathname).toBe(true);
    for (const pathname of ["/", "/hellox", "/hello/more", "/items", "/items/7/x", "/subx", "/threads", "/studio/v1/info", "/health"]) {
      expect(hit(pathname), pathname).toBe(false);
    }
  }, 30_000);

  it("refuses a route that would shadow the built-in API, by name, at startup", async () => {
    for (const [route, name] of [
      ['Route("/threads/mine", hello)', "/threads/mine"], ['Route("/", hello)', "/"], ['Route("/{page}", hello)', "/{page}"],
      ['Mount("/docs", app=sub)', "/docs"], ['Mount("", app=sub)', "/"], ['Route("/studio/v1/extra", hello)', "/studio/v1/extra"],
      ['Route("/health", hello)', "/health"], ['Route("/v1/memories", hello)', "/v1/memories"], ['Route("/.well-known/x", hello)', "/.well-known/x"]
    ] as const) {
      const root = await project({ webapp: `${WEBAPP}EXTRA = [${route}]\n${APP_LINE}` });
      const message = await refusal(root);
      expect(message, route).toContain(`langgraph.json http.app route ${name} `);
      expect(message, route).toContain("built-in");
    }
  }, 60_000);

  it("refuses a route under /deployment, which the front server answers as the built-in stop and resume", async () => {
    for (const [route, name] of [['Route("/deployment/stop", hello)', "/deployment/stop"], ['Mount("/deployment", app=sub)', "/deployment"]] as const) {
      const root = await project({ webapp: `${WEBAPP}EXTRA = [${route}]\n${APP_LINE}` });
      const message = await refusal(root);
      expect(message, route).toContain(`langgraph.json http.app route ${name} `);
      expect(message, route).toContain("built-in API under /deployment");
    }
  }, 60_000);

  it("refuses a route that collides with omega.studio.json custom HTTP, by name", async () => {
    const root = await project({ manifest: { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }],
      http: { mounts: [{ prefix: "/hello/", module: "./routes.mjs", export: "handler", authorize: { method: "GET", path: "/studio/v1/info" } }] } },
    files: { "routes.mjs": "export const handler = () => new Response('fetch');\n" } });
    expect(await refusal(root)).toContain("langgraph.json http.app route /hello ");
  }, 30_000);

  it("refuses an app that is not a Starlette-style routes table", async () => {
    const root = await project({ webapp: "async def app(scope, receive, send):\n    pass\n" });
    expect(await refusal(root)).toBe("langgraph.json http.app ./src/webapp.py:app failed to start: the app has no Starlette routes table");
  }, 30_000);

  it("refuses an app module Python resolves to a different file", async () => {
    const root = await project({ http: { app: "./webapp.py:app" }, files: {
      "webapp.py": WEBAPP + APP_LINE, "webapp/__init__.py": WEBAPP + APP_LINE } });
    expect(await refusal(root)).toBe("langgraph.json http.app ./webapp.py:app failed to start: Python imported the app from a different file");
  }, 30_000);

  it("never mounts an app from a config the bridge would not run", async () => {
    const root = await project({ http: { app: "./src/webapp.py:app", mount_prefix: "/api" } });
    const mount = await owned(root);
    expect(mount.matches({ method: "GET", pathname: "/hello", studioPage: false })).toBe(false);
    expect(existsSync(path.join(root, "webapp-imported"))).toBe(false);
  }, 30_000);
});
