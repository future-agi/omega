import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { WorkflowRunRecord } from "@omega/core";
import { StudioDevStore } from "@omega/studio";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveCrons, type ServeCrons } from "./crons.js";

const START = "2026-11-12T09:59:30.000Z";
const DUE = "2026-11-12T10:00:05.000Z";
const AGED = "2026-12-14T10:00:06.000Z";
const stores: StudioDevStore[] = [];
const loops: ServeCrons[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const loop of loops.splice(0)) await loop.stop();
  for (const store of stores.splice(0)) store.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(file?: string, now = START) {
  if (file === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-terminal-"));
    dirs.push(dir);
    file = path.join(dir, "studio.sqlite");
  }
  const time = { now: Date.parse(now) };
  const store = await StudioDevStore.open({ location: file, clock: () => new Date(time.now) });
  stores.push(store);
  const errors: unknown[] = [];
  const loop = serveCrons({
    devStore: store, project: () => { throw new Error("No project lookup expected"); },
    tokenDigest: `sha256:${"ab".repeat(32)}`, runEvents: false, checkRun: false,
    upstream: { host: "127.0.0.1", port: 1, token: "fixture" },
    clock: () => time.now, tickMs: 10, onError: (error) => { errors.push(error); }
  });
  loops.push(loop);
  const removed: string[] = [];
  const remove = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBe("DELETE");
    expect(new URL(url).pathname).toBe("/studio/v1/threads/thread_evidence");
    removed.push("thread_evidence");
    store.threads.unlinkThread("thread_evidence");
    store.threads.delete("thread_evidence");
    return Response.json({ deleted: true });
  });
  vi.stubGlobal("fetch", remove);
  return { file, time, store, loop, errors, removed, remove };
}

type Context = Awaited<ReturnType<typeof setup>>;
function claim(context: Context, acknowledged = true) {
  const { store, loop, time } = context;
  const cron = loop.store.create({
    threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab",
    request: { entry: "greet", newThread: true, onRunCompleted: "delete" }
  });
  time.now = Date.parse(DUE);
  const firing = loop.store.claim(cron, Date.parse("2026-11-12T11:00:00.000Z"))!;
  loop.store.setPaused(cron.id, true);
  store.threads.create({ id: "thread_evidence", entryId: "greet", name: "fresh", metadata: {}, createdAt: DUE, updatedAt: DUE });
  loop.store.recordCleanupThread(cron.id, firing.scheduledAt, "thread_evidence");
  store.sqlite.prepare(`INSERT INTO studio_runs
    (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
    VALUES ('run_evidence', 'greet', 'running', 1, '', ?, ?, ?, '{}', '{}', '[]', '[]')`).run(DUE, DUE, DUE);
  store.threads.link({ runId: "run_evidence", threadId: "thread_evidence", entryId: "greet", createdAt: DUE });
  store.idempotency.begin(firing.idempotencyKey, "fixture");
  store.idempotency.attach(firing.idempotencyKey, "run", "run_evidence");
  if (acknowledged) loop.store.settle(cron.id, firing.scheduledAt, { runId: "run_evidence" });
  return firing;
}

function saved(context: Context) {
  return context.store.sqlite.prepare("SELECT state, run_id, cleanup_ready_at, cleaned_at FROM studio_cron_firings").get();
}

async function tick(context: Context) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  context.loop.start();
  await vi.advanceTimersByTimeAsync(10);
}

// Core-store reads are the authoritative-state boundary. The SQLite firing, links, run-index,
// idempotency, startup retention and reopen paths are real; no network or model runs in these tests.
function coreState(context: Context, status: string) {
  return vi.spyOn(context.store.runs, "get").mockResolvedValue({ id: "run_evidence", status } as WorkflowRunRecord);
}

describe("affirmative cron completion evidence", () => {
  it.each(["paused", "interrupted"])("keeps an aged missing-row firing when core still has a %s run", async (status) => {
    const context = await setup();
    claim(context);
    context.store.sqlite.prepare("DELETE FROM studio_runs WHERE id = 'run_evidence'").run();
    const read = coreState(context, status);
    context.time.now = Date.parse(AGED);
    await tick(context);
    expect(context.removed).toEqual([]);
    expect(read).toHaveBeenCalledWith("run_evidence");
    expect(context.store.threads.get("thread_evidence")).toBeDefined();
    expect(saved(context)).toMatchObject({ state: "started", cleanup_ready_at: null, cleaned_at: null });
    expect(context.errors.map(String).join(" ")).toMatch(/nonterminal|not terminal|pending/i);
  });

  it("keeps an aged missing-row firing with no terminal evidence and logs why", async () => {
    const context = await setup();
    claim(context);
    context.store.deleteRuns(["run_evidence"]);
    context.time.now = Date.parse(AGED);
    await tick(context);
    expect(context.removed).toEqual([]);
    expect(context.store.threads.get("thread_evidence")).toBeDefined();
    expect(saved(context)).toMatchObject({ state: "started", cleanup_ready_at: null, cleaned_at: null });
    expect(context.errors.map(String).join(" ")).toMatch(/terminal evidence|pending/i);
  });

  it.each(["succeeded", "failed", "cancelled"])("records %s evidence before acknowledgement and survives startup retention", async (status) => {
    const first = await setup();
    const firing = claim(first, false);
    expect(saved(first)).toMatchObject({ state: "claimed", run_id: null, cleanup_ready_at: null });
    first.store.sqlite.prepare("UPDATE studio_runs SET status = ?, updated_at = ? WHERE id = 'run_evidence'").run(status, DUE);
    // No scheduler tick or firing acknowledgement occurs between terminal settlement and the crash.
    expect(saved(first)).toMatchObject({ state: "claimed", run_id: "run_evidence", cleanup_ready_at: DUE });
    first.store.close();
    const second = await setup(first.file, AGED);
    expect(second.store.applyRetention().deletedRunIds).toEqual(["run_evidence"]);
    expect(second.store.sqlite.prepare("SELECT run_id FROM studio_run_links").get()).toBeUndefined();
    expect(second.store.sqlite.prepare("SELECT resource_id FROM studio_idempotency WHERE key = ?").get(firing.idempotencyKey)).toBeUndefined();
    await tick(second);
    expect(second.removed).toEqual(["thread_evidence"]);
    expect(second.store.threads.get("thread_evidence")).toBeUndefined();
    expect(saved(second)).toMatchObject({ state: "started", run_id: "run_evidence", cleanup_ready_at: DUE, cleaned_at: AGED });
    expect(second.errors).toEqual([]);
    await vi.advanceTimersByTimeAsync(10);
    expect(second.removed).toHaveLength(1);
  });

  it("preserves unacknowledged cleanup intent across startup retention without terminal evidence", async () => {
    const first = await setup();
    const firing = claim(first, false);
    // Index/link/key loss is not terminal evidence. Simulate it before the process stops.
    first.store.deleteRuns(["run_evidence"]);
    first.store.close();
    const second = await setup(first.file, AGED);
    expect(second.store.applyRetention().deletedRunIds).toEqual([]);
    await tick(second);
    expect(second.removed).toEqual([]);
    expect(second.store.threads.get("thread_evidence")).toBeDefined();
    expect(second.loop.store.firings(firing.cron.id)[0]).toMatchObject({ state: "claimed", runId: null, reason: null });
    expect(saved(second)).toMatchObject({ cleanup_ready_at: null, cleaned_at: null });
    expect(second.errors.map(String).join(" ")).toMatch(/terminal evidence|pending/i);
  });

  it("uses authoritative terminal state for a missing row but never another nonterminal run on its thread", async () => {
    const context = await setup();
    claim(context);
    context.store.sqlite.prepare("DELETE FROM studio_runs WHERE id = 'run_evidence'").run();
    context.store.threads.link({ runId: "run_waiting", threadId: "thread_evidence", entryId: "greet", createdAt: DUE });
    let waiting = true;
    const read = vi.spyOn(context.store.runs, "get").mockImplementation(async (id) => ({
      id, status: id === "run_waiting" && waiting ? "waiting" : "succeeded"
    } as WorkflowRunRecord));
    context.time.now = Date.parse(AGED);
    await tick(context);
    expect(context.removed).toEqual([]);
    expect(read).toHaveBeenCalledWith("run_waiting");
    expect(saved(context)).toMatchObject({ cleaned_at: null });
    waiting = false;
    await vi.advanceTimersByTimeAsync(10);
    expect(context.removed).toEqual(["thread_evidence"]);
    expect(saved(context)).toMatchObject({ cleanup_ready_at: AGED, cleaned_at: AGED });
  });

  it("retries a proven terminal cleanup after a delete failure without losing the firing", async () => {
    const context = await setup();
    claim(context, false);
    context.store.sqlite.prepare("UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run_evidence'").run();
    context.time.now = Date.parse(AGED);
    context.store.applyRetention();
    context.remove.mockRejectedValueOnce(new Error("temporary delete failure"));
    await tick(context);
    expect(context.removed).toEqual([]);
    expect(saved(context)).toMatchObject({ cleanup_ready_at: DUE, cleaned_at: null });
    expect(context.errors.map(String)).toContain("Error: temporary delete failure");
    await vi.advanceTimersByTimeAsync(10);
    expect(context.removed).toEqual(["thread_evidence"]);
    expect(saved(context)).toMatchObject({ cleaned_at: AGED });
  });
});
