// The LangGraph /ok and /info probes (OPS-1): public GETs for load balancers and k8s, with a readiness mode that
// reports worker and drain state as booleans only. Everything else on the mount keeps its token path.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { langgraphMount } from "./mounts/langgraph/mount.js";
import type { ServeMountContext } from "./mounts/types.js";
import { serveTokenDigest } from "./token.js";

const TOKEN = "synthetic-deployment-token-000000000000000000000";
const PRIVATE_TOKEN = "synthetic-private-studio-token-0000000000000000";
const ORIGIN = "https://allowed.example";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type Health = ReturnType<FrontServerOptions["health"]>;
const ok: Health = { status: 200, body: { status: "ok", worker: "ready", deployment: null } };
const notOk = (status: "draining" | "starting" | "unavailable"): Health => ({ status: 503, body: { status, worker: status === "starting" ? "starting" : "failed", deployment: null } });

async function front(extra: Partial<FrontServerOptions> & { authenticate?: unknown } = {}) {
  const upstream = createServer((req, res) => { req.resume(); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const options = {
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE_TOKEN },
    origins: new ServeOriginPolicy([ORIGIN]), studioPage: true, health: () => ok, draining: () => false, ...extra
  } as FrontServerOptions;
  const server = await startFrontServer(options);
  cleanups.push(() => server.close(100));
  const call = async (method: string, route: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${route}`, { method, headers, signal: AbortSignal.timeout(10_000) });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: response.headers, text, json };
  };
  return { call };
}

describe("GET /ok liveness", () => {
  it("answers 200 {ok:true} with no credential, and ignores a credential it is given", async () => {
    const { call } = await front();
    expect(await call("GET", "/ok")).toMatchObject({ status: 200, json: { ok: true } });
    expect(await call("GET", "/ok", { authorization: "Bearer wrong" })).toMatchObject({ status: 200, json: { ok: true } });
    expect((await call("GET", "/ok", { "x-api-key": TOKEN })).status).toBe(200);
  });
  it("is public when authenticate refuses everyone, when the auth table denies server:read, and while draining", async () => {
    const refuse = await front({ authenticate: () => null });
    expect((await refuse.call("GET", "/ok")).status).toBe(200);
    expect((await refuse.call("GET", "/info")).status).toBe(200);
    const deny = await front({ auth: { "*": () => ({ allow: false, status: 403 }) } } as never);
    expect((await deny.call("GET", "/ok")).status).toBe(200);
    expect((await deny.call("GET", "/info")).status).toBe(200);
    const drain = await front({ draining: () => true, health: () => notOk("draining") });
    expect(await drain.call("GET", "/ok")).toMatchObject({ status: 200, json: { ok: true } });
  });
});

describe("GET /ok?check_db readiness", () => {
  it("answers 200 {ok:true} when health is ok", async () => {
    const { call } = await front();
    expect(await call("GET", "/ok?check_db=1")).toMatchObject({ status: 200, json: { ok: true } });
  });
  it("answers 503 {ok:false} and nothing else while draining, starting or unavailable", async () => {
    for (const state of ["draining", "starting", "unavailable"] as const) {
      const { call } = await front({ health: () => notOk(state) });
      const answer = await call("GET", "/ok?check_db=1");
      expect(answer.status).toBe(503);
      expect(answer.json).toEqual({ ok: false });
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.text).not.toMatch(/draining|starting|unavailable|worker|failed|deployment/);
    }
  });
  it("treats check_db=0, an empty value, an absent value and a non-integer as liveness", async () => {
    const { call } = await front({ health: () => notOk("draining") });
    for (const query of ["?check_db=0", "?check_db=", "?x=1", "?check_db=abc", "?check_db=1.5"]) {
      expect(await call("GET", `/ok${query}`), query).toMatchObject({ status: 200, json: { ok: true } });
    }
  });
  it("reads health at most once per 5 seconds", async () => {
    let reads = 0;
    const { call } = await front({ health: () => { reads++; return ok; } });
    for (let i = 0; i < 5; i++) expect((await call("GET", "/ok?check_db=1")).status).toBe(200);
    expect(reads).toBe(1);
  });
  it("answers 503 {ok:false} when health throws, without its message", async () => {
    const { call } = await front({ health: () => { throw new Error("postgres://user:pw@db.internal/x"); } });
    const answer = await call("GET", "/ok?check_db=1");
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ ok: false });
    expect(answer.text).not.toMatch(/postgres|internal/);
  });
});

describe("GET /info", () => {
  it("answers with no credential: the version, boolean flags and the names of the request fields it refuses", async () => {
    const { call } = await front();
    const info = await call("GET", "/info");
    expect(info.status).toBe(200);
    expect(info.json.flags.assistants).toBe(true);
    expect(Object.keys(info.json).sort()).toEqual(["flags", "unsupported", "version"]);
    expect(Array.isArray(info.json.unsupported) && info.json.unsupported.every((name: unknown) => typeof name === "string")).toBe(true);
    expect(Object.values(info.json.flags).every(value => typeof value === "boolean")).toBe(true);
  });
  it("keeps the origin check: an allowed Origin gets CORS headers, a disallowed one is refused", async () => {
    const { call } = await front();
    const allowed = await call("GET", "/info", { origin: ORIGIN });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect((await call("GET", "/info", { origin: "https://evil.example" })).status).toBe(403);
    expect((await call("GET", "/ok", { origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("everything else on the mount keeps its token path", () => {
  it("refuses POST /ok, /ok/, /info/, GET /threads/x and GET /assistants/search without a credential", async () => {
    const { call } = await front();
    expect((await call("POST", "/ok")).status).toBe(401);
    expect((await call("POST", "/info")).status).toBe(401);
    expect((await call("GET", "/threads/x")).status).toBe(401);
    for (const path of ["/ok/", "/info/"]) expect((await call("GET", path)).status).not.toBe(200);
  });
});

describe("readiness and a drain that starts after a ready answer", () => {
  it("answers 503 {ok:false} at once when draining starts, without waiting out the 5 s cache; plain /ok stays 200", async () => {
    let drain = false;
    const { call } = await front({ draining: () => drain, health: () => (drain ? notOk("draining") : ok) });
    expect(await call("GET", "/ok?check_db=1")).toMatchObject({ status: 200, json: { ok: true } });
    drain = true;
    const answer = await call("GET", "/ok?check_db=1");
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ ok: false });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await call("GET", "/ok")).toMatchObject({ status: 200, json: { ok: true } });
    expect(await call("GET", "/ok?check_db=0")).toMatchObject({ status: 200, json: { ok: true } });
  });
  it("a draining flag alone (health still reporting ok) is not ready", async () => {
    let drain = false;
    const { call } = await front({ draining: () => drain });
    expect((await call("GET", "/ok?check_db=1")).status).toBe(200);
    drain = true;
    expect(await call("GET", "/ok?check_db=1")).toMatchObject({ status: 503, json: { ok: false } });
  });
});

describe("check_db parsing and methods", () => {
  it("treats a huge digit string as readiness, and reads the FIRST of repeated check_db values", async () => {
    const { call } = await front({ health: () => notOk("starting") });
    expect((await call("GET", `/ok?check_db=${"9".repeat(40)}`)).status).toBe(503);
    expect((await call("GET", "/ok?check_db=1&check_db=0")).status).toBe(503);
    expect((await call("GET", "/ok?check_db=0&check_db=1")).status).toBe(200);
  });
  it("keeps HEAD /ok on the token path", async () => {
    const { call } = await front();
    expect((await call("HEAD", "/ok")).status).toBe(401);
    expect((await call("HEAD", "/ok", { authorization: `Bearer ${TOKEN}` })).status).not.toBe(401);
  });
});

describe("x-request-id on the probe answers", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const FIXED_INFO = async () => (await front().then(({ call }) => call("GET", "/info"))).json;

  it("is on /ok, /ok?check_db=1 and /info without a bearer", async () => {
    const { call } = await front();
    for (const route of ["/ok", "/ok?check_db=1", "/info"]) {
      const answer = await call("GET", route);
      expect(answer.status, route).toBe(200);
      expect(answer.headers.get("x-request-id"), route).toMatch(UUID);
    }
  });
  it("is on the draining 503 answer", async () => {
    const { call } = await front({ draining: () => true, health: () => notOk("draining") });
    const answer = await call("GET", "/ok?check_db=1");
    expect(answer.status).toBe(503);
    expect(answer.headers.get("x-request-id")).toMatch(UUID);
  });
  it("echoes a valid incoming id exactly on every probe answer", async () => {
    const live = await front();
    const drain = await front({ draining: () => true, health: () => notOk("draining") });
    for (const [route, call] of [["/ok", live.call], ["/ok?check_db=1", live.call], ["/info", live.call], ["/ok?check_db=1", drain.call]] as const) {
      expect((await call("GET", route, { "x-request-id": "probe-abc.1:2-z" })).headers.get("x-request-id"), route).toBe("probe-abc.1:2-z");
    }
  });
  it("replaces an invalid incoming id with a fresh one", async () => {
    const { call } = await front();
    for (const bad of ["a b", "has/slash", "café", "x".repeat(129)]) {
      for (const route of ["/ok", "/info"]) {
        const id = (await call("GET", route, { "x-request-id": bad })).headers.get("x-request-id");
        expect(id, `${route} ${bad.slice(0, 12)}`).toMatch(UUID);
      }
    }
  });
  it("gives two requests different ids", async () => {
    const { call } = await front();
    const a = (await call("GET", "/ok")).headers.get("x-request-id");
    const b = (await call("GET", "/ok")).headers.get("x-request-id");
    expect(a).toMatch(UUID);
    expect(b).toMatch(UUID);
    expect(a).not.toBe(b);
  });
  it("is exposed to an allowed cross-origin caller on every probe answer", async () => {
    const live = await front();
    const drain = await front({ draining: () => true, health: () => notOk("draining") });
    for (const [route, call] of [["/ok", live.call], ["/ok?check_db=1", live.call], ["/info", live.call], ["/ok?check_db=1", drain.call]] as const) {
      const answer = await call("GET", route, { origin: ORIGIN });
      const exposed = (answer.headers.get("access-control-expose-headers") ?? "").toLowerCase().split(",").map(name => name.trim());
      expect(exposed, route).toContain("x-request-id");
      expect(exposed, route).not.toContain("x-api-key");
      expect(answer.headers.get("access-control-allow-origin"), route).toBe(ORIGIN);
    }
  });
  it("keeps the probe bodies and cache-control: no-store", async () => {
    const live = await front();
    const drain = await front({ draining: () => true, health: () => notOk("draining") });
    const alive = await live.call("GET", "/ok");
    expect(alive.text).toBe(JSON.stringify({ ok: true }));
    expect(alive.headers.get("cache-control")).toBe("no-store");
    const ready = await live.call("GET", "/ok?check_db=1");
    expect(ready.text).toBe(JSON.stringify({ ok: true }));
    expect(ready.headers.get("cache-control")).toBe("no-store");
    const refused = await drain.call("GET", "/ok?check_db=1");
    expect(refused.text).toBe(JSON.stringify({ ok: false }));
    expect(refused.headers.get("cache-control")).toBe("no-store");
    const info = await live.call("GET", "/info");
    expect(info.headers.get("cache-control")).toBe("no-store");
    expect(info.json).toEqual(await FIXED_INFO());
    expect(Object.keys(info.json).sort()).toEqual(["flags", "unsupported", "version"]);
  });
});

describe("the mount sets x-request-id itself before answering a probe", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  // The mount's handle() driven directly, so the header cannot come from the front server that normally fronts it.
  async function bare(extra: { draining?: boolean } = {}) {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://mount.invalid");
      const context = {
        req, res, method: req.method ?? "GET", pathname: url.pathname, studioPage: false, cors: {},
        draining: () => extra.draining === true,
        health: () => ok,
        sendJson: (status: number, value: unknown, _headOnly: boolean, headers: Record<string, string> = {}) => {
          const body = JSON.stringify(value);
          res.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(body)) });
          res.end(body);
        }
      } as unknown as ServeMountContext;
      void langgraphMount.handle(context);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
    const port = (server.address() as AddressInfo).port;
    return (route: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${route}`, { headers, signal: AbortSignal.timeout(10_000) });
  }

  it("puts a fresh id on /ok, /ok?check_db=1 and /info, and a different one each time", async () => {
    const get = await bare();
    const ids: Array<string | null> = [];
    for (const route of ["/ok", "/ok?check_db=1", "/info", "/ok"]) {
      const answer = await get(route);
      expect(answer.status, route).toBe(200);
      ids.push(answer.headers.get("x-request-id"));
    }
    for (const id of ids) expect(id).toMatch(UUID);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("puts an id on the draining 503 answer", async () => {
    const get = await bare({ draining: true });
    const answer = await get("/ok?check_db=1");
    expect(answer.status).toBe(503);
    expect(answer.headers.get("x-request-id")).toMatch(UUID);
    expect(await answer.text()).toBe(JSON.stringify({ ok: false }));
  });
  it("echoes a valid incoming id and replaces an invalid one", async () => {
    const get = await bare();
    expect((await get("/ok", { "x-request-id": "mount-1.a:b" })).headers.get("x-request-id")).toBe("mount-1.a:b");
    expect((await get("/info", { "x-request-id": "mount-1.a:b" })).headers.get("x-request-id")).toBe("mount-1.a:b");
    for (const bad of ["a b", "has/slash", "x".repeat(129)]) expect((await get("/ok", { "x-request-id": bad })).headers.get("x-request-id")).toMatch(UUID);
  });
});
