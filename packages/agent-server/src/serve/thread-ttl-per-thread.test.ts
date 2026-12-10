// Slice 2 contract: real HTTP and file-backed SQLite, no provider/network fixtures.
// Slice 1's clock/config seam is isolated below; see the packet's CONTRACT.md before integration.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, withStudioToken, parseStudioProjectManifest, parseStudioThreadCreate, parseStudioThreadUpdate,
  STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, type StudioThread } from "@omega/studio-protocol";
import { startStudioServer, StudioDevStore, type StudioProject, type StudioServerHandle, type StudioServerOptions } from "@omega/studio";
import { serveThreadTtl } from "./thread-ttl.js";
// Under omega serve every run start carries the front's preset decision (preset-decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const MINUTE = 60_000;
const DEFAULT_SWEEP = 5 * MINUTE;
type Ttl = { readonly strategy: "delete"; readonly ttlMinutes: number };
type TtlThread = StudioThread & { readonly ttl?: Ttl | null };
type ThreadDefaults = { readonly ttlMinutes?: number; readonly sweepMinutes?: number };
const ttl = (ttlMinutes: number): Ttl => ({ strategy: "delete", ttlMinutes });

// Slice 1's host timing hook uses real recursive timeouts and an advanced policy clock.
// HTTP, polling, model cancellation and shutdown timers stay real; no direct deletes or fake sweeps.
function threadClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
  return async function advanceClock(ms: number) { vi.setSystemTime(Date.now() + ms); };
}

// The real agent-server sweeper, attached to the private serve-mode Studio listener as in slice 1.
// Only tick cadence is accelerated; the separate scheduling assertion pins the five-minute default.
async function startWithThreadConfig(options: StudioServerOptions, threads?: ThreadDefaults) {
  const server = await startStudioServer({ ...options, identity: { mode: "serve", deployment: null, authHandlers: false } });
  const sweeper = serveThreadTtl({ devStore: options.devStore!, upstream: server,
    config: threads === undefined ? undefined : parseStudioProjectManifest({ entries: [], threads }).threads,
    timing: { clock: () => Date.now(), tickMs: 5 } });
  return { ...server, close: async () => { await sweeper.stop(); await server.close(); } };
}

const gatedFlow: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); }
});

async function start(threads?: ThreadDefaults) {
  const advanceClock = threadClock();
  const dir = await mkdtemp(path.join(tmpdir(), "omega-thread-ttl-per-thread-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  let release!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const model = functionModel({ id: "thread-ttl-deterministic", respond: async () => { entered(); await opened; return "answered"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const agents = [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }];
  const project: StudioProject = {
    name: "thread-ttl-test", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "gated", kind: "workflow", label: "Gated", source: { module: "./gated.ts", export: "workflow" },
      body: { workflow: gatedFlow, agents: [], tools: [], fixture: { workflow: gatedFlow, runnerOptions: { runtime, agents } } } }]
  };
  const server = await startWithThreadConfig({ project, devStore }, threads);
  cleanups.push(async () => { release(); await server.close(); });
  return { server, devStore, advanceClock, started, release, client: new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch }) };
}

function request(server: StudioServerHandle, method: string, pathname: string, body?: unknown) {
  return decidedFetch(`${server.url}${pathname}`, withStudioToken(server.token, {
    method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  }));
}
const threadPath = (id: string) => `/studio/v1/threads/${encodeURIComponent(id)}`;

async function create(server: StudioServerHandle, body: Record<string, unknown> = {}): Promise<TtlThread> {
  const response = await request(server, "POST", "/studio/v1/threads", body);
  expect(response.status).toBe(201);
  return await response.json() as TtlThread;
}

async function patch(server: StudioServerHandle, id: string, body: Record<string, unknown>): Promise<TtlThread> {
  const response = await request(server, "PATCH", threadPath(id), body);
  expect(response.status).toBe(200);
  return await response.json() as TtlThread;
}

function storedTtl(devStore: StudioDevStore, id: string): unknown {
  const row = devStore.threads.get(id);
  expect(row).toBeDefined();
  return Object.getOwnPropertyDescriptor(row!, "ttl")?.value ?? null;
}

async function deleted(server: StudioServerHandle, devStore: StudioDevStore, id: string) {
  // A tick may dispatch async HTTP deletion. Poll real I/O, without moving the clock further.
  await expect.poll(() => devStore.threads.get(id), { interval: 10, timeout: 2_000 }).toBeUndefined();
  const response = await request(server, "GET", threadPath(id));
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: { code: "thread_not_found" } });
}

const invalidTtls: ReadonlyArray<readonly [string, unknown]> = [
  ["unsupported strategy", { strategy: "archive", ttlMinutes: 1 }],
  ["zero minutes", { strategy: "delete", ttlMinutes: 0 }],
  ["negative minutes", { strategy: "delete", ttlMinutes: -1 }],
  ["fractional minutes", { strategy: "delete", ttlMinutes: 1.5 }],
  ["over the maximum", { strategy: "delete", ttlMinutes: 525601 }],
  ["string minutes", { strategy: "delete", ttlMinutes: "1" }],
  ["null minutes", { strategy: "delete", ttlMinutes: null }],
  ["missing minutes", { strategy: "delete" }],
  ["missing strategy", { ttlMinutes: 1 }],
  ["extra key", { strategy: "delete", ttlMinutes: 1, sweepMinutes: 1 }],
  ["empty object", {}],
  ["array", []],
  ["string", "delete"],
  ["number", 1],
  ["boolean", true]
];

describe("per-thread TTL over Studio HTTP and SQLite", () => {
  it("schedules the default five-minute sweep even without a server TTL", async () => {
    const { server, devStore } = await start();
    const timer = vi.spyOn(globalThis, "setTimeout");
    const sweeper = serveThreadTtl({ devStore, upstream: server, config: undefined });
    try { expect(timer).toHaveBeenCalledWith(expect.any(Function), DEFAULT_SWEEP); }
    finally { await sweeper.stop(); timer.mockRestore(); }
  });

  it("documents the strict TTL shape and nullable PATCH in the executable schema", () => {
    const root = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    for (const name of ["StudioThreadCreateRequest", "StudioThreadUpdateRequest"]) {
      const schema = STUDIO_COMPONENT_SCHEMAS[name]!;
      for (const minutes of [1, 525600]) expect(validateStudioJsonSchema(schema, { ttl: ttl(minutes) }, root)).toEqual([]);
      for (const [, value] of invalidTtls) expect(validateStudioJsonSchema(schema, { ttl: value }, root).length).toBeGreaterThan(0);
      const nullViolations = validateStudioJsonSchema(schema, { ttl: null }, root);
      if (name === "StudioThreadUpdateRequest") expect(nullViolations).toEqual([]);
      // Create's caller-id conditional schema can report more than one violation for the same invalid TTL.
      else expect(nullViolations.length).toBeGreaterThan(0);
    }
  });

  it("ignores inherited TTL options and refuses inherited TTL members", () => {
    const priorTtl = Object.getOwnPropertyDescriptor(Object.prototype, "ttl");
    try {
      Object.defineProperty(Object.prototype, "ttl", { value: ttl(1), configurable: true });
      expect(Object.hasOwn(parseStudioThreadCreate({}), "ttl")).toBe(false);
      Object.defineProperty(Object.prototype, "ttl", { value: null, configurable: true });
      const update = { name: "own" };
      expect(Object.hasOwn(parseStudioThreadUpdate(update), "ttl")).toBe(false);
    } finally {
      if (priorTtl === undefined) Reflect.deleteProperty(Object.prototype, "ttl");
      else Object.defineProperty(Object.prototype, "ttl", priorTtl);
    }
    for (const inherited of [Object.create(ttl(1)), Object.assign(Object.create({ strategy: "delete" }), { ttlMinutes: 1 }),
      Object.assign(Object.create({ ttlMinutes: 1 }), { strategy: "delete" })]) {
      expect(() => parseStudioThreadCreate({ ttl: inherited })).toThrow();
      expect(() => parseStudioThreadUpdate({ ttl: inherited })).toThrow();
    }
  });

  it("metadata cannot create, replace or clear the TTL override", async () => {
    const { server, devStore, client, advanceClock } = await start();
    const unconfigured = await create(server, { metadata: { "omega:ttl": ttl(1) } });
    expect(unconfigured.ttl ?? null).toBeNull();
    expect(storedTtl(devStore, unconfigured.id)).toBeNull();
    const configured = await create(server, { ttl: ttl(1), metadata: { "omega:ttl": ttl(525600) } });
    expect((await patch(server, configured.id, { metadata: { "omega:ttl": null } })).ttl).toEqual(ttl(1));
    await advanceClock(DEFAULT_SWEEP + 1);
    await deleted(server, devStore, configured.id);
    expect(await client.getThread(unconfigured.id)).toMatchObject({ id: unconfigured.id });
  });

  it.each([1, 525600])("returns and persists the inclusive TTL boundary %i on create, read and list", async (minutes) => {
    const { server, devStore, client } = await start();
    const thread = await create(server, { name: "bounded", ttl: ttl(minutes) });
    expect(thread.ttl).toEqual(ttl(minutes));
    expect(await client.getThread(thread.id)).toMatchObject({ ttl: ttl(minutes) });
    expect((await client.listThreads()).threads).toEqual([expect.objectContaining({ id: thread.id, ttl: ttl(minutes) })]);
    expect(storedTtl(devStore, thread.id)).toEqual(ttl(minutes));
    const reader = await StudioDevStore.open({ location: devStore.location });
    try { expect(storedTtl(reader, thread.id)).toEqual(ttl(minutes)); }
    finally { reader.close(); }
  });

  it("sweeps an override at the default interval without a server TTL, but keeps an unconfigured sibling", async () => {
    const { server, devStore, client, advanceClock } = await start();
    const expiring = await create(server, { ttl: ttl(1) });
    const sibling = await create(server, { name: "no ttl" });
    await advanceClock(DEFAULT_SWEEP + 1);
    await deleted(server, devStore, expiring.id);
    expect(await client.getThread(sibling.id)).toMatchObject({ id: sibling.id });
    expect(devStore.threads.list().map((row) => row.id)).toEqual([sibling.id]);
  });

  it("uses the thread override instead of the server default", async () => {
    const { server, devStore, client, advanceClock } = await start({ ttlMinutes: 2, sweepMinutes: 1 });
    const longer = await create(server, { ttl: ttl(10) });
    const inherited = await create(server);
    await advanceClock(3 * MINUTE);
    await deleted(server, devStore, inherited.id);
    expect(await client.getThread(longer.id)).toMatchObject({ ttl: ttl(10) });
    await advanceClock(8 * MINUTE);
    await deleted(server, devStore, longer.id);
  });

  it("PATCH replaces TTL and can both extend and shorten expiry", async () => {
    const { server, devStore, client, advanceClock } = await start({ ttlMinutes: 30, sweepMinutes: 1 });
    const thread = await create(server, { ttl: ttl(1) });
    const sentinel = await create(server, { ttl: ttl(1) });
    await advanceClock(MINUTE / 2);
    expect((await patch(server, thread.id, { ttl: ttl(10) })).ttl).toEqual(ttl(10));
    expect(storedTtl(devStore, thread.id)).toEqual(ttl(10));
    await advanceClock(2.5 * MINUTE);
    await deleted(server, devStore, sentinel.id);
    expect(await client.getThread(thread.id)).toMatchObject({ ttl: ttl(10) });
    expect((await patch(server, thread.id, { ttl: ttl(1) })).ttl).toEqual(ttl(1));
    expect(storedTtl(devStore, thread.id)).toEqual(ttl(1));
    await advanceClock(2 * MINUTE);
    await deleted(server, devStore, thread.id);
  });

  it("PATCH without ttl preserves the override", async () => {
    const { server, devStore, client, advanceClock } = await start();
    const thread = await create(server, { ttl: ttl(1) });
    const renamed = await patch(server, thread.id, { name: "renamed", metadata: { team: "a" } });
    expect(renamed).toMatchObject({ name: "renamed", metadata: { team: "a" }, ttl: ttl(1) });
    expect(await client.getThread(thread.id)).toMatchObject({ ttl: ttl(1) });
    expect(storedTtl(devStore, thread.id)).toEqual(ttl(1));
    await advanceClock(DEFAULT_SWEEP + 1);
    await deleted(server, devStore, thread.id);
  });

  it("PATCH ttl:null clears the override and falls back to the server TTL", async () => {
    const { server, devStore, client, advanceClock } = await start({ ttlMinutes: 3, sweepMinutes: 1 });
    const thread = await create(server, { ttl: ttl(1) });
    const sentinel = await create(server, { ttl: ttl(1) });
    const cleared = await patch(server, thread.id, { ttl: null });
    expect(cleared.ttl ?? null).toBeNull();
    expect(storedTtl(devStore, thread.id)).toBeNull();
    await advanceClock(2 * MINUTE);
    await deleted(server, devStore, sentinel.id);
    expect(await client.getThread(thread.id)).toMatchObject({ id: thread.id });
    await advanceClock(2 * MINUTE);
    await deleted(server, devStore, thread.id);
  });

  it("PATCH ttl:null leaves no expiry when there is no server default", async () => {
    const { server, devStore, client, advanceClock } = await start();
    const thread = await create(server, { ttl: ttl(1) });
    const sentinel = await create(server, { ttl: ttl(1) });
    expect((await patch(server, thread.id, { ttl: null })).ttl ?? null).toBeNull();
    expect(storedTtl(devStore, thread.id)).toBeNull();
    await advanceClock(DEFAULT_SWEEP + 1);
    await deleted(server, devStore, sentinel.id);
    expect(await client.getThread(thread.id)).toMatchObject({ id: thread.id });
    expect(devStore.threads.list().map((row) => row.id)).toEqual([thread.id]);
  });

  it.each([...invalidTtls, ["null on create", null] as const])("rejects create TTL: %s, without creating or changing threads", async (_label, invalid) => {
    const { server, devStore, client } = await start();
    const sibling = await create(server, { name: "existing" });
    const before = devStore.threads.list();
    const response = await request(server, "POST", "/studio/v1/threads", { name: "invalid", ttl: invalid });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(devStore.threads.list()).toEqual(before);
    expect((await client.listThreads()).threads.map((row) => row.id)).toEqual([sibling.id]);
  });

  it.each(invalidTtls)("rejects PATCH TTL: %s, without partially updating any field", async (_label, invalid) => {
    const { server, devStore, client, advanceClock } = await start();
    const thread = await create(server, { name: "unchanged", metadata: { team: "a" }, ttl: ttl(10) });
    const before = devStore.threads.get(thread.id);
    await advanceClock(MINUTE / 2);
    const response = await request(server, "PATCH", threadPath(thread.id), { name: "changed", metadata: { team: "b" }, ttl: invalid });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(devStore.threads.get(thread.id)).toEqual(before);
    expect(await client.getThread(thread.id)).toEqual(thread);
  });

  it("keeps an expired thread with a running run, then cascades deletion after cancellation", async () => {
    const { server, devStore, client, advanceClock, started, release } = await start();
    const thread = await create(server, { entryId: "gated", ttl: ttl(1) });
    const run = await client.runOnThread(thread.id, { input: "q" }, { background: true });
    await started;
    expect(devStore.index.get(run.id)?.status).toBe("running");
    const sentinel = await create(server, { ttl: ttl(1) });
    await advanceClock(DEFAULT_SWEEP + 1);
    await deleted(server, devStore, sentinel.id);
    expect(await client.getThread(thread.id)).toMatchObject({ status: "busy", ttl: ttl(1) });
    expect(devStore.index.get(run.id)?.status).toBe("running");
    expect(devStore.threads.runsOf(thread.id)).toEqual([run.id]);
    expect((await client.cancel(run.id)).status).toBe("cancelled");
    release();
    await advanceClock(DEFAULT_SWEEP);
    await deleted(server, devStore, thread.id);
    await expect.poll(() => devStore.index.get(run.id), { interval: 10, timeout: 2_000 }).toBeUndefined();
    expect(devStore.threads.runsOf(thread.id)).toEqual([]);
    const missingRun = await request(server, "GET", `/studio/v1/runs/${encodeURIComponent(run.id)}`);
    expect(missingRun.status).toBe(404);
    await missingRun.arrayBuffer();
  });
});
