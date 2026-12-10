import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileOmegaRuntimeAdapterRegistry,
  InMemoryOmegaRuntimeAdapterRegistry,
  RuntimeAdapterDispatchRefusedError,
  createOmegaRuntimeAdapterLifecycle,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterReadiness,
  createStaticOmegaSecretProvider,
  dispatchOmegaRuntimeAdapterBridge,
  pollOmegaRuntimeAdapterInvocationStatus,
  type OmegaRuntimeAdapterManifest
} from "./index.js";

/**
 * Hardening for the runtime adapter bridge against a REAL HTTP peer on loopback and a real registry
 * file: dispatch refusal, an adapter that crashes, hangs, floods or lies, timeouts and aborts, the
 * lifecycle order, credentials, and a registry written by many callers at once.
 */

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); })));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const tmp = async (): Promise<string> => { const dir = await mkdtemp(path.join(tmpdir(), "omega-ra-deep-")); dirs.push(dir); return dir; };

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
async function peer(handler: (seen: Seen, request: IncomingMessage, response: ServerResponse) => void | Promise<void>): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const record = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(record);
      void handler(record, request, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const json = (response: ServerResponse, body: unknown, status = 200): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const adapter = (url: string, extra: Partial<Parameters<typeof createOmegaRuntimeAdapterManifest>[0]> = {}): OmegaRuntimeAdapterManifest =>
  createOmegaRuntimeAdapterManifest({ id: "peer", kind: "workflow_runtime", endpoint: `${url}/invoke`, statusEndpoint: `${url}/status/{invocationId}`, runtimeProtocols: ["a2a"], capabilities: ["workflow_run", "trace_export"], ...extra });
const job = { operation: "workflow_run" as const, objective: "Run the job." };

describe("dispatch against an adapter that misbehaves", () => {
  it("records a hung adapter as timed_out within the timeout, and the peer sees the connection close", async () => {
    let closed = false;
    const p = await peer((_s, request) => void request.on("close", () => { closed = true; }));
    const started = Date.now();
    const result = await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), job, { timeoutMs: 150 });
    expect(result.invocation.status).toBe("timed_out");
    expect(result.invocation.completedAt).toBeDefined();
    expect(result.invocation.output).toMatch(/timed out after 150 ms/);
    expect(Date.now() - started).toBeLessThan(3000);
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(true);
  });

  it("records a caller abort as cancelled, mid-call and when already aborted (no request reaches the peer)", async () => {
    const hang = await peer(() => undefined);
    const controller = new AbortController();
    const pending = dispatchOmegaRuntimeAdapterBridge(adapter(hang.url), job, { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 80));
    controller.abort();
    expect((await pending).invocation.status).toBe("cancelled");
    const idle = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const aborted = new AbortController();
    aborted.abort();
    expect((await dispatchOmegaRuntimeAdapterBridge(adapter(idle.url), job, { signal: aborted.signal })).invocation.status).toBe("cancelled");
    expect(idle.seen).toHaveLength(0);
  });

  it("records a reset connection as failed with the error, not as a throw", async () => {
    const p = await peer((_s, request) => void request.socket.destroy());
    const result = await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), job);
    expect(result.invocation.status).toBe("failed");
    expect(String(result.invocation.output).length).toBeGreaterThan(0);
    expect(result.response.ok).toBe(false);
  });

  it("records an unreachable endpoint as failed", async () => {
    const result = await dispatchOmegaRuntimeAdapterBridge(adapter("http://127.0.0.1:9"), job, { timeoutMs: 2000 });
    expect(result.invocation.status).toBe("failed");
  });

  it("fails a reply larger than maxResponseBytes instead of buffering it", async () => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded", output: "z".repeat(300_000) }));
    const result = await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), job, { maxResponseBytes: 10_000 });
    expect(result.invocation.status).toBe("failed");
    expect(String(result.invocation.output)).toMatch(/larger than 10000 bytes/);
  });

  it.each([
    [500, { error: "boom" }, "failed"],
    [503, "gateway down", "failed"],
    [202, { status: "running" }, "running"],
    [200, { status: "succeeded", output: "ok" }, "succeeded"],
    [200, { status: "timed_out" }, "timed_out"],
    [200, { status: "cancelled" }, "cancelled"],
    [200, { status: "not-a-status", output: "x" }, "failed"],
    [200, "plain text", "failed"],
    [200, "<html>502 Bad Gateway from proxy</html>", "failed"]
  ])("maps HTTP %s with body %j to invocation status %s", async (code, body, expected) => {
    const p = await peer((_s, _q, r) => typeof body === "string" ? void r.writeHead(code).end(body) : json(r, body, code));
    const result = await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), job);
    expect(result.invocation.status).toBe(expected);
    const terminal = ["succeeded", "failed", "cancelled", "timed_out"].includes(expected);
    expect(result.invocation.completedAt !== undefined).toBe(terminal);
    if (typeof body === "string" && code === 200) expect(String(result.invocation.output)).toMatch(/not a JSON object/);
    if (code === 200 && typeof body === "object" && body.status === "not-a-status") expect(String(result.invocation.output)).toMatch(/unknown status "not-a-status"/);
  });

  it("sends the bridge protocol, the adapter id header and the invocation the peer can act on", async () => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), { ...job, id: "inv-1", conversationId: "conv-1", input: "go", expectedEvidence: ["trace:x"] });
    const body = JSON.parse(p.seen[0]!.body) as { protocol: string; adapterId: string; invocation: Record<string, unknown>; adapter: Record<string, unknown> };
    expect(p.seen[0]!.method).toBe("POST");
    expect(p.seen[0]!.headers["x-omega-runtime-adapter"]).toBe("peer");
    expect(body).toMatchObject({ protocol: "omega-runtime-adapter-bridge/v0", adapterId: "peer", invocation: { id: "inv-1", operation: "workflow_run", conversationId: "conv-1", input: "go", expectedEvidence: ["trace:x"] } });
    expect(body.adapter.capabilities).toEqual(["workflow_run", "trace_export"]);
  });

  it("fails fast with a clear error when the adapter has no endpoint", async () => {
    await expect(dispatchOmegaRuntimeAdapterBridge(createOmegaRuntimeAdapterManifest({ id: "noend", kind: "workflow_runtime" }), job)).rejects.toThrow(/does not declare an invocation endpoint/);
  });

  it("keeps 30 parallel dispatches apart: each record carries its own peer reply", async () => {
    const p = await peer(async (seen, _q, r) => {
      const id = (JSON.parse(seen.body) as { invocation: { id: string } }).invocation.id;
      await new Promise((done) => setTimeout(done, (30 - Number(id.split("-")[1])) * 3));
      json(r, { status: "succeeded", output: `done ${id}` });
    });
    const manifest = adapter(p.url);
    const results = await Promise.all(Array.from({ length: 30 }, (_, n) => dispatchOmegaRuntimeAdapterBridge(manifest, { ...job, id: `inv-${n}` })));
    results.forEach((result, n) => expect(result.invocation.output).toBe(`done inv-${n}`));
  });

  it("derives a stable id from the inputs, and different ids for different objectives", async () => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const manifest = adapter(p.url);
    const at = { now: () => "2026-01-01T00:00:00.000Z" };
    const a = await dispatchOmegaRuntimeAdapterBridge(manifest, job, at);
    const b = await dispatchOmegaRuntimeAdapterBridge(manifest, job, at);
    const c = await dispatchOmegaRuntimeAdapterBridge(manifest, { ...job, objective: "Another." }, at);
    expect(a.invocation.id).toBe(b.invocation.id);
    expect(c.invocation.id).not.toBe(a.invocation.id);
  });
});

describe("dispatch refusal and lifecycle order", () => {
  const lifecycle = (adapterId: string, status: "proposed" | "accepted" | "rejected" | "promoted" | "retired", reviewedAt: string) =>
    createOmegaRuntimeAdapterLifecycle({ adapterId, status, reviewedAt, reviewerId: "ops", reason: `${status} by ops` });

  const wrap = (lc: ReturnType<typeof lifecycle>) => ({ lifecycle: lc, source: "test" });

  it.each(["retired", "rejected"] as const)("a %s adapter is refused before any request, with a receipt naming the record", async (status) => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const record = lifecycle("peer", status, "2026-02-01T00:00:00.000Z");
    const error = await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), job, { lifecycle: { id: record.id, status: record.status, reason: record.reason } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeAdapterDispatchRefusedError);
    expect((error as RuntimeAdapterDispatchRefusedError).toReceipt()).toMatchObject({ refused: true, adapterId: "peer", lifecycleStatus: status, lifecycleRecordId: record.id });
    expect(p.seen).toHaveLength(0);
  });

  it.each(["proposed", "accepted", "promoted"] as const)("a %s adapter dispatches", async (status) => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const result = await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), job, { lifecycle: { status } });
    expect(result.invocation.status).toBe("succeeded");
    expect(p.seen).toHaveLength(1);
  });

  it("follows the registry's LATEST lifecycle record: promoted, then retired refuses, then promoted again dispatches", async () => {
    const dir = await tmp();
    const registry = new FileOmegaRuntimeAdapterRegistry(path.join(dir, "ra.json"));
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const manifest = adapter(p.url);
    const dispatchByRegistry = async () => {
      const latest = await registry.latestLifecycle("peer");
      return dispatchOmegaRuntimeAdapterBridge(manifest, job, { ...(latest !== undefined ? { lifecycle: { id: latest.id, status: latest.status, ...(latest.reason !== undefined ? { reason: latest.reason } : {}) } } : {}) });
    };
    await registry.saveLifecycle(wrap(lifecycle("peer", "promoted", "2026-03-01T00:00:00.000Z")));
    expect((await dispatchByRegistry()).invocation.status).toBe("succeeded");
    await registry.saveLifecycle(wrap(lifecycle("peer", "retired", "2026-03-02T00:00:00.000Z")));
    await expect(dispatchByRegistry()).rejects.toBeInstanceOf(RuntimeAdapterDispatchRefusedError);
    expect(p.seen).toHaveLength(1); // the refusal sent nothing
    await registry.saveLifecycle(wrap(lifecycle("peer", "promoted", "2026-03-03T00:00:00.000Z")));
    expect((await dispatchByRegistry()).invocation.status).toBe("succeeded");
    const all = await registry.listLifecycle({ adapterId: "peer" });
    expect(all.map((r) => r.status).sort()).toEqual(["promoted", "promoted", "retired"]);
    expect((await registry.latestLifecycle("peer"))?.reviewedAt).toBe("2026-03-03T00:00:00.000Z");
  });

  it("a long-lived instance sees a retirement another instance saved, and the guard refuses on it", async () => {
    const dir = await tmp();
    const file = path.join(dir, "ra.json");
    const worker = new FileOmegaRuntimeAdapterRegistry(file);
    const admin = new FileOmegaRuntimeAdapterRegistry(file);
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    await admin.saveLifecycle(wrap(lifecycle("peer", "promoted", "2026-03-01T00:00:00.000Z")));
    expect((await worker.latestLifecycle("peer"))?.status).toBe("promoted"); // worker has now loaded
    await admin.saveLifecycle(wrap(lifecycle("peer", "retired", "2026-03-02T00:00:00.000Z")));
    const latest = (await worker.latestLifecycle("peer"))!;
    expect(latest.status).toBe("retired");
    expect((await worker.listLifecycle({ adapterId: "peer" })).map((r) => r.status).sort()).toEqual(["promoted", "retired"]);
    await expect(dispatchOmegaRuntimeAdapterBridge(adapter(p.url), job, { lifecycle: { id: latest.id, status: latest.status } })).rejects.toBeInstanceOf(RuntimeAdapterDispatchRefusedError);
    expect(p.seen).toHaveLength(0);
  });

  it("scopes a retirement to its own adapter", async () => {
    const registry = new InMemoryOmegaRuntimeAdapterRegistry();
    await registry.saveLifecycle(wrap(lifecycle("other", "retired", "2026-03-01T00:00:00.000Z")));
    expect(await registry.latestLifecycle("peer")).toBeUndefined();
    expect((await registry.latestLifecycle("other"))?.status).toBe("retired");
  });
});

describe("credentials on the wire", () => {
  const credentialed = (url: string, required = true): OmegaRuntimeAdapterManifest => adapter(url, {
    capabilities: ["workflow_run", "trace_export", "secret_binding"],
    credentialBindings: [{ ref: "credential:peer", kind: "bearer", secretRef: { name: "PEER_TOKEN" }, required }]
  });

  it("sends the resolved bearer to the peer and never writes it to the persisted record or the returned packets", async () => {
    const dir = await tmp();
    const file = path.join(dir, "ra.json");
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded", output: "ok", metadata: { apiKey: "peer-sk-live-123" } }));
    const result = await dispatchOmegaRuntimeAdapterBridge(credentialed(p.url), job, { credentialProvider: createStaticOmegaSecretProvider({ values: { PEER_TOKEN: "tok-very-secret-1" } }) });
    expect(p.seen[0]!.headers.authorization).toBe("Bearer tok-very-secret-1");
    const registry = new FileOmegaRuntimeAdapterRegistry(file);
    await registry.saveInvocation({ invocation: result.invocation, source: "test" } as never);
    const disk = await readFile(file, "utf8");
    for (const secret of ["tok-very-secret-1", "peer-sk-live-123"]) {
      expect(disk).not.toContain(secret);
      expect(JSON.stringify([result.request, result.response])).not.toContain(secret);
    }
  });

  it("sends nothing when a required credential does not resolve, and records a failed, blocked invocation", async () => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const result = await dispatchOmegaRuntimeAdapterBridge(credentialed(p.url), job, { credentialProvider: createStaticOmegaSecretProvider({ values: {} }) });
    expect(p.seen).toHaveLength(0);
    expect(result.invocation.status).toBe("failed");
    expect(result.response).toMatchObject({ blocked: true });
  });

  it("goes ahead without an optional credential that does not resolve", async () => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const result = await dispatchOmegaRuntimeAdapterBridge(credentialed(p.url, false), job, { credentialProvider: createStaticOmegaSecretProvider({ values: {} }) });
    expect(result.invocation.status).toBe("succeeded");
    expect(p.seen[0]!.headers.authorization).toBeUndefined();
  });

  it("lets an explicit header win over a resolved credential header only where the caller set it", async () => {
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    await dispatchOmegaRuntimeAdapterBridge(credentialed(p.url), job, { credentialProvider: createStaticOmegaSecretProvider({ values: { PEER_TOKEN: "t1" } }), headers: { "x-trace": "abc" } });
    expect(p.seen[0]!.headers["x-trace"]).toBe("abc");
    expect(p.seen[0]!.headers.authorization).toBe("Bearer t1");
  });
});

describe("status polling", () => {
  it("moves running to succeeded with a completion time, and keeps the output", async () => {
    let calls = 0;
    const p = await peer((_s, _q, r) => { calls += 1; json(r, calls < 2 ? { status: "running" } : { status: "succeeded", output: "all done", traceRefs: ["trace:1"] }); });
    const manifest = adapter(p.url);
    const first = (await dispatchOmegaRuntimeAdapterBridge(manifest, { ...job, id: "inv-poll" }, { now: () => "2026-04-01T00:00:00.000Z" })).invocation;
    expect(first.status).toBe("running");
    const second = (await pollOmegaRuntimeAdapterInvocationStatus(manifest, first)).invocation;
    expect(second.status).toBe("succeeded");
    expect(second.completedAt).toBeDefined();
    expect(second.output).toBe("all done");
    expect(second.traceRefs).toEqual(["trace:1"]);
    expect(p.seen.at(-1)!.url).toBe("/status/inv-poll");
    expect(p.seen.at(-1)!.headers["x-omega-runtime-adapter-invocation"]).toBe("inv-poll");
  });

  it("records a poll that times out, is aborted or finds a dead peer, and never leaves the invocation running", async () => {
    const hang = await peer(() => undefined);
    const base = (await dispatchOmegaRuntimeAdapterBridge(adapter("http://127.0.0.1:9"), { ...job, id: "inv-x" }, { timeoutMs: 500 })).invocation;
    const running = { ...base, status: "running" as const, completedAt: undefined };
    const manifest = adapter(hang.url);
    expect((await pollOmegaRuntimeAdapterInvocationStatus(manifest, running, { timeoutMs: 120 })).invocation.status).toBe("timed_out");
    const controller = new AbortController();
    const pending = pollOmegaRuntimeAdapterInvocationStatus(manifest, running, { signal: controller.signal });
    setTimeout(() => controller.abort(), 60);
    expect((await pending).invocation.status).toBe("cancelled");
    expect((await pollOmegaRuntimeAdapterInvocationStatus(adapter("http://127.0.0.1:9"), running, { timeoutMs: 1000 })).invocation.status).toBe("failed");
  });

  it("polls with POST and a body when asked, and refuses an adapter with no status endpoint", async () => {
    const p = await peer((_s, _q, r) => json(r, { status: "running" }));
    const manifest = adapter(p.url);
    const inv = (await dispatchOmegaRuntimeAdapterBridge(manifest, { ...job, id: "inv-post" })).invocation;
    await pollOmegaRuntimeAdapterInvocationStatus(manifest, inv, { method: "POST" });
    expect(p.seen.at(-1)!.method).toBe("POST");
    expect(JSON.parse(p.seen.at(-1)!.body)).toMatchObject({ invocationId: "inv-post" });
    await expect(pollOmegaRuntimeAdapterInvocationStatus(createOmegaRuntimeAdapterManifest({ id: "nostatus", kind: "workflow_runtime" }), inv)).rejects.toThrow(/status endpoint/);
  });
});

describe("registry persistence", { timeout: 30_000 }, () => {
  async function manyInvocations(url: string, count: number) {
    const manifest = adapter(url);
    return Promise.all(Array.from({ length: count }, (_, n) => dispatchOmegaRuntimeAdapterBridge(manifest, { ...job, id: `inv-${n}` }, { now: () => `2026-05-01T00:00:${String(n % 60).padStart(2, "0")}.000Z` })));
  }

  it("keeps all 40 invocations when 40 saves race on one registry instance, and reloads them from disk", async () => {
    const dir = await tmp();
    const file = path.join(dir, "ra.json");
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const results = await manyInvocations(p.url, 40);
    const registry = new FileOmegaRuntimeAdapterRegistry(file);
    await Promise.all(results.map((r) => registry.saveInvocation({ invocation: r.invocation, source: "test" } as never)));
    const reloaded = await new FileOmegaRuntimeAdapterRegistry(file).listInvocations({ adapterId: "peer" });
    expect(reloaded.map((r) => r.invocation.id).sort()).toEqual(Array.from({ length: 40 }, (_, n) => `inv-${n}`).sort());
    JSON.parse(await readFile(file, "utf8")); // never half-written
  });

  it("keeps every write when two registry instances on one file save at the same time", async () => {
    const dir = await tmp();
    const file = path.join(dir, "ra.json");
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const results = await manyInvocations(p.url, 20);
    const a = new FileOmegaRuntimeAdapterRegistry(file);
    const b = new FileOmegaRuntimeAdapterRegistry(file);
    await Promise.all(results.map((r, n) => (n % 2 === 0 ? a : b).saveInvocation({ invocation: r.invocation, source: "test" } as never)));
    const reloaded = await new FileOmegaRuntimeAdapterRegistry(file).listInvocations({ adapterId: "peer" });
    expect(reloaded).toHaveLength(20);
  });

  it("refuses a record whose id exists with a different body, in memory and on disk", async () => {
    const dir = await tmp();
    const p = await peer((_s, _q, r) => json(r, { status: "succeeded" }));
    const one = (await dispatchOmegaRuntimeAdapterBridge(adapter(p.url), { ...job, id: "same" }, { now: () => "2026-05-01T00:00:00.000Z" })).invocation;
    const changed = { ...one, output: "something else" };
    for (const registry of [new InMemoryOmegaRuntimeAdapterRegistry(), new FileOmegaRuntimeAdapterRegistry(path.join(dir, "ra.json"))]) {
      const saved = await registry.saveInvocation({ invocation: one, source: "test" } as never);
      expect(await registry.saveInvocation({ invocation: one, source: "test" } as never)).toEqual(saved); // idempotent
      await expect(registry.saveInvocation({ ...saved, invocation: changed } as never)).rejects.toThrow(/identity conflict|fingerprint/i);
    }
  });

  it("starts empty on a missing file and refuses a corrupt one instead of overwriting it", async () => {
    const dir = await tmp();
    const file = path.join(dir, "ra.json");
    expect(await new FileOmegaRuntimeAdapterRegistry(file).listManifests()).toEqual([]);
    await writeFile(file, "{not json", "utf8");
    await expect(new FileOmegaRuntimeAdapterRegistry(file).listManifests()).rejects.toThrow();
    await expect(new FileOmegaRuntimeAdapterRegistry(file).saveManifest({ manifest: adapter("http://x.invalid"), source: "t" })).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("{not json");
  });
});

describe("manifests and readiness", () => {
  it("rejects values outside the enums at creation, so a bad record never reaches the store", () => {
    expect(() => createOmegaRuntimeAdapterManifest({ id: "x", kind: "nope" as never })).toThrow();
    expect(() => createOmegaRuntimeAdapterManifest({ id: "x", runtimeProtocols: ["carrier-pigeon" as never] })).toThrow();
    expect(() => createOmegaRuntimeAdapterManifest({ id: "x", capabilities: ["teleport" as never] })).toThrow();
  });

  it("is ready exactly when nothing required is missing: 200 seeded random manifests", () => {
    let seed = 11;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const all = ["agent_run", "workflow_run", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding", "rollback"] as const;
    const protocols = ["a2a", "mcp", "omega", "custom"] as const;
    for (let i = 0; i < 200; i += 1) {
      const capabilities = all.filter(() => rand() < 0.6);
      const manifest = createOmegaRuntimeAdapterManifest({ id: `r${i}`, kind: "workflow_runtime", capabilities: [...capabilities], runtimeProtocols: protocols.filter(() => rand() < 0.6) });
      const requiredCapabilities = all.filter(() => rand() < 0.3);
      const readiness = createOmegaRuntimeAdapterReadiness(manifest, { requiredCapabilities: [...requiredCapabilities], requiredProtocols: [], requiredModalities: [], ...(rand() < 0.5 ? { rollbackRef: "rb" } : {}) });
      const missing = requiredCapabilities.filter((c) => !manifest.capabilities.includes(c));
      expect(readiness.missingCapabilities.sort()).toEqual([...missing].sort());
      const needsRollback = requiredCapabilities.includes("rollback") && readiness.rollbackRef === undefined;
      expect(readiness.ready).toBe(missing.length === 0 && !needsRollback);
      expect(readiness.status === "ready").toBe(readiness.ready);
    }
  });
});
