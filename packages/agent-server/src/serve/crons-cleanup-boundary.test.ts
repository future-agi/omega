import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startStudioServer, StudioDevStore, type StudioProject } from "@omega/studio";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveCrons } from "./crons.js";

const START = "2026-11-12T09:59:30.000Z";
const DUE = "2026-11-12T10:00:05.000Z";
const THREAD = "thread_boundary";
const cleanups: Array<() => Promise<void>> = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(file?: string, now = START) {
  if (file === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-boundary-"));
    dirs.push(dir);
    file = path.join(dir, "studio.sqlite");
  }
  const time = { now: Date.parse(now) };
  const store = await StudioDevStore.open({ location: file, clock: () => new Date(time.now) });
  const workflow = {
    id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" as const }, { id: "final", kind: "output" as const }],
    edges: [{ id: "edge", source: "input", target: "final" }]
  };
  const project: StudioProject = {
    name: "cron-boundary-test", root: path.dirname(file), source: "manifest", secretValues: [],
    entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./echo.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow } } }]
  };
  const server = await startStudioServer({ project, devStore: store });
  const errors: unknown[] = [];
  const loop = serveCrons({
    devStore: store, project: () => project, tokenDigest: `sha256:${"ab".repeat(32)}`,
    runEvents: false, checkRun: false,
    upstream: { host: server.host, port: server.port, token: server.token },
    clock: () => time.now, tickMs: 10, onError: (error) => { errors.push(error); }
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await loop.stop();
    await server.close();
    store.close();
  };
  cleanups.push(close);
  return { file, time, store, server, loop, errors, close };
}

type Context = Awaited<ReturnType<typeof setup>>;
function addRun(context: Context, id: string, status: string) {
  context.store.sqlite.prepare(`INSERT INTO studio_runs
    (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
    VALUES (?, 'echo', ?, 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(id, status, DUE, DUE, DUE);
  context.store.threads.link({ runId: id, threadId: THREAD, entryId: "echo", createdAt: DUE });
}

function claim(context: Context, acknowledged = true) {
  const { store, loop, time } = context;
  const cron = loop.store.create({
    threadId: null, entryId: "echo", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab",
    request: { entry: "echo", newThread: true, onRunCompleted: "delete" }
  });
  time.now = Date.parse(DUE);
  const firing = loop.store.claim(cron, Date.parse("2026-11-12T11:00:00.000Z"))!;
  loop.store.setPaused(cron.id, true);
  store.threads.create({ id: THREAD, entryId: "echo", name: "fresh", metadata: {}, createdAt: DUE, updatedAt: DUE });
  loop.store.recordCleanupThread(cron.id, firing.scheduledAt, THREAD);
  addRun(context, "run_original", "running");
  store.idempotency.begin(firing.idempotencyKey, "fixture");
  store.idempotency.attach(firing.idempotencyKey, "run", "run_original");
  if (acknowledged) loop.store.settle(cron.id, firing.scheduledAt, { runId: "run_original" });
  store.sqlite.prepare("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run_original'").run();
  return firing;
}

function saved(context: Context) {
  return context.store.sqlite.prepare("SELECT state, run_id, cleanup_ready_at, cleaned_at FROM studio_cron_firings").get();
}

// Real loopback DELETE, admission, run deletion, SQLite and restart paths; no workflow or model executes.
describe("cron cleanup at the deletion boundary", () => {
  it.each(["paused", "interrupted"])("refuses a %s run linked after the cleanup snapshot and retries after it settles", async (status) => {
    const context = await setup();
    claim(context);
    const originalFetch = globalThis.fetch;
    const responses: number[] = [];
    let injected = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (init?.method === "DELETE") {
        // cleanupThreads has already checked its run-id snapshot; the real deletion route has not yet run.
        if (!injected) { injected = true; addRun(context, "run_late", status); }
        const response = await originalFetch(input, init);
        responses.push(response.status);
        return response;
      }
      return originalFetch(input, init);
    });
    const deletion = vi.spyOn(context.store, "deleteRuns");
    context.loop.start();
    await vi.waitFor(() => expect(responses.length).toBeGreaterThan(0));
    expect(responses[0]).toBe(409);
    expect(deletion).not.toHaveBeenCalled();
    expect(context.store.threads.get(THREAD)).toBeDefined();
    expect(context.store.threads.runsOf(THREAD)).toEqual(["run_original", "run_late"]);
    expect(context.store.index.get("run_original")?.status).toBe("succeeded");
    expect(context.store.index.get("run_late")?.status).toBe(status);
    expect(saved(context)).toMatchObject({ state: "started", cleaned_at: null });
    await vi.waitFor(() => expect(context.errors.map(String).join(" ")).toContain("409"));
    context.store.sqlite.prepare("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run_late'").run();
    await vi.waitFor(() => expect(context.store.threads.get(THREAD)).toBeUndefined());
    await context.loop.stop();
    expect(responses).toContain(200);
    expect(context.store.index.get("run_original")).toBeUndefined();
    expect(context.store.index.get("run_late")).toBeUndefined();
    expect(saved(context)).toMatchObject({ state: "started", cleaned_at: DUE });
  });

  it("keeps a recently restarted claimed firing with terminal evidence until recovery settles it", async () => {
    const first = await setup();
    claim(first, false);
    expect(saved(first)).toMatchObject({ state: "claimed", run_id: "run_original", cleanup_ready_at: DUE, cleaned_at: null });
    await first.close();

    const recent = await setup(first.file, "2026-11-12T10:01:05.000Z");
    const swept = vi.spyOn(recent.loop.store, "settleUnsettled");
    recent.loop.start();
    await vi.waitFor(() => expect(swept).toHaveBeenCalled());
    await recent.loop.stop(); // Drain the sweep before asserting that no DELETE took effect.
    expect(recent.store.threads.get(THREAD)).toBeDefined();
    expect(recent.store.index.get("run_original")?.status).toBe("succeeded");
    expect(saved(recent)).toMatchObject({ state: "claimed", run_id: "run_original", cleanup_ready_at: DUE, cleaned_at: null });
    await recent.close();

    const recovered = await setup(first.file, "2026-11-12T10:11:05.000Z");
    recovered.loop.start();
    await vi.waitFor(() => expect(recovered.store.threads.get(THREAD)).toBeUndefined());
    await recovered.loop.stop();
    expect(saved(recovered)).toMatchObject({ state: "started", run_id: "run_original", cleaned_at: "2026-11-12T10:11:05.000Z" });
    expect(recovered.store.index.get("run_original")).toBeUndefined();
    expect(recovered.errors).toEqual([]);
  });

  it.each(["paused", "interrupted"])("preserves ordinary manual deletion of a thread with a %s run", async (status) => {
    const context = await setup();
    claim(context);
    addRun(context, "run_manual", status);
    const response = await fetch(`${context.server.url}/studio/v1/threads/${THREAD}`, {
      method: "DELETE", headers: { authorization: `Bearer ${context.server.token}` }
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(context.store.threads.get(THREAD)).toBeUndefined();
    expect(context.store.index.get("run_manual")).toBeUndefined();
  });

  it("refuses cleanup when a currently linked run has no terminal evidence", async () => {
    const context = await setup();
    claim(context);
    context.store.threads.link({ runId: "run_unknown", threadId: THREAD, entryId: "echo", createdAt: DUE });
    const deletion = vi.spyOn(context.store, "deleteRuns");
    const response = await fetch(`${context.server.url}/studio/v1/threads/${THREAD}`, {
      method: "DELETE", headers: { authorization: `Bearer ${context.server.token}`, "x-omega-cron-cleanup": "terminal" }
    });
    expect(response.status).toBe(409);
    await response.text();
    expect(deletion).not.toHaveBeenCalled();
    expect(context.store.threads.get(THREAD)).toBeDefined();
    expect(context.store.threads.runsOf(THREAD)).toEqual(["run_original", "run_unknown"]);
    expect(context.store.index.get("run_original")?.status).toBe("succeeded");
  });
});
