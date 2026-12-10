// langgraph.json checkpointer.ttl feeds the existing serve thread TTL sweep; deterministic, no Python child, no providers.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import * as threadTtl from "./thread-ttl.js";
import { readThreadTtlConfig, serveThreadTtl } from "./thread-ttl.js";

const MINUTE = 60_000;
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function project(langgraph: Record<string, unknown> | undefined, manifest?: Record<string, unknown>) {
  const dir = await mkdtemp(path.join(tmpdir(), "thread-ttl-checkpointer-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "agent.py"), "# metadata only; never imported\n");
  if (langgraph !== undefined) await writeFile(path.join(dir, "langgraph.json"), JSON.stringify({ graphs: { agent: "./agent.py:graph" }, ...langgraph }));
  if (manifest !== undefined) await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify(manifest));
  return dir;
}

it("LGCKPT-S1 a lone Python langgraph.json maps checkpointer.ttl onto the serve thread sweep", async () => {
  const dir = await project({ checkpointer: { ttl: { strategy: "delete", sweep_interval_minutes: 2, default_ttl: 30 } } });
  expect(readThreadTtlConfig(dir)).toEqual({ ttlMinutes: 30, sweepMinutes: 2 });
  const defaults = await project({ checkpointer: { ttl: { default_ttl: 7 } } });
  expect(readThreadTtlConfig(defaults)).toEqual({ ttlMinutes: 7, sweepMinutes: 5 });
});

it("LGCKPT-S2 an imported manifest (foreignSources) also carries checkpointer.ttl, by directory or manifest path", async () => {
  const dir = await project({ checkpointer: { ttl: { default_ttl: 45, sweep_interval_minutes: 3 } } },
    { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] });
  expect(readThreadTtlConfig(dir)).toEqual({ ttlMinutes: 45, sweepMinutes: 3 });
  expect(readThreadTtlConfig(path.join(dir, "omega.studio.json"))).toEqual({ ttlMinutes: 45, sweepMinutes: 3 });
});

it("LGCKPT-S3 refuses thread expiry set in both omega.studio.json threads and langgraph.json checkpointer.ttl", async () => {
  const dir = await project({ checkpointer: { ttl: { default_ttl: 45 } } },
    { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }], threads: { ttlMinutes: 10 } });
  expect(() => readThreadTtlConfig(dir)).toThrow(/checkpointer\.ttl.*threads|threads.*checkpointer\.ttl/);
});

it("LGCKPT-S4 controls: no checkpointer.ttl keeps today's configuration", async () => {
  expect(readThreadTtlConfig(await project({}))).toBeUndefined();
  expect(readThreadTtlConfig(await project(undefined, { entries: [], threads: { ttlMinutes: 4 } }))).toEqual({ ttlMinutes: 4, sweepMinutes: 5 });
  // A langgraph.json beside declared entries is not the project that runs, so its key is not applied here.
  expect(readThreadTtlConfig(await project({ checkpointer: { ttl: { default_ttl: 9 } } },
    { entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }] }))).toBeUndefined();
});

it("LGCKPT-S5 one sweep sends at most a fixed number of deletions and resumes after the last thread it tried", async () => {
  const limit = (threadTtl as Record<string, unknown>).THREAD_TTL_SWEEP_LIMIT;
  expect(limit).toBe(100);
  const dir = await mkdtemp(path.join(tmpdir(), "thread-ttl-bound-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const old = new Date(Date.now() - 10 * MINUTE).toISOString();
  const total = 103;
  const ids = Array.from({ length: total }, (_, index) => `old_${String(index).padStart(3, "0")}`);
  for (const id of ids) devStore.threads.create({ id, entryId: "agent", name: id, metadata: {}, createdAt: old, updatedAt: old });
  const deleted: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "DELETE") deleted.push(decodeURIComponent(String(input).split("/").pop()!));
    // Every thread answers busy: a 409 must not let the first threads in order starve the rest.
    return new Response("{}", { status: 409 });
  });
  const sweeper = serveThreadTtl({ devStore, config: { ttlMinutes: 1, sweepMinutes: 1 }, upstream: { port: 1, token: "synthetic" },
    timing: { tickMs: 400 } });
  cleanups.push(() => sweeper.stop());
  await vi.waitFor(() => expect(deleted.length).toBeGreaterThan(0), { timeout: 5_000 });
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(deleted.length).toBe(100);
  expect(new Set(deleted)).toEqual(new Set(ids.slice(0, 100)));
  await vi.waitFor(() => expect(deleted.length).toBeGreaterThanOrEqual(103), { timeout: 5_000 });
  // The next sweep starts after the last thread tried, so the three left over come first.
  expect(deleted.slice(100, 103)).toEqual(ids.slice(100));
  await sweeper.stop();
});

async function sweepStore() {
  const dir = await mkdtemp(path.join(tmpdir(), "thread-ttl-since-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const devStore = await StudioDevStore.open({ location });
  cleanups.push(() => devStore.close());
  return { devStore, location };
}

function recordDeletes(): string[] {
  const deleted: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "DELETE") deleted.push(decodeURIComponent(String(input).split("/").pop()!));
    return new Response("{}", { status: 404 });
  });
  return deleted;
}

it("LGCKPT-S6 checkpointer.ttl expires only threads created after the setting took effect, across restarts", async () => {
  const config = readThreadTtlConfig(await project({ checkpointer: { ttl: { default_ttl: 1, sweep_interval_minutes: 1 } } }));
  const { devStore } = await sweepStore();
  const start = Date.now();
  let now = start;
  const at = (offset: number) => new Date(start + offset).toISOString();
  // Idle long before the setting was added: LangGraph's delete TTL is not retroactive.
  devStore.threads.create({ id: "before", entryId: "agent", name: "before", metadata: {}, createdAt: at(-60 * MINUTE), updatedAt: at(-60 * MINUTE) });
  const deleted = recordDeletes();
  const first = serveThreadTtl({ devStore, config, upstream: { port: 1, token: "synthetic" }, timing: { tickMs: 50, clock: () => now } });
  cleanups.push(() => first.stop());
  devStore.threads.create({ id: "after", entryId: "agent", name: "after", metadata: {}, createdAt: at(1_000), updatedAt: at(1_000) });
  now = start + 10 * MINUTE;
  await vi.waitFor(() => expect(deleted).toContain("after"), { timeout: 5_000 });
  await first.stop();
  expect(deleted).not.toContain("before");
  // A restart keeps the first effective time instead of exempting threads created before it.
  devStore.threads.create({ id: "between", entryId: "agent", name: "between", metadata: {}, createdAt: at(2_000), updatedAt: at(2_000) });
  deleted.length = 0;
  now = start + 20 * MINUTE;
  const second = serveThreadTtl({ devStore, config, upstream: { port: 1, token: "synthetic" }, timing: { tickMs: 50, clock: () => now } });
  cleanups.push(() => second.stop());
  await vi.waitFor(() => expect(deleted).toContain("between"), { timeout: 5_000 });
  await second.stop();
  expect(deleted).not.toContain("before");
});

it("LGCKPT-S7 a per-thread ttl and omega.studio.json threads still apply to threads that already existed", async () => {
  const { devStore } = await sweepStore();
  const old = new Date(Date.now() - 60 * MINUTE).toISOString();
  devStore.threads.create({ id: "own", entryId: "agent", name: "own", metadata: {}, createdAt: old, updatedAt: old, ttl: { strategy: "delete", ttlMinutes: 1 } });
  devStore.threads.create({ id: "plain", entryId: "agent", name: "plain", metadata: {}, createdAt: old, updatedAt: old });
  const deleted = recordDeletes();
  const imported = readThreadTtlConfig(await project({ checkpointer: { ttl: { default_ttl: 1 } } }));
  const first = serveThreadTtl({ devStore, config: imported, upstream: { port: 1, token: "synthetic" }, timing: { tickMs: 50 } });
  cleanups.push(() => first.stop());
  await vi.waitFor(() => expect(deleted).toContain("own"), { timeout: 5_000 });
  await first.stop();
  expect(deleted).not.toContain("plain");
  const manifest = readThreadTtlConfig(await project(undefined, { entries: [], threads: { ttlMinutes: 1 } }));
  const second = serveThreadTtl({ devStore, config: manifest, upstream: { port: 1, token: "synthetic" }, timing: { tickMs: 50 } });
  cleanups.push(() => second.stop());
  await vi.waitFor(() => expect(deleted).toContain("plain"), { timeout: 5_000 });
  await second.stop();
});

it("LGCKPT-S8 an omega.studio.json threads block with cleanup off (sweepMinutes only) does not conflict with checkpointer.ttl", async () => {
  const dir = await project({ checkpointer: { ttl: { default_ttl: 45, sweep_interval_minutes: 3 } } },
    { entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }], threads: { sweepMinutes: 7 } });
  expect(readThreadTtlConfig(dir)).toEqual({ ttlMinutes: 45, sweepMinutes: 3 });
});
