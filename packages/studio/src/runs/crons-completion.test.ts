import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStudioCronSchedule, type JsonObject } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, studioCronView } from "./crons.js";

const START = "2026-11-12T09:59:30.000Z";
const DUE = "2026-11-12T10:00:05.000Z";
const stores: StudioDevStore[] = [];
const schedulers: StudioCronScheduler[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const scheduler of schedulers.splice(0)) await scheduler.stop();
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(file?: string) {
  if (file === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-completion-"));
    dirs.push(dir);
    file = path.join(dir, "studio.sqlite");
  }
  const time = { now: Date.parse(START) };
  const store = await StudioDevStore.open({ location: file, clock: () => new Date(time.now) });
  stores.push(store);
  const crons = new StudioCronStore(store.sqlite, () => time.now);
  return { file, time, store, crons };
}

type Context = Awaited<ReturnType<typeof setup>>;
function add(context: Context, controls: JsonObject = { newThread: true, onRunCompleted: "delete" }) {
  return context.crons.create({
    threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab",
    request: { entry: "greet", input: { name: "Ada" }, ...controls }
  });
}

function seedRun(store: StudioDevStore, runId: string, threadId: string | null, status = "running") {
  if (threadId !== null) store.threads.create({ id: threadId, entryId: "greet", name: threadId, metadata: {}, createdAt: DUE, updatedAt: DUE });
  store.sqlite.prepare(`INSERT INTO studio_runs
    (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
    VALUES (?, 'greet', ?, 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(runId, status, DUE, DUE, DUE);
  store.threads.link({ runId, threadId, entryId: "greet", createdAt: DUE });
}

function loop(context: Context, remove = vi.fn(async (id: string) => {
  context.store.threads.unlinkThread(id);
  context.store.threads.delete(id);
})) {
  const fire = vi.fn(async () => ({ runId: "run_completion" }));
  const errors: unknown[] = [];
  const scheduler = new StudioCronScheduler({
    store: context.crons, fire, clock: () => context.time.now, deleteThread: remove, onError: (error) => { errors.push(error); }
  });
  schedulers.push(scheduler);
  return { scheduler, fire, remove, errors };
}

async function tick(scheduler: StudioCronScheduler) { scheduler.tick(); await scheduler.idle(); }
function status(context: Context, value: string) {
  context.store.sqlite.prepare("UPDATE studio_runs SET status = ? WHERE id = 'run_completion'").run(value);
}

describe("durable cron thread completion", () => {
  it("records the explicit policy on both the job and its firing", async () => {
    const context = await setup();
    const row = add(context);
    expect(studioCronView(row)).toMatchObject({ newThread: true, onRunCompleted: "delete" });
    context.time.now = Date.parse(DUE);
    const { scheduler } = loop(context);
    await tick(scheduler);
    expect(context.crons.firings(row.id)[0]).toMatchObject({ onRunCompleted: "delete", state: "started" });
    await scheduler.stop();
    context.store.close();
    const reopened = await setup(context.file);
    expect(reopened.crons.get(row.id)?.request.onRunCompleted).toBe("delete");
    expect(reopened.crons.firings(row.id)[0]).toMatchObject({ onRunCompleted: "delete" });
  });

  it("never deletes queued, running, waiting, paused or interrupted firings before terminal success", async () => {
    const context = await setup();
    add(context);
    seedRun(context.store, "run_completion", "thread_completion");
    const { scheduler, remove } = loop(context);
    context.time.now = Date.parse(DUE);
    await tick(scheduler);
    for (const state of ["queued", "running", "waiting", "paused", "interrupted"]) {
      status(context, state);
      await tick(scheduler);
      expect(remove).not.toHaveBeenCalled();
      expect(context.store.threads.get("thread_completion")).toBeDefined();
    }
    status(context, "succeeded");
    await tick(scheduler);
    expect(remove).toHaveBeenCalledExactlyOnceWith("thread_completion");
    expect(context.store.threads.get("thread_completion")).toBeUndefined();
    await tick(scheduler);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("cleans up failed and cancelled firings as well as succeeded firings", async () => {
    for (const terminal of ["succeeded", "failed", "cancelled"]) {
      const context = await setup();
      add(context);
      seedRun(context.store, "run_completion", "thread_completion", terminal);
      const { scheduler, remove } = loop(context);
      context.time.now = Date.parse(DUE);
      await tick(scheduler);
      await tick(scheduler);
      expect(remove, terminal).toHaveBeenCalledExactlyOnceWith("thread_completion");
      expect(context.store.threads.get("thread_completion")).toBeUndefined();
    }
  });

  it("keeps fresh threads for explicit keep and the legacy default", async () => {
    for (const controls of [{ newThread: true, onRunCompleted: "keep" }, { newThread: true }] as JsonObject[]) {
      const context = await setup();
      add(context, controls);
      seedRun(context.store, "run_completion", "thread_completion", "succeeded");
      const { scheduler, remove } = loop(context);
      context.time.now = Date.parse(DUE);
      await tick(scheduler);
      await tick(scheduler);
      expect(remove).not.toHaveBeenCalled();
      expect(context.store.threads.get("thread_completion")).toBeDefined();
    }
  });

  it("leaves threadless firings unchanged with no cleanup", async () => {
    const context = await setup();
    const row = add(context, {});
    seedRun(context.store, "run_completion", null, "succeeded");
    const { scheduler, remove } = loop(context);
    context.time.now = Date.parse(DUE);
    await tick(scheduler);
    await tick(scheduler);
    expect(remove).not.toHaveBeenCalled();
    expect(context.store.threads.list()).toEqual([]);
    expect(context.crons.firings(row.id)[0]).toMatchObject({ state: "started", runId: "run_completion" });
    expect(studioCronView(row)).not.toHaveProperty("onRunCompleted");
  });

  it("retries failed deletion after restart even when the cron and its run are gone", async () => {
    const first = await setup();
    const row = add(first);
    seedRun(first.store, "run_completion", "thread_completion", "succeeded");
    const failed = vi.fn(async (_id: string) => { throw new Error("delete unavailable"); });
    const initial = loop(first, failed);
    first.time.now = Date.parse(DUE);
    await tick(initial.scheduler);
    await tick(initial.scheduler);
    expect(failed).toHaveBeenCalledExactlyOnceWith("thread_completion");
    expect(initial.errors).toHaveLength(1);
    expect(first.store.threads.get("thread_completion")).toBeDefined();
    // The durable intent must outlive both cron deletion and run retention.
    first.crons.delete(row.id);
    first.store.sqlite.prepare("DELETE FROM studio_run_links WHERE run_id = ?").run("run_completion");
    first.store.sqlite.prepare("DELETE FROM studio_runs WHERE id = ?").run("run_completion");
    await initial.scheduler.stop();
    first.store.close();
    const second = await setup(first.file);
    second.time.now = Date.parse(DUE);
    const restarted = loop(second);
    await tick(restarted.scheduler);
    expect(restarted.fire).not.toHaveBeenCalled();
    expect(restarted.remove).toHaveBeenCalledExactlyOnceWith("thread_completion");
    expect(second.store.threads.get("thread_completion")).toBeUndefined();
    await tick(restarted.scheduler);
    expect(restarted.remove).toHaveBeenCalledTimes(1);
  });

  it("recovers cleanup when the run started but the firing was not settled before restart", async () => {
    const first = await setup();
    const row = add(first);
    first.time.now = Date.parse(DUE);
    const firing = first.crons.claim(row, Date.parse("2026-11-12T11:00:00.000Z"))!;
    seedRun(first.store, "run_completion", "thread_completion", "succeeded");
    first.store.idempotency.begin(firing.idempotencyKey, "fingerprint");
    first.store.idempotency.attach(firing.idempotencyKey, "run", "run_completion");
    first.crons.delete(row.id);
    first.store.close();
    const second = await setup(first.file);
    second.time.now = Date.parse("2026-11-12T10:11:00.000Z");
    const restarted = loop(second);
    await tick(restarted.scheduler);
    expect(restarted.fire).not.toHaveBeenCalled();
    expect(restarted.remove).toHaveBeenCalledExactlyOnceWith("thread_completion");
    expect(second.crons.firings(row.id)[0]).toMatchObject({ state: "started", onRunCompleted: "delete" });
  });

  it("does not prune pending cleanup and retries without rejecting the scheduler tick", async () => {
    const context = await setup();
    const row = add(context);
    seedRun(context.store, "run_completion", "thread_completion", "succeeded");
    const remove = vi.fn(async (_id: string) => { throw new Error("try later"); });
    const running = loop(context, remove);
    context.time.now = Date.parse(DUE);
    await tick(running.scheduler);
    await tick(running.scheduler);
    context.crons.pruneFirings(Date.parse("2027-01-01T00:00:00.000Z"));
    expect(context.crons.firings(row.id)).toHaveLength(1);
    await tick(running.scheduler);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(running.errors).toHaveLength(2);
  });

  it("upgrades legacy firing tables without changing existing records", async () => {
    const first = await setup();
    first.store.sqlite.exec(`DROP TABLE studio_cron_firings;
      CREATE TABLE studio_cron_firings (
        cron_id TEXT NOT NULL, scheduled_at TEXT NOT NULL, idempotency_key TEXT NOT NULL,
        run_id TEXT, state TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL,
        PRIMARY KEY (cron_id, scheduled_at));
      INSERT INTO studio_cron_firings VALUES ('old_cron', '${DUE}', 'old_key', 'old_run', 'started', NULL, '${DUE}');`);
    first.store.close();
    const second = await setup(first.file);
    expect(second.crons.firings("old_cron")).toEqual([{
      cronId: "old_cron", scheduledAt: DUE, idempotencyKey: "old_key", runId: "old_run", state: "started", reason: null
    }]);
    const row = add(second);
    second.time.now = Date.parse(DUE);
    await tick(loop(second).scheduler);
    expect(second.crons.firings(row.id)[0]).toMatchObject({ onRunCompleted: "delete" });
  });
});
