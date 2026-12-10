import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveCrons, type ServeCrons } from "./crons.js";

const START = "2026-11-12T09:59:30.000Z";
const DUE = "2026-11-12T10:00:05.000Z";
const DAY = 24 * 60 * 60 * 1000;
const stores: StudioDevStore[] = [];
const loops: ServeCrons[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const loop of loops.splice(0)) await loop.stop();
  for (const store of stores.splice(0)) store.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(file?: string, now = START) {
  if (file === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-retention-"));
    dirs.push(dir);
    file = path.join(dir, "studio.sqlite");
  }
  const time = { now: Date.parse(now) };
  const store = await StudioDevStore.open({ location: file, clock: () => new Date(time.now) });
  stores.push(store);
  const errors: unknown[] = [];
  const loop = serveCrons({
    devStore: store, project: () => { throw new Error("No route needs a project in this test"); },
    tokenDigest: `sha256:${"ab".repeat(32)}`, runEvents: false, checkRun: false,
    upstream: { host: "127.0.0.1", port: 1, token: "fixture" },
    clock: () => time.now, tickMs: 10, onError: (error) => { errors.push(error); }
  });
  loops.push(loop);
  const beforeRun: Array<Record<string, unknown> | undefined> = [];
  const removed: string[] = [];
  // Only the HTTP boundary is mocked: claims, dispatch, run rows, retention and reopen use the real store.
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    if (init.method === "POST" && route === "/studio/v1/threads") {
      store.threads.create({ id: "thread_retention", entryId: "greet", name: "fresh", metadata: {}, createdAt: DUE, updatedAt: DUE });
      return Response.json({ id: "thread_retention" }, { status: 201 });
    }
    if (init.method === "POST" && route === "/studio/v1/threads/thread_retention/runs") {
      beforeRun.push(store.sqlite.prepare("SELECT cleanup_thread_id, run_id, state FROM studio_cron_firings").get());
      store.sqlite.prepare(`INSERT INTO studio_runs
        (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
        VALUES ('run_retention', 'greet', 'running', 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(DUE, DUE, DUE);
      store.threads.link({ runId: "run_retention", threadId: "thread_retention", entryId: "greet", createdAt: DUE });
      return Response.json({ id: "run_retention" }, { status: 202 });
    }
    if (init.method === "DELETE" && route === "/studio/v1/threads/thread_retention") {
      removed.push("thread_retention");
      store.threads.unlinkThread("thread_retention");
      store.threads.delete("thread_retention");
      return Response.json({ deleted: true });
    }
    throw new Error(`Unexpected cron request: ${init.method} ${route}`);
  }));
  return { file, time, store, loop, errors, beforeRun, removed };
}

type Context = Awaited<ReturnType<typeof setup>>;
async function fire(context: Context) {
  const row = context.loop.store.create({
    threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab",
    request: { entry: "greet", newThread: true, onRunCompleted: "delete" }
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  context.time.now = Date.parse(DUE);
  context.loop.start();
  await vi.advanceTimersByTimeAsync(10);
  context.loop.store.setPaused(row.id, true);
  expect(context.loop.store.firings(row.id)[0]).toMatchObject({ state: "started", runId: "run_retention" });
  return row;
}

async function retentionRestart(now: string, overBudget: boolean) {
  const first = await setup();
  const row = await fire(first);
  first.store.sqlite.prepare("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run_retention'").run();
  // Stop before ANY cleanup tick sees the terminal run.
  expect(first.removed).toEqual([]);
  await first.loop.stop();
  first.store.close();
  const second = await setup(first.file, now);
  const retention = second.store.applyRetention(overBudget ? { maxAgeMs: 30 * DAY, maxBytes: 0 } : undefined);
  expect(retention.deletedRunIds).toEqual(["run_retention"]);
  expect(second.store.sqlite.prepare("SELECT id FROM studio_runs WHERE id = 'run_retention'").get()).toBeUndefined();
  expect(second.store.sqlite.prepare("SELECT run_id FROM studio_run_links WHERE run_id = 'run_retention'").get()).toBeUndefined();
  expect(second.store.threads.get("thread_retention")).toBeDefined();
  second.loop.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(second.removed).toEqual(["thread_retention"]);
  expect(second.store.threads.get("thread_retention")).toBeUndefined();
  expect(second.store.sqlite.prepare("SELECT cleaned_at FROM studio_cron_firings WHERE cron_id = ?").get(row.id))
    .toMatchObject({ cleaned_at: new Date(second.time.now).toISOString() });
  await vi.advanceTimersByTimeAsync(10);
  expect(second.removed).toHaveLength(1);
  expect(second.beforeRun).toEqual([]);
  expect(second.errors).toEqual([]);
}

describe("cron cleanup across startup retention", () => {
  it("records the fresh cleanup thread on the firing before starting its run", async () => {
    const context = await setup();
    await fire(context);
    expect(context.beforeRun).toEqual([{ cleanup_thread_id: "thread_retention", run_id: null, state: "claimed" }]);
    expect(context.removed).toEqual([]);
    expect(context.errors).toEqual([]);
  });

  it("cleans a fresh thread when startup age retention removes its terminal run before the first cleanup tick", async () => {
    await retentionRestart("2026-12-14T10:00:06.000Z", false);
  });

  it("cleans a fresh thread when startup budget retention removes its terminal run after the one-day grace", async () => {
    await retentionRestart("2026-11-13T10:00:06.000Z", true);
  });

  it("keeps an early-recorded thread for every nonterminal run even beyond retention age", async () => {
    const context = await setup();
    await fire(context);
    context.time.now = Date.parse("2026-12-14T10:00:06.000Z");
    for (const status of ["queued", "running", "waiting", "paused", "interrupted"]) {
      context.store.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = 'run_retention'").run(status);
      expect(context.store.applyRetention({ maxAgeMs: 30 * DAY, maxBytes: 0 }).deletedRunIds).toEqual([]);
      await vi.advanceTimersByTimeAsync(10);
      expect(context.removed, status).toEqual([]);
      expect(context.store.threads.get("thread_retention"), status).toBeDefined();
    }
    context.store.sqlite.prepare("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run_retention'").run();
    await vi.advanceTimersByTimeAsync(10);
    expect(context.removed).toEqual(["thread_retention"]);
    expect(context.errors).toEqual([]);
  });

  it("does not infer terminal completion from a recently missing run", async () => {
    const context = await setup();
    await fire(context);
    context.store.deleteRuns(["run_retention"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(context.removed).toEqual([]);
    expect(context.store.threads.get("thread_retention")).toBeDefined();
    expect(context.errors).toEqual([]);
  });
});
