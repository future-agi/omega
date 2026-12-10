import { createHash } from "node:crypto";
import { createServer, get, request, ServerResponse, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { createRuntimeMetrics } from "../runtime-metrics.js";
import { SERVE_MOUNTS, type ServeMount } from "./index.js";

// Synthetic loopback fixtures only; no project worker or external service.
const TOKEN = Buffer.alloc(32, 21).toString("base64url");
const PRIVATE = Buffer.alloc(32, 22).toString("base64url");
const ORIGIN = "https://allowed.example";
const SUCCESS = "omega_http_responses_success_total";
const ERROR = "omega_http_responses_error_total";
const OTHER = "omega_http_responses_other_total";
const COUNT = "omega_http_response_duration_seconds_count";
const SUM = "omega_http_response_duration_seconds_sum";
const ABORTED = "omega_http_responses_aborted_total";
type Stats = Record<typeof SUCCESS | typeof ERROR | typeof OTHER | typeof COUNT | typeof SUM | typeof ABORTED, number>;
type Reply = { status: number; statusMessage: string; headers: IncomingHttpHeaders; body: string };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function exchange(url: string, pathname: string, method = "GET", headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(`${url}${pathname}`, {
      method, agent: false, headers: { authorization: `Bearer ${TOKEN}`, ...headers }
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.once("error", reject);
      res.once("end", () => resolve({ status: res.statusCode ?? 0, statusMessage: res.statusMessage ?? "", headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end();
  });
}

const statusMount: ServeMount = {
  name: "http-outcome-status-fixture",
  matches: ({ pathname }) => /^\/fixture\/status\/[0-9]{3}$/.test(pathname),
  access: () => "public",
  handle({ req, res, pathname }) {
    req.resume();
    // Assigned after observation starts, so request-time default 200 is not the outcome.
    res.writeHead(Number(pathname.slice(pathname.lastIndexOf("/") + 1)), { "content-type": "text/plain" });
    res.end("fixture\n");
  }
};

async function serve(options: Partial<Pick<FrontServerOptions, "auth" | "mounts">> = {}) {
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(req.url === "/studio/v1/runs/stats" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ runs: { succeeded: 0, failed: 0, waiting: 0, running: 0, paused: 0, interrupted: 0, cancelled: 0, queued: 0 }, lifecycle: { count: 0, sumSeconds: 0 }, queue: { pending: 0, running: 0 } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    origins: new ServeOriginPolicy([ORIGIN]), studioPage: false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, ...options,
    mounts: [...(options.mounts ?? []), statusMount, ...SERVE_MOUNTS]
  });
  let closed = false;
  const closeFront = async () => { if (!closed) { closed = true; await front.close(100); } };
  cleanups.push(closeFront);
  const url = `http://127.0.0.1:${front.port}`;
  const send = (pathname: string, method = "GET", headers: Record<string, string> = {}) => exchange(url, pathname, method, headers);
  const runtime = async () => {
    const reply = await send("/metrics/runtime", "GET", { accept: "application/json" });
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toContain("application/json");
    // BASE already serves this route; missing outcome fields fail assertions below,
    // never collection through an import of a new production symbol.
    return JSON.parse(reply.body) as Stats;
  };
  return { url, send, runtime, closeFront, server: front.server };
}

function expectOutcomes(stats: Stats, success: number, error: number, other: number, aborted = 0) {
  expect(stats[SUCCESS]).toBe(success);
  expect(stats[ERROR]).toBe(error);
  expect(stats[OTHER]).toBe(other);
  for (const name of [SUCCESS, ERROR, OTHER] as const) {
    expect(Number.isInteger(stats[name])).toBe(true);
    expect(stats[name]).toBeGreaterThanOrEqual(0);
  }
  expect(stats[COUNT]).toBe(success + error + other);
  expect(stats[SUCCESS] + stats[ERROR] + stats[OTHER]).toBe(stats[COUNT]);
  expect(stats[ABORTED]).toBe(aborted);
}

function streamFixture(status: number, contentType = "text/plain") {
  const entered = deferred<ServerResponse>();
  const finished = deferred<void>();
  const closed = deferred<void>();
  const state = { finished: false };
  const mount: ServeMount = {
    name: "http-outcome-stream-fixture",
    matches: ({ pathname }) => pathname === "/fixture/stream",
    access: () => "public",
    handle({ req, res }) {
      req.resume();
      res.once("finish", () => { state.finished = true; finished.resolve(undefined); });
      res.once("close", () => closed.resolve(undefined));
      res.writeHead(status, { "content-type": contentType });
      res.write(contentType === "text/event-stream" ? "data: first\n\n" : "first\n");
      entered.resolve(res);
      // Return while the response stays open; the test explicitly finishes or aborts it.
    }
  };
  return { mount, entered, finished, closed, state };
}

describe("runtime request-field ownership", () => {
  it("uses only the request's own URL when excluding metrics scrapes", () => {
    const metrics = createRuntimeMetrics();
    const req = Object.create({ url: "/metrics/runtime" }) as IncomingMessage;
    const res = new ServerResponse(req);
    metrics.observe(req, res);
    res.emit("finish");
    res.emit("close");
    expect(metrics.snapshot()[COUNT]).toBe(1);
    expect(metrics.snapshot()[SUCCESS]).toBe(1);
    expect(metrics.snapshot()[ABORTED]).toBe(0);
  });
});

describe("completed HTTP outcome metrics over real HTTP", () => {
  it.each([200, 204, 299, 300, 302, 399])("classifies completed HTTP %i as success", async (status) => {
    const f = await serve();
    expect((await f.send(`/fixture/status/${status}`)).status).toBe(status);
    expectOutcomes(await f.runtime(), 1, 0, 0);
  });

  it.each([400, 499, 500, 503, 599])("classifies completed HTTP %i as error", async (status) => {
    const f = await serve();
    expect((await f.send(`/fixture/status/${status}`)).status).toBe(status);
    expectOutcomes(await f.runtime(), 0, 1, 0);
  });

  it.each([600, 700, 999])("classifies completed HTTP %i as other", async (status) => {
    const f = await serve();
    expect((await f.send(`/fixture/status/${status}`)).status).toBe(status);
    expectOutcomes(await f.runtime(), 0, 0, 1);
  });

  it("counts authentication, origin and action refusals as completed errors", async () => {
    const f = await serve({ auth: { "runs:search": () => ({ allow: false, status: 404, reason: "fixture denial" }) } });
    const cases: Array<{ headers: Record<string, string>; status: number }> = [
      { headers: { authorization: "" }, status: 401 },
      { headers: { origin: "https://blocked.example" }, status: 403 },
      { headers: {}, status: 404 }
    ];
    for (const [index, item] of cases.entries()) {
      expect((await f.send("/studio/v1/runs", "GET", item.headers)).status).toBe(item.status);
      expectOutcomes(await f.runtime(), 0, index + 1, 0);
    }
  });

  it("exports matching flat JSON and unlabelled Prometheus outcome counters with HELP and TYPE", async () => {
    const f = await serve();
    for (const status of [200, 302, 400, 503, 700]) expect((await f.send(`/fixture/status/${status}`)).status).toBe(status);
    const stats = await f.runtime();
    expectOutcomes(stats, 2, 2, 1);
    const reply = await f.send("/metrics/runtime?format=prometheus");
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    for (const name of [SUCCESS, ERROR, OTHER] as const) {
      expect(reply.body.split("\n").filter((line) => line.startsWith(`# HELP ${name} `))).toHaveLength(1);
      expect(reply.body.split("\n").filter((line) => line.startsWith(`# TYPE ${name} `))).toEqual([`# TYPE ${name} counter`]);
      expect(reply.body.split("\n").filter((line) => line.startsWith(name))).toEqual([`${name} ${stats[name]}`]);
    }
    // The replica label (omega_instance_info) is the only labelled series; outcome counters stay unlabelled.
    const unlabelled = reply.body.split("\n").filter((line) => !line.startsWith("omega_instance_info{")).join("\n");
    for (const forbidden of ["{", "}"]) expect(unlabelled).not.toContain(forbidden);
    for (const forbidden of [TOKEN, PRIVATE, "/fixture/", "status_code"]) expect(reply.body).not.toContain(forbidden);
    expectOutcomes(await f.runtime(), 2, 2, 1);
  });

  it("counts an SSE streamed error only at finish and ignores its normal close", async () => {
    const stream = streamFixture(503, "text/event-stream");
    const f = await serve({ mounts: [stream.mount] });
    const pending = f.send("/fixture/stream");
    void pending.catch(() => {});
    const res = await stream.entered.promise;
    try {
      expect(stream.state.finished).toBe(false);
      expectOutcomes(await f.runtime(), 0, 0, 0);
      expectOutcomes(await f.runtime(), 0, 0, 0);
      expect(res.headersSent).toBe(true);
      res.end("data: last\n\n");
      const reply = await pending;
      await stream.finished.promise;
      expect(reply.status).toBe(503);
      expect(reply.headers["content-type"]).toBe("text/event-stream");
      expect(reply.body).toBe("data: first\n\ndata: last\n\n");
      const stats = await f.runtime();
      expectOutcomes(stats, 0, 1, 0);
      expect(stats[SUM]).toBeGreaterThan(0);
      await stream.closed.promise;
      const afterClose = await f.runtime();
      expectOutcomes(afterClose, 0, 1, 0);
      expect(afterClose[SUM]).toBe(stats[SUM]);
    } finally { res.destroy(); await pending.catch(() => {}); }
  });

  it("keeps the committed stream status despite a late statusCode mutation", async () => {
    const stream = streamFixture(200);
    const f = await serve({ mounts: [stream.mount] });
    const pending = f.send("/fixture/stream");
    void pending.catch(() => {});
    const res = await stream.entered.promise;
    try {
      expectOutcomes(await f.runtime(), 0, 0, 0);
      // Mutating this property cannot change headers already sent to the client.
      res.statusCode = 503;
      res.end("last\n");
      expect((await pending).status).toBe(200);
      await stream.finished.promise;
      expectOutcomes(await f.runtime(), 1, 0, 0);
    } finally { res.destroy(); await pending.catch(() => {}); }
  });

  it("counts an abort after error headers only as aborted even after late end and repeated close", async () => {
    const stream = streamFixture(503);
    const f = await serve({ mounts: [stream.mount] });
    const client = get(`${f.url}/fixture/stream`, { agent: false });
    client.on("error", () => {});
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      client.once("response", resolve);
      client.once("error", reject);
    });
    response.on("error", () => {});
    response.resume();
    const res = await stream.entered.promise;
    res.on("error", () => {});
    try {
      expect(response.statusCode).toBe(503);
      expectOutcomes(await f.runtime(), 0, 0, 0);
      response.destroy();
      client.destroy();
      await stream.closed.promise;
      expect(stream.state.finished).toBe(false);
      const stats = await f.runtime();
      expectOutcomes(stats, 0, 0, 0, 1);
      expect(stats[SUM]).toBe(0);
      res.end("too late\n");
      res.destroy();
      response.destroy();
      client.destroy();
      const again = await f.runtime();
      expectOutcomes(again, 0, 0, 0, 1);
      expect(again[SUM]).toBe(0);
      expect((await f.send("/health")).status).toBe(200);
      expectOutcomes(await f.runtime(), 1, 0, 0, 1);
    } finally { response.destroy(); client.destroy(); res.destroy(); }
  });

  it("excludes exact metrics paths including queries, refusals and unsupported methods but counts near misses", async () => {
    let denied = false;
    const f = await serve({ auth: { "metrics:read": () => denied
      ? { allow: false, status: 404, reason: "fixture denial" } : { allow: true } } });
    for (const pathname of ["/metrics", "/metrics/runtime"]) {
      for (const suffix of ["", "?format=prometheus"]) {
        const path = `${pathname}${suffix}`;
        for (const method of ["GET", "HEAD"]) expect((await f.send(path, method)).status).toBe(200);
        expect((await f.send(path, "GET", { authorization: "" })).status).toBe(401);
        expect((await f.send(path, "GET", { origin: "https://blocked.example" })).status).toBe(403);
        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await f.send(path, method)).status).toBe(405);
        expect((await f.send(path, "OPTIONS", { origin: ORIGIN, "access-control-request-method": "GET" })).status).toBe(204);
        denied = true;
        expect((await f.send(path)).status).toBe(404);
        denied = false;
      }
    }
    expectOutcomes(await f.runtime(), 0, 0, 0);
    for (const [index, path] of ["/metrics/", "/metrics/runtime/", "/metrics-extra", "/metrics/runtime-extra"].entries()) {
      expect((await f.send(`${path}?fixture=outcomes`)).status).toBe(404);
      expectOutcomes(await f.runtime(), 0, index + 1, 0);
    }
  });

  it.each(["write", "end"] as const)("captures implicit headers committed by %s", async (mode) => {
    const mount: ServeMount = {
      name: "http-outcome-implicit-fixture",
      matches: ({ pathname }) => pathname === "/fixture/implicit",
      access: () => "public",
      handle({ req, res }) {
        req.resume();
        res.statusCode = 429;
        res.setHeader("content-type", "text/plain");
        if (mode === "write") {
          res.write("first\n");
          res.statusCode = 200;
        }
        res.end("last\n");
      }
    };
    const f = await serve({ mounts: [mount] });
    const reply = await f.send("/fixture/implicit");
    expect(reply.status).toBe(429);
    expect(reply.body).toBe(mode === "write" ? "first\nlast\n" : "last\n");
    expectOutcomes(await f.runtime(), 0, 1, 0);
  });

  it("preserves writeHead overload arguments, receiver and return value", async () => {
    let returnedSelf = false;
    const mount: ServeMount = {
      name: "http-outcome-overload-fixture",
      matches: ({ pathname }) => pathname === "/fixture/overload",
      access: () => "public",
      handle({ req, res }) {
        req.resume();
        returnedSelf = res.writeHead(503, "Fixture unavailable", {
          "content-type": "text/plain", "x-outcome-fixture": "overload"
        }) === res;
        res.end("fixture\n");
      }
    };
    const f = await serve({ mounts: [mount] });
    const reply = await f.send("/fixture/overload");
    expect(reply.status).toBe(503);
    expect(reply.statusMessage).toBe("Fixture unavailable");
    expect(reply.headers["x-outcome-fixture"]).toBe("overload");
    expect(returnedSelf).toBe(true);
    expectOutcomes(await f.runtime(), 0, 1, 0);
  });

  it("leaves explicit protocol upgrade events outside HTTP outcome counters", async () => {
    const f = await serve();
    const sockets = new Set<Duplex>();
    f.server.on("upgrade", (_req, socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n");
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const client = request(`${f.url}/fixture/upgrade`, {
          agent: false, headers: { connection: "Upgrade", upgrade: "fixture" }
        });
        client.once("error", reject);
        client.once("response", (response) => { response.resume(); reject(new Error("Expected upgrade")); });
        client.once("upgrade", (response, socket) => {
          socket.destroy();
          resolve(response.statusCode ?? 0);
        });
        client.end();
      });
      expect(status).toBe(101);
      expectOutcomes(await f.runtime(), 0, 0, 0);
    } finally { for (const socket of sockets) socket.destroy(); }
  });

  it("keeps outcome counters instance-local and resets all buckets on replacement", async () => {
    const first = await serve();
    const second = await serve();
    for (const status of [200, 400, 700]) expect((await first.send(`/fixture/status/${status}`)).status).toBe(status);
    expectOutcomes(await first.runtime(), 1, 1, 1);
    expectOutcomes(await second.runtime(), 0, 0, 0);
    for (const status of [500, 599]) expect((await second.send(`/fixture/status/${status}`)).status).toBe(status);
    expectOutcomes(await second.runtime(), 0, 2, 0);
    expectOutcomes(await first.runtime(), 1, 1, 1);
    await first.closeFront();
    const replacement = await serve();
    expectOutcomes(await replacement.runtime(), 0, 0, 0);
    expectOutcomes(await second.runtime(), 0, 2, 0);
    expect((await replacement.send("/fixture/status/302")).status).toBe(302);
    expectOutcomes(await replacement.runtime(), 1, 0, 0);
  });
});
