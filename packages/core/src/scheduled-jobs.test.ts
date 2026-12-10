// Scheduled work, end to end: a recurring schedule firing over a simulated clock into durable runs that a
// worker really executes, and one-off scheduled jobs (notBefore) on the work queue that survive a restart,
// a worker that dies holding the lease, retries with backoff, and dead-lettering.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunWorker,
  EchoModelProvider,
  FileDurableRunStore,
  InMemoryDurableRunStore,
  OmegaRuntime,
  ProviderRegistry,
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  omegaDurableTaskScheduleDueState,
  planOmegaDurableTaskSchedule,
  runDueOmegaDurableTaskSchedules,
  type AgentSpec,
  type DurableRunStore,
  type OmegaDurableTaskSchedule
} from "./index.js";

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "omega-sched-")); dirs.push(dir); return dir; };

const reporter: AgentSpec = { id: "reporter", name: "Reporter", instructions: "Write the report.", model: "echo" };
const HOUR = 3_600_000;
const T0 = Date.parse("2026-09-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("schedule due state at the boundary", () => {
  const hourly = (lastRunAt: string): OmegaDurableTaskSchedule => ({ scheduleId: "h", taskId: "t", cadence: "hourly", lastRunAt });

  it("is not due one millisecond early, is due exactly on the interval, and names the next run", () => {
    expect(omegaDurableTaskScheduleDueState(hourly(iso(T0)), iso(T0 + HOUR - 1))).toMatchObject({ due: false, reason: "not_due", nextRunAt: iso(T0 + HOUR), elapsedMs: HOUR - 1 });
    expect(omegaDurableTaskScheduleDueState(hourly(iso(T0)), iso(T0 + HOUR))).toMatchObject({ due: true, reason: "interval_elapsed", nextRunAt: iso(T0 + HOUR) });
    expect(omegaDurableTaskScheduleDueState(hourly(iso(T0)), iso(T0 + 5 * HOUR))).toMatchObject({ due: true, reason: "interval_elapsed" });
  });

  it("uses 1 h, 24 h and 7 d for hourly, daily and weekly, and intervalMs overrides them", () => {
    const at = (cadence: "hourly" | "daily" | "weekly", extra: Partial<OmegaDurableTaskSchedule> = {}) =>
      omegaDurableTaskScheduleDueState({ scheduleId: "s", taskId: "t", cadence, lastRunAt: iso(T0), ...extra }, iso(T0)).intervalMs;
    expect(at("hourly")).toBe(HOUR);
    expect(at("daily")).toBe(24 * HOUR);
    expect(at("weekly")).toBe(7 * 24 * HOUR);
    expect(at("daily", { intervalMs: 90_000 })).toBe(90_000);
  });

  it("a schedule that never ran is due immediately, with the epoch stamped at now", () => {
    const plan = planOmegaDurableTaskSchedule({ scheduleId: "n", taskId: "task", cadence: "interval", intervalMs: HOUR, now: iso(T0) });
    expect(plan.due).toBe(true);
    expect(plan.dueReason).toBe("never_run");
    expect(plan.nextEpochId).toBe("task-20260901T000000Z");
  });

  it("rejects a non-finite, negative or zero interval and a non-date lastRunAt, and never reports due on bad input", () => {
    for (const intervalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => omegaDurableTaskScheduleDueState({ scheduleId: "s", taskId: "t", cadence: "interval", intervalMs, lastRunAt: iso(T0) }, iso(T0))).toThrow(/positive/);
    }
    expect(() => omegaDurableTaskScheduleDueState({ scheduleId: "s", taskId: "t", cadence: "hourly", lastRunAt: "yesterday" }, iso(T0))).toThrow(/lastRunAt/);
    expect(() => omegaDurableTaskScheduleDueState({ scheduleId: "s", taskId: "t", cadence: "fortnightly" as never }, iso(T0))).toThrow(/Unknown durable-task schedule cadence/);
  });

  it("a clock that moved backwards before lastRunAt is not due", () => {
    expect(omegaDurableTaskScheduleDueState(hourly(iso(T0)), iso(T0 - HOUR))).toMatchObject({ due: false, reason: "not_due" });
  });
});

function schedulerFor(store: DurableRunStore, onResolve?: () => void) {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const controller = new DurableRunController({ runtime, store });
  const queue = new DurableRunDueTaskScheduler({
    controller,
    resolveRun: (plan) => { onResolve?.(); return { agent: reporter, input: { input: `report for ${plan.nextEpochId}` } }; }
  });
  return { controller, queue, worker: new DurableRunWorker({ controller, workerId: "cron-worker" }) };
}

describe("a recurring schedule firing over a simulated clock", () => {
  it("queues one run per interval, a repeated tick queues nothing, and a worker runs each epoch's report", async () => {
    const store = new InMemoryDurableRunStore();
    let resolved = 0;
    const { queue, worker } = schedulerFor(store, () => { resolved += 1; });
    let lastRunAt: string | undefined;
    const epochs: string[] = [];
    // Twelve 15-minute ticks = three hours. The caller records lastRunAt when a run is queued.
    for (let tick = 0; tick <= 12; tick += 1) {
      const now = iso(T0 + tick * 15 * 60_000);
      const schedules: OmegaDurableTaskSchedule[] = [{ scheduleId: "hourly-report", taskId: "report", cadence: "interval", intervalMs: HOUR, ...(lastRunAt !== undefined ? { lastRunAt } : {}) }];
      const receipt = await runDueOmegaDurableTaskSchedules({ now, queue, schedules });
      if (receipt.counts.queued === 1) {
        epochs.push(receipt.records[0]!.nextEpochId);
        lastRunAt = now;
      }
      // Ticking again with the same inputs is idempotent: the epoch is already queued or run.
      expect((await runDueOmegaDurableTaskSchedules({ now, queue, schedules })).counts.queued).toBe(0);
      await worker.run();
    }
    expect(epochs).toEqual(["report-20260901T000000Z", "report-20260901T010000Z", "report-20260901T020000Z", "report-20260901T030000Z"]);
    const runs = await store.list();
    expect(runs).toHaveLength(4);
    expect(runs.every((run) => run.status === "succeeded")).toBe(true);
    expect(runs.map((run) => run.output?.content)).toEqual(epochs.map((epoch) => `Echo: report for ${epoch}`));
    expect(resolved).toBeGreaterThanOrEqual(4);
  });

  it("a failed epoch is retried up to maxAttempts, then left failed: the schedule does not hammer a broken job", async () => {
    const store = new InMemoryDurableRunStore();
    const failing = new OmegaRuntime();
    failing.run = (async () => { throw new Error("report backend is down"); }) as OmegaRuntime["run"];
    const controller = new DurableRunController({ runtime: failing, store });
    const queue = new DurableRunDueTaskScheduler({ controller, maxAttempts: 2, resolveRun: () => ({ agent: reporter, input: { input: "report" } }) });
    const schedule: OmegaDurableTaskSchedule = { scheduleId: "s", taskId: "report", cadence: "daily", lastRunAt: iso(T0 - 25 * HOUR) };
    const worker = new DurableRunWorker({ controller, workerId: "w" });
    const outcomes: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      outcomes.push((await runDueOmegaDurableTaskSchedules({ now: iso(T0), schedules: [schedule], queue })).counts.queued);
      await worker.run();
    }
    expect(outcomes).toEqual([1, 1, 0, 0, 0]);
    const runs = await store.list();
    expect(runs.map((run) => run.status)).toEqual(["failed", "failed"]);
    expect(runs[0]?.error).toBe("report backend is down");
  });

  it("two scheduler handles (in one process) on one file store queue each epoch once, and the limit caps one drain", async () => {
    const path = join(tmp(), "runs.json");
    const a = schedulerFor(new FileDurableRunStore(path));
    const b = schedulerFor(new FileDurableRunStore(path));
    const schedules: OmegaDurableTaskSchedule[] = ["x", "y", "z"].map((id) => ({ scheduleId: id, taskId: `task-${id}`, cadence: "daily", lastRunAt: iso(T0 - 25 * HOUR) }));
    const limited = await runDueOmegaDurableTaskSchedules({ now: iso(T0), schedules, queue: a.queue, limit: 2 });
    expect(limited.counts).toMatchObject({ due: 3, queued: 2, skipped: 1 });
    const [fromA, fromB] = await Promise.all([
      runDueOmegaDurableTaskSchedules({ now: iso(T0), schedules, queue: a.queue }),
      runDueOmegaDurableTaskSchedules({ now: iso(T0), schedules, queue: b.queue })
    ]);
    expect(fromA.counts.queued + fromB.counts.queued).toBe(1); // only the one the limit left over
    expect(await new FileDurableRunStore(path).list()).toHaveLength(3);
  });
});

describe("one-off scheduled jobs on the work queue", () => {
  const job = (key: string, extra: Record<string, unknown> = {}) => ({ idempotencyKey: key, kind: "report", payload: { key }, ...extra });

  it("fires no earlier than notBefore, survives a restart of the process before it fires, and runs once", () => {
    const db = join(tmp(), "q.sqlite");
    const open = () => createWorkQueue({ eventStore: createWorkQueueSqliteEventStore({ databasePath: db }), leaseVisibilityMs: 1_000 });
    const first = open();
    first.enqueue(job("nightly", { notBefore: 10_000 }), { now: 0 });
    first.close?.();
    const second = open();
    expect(second.lease("w", { now: 9_999 })).toBeUndefined();
    const fired = second.lease("w", { now: 10_000 })!;
    expect(fired.item.payload).toEqual({ key: "nightly" });
    second.complete(fired.leaseId, { now: 10_100 });
    second.close?.();
    const third = open();
    expect(third.lease("w", { now: 99_999 })).toBeUndefined();
    expect(third.get(fired.item.id)?.state).toBe("done");
    // The same key enqueued again while the first is done is a read, not a second firing.
    expect(third.enqueue(job("nightly", { notBefore: 20_000 }), { now: 50_000 }).deduped).toBe(true);
  });

  it("serves scheduled jobs in due order, not enqueue order, and a due job beats a later higher-priority one only when it is due", () => {
    const queue = createWorkQueue({ leaseVisibilityMs: 1_000 });
    queue.enqueue(job("late", { notBefore: 300 }), { now: 0 });
    queue.enqueue(job("soon", { notBefore: 100 }), { now: 1 });
    queue.enqueue(job("urgent-later", { notBefore: 500, priority: "critical" }), { now: 2 });
    const order: string[] = [];
    for (const now of [50, 150, 350, 450, 550]) {
      const leased = queue.lease("w", { now });
      if (leased) { order.push(leased.item.idempotencyKey); queue.complete(leased.leaseId, { now }); }
    }
    expect(order).toEqual(["soon", "late", "urgent-later"]);
  });

  it("a worker that dies holding the lease: the job reappears after the visibility timeout with one more attempt, and the old lease is dead", () => {
    const queue = createWorkQueue({ leaseVisibilityMs: 1_000 });
    queue.enqueue(job("crashy", { maxAttempts: 3 }), { now: 0 });
    const dead = queue.lease("doomed", { now: 0 })!;
    expect(queue.lease("other", { now: 500 })).toBeUndefined(); // still invisible
    const retried = queue.lease("rescuer", { now: 1_001 })!;
    expect(retried.item.id).toBe(dead.item.id);
    expect(retried.item.attempts).toBe(1);
    expect(() => queue.complete(dead.leaseId, { now: 1_002 })).toThrowError(expect.objectContaining({ code: "stale_lease" }));
    expect(queue.complete(retried.leaseId, { now: 1_003 }).state).toBe("done");
  });

  it("a failing job backs off, is not offered before its retry time, and dead-letters after maxAttempts", () => {
    const queue = createWorkQueue({ leaseVisibilityMs: 1_000 });
    queue.enqueue(job("flaky", { maxAttempts: 2 }), { now: 0 });
    const states: string[] = [];
    let now = 0;
    for (let round = 0; round < 3; round += 1) {
      const leased = queue.lease("w", { now })!;
      const failed = queue.fail(leased.leaseId, `boom ${round}`, { now, retryInMs: 5_000 });
      states.push(failed.state);
      expect(queue.lease("w", { now: now + 4_999 })).toBeUndefined();
      now += 5_000;
    }
    expect(states).toEqual(["queued", "queued", "dead"]);
    expect(queue.listDead().map((item) => item.lastError)).toEqual(["boom 2"]);
    expect(queue.lease("w", { now: now + 100_000 })).toBeUndefined();
  });

  it("a scheduled job drives a real durable run once: the queue grants it, the worker runs it, a second tick finds nothing", async () => {
    const queue = createWorkQueue({ leaseVisibilityMs: 60_000 });
    const store = new InMemoryDurableRunStore();
    const controller = new DurableRunController({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) }), store });
    queue.enqueue({ idempotencyKey: "digest-2026-09-01", kind: "digest", payload: { text: "daily digest" }, notBefore: 1_000 }, { now: 0 });
    const tick = async (now: number): Promise<string | undefined> => {
      const leased = queue.lease("scheduler", { now });
      if (!leased) return undefined;
      const run = await controller.start(reporter, { input: String(leased.item.payload["text"]) });
      queue.complete(leased.leaseId, { now });
      return run.output?.content as string | undefined;
    };
    expect(await tick(999)).toBeUndefined();
    expect(await tick(1_000)).toBe("Echo: daily digest");
    expect(await tick(1_001)).toBeUndefined();
    expect(await store.list()).toHaveLength(1);
  });
});
