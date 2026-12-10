import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunRecoveryActionScheduler,
  FileDurableRunStore,
  InMemoryDurableRunStore,
  OmegaRuntime,
  SqliteDurableRunStore,
  applyOmegaDurableTaskRecoveryPlan,
  createOmegaDurableTaskRecoveryPlan,
  runDueOmegaDurableTaskSchedules,
  type AgentSpec,
  type DurableRunStore,
  type OmegaDurableTaskSchedule
} from "./index.js";

const reporter: AgentSpec = { id: "reporter", name: "Reporter", instructions: "Write the report.", model: "echo" };
const KEY = "nightly::report::report-20260902T020000Z";

function nightly(lastRunAt: string): OmegaDurableTaskSchedule {
  return { scheduleId: "nightly", taskId: "report", cadence: "daily", lastRunAt };
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-schedule-once-"));
  dirs.push(dir);
  return dir;
}

/** Two schedulers on two store handles stand for two cron processes sharing one run store. */
async function overlappingDrains(stores: readonly [DurableRunStore, DurableRunStore]) {
  let release: () => void = () => {};
  const bothResolving = new Promise<void>((resolve) => { release = resolve; });
  let resolving = 0;
  const resolveRun = async () => {
    if (++resolving === 2) release();
    await bothResolving; // both checks have looked in the store and found nothing
    return { agent: reporter, input: { input: "Write the report." } };
  };
  const schedulers = stores.map((store) => new DurableRunDueTaskScheduler({
    controller: new DurableRunController({ runtime: new OmegaRuntime(), store }),
    resolveRun
  }));
  const results = await Promise.all(schedulers.map((queue) => runDueOmegaDurableTaskSchedules({
    schedules: [nightly("2026-09-01T02:00:00.000Z")], queue, now: "2026-09-02T02:05:00.000Z"
  })));
  return results.map((result) => result.counts.queued).sort();
}

describe("DurableRunDueTaskScheduler queues one epoch once across processes", () => {
  it("in memory", async () => {
    const store = new InMemoryDurableRunStore();
    expect(await overlappingDrains([store, store])).toEqual([0, 1]);
    expect((await store.list()).map((run) => run.metadata?.durableTaskScheduleRunKey)).toEqual([KEY]);
  });

  it("on a file store opened twice", async () => {
    const file = path.join(await tempDir(), "runs.json");
    expect(await overlappingDrains([new FileDurableRunStore(file), new FileDurableRunStore(file)])).toEqual([0, 1]);
    expect((await new FileDurableRunStore(file).list()).length).toBe(1);
  });

  it("on a SQLite store opened twice", async () => {
    const file = path.join(await tempDir(), "runs.sqlite");
    const first = await SqliteDurableRunStore.open(file);
    const second = await SqliteDurableRunStore.open(file);
    try {
      expect(await overlappingDrains([first, second])).toEqual([0, 1]);
      expect((await first.list()).length).toBe(1);
    } finally {
      first.close();
      second.close();
    }
  });
});

describe("DurableRunDueTaskScheduler retries a failed epoch", () => {
  async function failLatest(controller: DurableRunController): Promise<void> {
    const queued = await controller.store.list("queued");
    await controller.claim(queued[0]!.id);
    await controller.fail(queued[0]!.id, "the warehouse API timed out");
  }

  it("re-queues a failed epoch, up to maxAttempts runs in all", async () => {
    const controller = new DurableRunController({ runtime: new OmegaRuntime(), store: new InMemoryDurableRunStore() });
    const queue = new DurableRunDueTaskScheduler({
      controller,
      maxAttempts: 2,
      resolveRun: (plan) => ({ agent: reporter, input: { input: `Run ${plan.nextEpochId}.` } })
    });
    const lastRunAt = "2026-09-01T02:00:00.000Z";
    const drain = (now: string) => runDueOmegaDurableTaskSchedules({ schedules: [nightly(lastRunAt)], queue, now });

    expect((await drain("2026-09-02T02:05:00.000Z")).counts.queued).toBe(1);
    await failLatest(controller);

    const retry = await drain("2026-09-03T02:05:00.000Z");
    expect(retry.counts.queued).toBe(1);
    expect(retry.records[0]!.nextEpochId).toBe("report-20260902T020000Z");
    // The retry is still queued: a second check does not queue a third run.
    expect((await drain("2026-09-03T02:06:00.000Z")).counts.alreadyQueued).toBe(1);

    await failLatest(controller);
    // Two failed attempts reach maxAttempts: the epoch is not queued again.
    expect((await drain("2026-09-04T02:05:00.000Z")).counts.alreadyQueued).toBe(1);
    const runs = await controller.store.list();
    expect(runs.map((run) => run.status)).toEqual(["failed", "failed"]);
    expect(runs.map((run) => run.metadata?.durableTaskScheduleAttempt)).toEqual([1, 2]);
  });

  it("does not re-queue an epoch whose run was cancelled", async () => {
    const controller = new DurableRunController({ runtime: new OmegaRuntime(), store: new InMemoryDurableRunStore() });
    const queue = new DurableRunDueTaskScheduler({
      controller,
      resolveRun: () => ({ agent: reporter, input: { input: "Run." } })
    });
    const drain = (now: string) => runDueOmegaDurableTaskSchedules({ schedules: [nightly("2026-09-01T02:00:00.000Z")], queue, now });
    await drain("2026-09-02T02:05:00.000Z");
    const [run] = await controller.store.list();
    await controller.cancel(run!.id);
    expect((await drain("2026-09-03T02:05:00.000Z")).counts.alreadyQueued).toBe(1);
  });

  it("maxAttempts 1 keeps the old one-run-per-epoch behaviour", async () => {
    const controller = new DurableRunController({ runtime: new OmegaRuntime(), store: new InMemoryDurableRunStore() });
    const queue = new DurableRunDueTaskScheduler({
      controller,
      maxAttempts: 1,
      resolveRun: () => ({ agent: reporter, input: { input: "Run." } })
    });
    const drain = (now: string) => runDueOmegaDurableTaskSchedules({ schedules: [nightly("2026-09-01T02:00:00.000Z")], queue, now });
    await drain("2026-09-02T02:05:00.000Z");
    await failLatest(controller);
    expect((await drain("2026-09-03T02:05:00.000Z")).counts.alreadyQueued).toBe(1);
  });
});

/** Two recovery schedulers on two store handles stand for two processes applying one plan. */
async function overlappingRecoveries(stores: readonly [DurableRunStore, DurableRunStore]) {
  let release: () => void = () => {};
  const bothResolving = new Promise<void>((resolve) => { release = resolve; });
  let resolving = 0;
  const resolveRun = async () => {
    if (++resolving === 2) release();
    await bothResolving; // both checks have looked in the store and found nothing
    return { agent: reporter, input: { input: "Recover the report." } };
  };
  const plan = createOmegaDurableTaskRecoveryPlan({
    taskId: "report", epochId: "epoch-1", expectedStepIds: ["fetch"], records: [],
    at: "2026-09-02T02:05:00.000Z", planId: "plan-report"
  });
  const results = await Promise.all(stores.map((store) => applyOmegaDurableTaskRecoveryPlan({
    plan,
    actions: new DurableRunRecoveryActionScheduler({
      controller: new DurableRunController({ runtime: new OmegaRuntime(), store }),
      resolveRun
    }),
    at: "2026-09-02T02:05:00.000Z"
  })));
  return results.map((result) => result.applied).sort();
}

describe("DurableRunRecoveryActionScheduler applies one recovery action once across processes", () => {
  it("in memory", async () => {
    const store = new InMemoryDurableRunStore();
    expect(await overlappingRecoveries([store, store])).toEqual([false, true]);
    expect((await store.list()).length).toBe(1);
  });

  it("on a file store opened twice", async () => {
    const file = path.join(await tempDir(), "runs.json");
    expect(await overlappingRecoveries([new FileDurableRunStore(file), new FileDurableRunStore(file)])).toEqual([false, true]);
    expect((await new FileDurableRunStore(file).list()).length).toBe(1);
  });

  it("on a SQLite store opened twice", async () => {
    const file = path.join(await tempDir(), "runs.sqlite");
    const first = await SqliteDurableRunStore.open(file);
    const second = await SqliteDurableRunStore.open(file);
    try {
      expect(await overlappingRecoveries([first, second])).toEqual([false, true]);
      expect((await first.list()).length).toBe(1);
    } finally {
      first.close();
      second.close();
    }
  });
});
