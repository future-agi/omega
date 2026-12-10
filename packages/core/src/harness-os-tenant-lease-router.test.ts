/**
 * SIGNPOSTING proofs for the tenant router (`harness-os/tenant-lease/router.ts`).
 *
 * Two evidence classes, kept separate on purpose:
 *
 *  1. UNIT - the follow-409 discipline against two scripted stub upstreams, in-process. No
 *     Docker, no store: what is being proven here is the ROUTER's contract - one follow to the
 *     named owner, refusals never masked, the owner cache a hint that any 409 kills.
 *
 *  2. LIVE - the runnable wrapper `examples/multinode/router.mjs` (from dist, exactly as a user
 *     runs it) in front of TWO real `node.mjs` processes sharing one throwaway Postgres. Writes
 *     through the router land on the owning node regardless of which upstream was tried first; a
 *     SIGKILL failover is followed to the survivor; the journal stays linear. When Docker or the
 *     built dist is unavailable this SKIPS LOUDLY - a quiet green here would claim a live proof
 *     that never ran.
 *
 * Containers created here carry `omega.multinode.demo=1` plus a unique run label, and cleanup
 * removes ONLY by that run label. Nothing else on the host is touched.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { postgresStartupFailure } from "../test/postgres-startup-diagnostics.js";

import { createTenantRouter, defaultInitialTenantNode, routedFetch } from "./harness-os-tenant-lease.js";
import { attemptUpstream, parseRefusal, relayReply, type UpstreamReply } from "./harness-os/tenant-lease/router-upstream.js";

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return { ...actual, request: vi.fn(actual.request) };
});

// Small, deterministic streams: control chunk boundaries without sockets or large inputs.
async function peekInMemory(chunks: Buffer[], maxPeekBytes: number, statusCode = 409): Promise<UpstreamReply> {
  const response = Object.assign(Readable.from(chunks, { objectMode: false }), {
    statusCode,
    headers: { "content-type": "application/json", "x-stub-mark": "kept" }
  }) as IncomingMessage;
  vi.mocked(httpRequest).mockClear();
  vi.mocked(httpRequest).mockImplementationOnce(((_options: unknown, onResponse: (value: IncomingMessage) => void) => {
    const request = new EventEmitter() as ClientRequest;
    request.end = vi.fn(() => {
      onResponse(response);
      return request;
    });
    return request;
  }) as typeof httpRequest);
  const reply = await attemptUpstream(
    new URL("http://upstream.invalid"),
    { method: "POST", headers: {} } as IncomingMessage,
    "/tenants/sample/work",
    Buffer.alloc(0),
    1_000,
    maxPeekBytes
  );
  if (reply.kind !== "reply") {
    throw new Error(reply.detail);
  }
  return reply;
}

async function expectVerbatimRelay(reply: UpstreamReply, body: Buffer): Promise<void> {
  const destination = Object.assign(new PassThrough(), { writeHead: vi.fn() });
  const forwarded: Buffer[] = [];
  destination.on("data", (chunk: Buffer) => forwarded.push(chunk));
  const finished = once(destination, "finish");
  relayReply(destination as unknown as ServerResponse, reply, "node-a", 1);
  await finished;
  expect(Buffer.concat(forwarded)).toEqual(body);
  expect(destination.writeHead).toHaveBeenCalledWith(reply.statusCode, {
    "content-type": "application/json",
    "x-stub-mark": "kept",
    "x-omega-routed-to": "node-a",
    "x-omega-route-hops": "1"
  });
  expect(httpRequest).toHaveBeenCalledTimes(1);
}

const smallRefusal = Buffer.from(JSON.stringify({ error: "lease_held", currentOwnerId: "node-b" }));

describe("tenant router: retained 409 prefix byte cap (in-memory)", () => {
  it.each([
    { name: "first chunk crosses", chunks: [Buffer.from("abcde")], cap: 3 },
    { name: "later chunk crosses", chunks: [Buffer.from("ab"), Buffer.from("cdef"), Buffer.from("gh")], cap: 3 },
    { name: "chunk starts at the cap", chunks: [Buffer.from("abc"), Buffer.from("de"), Buffer.from("f")], cap: 3 },
    { name: "zero cap", chunks: [Buffer.from("ab"), Buffer.from("cd")], cap: 0 },
    { name: "cap splits a UTF-8 character", chunks: [Buffer.from("é!")], cap: 1 },
    { name: "valid refusal prefix with trailing byte", chunks: [smallRefusal, Buffer.from(" ")], cap: smallRefusal.length }
  ])("$name: retains only the cap, relays every byte, and does not follow", async ({ chunks, cap }) => {
    const body = Buffer.concat(chunks);
    const concatenatedBytes: number[] = [];
    const originalConcat = Buffer.concat;
    const concat = vi.spyOn(Buffer, "concat").mockImplementation((parts, length) => {
      concatenatedBytes.push(parts.reduce((total, part) => total + part.length, 0));
      return originalConcat(parts, length);
    });
    let reply: UpstreamReply;
    try {
      reply = await peekInMemory(chunks, cap);
    } finally {
      concat.mockRestore();
    }
    expect(reply.peeked).toEqual(body.subarray(0, cap));
    expect(reply.peeked.length).toBe(cap);
    expect(concatenatedBytes.every((bytes) => bytes <= cap)).toBe(true);
    expect(reply.complete).toBe(false);
    expect(parseRefusal(reply)).toBeUndefined();
    await expectVerbatimRelay(reply, body);
  });

  it.each([
    { name: "below the cap", body: smallRefusal, cap: smallRefusal.length + 1 },
    { name: "exactly at the cap", body: smallRefusal, cap: smallRefusal.length },
    { name: "empty at zero cap", body: Buffer.alloc(0), cap: 0 }
  ])("$name: completes and preserves bounded refusal parsing", async ({ body, cap }) => {
    const chunks = body.length === 0 ? [] : [body.subarray(0, 2), body.subarray(2)];
    const reply = await peekInMemory(chunks, cap);
    expect(reply.peeked).toEqual(body);
    expect(reply.complete).toBe(true);
    expect(parseRefusal(reply)).toEqual(body.length === 0 ? undefined : { error: "lease_held", currentOwnerId: "node-b" });
    await expectVerbatimRelay(reply, body);
  });

  it("non-409 replies remain unpeeked streams", async () => {
    const body = Buffer.from("hello");
    const reply = await peekInMemory([body], 1, 200);
    expect(reply.peeked.length).toBe(0);
    expect(reply.complete).toBe(false);
    await expectVerbatimRelay(reply, body);
  });
});

// ---------------------------------------------------------------------------------------------
// Stub upstreams: scripted responses + a hit ledger, so every assertion can also say which
// upstream was consulted and how often.
// ---------------------------------------------------------------------------------------------

interface StubHit {
  method: string;
  url: string;
  body: string;
}

interface StubBehavior {
  status: number;
  body: Record<string, unknown> | string;
  headers?: Record<string, string>;
}

interface Stub {
  url: string;
  hits: StubHit[];
  behave: (fn: (hit: StubHit) => StubBehavior) => void;
  close: () => Promise<void>;
}

async function startStub(initial: (hit: StubHit) => StubBehavior): Promise<Stub> {
  let behavior = initial;
  const hits: StubHit[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const hit: StubHit = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        body: Buffer.concat(chunks).toString("utf8")
      };
      hits.push(hit);
      const reply = behavior(hit);
      const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      res.writeHead(reply.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
        ...(reply.headers ?? {})
      });
      res.end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    behave: (fn) => {
      behavior = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function startRouterServer(handler: (req: never, res: never) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler as Parameters<typeof createServer>[1]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

const openedCloseables: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (openedCloseables.length > 0) {
    await openedCloseables.pop()?.();
  }
});

async function twoStubRouter(options: {
  a: (hit: StubHit) => StubBehavior;
  b: (hit: StubHit) => StubBehavior;
  cacheTtlMs?: number;
  first?: string;
  maxBodyBytes?: number;
}): Promise<{ routerUrl: string; a: Stub; b: Stub; cacheSize: () => number }> {
  const a = await startStub(options.a);
  const b = await startStub(options.b);
  const router = createTenantRouter({
    nodes: [
      { name: "node-a", url: a.url },
      { name: "node-b", url: b.url }
    ],
    ...(options.cacheTtlMs !== undefined ? { ownerCache: { ttlMs: options.cacheTtlMs } } : {}),
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    ...(options.first !== undefined ? { chooseInitialNode: () => options.first as string } : {})
  });
  const served = await startRouterServer(router.handler as never);
  openedCloseables.push(served.close, b.close, a.close);
  return { routerUrl: served.url, a, b, cacheSize: router.ownerCacheSize };
}

const leaseHeldNamingA: StubBehavior = {
  status: 409,
  body: { error: "lease_held", nodeId: "node-b", currentOwnerId: "node-a" }
};
const leaseHeldNamingB: StubBehavior = {
  status: 409,
  body: { error: "lease_held", nodeId: "node-a", currentOwnerId: "node-b" }
};

describe("tenant router: the follow-409 discipline (unit, stub upstreams)", () => {
  it("wrong node -> ONE retry at the named owner -> 200, with honest hop headers", async () => {
    const { routerUrl, a, b } = await twoStubRouter({
      a: () => leaseHeldNamingB,
      b: () => ({ status: 200, body: { nodeId: "node-b", ok: true } }),
      first: "node-a"
    });
    const response = await fetch(`${routerUrl}/tenants/acme/work`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ marker: "m1" })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-omega-routed-to")).toBe("node-b");
    expect(response.headers.get("x-omega-route-hops")).toBe("2");
    expect(a.hits).toHaveLength(1);
    expect(b.hits).toHaveLength(1);
    // The owner received the SAME body the client sent - the retry replayed it.
    expect(JSON.parse(b.hits[0]?.body ?? "{}")).toEqual({ marker: "m1" });
    expect(b.hits[0]?.url).toBe("/tenants/acme/work");
  });

  it("right node first -> one hop, no second upstream consulted", async () => {
    const { routerUrl, a, b } = await twoStubRouter({
      a: () => ({ status: 200, body: { nodeId: "node-a", ok: true } }),
      b: () => ({ status: 500, body: { error: "must-not-be-called" } }),
      first: "node-a"
    });
    const response = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-omega-routed-to")).toBe("node-a");
    expect(response.headers.get("x-omega-route-hops")).toBe("1");
    expect(a.hits).toHaveLength(1);
    expect(b.hits).toHaveLength(0);
  });

  it("fenced_out is passed through VERBATIM - never retried, never rewritten", async () => {
    const fenced = { error: "fenced_out", nodeId: "node-a", currentOwnerId: "node-b", currentToken: 7 };
    const { routerUrl, a, b } = await twoStubRouter({
      a: () => ({ status: 409, body: fenced, headers: { "x-stub-mark": "kept" } }),
      b: () => ({ status: 200, body: { error: "must-not-be-consulted" } }),
      first: "node-a"
    });
    const response = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(fenced);
    expect(response.headers.get("x-stub-mark")).toBe("kept");
    expect(response.headers.get("x-omega-route-hops")).toBe("1");
    expect(a.hits).toHaveLength(1);
    expect(b.hits).toHaveLength(0);
  });

  it("a SECOND 409 is returned verbatim - one follow is routing, two would be a retry loop", async () => {
    const { routerUrl, a, b } = await twoStubRouter({
      a: () => leaseHeldNamingB,
      b: () => leaseHeldNamingA,
      first: "node-a"
    });
    const response = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(leaseHeldNamingA.body);
    expect(response.headers.get("x-omega-routed-to")).toBe("node-b");
    expect(response.headers.get("x-omega-route-hops")).toBe("2");
    expect(a.hits).toHaveLength(1);
    expect(b.hits).toHaveLength(1);
  });

  it("a 409 naming an owner outside the map is passed through, not guessed at", async () => {
    const strange = { error: "lease_held", currentOwnerId: "node-nobody-knows" };
    const { routerUrl, a, b } = await twoStubRouter({
      a: () => ({ status: 409, body: strange }),
      b: () => ({ status: 200, body: { error: "must-not-be-consulted" } }),
      first: "node-a"
    });
    const response = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(strange);
    expect(response.headers.get("x-omega-route-hops")).toBe("1");
    expect(a.hits).toHaveLength(1);
    expect(b.hits).toHaveLength(0);
  });

  it("owner cache: a write's success is remembered, ANY 409 forgets it, a read teaches nothing", async () => {
    let bMode: "own" | "refuse" = "own";
    const { routerUrl, a, b, cacheSize } = await twoStubRouter({
      a: () => ({ status: 200, body: { nodeId: "node-a", ok: true } }),
      b: () => (bMode === "own" ? { status: 200, body: { nodeId: "node-b", ok: true } } : leaseHeldNamingA),
      cacheTtlMs: 60_000,
      first: "node-b"
    });

    // A journal READ answers 200 from any node; it must NOT plant an ownership hint.
    const read = await fetch(`${routerUrl}/tenants/acme/journal`);
    expect(read.status).toBe(200);
    expect(cacheSize()).toBe(0);

    // A successful WRITE is remembered...
    const write1 = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(write1.headers.get("x-omega-routed-to")).toBe("node-b");
    expect(cacheSize()).toBe(1);

    // ...so the next write skips the choose step entirely (still forced to node-b here, but the
    // hit ledger shows ONE upstream consulted, no follow).
    const write2 = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(write2.headers.get("x-omega-route-hops")).toBe("1");

    // Ownership moves: node-b now refuses, naming node-a. The stale hint costs EXACTLY one extra
    // hop, the 409 kills it, and the follow lands on the new owner.
    bMode = "refuse";
    const write3 = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(write3.status).toBe(200);
    expect(write3.headers.get("x-omega-routed-to")).toBe("node-a");
    expect(write3.headers.get("x-omega-route-hops")).toBe("2");

    // And the cache now hints the NEW owner: the next write is one hop to node-a.
    const aHitsBefore = a.hits.length;
    const write4 = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(write4.headers.get("x-omega-routed-to")).toBe("node-a");
    expect(write4.headers.get("x-omega-route-hops")).toBe("1");
    expect(a.hits.length).toBe(aHitsBefore + 1);
  });

  it("an expired cache entry falls back to the stateless choice", async () => {
    const { routerUrl, b } = await twoStubRouter({
      a: () => leaseHeldNamingB,
      b: () => ({ status: 200, body: { nodeId: "node-b", ok: true } }),
      cacheTtlMs: 50,
      first: "node-a"
    });
    const write1 = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(write1.headers.get("x-omega-route-hops")).toBe("2");
    await sleep(80);
    // Hint expired: back to the forced-wrong first hop, so the follow costs a hop again.
    const write2 = await fetch(`${routerUrl}/tenants/acme/work`, { method: "POST" });
    expect(write2.headers.get("x-omega-route-hops")).toBe("2");
    expect(b.hits).toHaveLength(2);
  });

  it("never buffers an unbounded body: past the cap the request is refused, no upstream touched", async () => {
    const { routerUrl, a, b } = await twoStubRouter({
      a: () => ({ status: 200, body: { ok: true } }),
      b: () => ({ status: 200, body: { ok: true } }),
      first: "node-a",
      maxBodyBytes: 1024
    });
    const response = await fetch(`${routerUrl}/tenants/acme/work`, {
      method: "POST",
      body: "x".repeat(64 * 1024)
    });
    expect(response.status).toBe(413);
    expect(((await response.json()) as { error: string }).error).toBe("payload_too_large");
    expect(a.hits).toHaveLength(0);
    expect(b.hits).toHaveLength(0);
  });

  it("a dead first hop costs one fallback dial; the survivor's ownership refusal is NOT masked", async () => {
    // A listener that is closed immediately: a port that refuses the dial, like a SIGKILLed node.
    const dead = await startStub(() => ({ status: 500, body: {} }));
    await dead.close();
    const b = await startStub(() => leaseHeldNamingA);
    const router = createTenantRouter({
      nodes: [
        { name: "node-a", url: dead.url },
        { name: "node-b", url: b.url }
      ],
      chooseInitialNode: () => "node-a"
    });
    const served = await startRouterServer(router.handler as never);
    openedCloseables.push(served.close, b.close);
    const response = await fetch(`${served.url}/tenants/acme/work`, { method: "POST" });
    // The fallback node's 409 comes through verbatim - the client still learns who owns it.
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe("lease_held");
    expect(response.headers.get("x-omega-routed-to")).toBe("node-b");
    expect(response.headers.get("x-omega-route-hops")).toBe("2");
  });

  it("routedFetch (SDK twin): wrong node -> follow once -> 200", async () => {
    const a = await startStub(() => leaseHeldNamingB);
    const b = await startStub(() => ({ status: 200, body: { nodeId: "node-b", ok: true } }));
    openedCloseables.push(b.close, a.close);
    const result = await routedFetch({ "node-a": a.url, "node-b": b.url }, "acme", {
      body: JSON.stringify({ marker: "sdk-1" }),
      headers: { "content-type": "application/json" },
      chooseInitialNode: () => "node-a"
    });
    expect(result.response.status).toBe(200);
    expect(result.routedTo).toBe("node-b");
    expect(result.hops).toBe(2);
    expect(JSON.parse(b.hits[0]?.body ?? "{}")).toEqual({ marker: "sdk-1" });
  });

  it("routedFetch: fenced_out is the answer, one hop, nothing followed", async () => {
    const fenced = { error: "fenced_out", currentOwnerId: "node-b" };
    const a = await startStub(() => ({ status: 409, body: fenced }));
    const b = await startStub(() => ({ status: 200, body: { error: "must-not-be-consulted" } }));
    openedCloseables.push(b.close, a.close);
    const result = await routedFetch({ "node-a": a.url, "node-b": b.url }, "acme", {
      chooseInitialNode: () => "node-a"
    });
    expect(result.response.status).toBe(409);
    expect(await result.response.json()).toEqual(fenced);
    expect(result.hops).toBe(1);
    expect(b.hits).toHaveLength(0);
  });

  it("routedFetch: when the named owner is unreachable, the ORIGINAL 409 is returned", async () => {
    const gone = await startStub(() => ({ status: 200, body: {} }));
    await gone.close();
    const a = await startStub(() => leaseHeldNamingB);
    openedCloseables.push(a.close);
    const result = await routedFetch({ "node-a": a.url, "node-b": gone.url }, "acme", {
      chooseInitialNode: () => "node-a"
    });
    expect(result.response.status).toBe(409);
    expect(((await result.response.json()) as { error: string }).error).toBe("lease_held");
    expect(result.hops).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
// LIVE: router.mjs (dist) in front of two real node.mjs processes over one throwaway Postgres.
// ---------------------------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const NODE_SCRIPT = path.join(REPO_ROOT, "examples/multinode/node.mjs");
const ROUTER_SCRIPT = path.join(REPO_ROOT, "examples/multinode/router.mjs");
const DIST_ROUTER = path.join(REPO_ROOT, "packages/core/dist/harness-os/tenant-lease/router.js");

const RUN_ID = randomBytes(4).toString("hex");
const PG_CONTAINER = `omega-router-test-${RUN_ID}`;
const PG_DB = "omega_router_test";
const TTL_MS = 6_000;
const RENEW_MS = 2_000;

function dockerAvailable(): boolean {
  if (process.env["OMEGA_TENANT_LEASE_PG_TEST"] === "0") {
    return false;
  }
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000
    });
    return true;
  } catch {
    return false;
  }
}

const distReady = existsSync(DIST_ROUTER);
const liveEnabled = dockerAvailable() && distReady;

interface SpawnedProcess {
  name: string;
  child: ChildProcess;
  out: string[];
  err: string[];
  port: number;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
}

const liveProcesses: SpawnedProcess[] = [];
let liveWorkDir = "";
let liveBootFailure: string | undefined;

function spawnScript(name: string, script: string, env: Record<string, string>): SpawnedProcess {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const record: SpawnedProcess = {
    name,
    child,
    out: [],
    err: [],
    port: 0,
    exited: false,
    exitCode: null,
    exitSignal: null
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => record.out.push(chunk));
  child.stderr?.on("data", (chunk: string) => record.err.push(chunk));
  child.on("exit", (code, signal) => {
    record.exited = true;
    record.exitCode = code;
    record.exitSignal = signal;
  });
  liveProcesses.push(record);
  return record;
}

async function waitForReadyLine(record: SpawnedProcess, prefix: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const line = record.out
      .join("")
      .split("\n")
      .find((candidate) => candidate.startsWith(prefix));
    if (line !== undefined) {
      const ready = JSON.parse(line.slice(prefix.length)) as Record<string, unknown>;
      record.port = Number(ready["port"]);
      return ready;
    }
    if (record.exited) {
      throw new Error(`${record.name} exited before ready:\n${record.err.join("")}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`${record.name} never printed ${prefix}:\n${record.err.join("")}`);
    }
    await sleep(100);
  }
}

async function startLeaseNode(nodeId: string): Promise<SpawnedProcess> {
  const stateDir = path.join(liveWorkDir, `state-${nodeId}`);
  mkdirSync(stateDir, { recursive: true });
  const record = spawnScript(nodeId, NODE_SCRIPT, {
    OMEGA_NODE_ID: nodeId,
    OMEGA_PORT: "0",
    OMEGA_LEASE_PG: `postgres://postgres:omega-router-test@127.0.0.1:5432/${PG_DB}`,
    OMEGA_LEASE_PG_PSQL_DOCKER: PG_CONTAINER,
    OMEGA_LEASE_TTL_MS: String(TTL_MS),
    OMEGA_LEASE_RENEW_MS: String(RENEW_MS),
    OMEGA_STATE_DIR: stateDir
  });
  await waitForReadyLine(record, "OMEGA_NODE_READY ", 90_000);
  return record;
}

async function postWork(routerPort: number, tenantId: string, marker: string): Promise<{
  status: number;
  body: Record<string, unknown>;
  routedTo: string | null;
  hops: string | null;
}> {
  const response = await fetch(`http://127.0.0.1:${routerPort}/tenants/${encodeURIComponent(tenantId)}/work`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ marker })
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    routedTo: response.headers.get("x-omega-routed-to"),
    hops: response.headers.get("x-omega-route-hops")
  };
}

describe.skipIf(!liveEnabled)("tenant router: LIVE - router.mjs over two real nodes and Postgres", () => {
  let nodeA: SpawnedProcess;
  let nodeB: SpawnedProcess;
  let router: SpawnedProcess;
  /** Tenant whose stateless hash choice is node-a / node-b respectively; BOTH owned by node-a. */
  let tenantHashA = "";
  let tenantHashB = "";
  const accepted: string[] = [];

  beforeAll(async () => {
    let lastReadinessError: unknown;
    try {
      liveWorkDir = mkdtempSync(path.join(os.tmpdir(), `omega-router-test-${RUN_ID}-`));
      try {
        execFileSync("docker", ["image", "inspect", "postgres:16"], { stdio: ["ignore", "pipe", "pipe"] });
      } catch {
        execFileSync("docker", ["pull", "postgres:16"], { stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
      }
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          PG_CONTAINER,
          "--label",
          "omega.multinode.demo=1",
          "--label",
          `omega.multinode.run=${RUN_ID}`,
          "-e",
          "POSTGRES_PASSWORD=omega-router-test",
          "-e",
          `POSTGRES_DB=${PG_DB}`,
          "postgres:16"
        ],
        { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }
      );
      // postgres:16 restarts once after initdb. Two consecutive SOCKET ready checks do not
      // discriminate — both can land inside the temporary init server's window — so the check
      // below is the one that can only be satisfied by the final server. See
      // harness-os-tenant-lease-multiserver.test.ts for the measured mechanism.
      const deadline = Date.now() + 120_000;
      let consecutive = 0;
      while (consecutive < 2) {
        try {
          execFileSync("docker", ["exec", PG_CONTAINER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", PG_DB], {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 15_000
          });
          execFileSync(
            "docker",
            ["exec", "-i", PG_CONTAINER, "psql", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", PG_DB, "-c", "SELECT 1"],
            { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 }
          );
          consecutive += 1;
        } catch (error) {
          lastReadinessError = error;
          consecutive = 0;
        }
        if (Date.now() > deadline) {
          throw new Error("postgres never became ready within 120s");
        }
        await sleep(1_000);
      }

      nodeA = await startLeaseNode("node-a");
      nodeB = await startLeaseNode("node-b");

      router = spawnScript("router", ROUTER_SCRIPT, {
        OMEGA_ROUTER_PORT: "0",
        OMEGA_ROUTER_NODES: `node-a=http://127.0.0.1:${nodeA.port},node-b=http://127.0.0.1:${nodeB.port}`,
        OMEGA_ROUTER_CACHE_TTL_MS: "2000"
      });
      await waitForReadyLine(router, "OMEGA_ROUTER_READY ", 30_000);

      // Find one tenant the stateless hash sends to node-a first, one it sends to node-b first.
      const names = ["node-a", "node-b"];
      for (let index = 0; tenantHashA === "" || tenantHashB === ""; index += 1) {
        const candidate = `tenant-${RUN_ID}-${index}`;
        const first = defaultInitialTenantNode(candidate, names);
        if (first === "node-a" && tenantHashA === "") {
          tenantHashA = candidate;
        } else if (first === "node-b" && tenantHashB === "") {
          tenantHashB = candidate;
        }
      }

      // node-a takes BOTH tenants, directly (not through the router): now one of them hashes to
      // the WRONG node, which is exactly the case the router exists for.
      for (const tenantId of [tenantHashA, tenantHashB]) {
        const direct = await fetch(`http://127.0.0.1:${nodeA.port}/tenants/${tenantId}/work`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ marker: `seed-${tenantId}` })
        });
        if (direct.status !== 200) {
          throw new Error(`seeding ${tenantId} on node-a failed: HTTP ${direct.status}`);
        }
        accepted.push(`seed-${tenantId}`);
      }
    } catch (error) {
      liveBootFailure = postgresStartupFailure(PG_CONTAINER, error, lastReadinessError);
    }
  }, 300_000);

  afterAll(() => {
    for (const record of liveProcesses) {
      if (!record.exited) {
        try {
          record.child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    try {
      execFileSync("docker", ["rm", "-f", "-v", PG_CONTAINER], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    } catch {
      // Best effort: remove this retained container and its anonymous data volume.
    }
    // Belt and braces, scoped to THIS run's label only.
    try {
      const stragglers = execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.multinode.run=${RUN_ID}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000
      })
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      for (const id of stragglers) {
        execFileSync("docker", ["rm", "-f", "-v", id], { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
      }
    } catch {
      // sweep is best-effort
    }
  }, 120_000);

  it("booted one Postgres, two real nodes, and the runnable router", () => {
    expect(liveBootFailure, `live boot failed: ${liveBootFailure ?? ""}`).toBeUndefined();
    expect(nodeA.port).toBeGreaterThan(0);
    expect(nodeB.port).toBeGreaterThan(0);
    expect(router.port).toBeGreaterThan(0);
  });

  it("every write through the router lands on the owner, regardless of the first hop", async () => {
    expect(liveBootFailure).toBeUndefined();

    // First hop already right: one hop.
    const direct = await postWork(router.port, tenantHashA, "live-direct");
    expect(direct.status).toBe(200);
    expect(direct.body["nodeId"]).toBe("node-a");
    expect(direct.routedTo).toBe("node-a");
    expect(direct.hops).toBe("1");
    accepted.push("live-direct");

    // First hop WRONG: node-b refuses 409 naming node-a; the router follows once and the write
    // still lands on the owner. The client never learned any of that happened.
    const followed = await postWork(router.port, tenantHashB, "live-followed");
    expect(followed.status).toBe(200);
    expect(followed.body["nodeId"]).toBe("node-a");
    expect(followed.routedTo).toBe("node-a");
    expect(followed.hops).toBe("2");
    accepted.push("live-followed");
  }, 60_000);

  it("SIGKILL failover: the refusal is passed through during the TTL, then the router follows ownership to the survivor", async () => {
    expect(liveBootFailure).toBeUndefined();

    nodeA.child.kill("SIGKILL");
    const killDeadline = Date.now() + 10_000;
    while (!nodeA.exited && Date.now() < killDeadline) {
      await sleep(25);
    }
    expect(nodeA.exitSignal).toBe("SIGKILL");

    // Immediately after the crash the lease has NOT expired: whatever path the router takes
    // (stale cache -> dead node -> fallback, or survivor first), the client sees the ownership
    // refusal - never a fabricated success, never a masked 409.
    const tooSoon = await postWork(router.port, tenantHashB, "live-too-soon");
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.body["error"]).toBe("lease_held");
    expect(tooSoon.body["currentOwnerId"]).toBe("node-a");

    // After the TTL the survivor takes over. From then on the router lands every write with at
    // most one extra hop.
    const takeoverDeadline = Date.now() + TTL_MS * 4 + 15_000;
    let takeover: Awaited<ReturnType<typeof postWork>> | undefined;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      takeover = await postWork(router.port, tenantHashB, `live-takeover-${attempts}`);
      if (takeover.status === 200 || Date.now() > takeoverDeadline) {
        break;
      }
      await sleep(500);
    }
    expect(takeover?.status).toBe(200);
    expect(takeover?.body["nodeId"]).toBe("node-b");
    expect(takeover?.routedTo).toBe("node-b");
    expect(Number(takeover?.hops)).toBeLessThanOrEqual(2);
    accepted.push(`live-takeover-${attempts}`);

    // Steady state after the failover: the router goes straight to the new owner.
    const settled = await postWork(router.port, tenantHashB, "live-settled");
    expect(settled.status).toBe(200);
    expect(settled.routedTo).toBe("node-b");
    expect(settled.hops).toBe("1");
    accepted.push("live-settled");
  }, 120_000);

  it("the journal stayed linear through the failover: strictly ordered, every accepted write, no refused one", async () => {
    expect(liveBootFailure).toBeUndefined();
    const response = await fetch(`http://127.0.0.1:${router.port}/tenants/${tenantHashB}/journal`);
    expect(response.status).toBe(200);
    const journal = (await response.json()) as {
      entries: Array<{ seq: number; payload?: { marker?: string } }>;
    };
    // `seq` is a store-global BIGSERIAL, so per-tenant seqs are strictly increasing but not
    // contiguous (other tenants' writes claim the gaps). Linearity here means: a single total
    // order with no duplicate and no out-of-order entry.
    const seqs = journal.entries.map((entry) => entry.seq);
    for (let index = 1; index < seqs.length; index += 1) {
      expect(seqs[index], `journal seqs must be strictly increasing: ${JSON.stringify(seqs)}`).toBeGreaterThan(
        seqs[index - 1] ?? Number.NaN
      );
    }
    const markers = journal.entries.map((entry) => entry.payload?.marker ?? "?");
    const acceptedForTenant = accepted.filter(
      (marker) => marker.endsWith(tenantHashB) || marker.startsWith("live-followed") || marker.startsWith("live-takeover") || marker.startsWith("live-settled")
    );
    for (const marker of acceptedForTenant) {
      expect(markers.filter((candidate) => candidate === marker)).toHaveLength(1);
    }
    expect(markers).not.toContain("live-too-soon");
    // Uniqueness across the board - a linear journal has no duplicated write - and nothing
    // beyond the accepted writes ever landed.
    expect(new Set(markers).size).toBe(markers.length);
    expect(markers.length).toBe(acceptedForTenant.length);
  }, 60_000);
});

describe.skipIf(liveEnabled)("tenant router: LIVE (skipped)", () => {
  it("reports loudly that the live router proof was NOT run here", () => {
    const reason = !distReady
      ? `packages/core/dist is stale - run 'pnpm --filter @omega/core build' first (missing ${DIST_ROUTER})`
      : "Docker unavailable (or OMEGA_TENANT_LEASE_PG_TEST=0)";
    // eslint-disable-next-line no-console
    console.warn(
      `[tenant-router] LIVE proof SKIPPED: ${reason}. The follow-409 discipline was proven against stubs only; ` +
        "the two-real-nodes + failover claim was NOT exercised in this run."
    );
    expect(true).toBe(true);
  });
});
