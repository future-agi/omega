// Deterministic fixtures, real worker, SQLite and HTTP deletion; execution belongs on the rig.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startStudioServer, StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { parseStudioProjectManifest, STUDIO_PROJECT_MANIFEST_SCHEMA, validateStudioJsonSchema } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-thread-ttl-deployment-token-000000000";
const MINUTE = 60_000;
const cleanups: Array<() => Promise<unknown>> = [];
const pause = (ms = 35) => new Promise<void>(resolve => setTimeout(resolve, ms));
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function project(threads?: unknown) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-ttl-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(threads === undefined ? {} : { threads })
  }));
  return dir;
}
async function serve(threads: unknown = { ttlMinutes: 1 }, manifestPath = false) {
  const dir = await project(threads);
  const time = { now: Date.now() };
  const clock = vi.fn(() => time.now);
  // Extra host-only clock/interval options also compile against BASE for a behavioral RED.
  const options = { projectPath: manifestPath ? path.join(dir, "omega.studio.json") : dir,
    port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), graceMs: 0,
    threadTtl: { clock, tickMs: 5 } };
  const server = await startAgentServer(options);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  cleanups.push(close);
  const store = await StudioDevStore.open({ location: server.storePath });
  cleanups.push(async () => { store.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
  const status = async (id: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    await response.text();
    return response.status;
  };
  return { server, store, client, time, clock, close, status };
}
type Context = Awaited<ReturnType<typeof serve>>;
function thread(context: Context, id: string, age = 2 * MINUTE) {
  const at = new Date(context.time.now - age).toISOString();
  context.store.threads.create({ id, entryId: "greet", name: id, metadata: {}, createdAt: at, updatedAt: at });
}
function run(context: Context, threadId: string, status: string, age = 2 * MINUTE) {
  const id = `run_${threadId}`;
  const at = new Date(context.time.now - age).toISOString();
  context.store.sqlite.prepare(`INSERT INTO studio_runs
    (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
    VALUES (?, 'greet', ?, 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(id, status, at, at, at);
  context.store.threads.link({ runId: id, threadId, entryId: "greet", createdAt: at });
  return id;
}

async function privateStudio(context: Context, serving = true) {
  const server = await startStudioServer({ project: context.server.project, devStore: context.store,
    ...(serving ? { identity: { mode: "serve" as const, deployment: null, authHandlers: false } } : {}) });
  cleanups.push(() => server.close());
  return (id: string, cutoffs: readonly string[]) => new Promise<number>((resolve, reject) => {
    // node:http preserves duplicate field lines, unlike Headers/fetch's comma folding.
    const headers = ["host", `127.0.0.1:${server.port}`, "authorization", `Bearer ${server.token}`, "x-omega-cron-cleanup", "terminal"];
    for (const cutoff of cutoffs) headers.push("X-Omega-Expire-Before", cutoff);
    const request = httpRequest(`http://127.0.0.1:${server.port}/studio/v1/threads/${id}`, { method: "DELETE", headers }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode!));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end();
  });
}

const invalid = [
  { ttlMinutes: 0 }, { ttlMinutes: -1 }, { ttlMinutes: 1.5 }, { ttlMinutes: "1" },
  { ttlMinutes: 1, sweepMinutes: 0 }, { ttlMinutes: 1, sweepMinutes: -1 }, { ttlMinutes: 1, sweepMinutes: 0.5 },
  { ttlMinutes: 1, unknown: true }, { sweepMinutes: 0 }, null, [], true
];
describe("thread TTL project configuration", () => {
  it.each(invalid)("refuses invalid settings before starting a worker: %j", async threads => {
    const dir = await project(threads);
    const worker = vi.spyOn(StudioWorkerHost, "start").mockRejectedValue(new Error("worker must not start"));
    await expect(startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite") }))
      .rejects.toThrow(/threads/i);
    expect(worker).not.toHaveBeenCalled();
    expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], threads }).length).toBeGreaterThan(0);
  });

  it("validates the optional block, defaults to five minutes, and ignores inherited settings", () => {
    expect(parseStudioProjectManifest({ entries: [] })).toEqual({ entries: [] });
    expect(parseStudioProjectManifest({ entries: [], threads: { ttlMinutes: 2 } }))
      .toMatchObject({ threads: { ttlMinutes: 2, sweepMinutes: 5 } });
    expect(parseStudioProjectManifest({ entries: [], threads: { sweepMinutes: 2 } }))
      .toMatchObject({ threads: { sweepMinutes: 2 } });
    for (const threads of [{}, { ttlMinutes: 1 }, { ttlMinutes: 1, sweepMinutes: 2 }, { sweepMinutes: 2 }]) {
      expect(validateStudioJsonSchema(STUDIO_PROJECT_MANIFEST_SCHEMA, { entries: [], threads })).toEqual([]);
    }
    Object.defineProperty(Object.prototype, "threads", { value: { ttlMinutes: 1 }, configurable: true });
    try { expect(Object.hasOwn(parseStudioProjectManifest({ entries: [] }), "threads")).toBe(false); }
    finally { Reflect.deleteProperty(Object.prototype, "threads"); }
    Object.defineProperty(Object.prototype, "ttlMinutes", { value: 1, configurable: true });
    try { expect(Object.hasOwn((parseStudioProjectManifest({ entries: [], threads: {} }) as { threads: object }).threads, "ttlMinutes")).toBe(false); }
    finally { Reflect.deleteProperty(Object.prototype, "ttlMinutes"); }
  });
});

describe("omega serve thread TTL", () => {
  it.each([false, true])("expires old threads through the full delete cascade (manifest path: %s)", async manifestPath => {
    const context = await serve({ ttlMinutes: 1, sweepMinutes: 1 }, manifestPath);
    const { client, store, time } = context;
    const old = await client.createThread({ entryId: "greet", name: "old" }, "ttl-thread-key");
    const result = await client.runOnThread(old.id, { input: "TTL" }, { idempotencyKey: "ttl-run-key" });
    expect(result.status).toBe("succeeded");
    // The completed run is activity too; move beyond its TTL before constructing boundary fixtures.
    time.now = Math.max(Date.now(), Date.parse(result.updatedAt)) + MINUTE + 1;
    thread(context, "fresh", 0);
    thread(context, "exact_boundary", MINUTE);
    thread(context, "empty_old");
    store.threads.update(old.id, {}, new Date(time.now - MINUTE - 1).toISOString());
    await vi.waitFor(() => expect(store.threads.get(old.id)).toBeUndefined());
    await vi.waitFor(() => expect(store.threads.get("empty_old")).toBeUndefined());
    expect(store.index.get(result.id)).toBeUndefined();
    expect(await store.runs.get(result.id)).toBeUndefined();
    expect(store.threads.runsOf(old.id)).toEqual([]);
    expect(store.sqlite.prepare("SELECT key FROM studio_idempotency WHERE key IN (?, ?)").all("ttl-thread-key", "ttl-run-key")).toEqual([]);
    expect(await context.status(old.id)).toBe(404);
    expect(await context.status("fresh")).toBe(200);
    expect(await context.status("exact_boundary")).toBe(200);
    time.now += 1;
    await vi.waitFor(() => expect(store.threads.get("exact_boundary")).toBeUndefined());
    expect(store.threads.get("fresh")).toBeDefined();
  });

  it("keeps an old thread with a fresh completed run until the API's effective activity passes TTL", async () => {
    const context = await serve();
    const created = await context.client.createThread({ entryId: "greet" });
    const result = await context.client.runOnThread(created.id, { input: "fresh completion" });
    expect(result.status).toBe("succeeded");
    const effective = Date.parse(result.updatedAt);
    const oldAt = new Date(effective - 2 * MINUTE).toISOString();
    // Disagreeing index/core times ensure expiry uses the API's merged run view, not just the index.
    context.store.sqlite.prepare("UPDATE studio_runs SET updated_at = ? WHERE id = ?").run(oldAt, result.id);
    context.store.threads.update(created.id, {}, oldAt);
    const original = globalThis.fetch;
    const responses: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await original(input, init);
      if (init?.method === "DELETE" && String(input).endsWith(`/${created.id}`)) responses.push(response.status);
      return response;
    });
    context.time.now = effective + MINUTE;
    await vi.waitFor(() => expect(responses).toContain(409));
    const view = await original(`${context.server.url}/studio/v1/threads/${created.id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(view.status).toBe(200);
    expect((await view.json()).updatedAt).toBe(result.updatedAt);
    expect(context.store.threads.get(created.id)).toBeDefined();
    expect(await context.store.runs.get(result.id)).toBeDefined();
    context.time.now++;
    await vi.waitFor(() => expect(context.store.threads.get(created.id)).toBeUndefined());
    expect(await context.store.runs.get(result.id)).toBeUndefined();
  });

  it("carries the selection cutoff into DELETE and skips a thread PATCHed before processing", async () => {
    const context = await serve();
    const original = globalThis.fetch;
    const responses: number[] = [];
    let patched = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method !== "DELETE" || !String(input).endsWith("/patched")) return original(input, init);
      expect(new Headers(init.headers).get("x-omega-expire-before")).toBe(new Date(context.time.now - MINUTE).toISOString());
      expect(new URL(String(input)).port).toBe(String(context.server.studioPort));
      if (!patched) {
        patched = true;
        const patch = await original(`${context.server.url}/studio/v1/threads/patched`, { method: "PATCH",
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name: "kept" }) });
        expect(patch.status).toBe(200);
        await patch.text();
      }
      const response = await original(input, init);
      responses.push(response.status);
      return response;
    });
    thread(context, "patched");
    const id = run(context, "patched", "succeeded");
    await vi.waitFor(() => expect(responses).toContain(409));
    expect(context.store.threads.get("patched")?.name).toBe("kept");
    expect(context.store.threads.runsOf("patched")).toEqual([id]);
    expect(context.store.index.get(id)).toBeDefined();
    context.time.now = Date.parse(context.store.threads.get("patched")!.updatedAt) + MINUTE + 1;
    await vi.waitFor(() => expect(context.store.threads.get("patched")).toBeUndefined());
    expect(context.store.index.get(id)).toBeUndefined();
  });

  it.each(["patch", "completion"])("rechecks %s inside the synchronous delete section after an awaited view read", async refresh => {
    const context = await serve({});
    const remove = await privateStudio(context);
    thread(context, "during_read");
    const id = run(context, "during_read", "succeeded");
    // The view reads the thread's own runs one by one: the change comes after the last of those reads.
    const get = context.store.runs.get.bind(context.store.runs);
    let pending = true;
    vi.spyOn(context.store.runs, "get").mockImplementation(async read => {
      const snapshot = await get(read);
      if (pending) {
        pending = false;
        if (refresh === "patch") {
          const patch = await fetch(`${context.server.url}/studio/v1/threads/during_read`, { method: "PATCH",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name: "refreshed" }) });
          expect(patch.status).toBe(200);
          await patch.text();
        } else {
          context.store.sqlite.prepare("UPDATE studio_runs SET updated_at = ? WHERE id = ?")
            .run(new Date(context.time.now).toISOString(), id);
        }
      }
      return snapshot;
    });
    const cutoff = new Date(context.time.now - MINUTE).toISOString();
    expect(await remove("during_read", [cutoff])).toBe(409);
    expect(pending, "changed during the view read").toBe(false);
    expect(context.store.threads.get("during_read")).toBeDefined();
    expect(context.store.threads.runsOf("during_read")).toEqual([id]);
    expect(context.store.index.get(id)).toBeDefined();
  });

  it.each(["succeeded", "cancelled"])("uses the same %s index/core activity precedence as the API", async status => {
    const context = await serve({});
    const created = await context.client.createThread({ entryId: "greet" });
    const result = await context.client.runOnThread(created.id, { input: "precedence" });
    const oldAt = new Date(Date.parse(result.updatedAt) - 2 * MINUTE).toISOString();
    context.store.threads.update(created.id, {}, oldAt);
    context.store.sqlite.prepare("UPDATE studio_runs SET status = ?, updated_at = ? WHERE id = ?").run(status, oldAt, result.id);
    const view = await fetch(`${context.server.url}/studio/v1/threads/${created.id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await view.json()).updatedAt).toBe(status === "cancelled" ? oldAt : result.updatedAt);
    const remove = await privateStudio(context);
    expect(await remove(created.id, [new Date(Date.parse(result.updatedAt) - MINUTE).toISOString()]))
      .toBe(status === "cancelled" ? 200 : 409);
    expect(context.store.threads.get(created.id) !== undefined).toBe(status !== "cancelled");
    expect((await context.store.runs.get(result.id)) !== undefined).toBe(status !== "cancelled");
  });

  it("drops client expiry headers at the public front so ordinary DELETE is unchanged", async () => {
    const context = await serve({});
    for (const [index, value] of [new Date(0).toISOString(), "malformed"].entries()) {
      const id = `public_${index}`;
      thread(context, id, 0);
      const runId = run(context, id, "succeeded", 0);
      const response = await fetch(`${context.server.url}/studio/v1/threads/${id}`, { method: "DELETE",
        headers: { authorization: `Bearer ${TOKEN}`, "X-Omega-Expire-Before": value } });
      expect(response.status).toBe(200);
      await response.text();
      expect(context.store.threads.get(id)).toBeUndefined();
      expect(context.store.index.get(runId)).toBeUndefined();
    }
  });

  it("refuses malformed and duplicate internal expiry headers without deleting anything", async () => {
    const context = await serve({});
    const remove = await privateStudio(context);
    const cutoff = new Date(context.time.now - MINUTE).toISOString();
    for (const [index, values] of [["not-a-date"], [""], ["2026-02-30T00:00:00.000Z"], ["2026-01-01"],
      [cutoff, cutoff], [cutoff, "not-a-date"], [`${cutoff}, ${cutoff}`]].entries()) {
      const id = `invalid_${index}`;
      thread(context, id);
      const runId = run(context, id, "succeeded");
      expect(await remove(id, values)).toBe(403);
      expect(context.store.threads.get(id)).toBeDefined();
      expect(context.store.threads.runsOf(id)).toEqual([runId]);
      expect(context.store.index.get(runId)).toBeDefined();
    }
  });

  it("ignores expiry headers outside serve mode and preserves ordinary deletion", async () => {
    const context = await serve({});
    const remove = await privateStudio(context, false);
    thread(context, "dev_fresh", 0);
    const id = run(context, "dev_fresh", "succeeded", 0);
    expect(await remove("dev_fresh", ["malformed", "duplicate"])).toBe(200);
    expect(context.store.threads.get("dev_fresh")).toBeUndefined();
    expect(context.store.index.get(id)).toBeUndefined();
  });

  it("keeps every unsettled/unknown linked run and deletes only after terminal evidence", async () => {
    const context = await serve();
    const states = ["starting", "queued", "running", "waiting", "paused", "interrupted"];
    for (const status of states) { thread(context, status); run(context, status, status); }
    thread(context, "unknown");
    context.store.threads.link({ runId: "missing", threadId: "unknown", entryId: "greet", createdAt: new Date(context.time.now).toISOString() });
    thread(context, "sweep_barrier");
    await vi.waitFor(() => expect(context.store.threads.get("sweep_barrier")).toBeUndefined());
    for (const id of [...states, "unknown"]) {
      expect(context.store.threads.get(id), id).toBeDefined();
      expect(context.store.threads.runsOf(id)).toHaveLength(1);
    }
    for (const [index, status] of states.entries()) {
      context.store.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = ?")
        .run(["succeeded", "failed", "cancelled"][index % 3]!, `run_${status}`);
    }
    // Terminal evidence permits cleanup only after the runs' effective activity has expired.
    context.time.now = Math.max(context.time.now, Date.now()) + MINUTE + 1;
    await vi.waitFor(() => { for (const id of states) expect(context.store.threads.get(id), id).toBeUndefined(); });
    expect(context.store.threads.get("unknown")).toBeDefined();
  });

  it("rechecks a nonterminal run linked after selecting an expired thread", async () => {
    const context = await serve();
    const original = globalThis.fetch;
    let injected = false;
    const responses: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "DELETE" && String(input).endsWith("/late_link")) {
        if (!injected) { injected = true; run(context, "late_link", "paused"); }
        const response = await original(input, init);
        responses.push(response.status);
        return response;
      }
      return original(input, init);
    });
    thread(context, "late_link");
    await vi.waitFor(() => expect(responses).toContain(409));
    expect(context.store.threads.get("late_link")).toBeDefined();
    context.store.sqlite.prepare("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run_late_link'").run();
    await vi.waitFor(() => expect(context.store.threads.get("late_link")).toBeUndefined());
  });

  it.each(["absent", "empty", "sweep-only"])("does nothing with %s TTL configuration", async kind => {
    // Undefined is passed via a manifest rewrite because serve's helper has an enabled default.
    const dir = await project(kind === "absent" ? undefined : kind === "empty" ? {} : { sweepMinutes: 1 });
    const clock = vi.fn(() => Date.now() + 100 * MINUTE);
    const options = { projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), threadTtl: { clock, tickMs: 5 } };
    const server = await startAgentServer(options);
    cleanups.push(() => server.close());
    const store = await StudioDevStore.open({ location: server.storePath });
    cleanups.push(async () => { store.close(); });
    const at = new Date(0).toISOString();
    store.threads.create({ id: "off", entryId: null, name: "off", metadata: {}, createdAt: at, updatedAt: at });
    await pause();
    expect(store.threads.get("off")).toBeDefined();
    expect(clock).not.toHaveBeenCalled();
  });

  it("serializes sweeps, waits for an in-flight delete on close, and stops its clock", async () => {
    const context = await serve();
    const original = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let deletes = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "DELETE") { deletes++; await gate; }
      return original(input, init);
    });
    thread(context, "blocked");
    try {
      await vi.waitFor(() => expect(deletes).toBe(1));
      await pause();
      expect(deletes).toBe(1);
      let finished = false;
      const closing = context.close().then(() => { finished = true; });
      await pause();
      expect(finished).toBe(false);
      release();
      await closing;
      expect(context.store.threads.get("blocked")).toBeUndefined();
      const calls = context.clock.mock.calls.length;
      thread(context, "after_close");
      await pause();
      expect(context.clock).toHaveBeenCalledTimes(calls);
      expect(deletes).toBe(1);
      expect(context.store.threads.get("after_close")).toBeDefined();
    } finally { release(); }
  });

  it("logs a failed sweep, keeps serving, and retries on the next tick", async () => {
    const context = await serve();
    const original = globalThis.fetch;
    let fail = true;
    const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "DELETE" && fail) { fail = false; throw new Error("synthetic sweep failure"); }
      return original(input, init);
    });
    thread(context, "retry");
    await vi.waitFor(() => expect(log.mock.calls.some(([line]) => String(line).includes("thread TTL"))).toBe(true));
    await vi.waitFor(() => expect(context.store.threads.get("retry")).toBeUndefined());
    const health = await fetch(context.server.url + "/health");
    expect(health.status).toBe(200);
    await health.text();
  });
});
