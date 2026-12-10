// Stateless transport fixtures only; execute in the allocated E2B unit venue, not on the host.
// The tests-only commit is presence RED, not independent reproduction of behavioral failures.
import { Agent, createServer, request, type IncomingMessage, type RequestOptions, type ServerResponse } from "node:http";
import { once } from "node:events";
import { createConnection } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

type Target = { name: string; revision: number; port: number };
type Router = {
  readonly url: string;
  readonly generation: number;
  readonly current: Readonly<Target> | undefined;
  activeRequests(target: Target): number;
  switchTo(target: Target, expectedGeneration: number): Promise<number>;
  close(): Promise<void>;
};
type Factory = (name: string, port?: number) => Promise<Router>;
const cleanups: Array<() => void | Promise<void>> = [];
const NAME = "routing-fixture";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function factory(): Promise<Factory> {
  // Nonliteral import lets the RED file collect all named tests without the product module.
  const modulePath = "./local-revision-router.ts";
  const module = await import(/* @vite-ignore */ modulePath).catch((cause: unknown) => {
    throw new Error("presence RED: local routing-core module unavailable", { cause });
  });
  expect(module.createLocalRevisionRouter, "presence RED: router factory").toBeTypeOf("function");
  return module.createLocalRevisionRouter as Factory;
}
async function router(port?: number) {
  const create = await factory();
  const value = await create(NAME, port);
  cleanups.push(() => value.close());
  return value;
}
async function fixture(revision: number) {
  const received: string[] = [];
  const arrivals = new Map<string, ReturnType<typeof deferred<ServerResponse>>>();
  const arrival = (id: string) => {
    let value = arrivals.get(id);
    if (!value) { value = deferred<ServerResponse>(); arrivals.set(id, value); }
    return value;
  };
  const body = { status: "ok", worker: "ready", deployment: { name: NAME, revision } };
  const state = {
    health: (_req: IncomingMessage, res: ServerResponse) => { res.end(JSON.stringify(body)); }
  };
  const server = createServer((req, res) => {
    if (req.url === "/health") { state.health(req, res); return; }
    const id = req.url!.slice("/fixture/".length);
    received.push(id);
    const streaming = id.startsWith("stream");
    res.setHeader("content-type", streaming ? "text/event-stream" : "text/plain");
    // These headers must not turn this anonymous fixture transport into a general proxy.
    res.setHeader("set-cookie", "fixture=ignored");
    res.setHeader("x-fixture-extra", "ignored");
    if (streaming || id.startsWith("hold")) {
      res.write(streaming ? `data: ${revision}:${id}:0\n\n` : `${revision}:${id}:start|`);
    } else res.end(`${revision}:${id}`);
    arrival(id).resolve(res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const port = (server.address() as { port: number }).port;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  cleanups.push(close);
  return { target: { name: NAME, revision, port }, body, state, received, seen: (id: string) => arrival(id).promise, close };
}
function gateHealth(backend: Awaited<ReturnType<typeof fixture>>) {
  const entered = deferred<void>();
  const release = deferred<void>();
  backend.state.health = (_req, res) => {
    entered.resolve();
    void release.promise.then(() => res.end(JSON.stringify(backend.body)));
  };
  return { entered: entered.promise, release: () => release.resolve() };
}
function open(url: string, options: RequestOptions = {}) {
  return new Promise<{ response: IncomingMessage; body: Promise<string> }>((resolve, reject) => {
    const req = request(url, { agent: false, ...options }, (response) => {
      const body = new Promise<string>((done, fail) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { text += chunk; });
        response.once("end", () => done(text));
        response.once("error", fail);
      });
      void body.catch(() => undefined); // A deliberately aborted stream may fail before its assertion.
      resolve({ response, body });
    });
    req.once("error", reject);
    req.end();
  });
}
async function read(url: string, options: RequestOptions = {}) {
  const result = await open(url, options);
  return { status: result.response.statusCode, headers: result.response.headers, body: await result.body };
}
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe("local revision routing core (presence RED when absent)", () => {
  it("keeps an empty listener unavailable after initial readiness failure", async () => {
    const route = await router();
    const bad = await fixture(1);
    bad.body.worker = "starting";
    expect((await read(`${route.url}/fixture/empty`)).status).toBe(503);
    await expect(route.switchTo(bad.target, 0)).rejects.toThrow();
    expect(route.current).toBeUndefined();
    expect(route.generation).toBe(0);
    expect((await read(`${route.url}/fixture/still-empty`)).status).toBe(503);
    expect(bad.received).toEqual([]);
  });

  it("rejects invalid target and health identities without disturbing the old route", async () => {
    const route = await router();
    const old = await fixture(1);
    const bad = await fixture(2);
    await route.switchTo(old.target, 0);
    for (const target of [
      { ...bad.target, name: "other" }, { ...bad.target, revision: 0 },
      { ...bad.target, port: 0 }, { ...bad.target, port: 65_536 },
      { ...bad.target, port: 1.5 }, { ...bad.target, port: Number(new URL(route.url).port) }
    ]) await expect(route.switchTo(target, 1)).rejects.toThrow();
    for (const body of [
      {}, { ...bad.body, deployment: { name: "other", revision: 2 } },
      { ...bad.body, deployment: { name: NAME, revision: 1 } },
      { ...bad.body, worker: "starting" }, { ...bad.body, status: "draining" }
    ]) {
      bad.state.health = (_req, res) => { res.end(JSON.stringify(body)); };
      await expect(route.switchTo(bad.target, 1)).rejects.toThrow();
      expect(route.current).toEqual(old.target);
      expect(route.generation).toBe(1);
      expect((await read(`${route.url}/fixture/old`)).body).toBe("1:old");
    }
    expect(bad.received).toEqual([]);
  });

  it("bounds readiness bytes and refuses malformed bodies and redirects", async () => {
    const route = await router();
    const old = await fixture(1);
    const bad = await fixture(2);
    await route.switchTo(old.target, 0);
    for (const body of ["not-json", "null", " ".repeat(4097)]) {
      bad.state.health = (_req, res) => { res.end(body); };
      await expect(route.switchTo(bad.target, 1)).rejects.toThrow();
    }
    bad.state.health = (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${old.target.port}/health` });
      res.end(JSON.stringify(bad.body));
    };
    await expect(route.switchTo(bad.target, 1)).rejects.toThrow();
    await bad.close();
    await expect(route.switchTo(bad.target, 1)).rejects.toThrow();
    expect(route.current).toEqual(old.target);
    expect((await read(`${route.url}/fixture/alive`)).body).toBe("1:alive");
  });

  it("times out incomplete readiness and leaves the old target selected", async () => {
    const route = await router();
    const old = await fixture(1);
    const bad = await fixture(2);
    await route.switchTo(old.target, 0);
    const entered = deferred<void>();
    const disconnected = deferred<void>();
    bad.state.health = (_req, res) => {
      res.once("close", () => disconnected.resolve());
      res.write('{"status":');
      entered.resolve();
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const switching = expect(route.switchTo(bad.target, 1)).rejects.toThrow();
    await entered.promise;
    await vi.advanceTimersByTimeAsync(2_000);
    await switching;
    await disconnected.promise;
    vi.useRealTimers();
    expect(route.generation).toBe(1);
    expect(route.current).toEqual(old.target);
  });

  it("fences concurrent readiness and rejects stale generations through ABA rollback", async () => {
    const route = await router();
    const old = await fixture(1);
    const slow = await fixture(2);
    const winner = await fixture(3);
    await route.switchTo(old.target, 0);
    const gate = gateHealth(slow);
    const stale = expect(route.switchTo(slow.target, 1)).rejects.toThrow(/generation/i);
    await gate.entered;
    expect(await route.switchTo(winner.target, 1)).toBe(2);
    expect((await read(`${route.url}/fixture/winner`)).body).toBe("3:winner");
    expect(await route.switchTo(old.target, 2)).toBe(3);
    gate.release();
    await stale;
    await expect(route.switchTo(winner.target, 1)).rejects.toThrow(/generation/i);
    expect(route.generation).toBe(3);
    expect(route.current).toEqual(old.target);
  });

  it("snapshots candidate identity before asynchronous readiness", async () => {
    const route = await router();
    const next = await fixture(2);
    const gate = gateHealth(next);
    const input = { ...next.target };
    const switching = route.switchTo(input, 0);
    await gate.entered;
    input.name = "mutated";
    input.revision = 99;
    input.port = Number(new URL(route.url).port);
    gate.release();
    await switching;
    expect(route.current).toEqual(next.target);
    expect(Object.isFrozen(route.current)).toBe(true);
  });

  it("serves unique fresh and keep-alive GET traffic across one stable-URL switch", async () => {
    const route = await router();
    const old = await fixture(1);
    const next = await fixture(2);
    const agent = new Agent({ keepAlive: true, maxSockets: 8 });
    cleanups.push(() => agent.destroy());
    await route.switchTo(old.target, 0);
    const stableUrl = route.url;
    const results: Array<{ id: string; body: string; status: number | undefined }> = [];
    const phase = async (name: string) => {
      await Promise.all(Array.from({ length: 8 }, async (_, index) => {
        const id = `${name}-${index}`;
        const result = await read(`${stableUrl}/fixture/${id}`, { agent: index % 2 ? agent : false });
        results.push({ id, body: result.body, status: result.status });
      }));
    };
    await phase("before");
    const inFlight = await open(`${stableUrl}/fixture/hold-cutover`);
    const held = await old.seen("hold-cutover");
    const gate = gateHealth(next);
    const switching = route.switchTo(next.target, 1);
    await gate.entered;
    await phase("during");
    gate.release();
    expect(await switching).toBe(2);
    await phase("after");
    held.end("end");
    expect(await inFlight.body).toBe("1:hold-cutover:start|end");
    expect(route.url).toBe(stableUrl);
    expect(results).toHaveLength(24);
    expect(new Set(results.map(({ id }) => id)).size).toBe(24);
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.body).toBe(`${result.id.startsWith("after") ? 2 : 1}:${result.id}`);
    }
    expect([...old.received, ...next.received].sort()).toEqual([...results.map(({ id }) => id), "hold-cutover"].sort());
    expect(route.activeRequests(old.target)).toBe(0);
    expect(route.activeRequests(next.target)).toBe(0);
  });

  it("finishes an already-open SSE on old while new requests use new", async () => {
    const route = await router();
    const old = await fixture(1);
    const next = await fixture(2);
    await route.switchTo(old.target, 0);
    const stream = await open(`${route.url}/fixture/stream-old`);
    const held = await old.seen("stream-old");
    expect(route.activeRequests(old.target)).toBe(1);
    await route.switchTo(next.target, 1);
    expect(route.activeRequests(old.target)).toBe(1);
    expect((await read(`${route.url}/fixture/new`)).body).toBe("2:new");
    held.end("data: 1:stream-old:1\n\n");
    expect(await stream.body).toBe("data: 1:stream-old:0\n\ndata: 1:stream-old:1\n\n");
    expect(route.activeRequests(old.target)).toBe(0);
    expect((await read(`http://127.0.0.1:${old.target.port}/fixture/not-stopped`)).status).toBe(200);
  });

  it("settles client abort exactly once without consuming another active request", async () => {
    const route = await router();
    const backend = await fixture(1);
    await route.switchTo(backend.target, 0);
    const first = await open(`${route.url}/fixture/hold-abort`);
    const firstBackend = await backend.seen("hold-abort");
    const second = await open(`${route.url}/fixture/hold-retained`);
    const secondBackend = await backend.seen("hold-retained");
    expect(route.activeRequests(backend.target)).toBe(2);
    const disconnected = once(firstBackend, "close");
    first.response.destroy(new Error("Intentional fixture client abort"));
    await disconnected;
    await expect(first.body).rejects.toThrow();
    expect(route.activeRequests(backend.target)).toBe(1);
    secondBackend.end("end");
    await second.body;
    expect(route.activeRequests(backend.target)).toBe(0);
  });

  it("settles upstream response errors without replaying to the retained revision", async () => {
    const route = await router();
    const old = await fixture(1);
    const next = await fixture(2);
    await route.switchTo(old.target, 0);
    await route.switchTo(next.target, 1);
    const stream = await open(`${route.url}/fixture/hold-error`);
    (await next.seen("hold-error")).destroy();
    await expect(stream.body).rejects.toThrow();
    expect(route.activeRequests(next.target)).toBe(0);
    expect(old.received).toEqual([]);
    expect(next.received).toEqual(["hold-error"]);
  });

  it("returns a bounded failure rather than retrying when a selected backend disappears", async () => {
    const route = await router();
    const old = await fixture(1);
    const next = await fixture(2);
    await route.switchTo(old.target, 0);
    await route.switchTo(next.target, 1);
    await next.close();
    expect((await read(`${route.url}/fixture/no-replay`)).status).toBe(502);
    expect(route.activeRequests(next.target)).toBe(0);
    expect(old.received).toEqual([]);
    expect(route.current).toEqual(next.target);
  });

  it("rejects an occupied listener without disturbing its owner", async () => {
    const route = await router();
    const backend = await fixture(1);
    await route.switchTo(backend.target, 0);
    const create = await factory();
    await expect(create(NAME, Number(new URL(route.url).port))).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect((await read(`${route.url}/fixture/owner`)).body).toBe("1:owner");
  });

  it("closes streams, idle sockets and readiness, prevents late commit, and releases the port", async () => {
    const route = await router();
    const old = await fixture(1);
    const next = await fixture(2);
    await route.switchTo(old.target, 0);
    const stream = await open(`${route.url}/fixture/hold-close`);
    const gate = gateHealth(next);
    const switching = expect(route.switchTo(next.target, 1)).rejects.toThrow();
    await gate.entered;
    const port = Number(new URL(route.url).port);
    const idle = createConnection({ host: "127.0.0.1", port });
    cleanups.push(() => { idle.destroy(); });
    await once(idle, "connect");
    const idleClosed = once(idle, "close");
    await Promise.all([route.close(), route.close()]);
    await idleClosed;
    gate.release();
    await switching;
    await expect(stream.body).rejects.toThrow();
    expect(route.generation).toBe(1);
    expect(route.current).toEqual(old.target);
    expect(route.activeRequests(old.target)).toBe(0);
    await expect(route.switchTo(next.target, 1)).rejects.toThrow(/closed/i);
    const rebound = await router(port);
    expect(rebound.url).toBe(route.url);
    expect((await read(`${rebound.url}/fixture/empty`)).status).toBe(503);
  });

  it("refuses unsupported methods, URL forms, credentials and request headers", async () => {
    const route = await router();
    const backend = await fixture(1);
    await route.switchTo(backend.target, 0);
    for (const method of ["POST", "HEAD", "OPTIONS"]) {
      expect((await read(`${route.url}/fixture/refused`, { method })).status).toBe(400);
    }
    for (const path of ["/", "/health?x=1", "/fixture/x?y=1", "/fixture/%78", "//fixture/x", "http://example.invalid/fixture/x"]) {
      expect((await read(route.url, { path })).status).toBe(400);
    }
    for (const headers of [
      { authorization: "fixture-auth-refused" }, { cookie: "fixture=refused" },
      { origin: "http://example.invalid" }, { "x-custom": "refused" }, { "content-length": "0" }
    ]) expect((await read(`${route.url}/fixture/refused`, { headers })).status).toBe(400);
    expect(backend.received).toEqual([]);
    const accepted = await read(`${route.url}/fixture/accepted`);
    expect(accepted.status).toBe(200);
    expect(accepted.headers["content-type"]).toBe("text/plain");
    expect(accepted.headers["set-cookie"]).toBeUndefined();
    expect(accepted.headers["x-fixture-extra"]).toBeUndefined();
    expect((await read(`${route.url}/health`)).body).toBe(JSON.stringify(backend.body));
  });

  it("refuses HTTP upgrades and CONNECT tunnels", async () => {
    const route = await router();
    const backend = await fixture(1);
    await route.switchTo(backend.target, 0);
    await expect(read(`${route.url}/fixture/upgrade`, {
      headers: { connection: "upgrade", upgrade: "fixture" }
    })).rejects.toThrow();
    await expect(read(route.url, { method: "CONNECT", path: "127.0.0.1:1" })).rejects.toThrow();
    expect(backend.received).toEqual([]);
  });

  it("bounds a streaming response by an absolute deadline and releases its count", async () => {
    const route = await router();
    const backend = await fixture(1);
    await route.switchTo(backend.target, 0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stream = await open(`${route.url}/fixture/stream-deadline`);
    const held = await backend.seen("stream-deadline");
    const disconnected = once(held, "close");
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(stream.body).rejects.toThrow();
    await disconnected;
    expect(route.activeRequests(backend.target)).toBe(0);
  });

  it("bounds response bytes and aborts rather than completing an oversized stream", async () => {
    const route = await router();
    const backend = await fixture(1);
    await route.switchTo(backend.target, 0);
    const stream = await open(`${route.url}/fixture/hold-large`);
    const held = await backend.seen("hold-large");
    held.end("x".repeat(1_048_577));
    await expect(stream.body).rejects.toThrow();
    expect(route.activeRequests(backend.target)).toBe(0);
    expect(backend.received).toEqual(["hold-large"]);
  });
});
