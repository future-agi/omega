// A raw handler's `filter` on a by-id thread or run operation is matched against the target's metadata.
// Real HTTP, persisted SQLite and a project authenticate hook; the handler never reads resourceContext.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { applyServeFilter, type ServeResourceContext } from "./auth/actions.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-byid-filter-deployment-token-00000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "byid-filter-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // A RAW handler: it returns a filter and never reads request.resourceContext.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const policy = { mode: 'filter' };
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': ({ principal }) => policy.mode === 'none' ? { allow: true }
        : policy.mode === 'malformed' ? { allow: true, filter: { owner: 7 } }
        : { allow: true, filter: { owner: principal.id } } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-a", entryId: "greet", name: "alice", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.threads.create({ id: "thread-b", entryId: "greet", name: "bob", metadata: { owner: "bob" }, createdAt: at, updatedAt: at });
  // A stored interrupt row of bob's run (the table Studio creates).
  seed.threads.link({ runId: "seed-run-b", threadId: "thread-b", entryId: "greet", createdAt: at });
  seed.sqlite.exec(`CREATE TABLE IF NOT EXISTS studio_interrupts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
    status TEXT NOT NULL, checkpoint_id TEXT NOT NULL, body_json TEXT NOT NULL, claim_id TEXT, resolution_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  seed.sqlite.prepare("INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("intr-b", "seed-run-b", "approval", "k1", "pending", "cp-1", "{}", at, at);
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  const { policy } = await importUserModule("./auth.mjs", dir) as { policy: { mode: "filter" | "none" | "malformed" } };
  const call = (method: string, route: string, user = "alice", body?: unknown) => fetch(server.url + route, {
    method, headers: { "x-fixture-user": user, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const runOn = async (threadId: string, user: string) => {
    const response = await call("POST", `/studio/v1/threads/${threadId}/runs`, user, { input: "Ada" });
    expect(response.status).toBe(200);
    return (await response.json()).id as string;
  };
  const runA = await runOn("thread-a", "alice"), runB = await runOn("thread-b", "bob");
  return { store, call, policy, runA, runB };
}

describe("a raw handler's filter on a by-id operation", () => {
  it("is matched for every thread operation: alice gets 404 on bob's thread and nothing changes", async () => {
    const f = await fixture();
    const forward = vi.spyOn(proxy, "forwardRequest");
    for (const [method, route, body] of [
      ["GET", "/studio/v1/threads/thread-b"], ["PATCH", "/studio/v1/threads/thread-b", { name: "taken" }],
      ["DELETE", "/studio/v1/threads/thread-b"], ["GET", "/studio/v1/threads/thread-b/state"]
    ] as Array<[string, string, unknown?]>) {
      forward.mockClear();
      const response = await f.call(method, route, "alice", body);
      expect(response.status, `${method} ${route}`).toBe(404);
      expect(forward).not.toHaveBeenCalled();
    }
    expect(f.store.threads.get("thread-b")?.name).toBe("bob");
  }, 60_000);

  it("is matched for every run operation: alice gets 404 on bob's run and it still exists", async () => {
    const f = await fixture();
    const forward = vi.spyOn(proxy, "forwardRequest");
    const base = `/studio/v1/runs/${encodeURIComponent(f.runB)}`;
    for (const [method, route] of [
      ["GET", base], ["POST", base + "/cancel"], ["DELETE", base], ["GET", base + "/state"], ["GET", base + "/stream"]
    ] as Array<[string, string]>) {
      forward.mockClear();
      expect((await f.call(method, route)).status, `${method} ${route}`).toBe(404);
      expect(forward).not.toHaveBeenCalled();
    }
    expect(await f.store.runs.get(f.runB)).toBeDefined();
    expect(f.store.threads.linkOf(f.runB)?.threadId).toBe("thread-b");
  }, 60_000);

  it("is matched for an interrupt resolved through its run", async () => {
    const f = await fixture();
    const forward = vi.spyOn(proxy, "forwardRequest");
    expect((await f.call("GET", "/studio/v1/interrupts/intr-b")).status).toBe(404);
    expect((await f.call("POST", "/studio/v1/interrupts/intr-b/resolve", "alice", { decision: "approve" })).status).toBe(404);
    expect(forward).not.toHaveBeenCalled();
    expect(f.store.sqlite.prepare("SELECT status FROM studio_interrupts WHERE id = 'intr-b'").get()).toEqual({ status: "pending" });
  }, 60_000);

  it("lets the owner through, and a missing id keeps its normal not-found", async () => {
    const f = await fixture();
    expect((await f.call("GET", "/studio/v1/threads/thread-a")).status).toBe(200);
    expect((await f.call("GET", `/studio/v1/runs/${encodeURIComponent(f.runA)}`)).status).toBe(200);
    expect((await f.call("GET", `/studio/v1/runs/${encodeURIComponent(f.runA)}/state`)).status).toBe(200);
    expect((await f.call("GET", "/studio/v1/threads/absent")).status).toBe(404);
    expect((await f.call("GET", "/studio/v1/runs/absent")).status).toBe(404);
  }, 60_000);

  it("leaves list scoping unchanged: a list is the caller's scope, not a by-id match", async () => {
    const f = await fixture();
    const ids = async (user: string, route: string, key: string) => ((await (await f.call("GET", route, user)).json())[key] as Array<{ id: string }>).map(row => row.id);
    expect(await ids("alice", "/studio/v1/threads", "threads")).not.toContain("thread-b");
    expect(await ids("bob", "/studio/v1/threads", "threads")).not.toContain("thread-a");
    expect(await ids("alice", "/studio/v1/runs", "runs")).not.toContain(f.runB);
  }, 60_000);

  it("answers 404 for a run on no thread when the handler returns a filter", async () => {
    const f = await fixture();
    f.policy.mode = "none";
    const created = await f.call("POST", "/studio/v1/runs", "alice", { entry: "greet", input: "Ada" });
    expect(created.status).toBe(200);
    const id = (await created.json()).id as string;
    f.policy.mode = "filter";
    expect((await f.call("GET", `/studio/v1/runs/${encodeURIComponent(id)}`)).status).toBe(404);
  }, 60_000);

  it("leaves a handler without a filter unchanged, and refuses a malformed filter", async () => {
    const f = await fixture();
    f.policy.mode = "none";
    expect((await f.call("GET", "/studio/v1/threads/thread-b")).status).toBe(200);
    f.policy.mode = "malformed";
    const forward = vi.spyOn(proxy, "forwardRequest");
    for (const route of ["/studio/v1/threads/thread-a", `/studio/v1/runs/${encodeURIComponent(f.runA)}`]) {
      expect((await f.call("GET", route)).status).toBe(403);
    }
    expect(forward).not.toHaveBeenCalled();
  }, 60_000);
});

describe("applyServeFilter", () => {
  const found: ServeResourceContext = { kind: "thread", state: "found", threadId: "t", metadata: { owner: "alice", tier: "x" } };
  const linked: ServeResourceContext = { kind: "run", state: "linked", runId: "r", threadId: "t", metadata: { owner: "alice" } };
  it("matches own keys exactly, drops the filter and keeps a stamp", () => {
    expect(applyServeFilter(found, { allow: true, filter: { owner: "alice" } })).toEqual({ allow: true });
    expect(applyServeFilter(linked, { allow: true, filter: { owner: "alice" }, metadata: { k: "v" } })).toEqual({ allow: true, metadata: { k: "v" } });
    expect(applyServeFilter(found, { allow: true, filter: { owner: "bob" } })).toMatchObject({ allow: false, status: 404 });
    expect(applyServeFilter(found, { allow: true, filter: { toString: "x" } })).toMatchObject({ allow: false, status: 404 });
    expect(applyServeFilter(found, { allow: true, filter: { missing: "" } })).toMatchObject({ allow: false, status: 404 });
  });
  it("allows a missing target, refuses unbound and orphan, and leaves unsupported alone", () => {
    const filter = { owner: "alice" };
    expect(applyServeFilter({ kind: "thread", state: "missing", threadId: "t" }, { allow: true, filter })).toEqual({ allow: true });
    expect(applyServeFilter({ kind: "run", state: "missing", runId: "r" }, { allow: true, filter })).toEqual({ allow: true });
    expect(applyServeFilter({ kind: "run", state: "unbound", runId: "r" }, { allow: true, filter })).toMatchObject({ allow: false, status: 404 });
    expect(applyServeFilter({ kind: "run", state: "orphan", runId: "r", threadId: "t" }, { allow: true, filter })).toMatchObject({ allow: false, status: 404 });
    const list = { allow: true, filter } as const;
    expect(applyServeFilter({ kind: "unsupported" }, list)).toBe(list);
  });
  it("passes a reduced decision and a refusal untouched, and refuses a malformed filter", () => {
    expect(applyServeFilter(found, { allow: true })).toEqual({ allow: true });
    const refusal = { allow: false, status: 403, reason: "no" } as const;
    expect(applyServeFilter(found, refusal)).toBe(refusal);
    for (const filter of [{ owner: 7 }, {}, [], null, "x", { a: "1", b: "2", c: "3", d: "4", e: "5", f: "6", g: "7", h: "8", i: "9" }]) {
      expect(applyServeFilter(found, { allow: true, filter } as never)).toMatchObject({ allow: false, status: 403 });
    }
  });
});
