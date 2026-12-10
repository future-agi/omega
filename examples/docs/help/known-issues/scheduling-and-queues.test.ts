// Known issues, "Scheduling and queues": each test asserts what the code does today. Its name says
// what a user should expect instead, then what happens today. A test whose name starts with
// "fixed:" pins an issue that has been fixed, so the fix cannot regress.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  InMemoryDurableRunStore,
  OmegaRuntime,
  createWorkQueue,
  planOmegaDurableTaskSchedule,
  runDueOmegaDurableTaskSchedules,
  type AgentSpec,
  type OmegaDurableTaskSchedule
} from "@omega/core";

const CLI = join(resolve(import.meta.dirname, "../../../.."), "packages/cli/dist/index.js");

const reporter: AgentSpec = {
  id: "reporter",
  name: "Reporter",
  instructions: "Write the nightly report.",
  model: "echo",
  tools: []
};

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-known-issues-queues-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function nightly(lastRunAt: string): OmegaDurableTaskSchedule {
  return { scheduleId: "nightly", taskId: "report", cadence: "daily", lastRunAt };
}

test("fixed: a failed night is queued again, up to maxAttempts runs", async () => {
  const controller = new DurableRunController({ runtime: new OmegaRuntime(), store: new InMemoryDurableRunStore() });
  const queue = new DurableRunDueTaskScheduler({
    controller,
    resolveRun: (plan) => ({ agent: reporter, input: { input: `Run ${plan.nextEpochId}.` } })
  });
  // The last successful run was on the 1st. You advance lastRunAt only after a success.
  const lastRunAt = "2026-09-01T02:00:00.000Z";

  const night2 = await runDueOmegaDurableTaskSchedules({
    schedules: [nightly(lastRunAt)], queue, now: "2026-09-02T02:05:00.000Z"
  });
  assert.equal(night2.counts.queued, 1);
  assert.equal(night2.records[0]!.nextEpochId, "report-20260902T020000Z");
  const [run] = await controller.store.list();
  await controller.claim(run!.id);
  await controller.fail(run!.id, "the warehouse API timed out");

  // The next night: lastRunAt did not move, so the plan names the failed night's epoch, and the
  // scheduler queues it again because its only run failed.
  const now = "2026-09-03T02:05:00.000Z";
  const plan = planOmegaDurableTaskSchedule({ schedule: nightly(lastRunAt), now });
  assert.equal(plan.nextEpochId, "report-20260902T020000Z");
  const retry = await runDueOmegaDurableTaskSchedules({ schedules: [nightly(lastRunAt)], queue, now });
  assert.deepEqual(
    { due: retry.counts.due, queued: retry.counts.queued, alreadyQueued: retry.counts.alreadyQueued },
    { due: 1, queued: 1, alreadyQueued: 0 }
  );
  // While the retry is queued, a further check does not queue a third run.
  const again = await runDueOmegaDurableTaskSchedules({
    schedules: [nightly(lastRunAt)], queue, now: "2026-09-04T02:05:00.000Z"
  });
  assert.equal(again.counts.alreadyQueued, 1);
  const runs = await controller.store.list();
  assert.deepEqual(runs.map((r) => r.status), ["failed", "queued"]);
});

test("fixed: two due checks for one epoch that overlap queue it once", async () => {
  const controller = new DurableRunController({ runtime: new OmegaRuntime(), store: new InMemoryDurableRunStore() });
  let release: () => void = () => {};
  const bothResolving = new Promise<void>((resolve) => { release = resolve; });
  let resolving = 0;
  const resolveRun = async () => {
    if (++resolving === 2) release();
    await bothResolving; // both checks have looked in the store and found nothing
    return { agent: reporter, input: { input: "Write the report." } };
  };
  // Two schedulers stand for two cron processes that share one run store.
  const first = new DurableRunDueTaskScheduler({ controller, resolveRun });
  const second = new DurableRunDueTaskScheduler({ controller, resolveRun });
  const drain = (queue: DurableRunDueTaskScheduler) => runDueOmegaDurableTaskSchedules({
    schedules: [nightly("2026-09-01T02:00:00.000Z")], queue, now: "2026-09-02T02:05:00.000Z"
  });
  const [a, b] = await Promise.all([drain(first), drain(second)]);
  assert.deepEqual([a.counts.queued, b.counts.queued].sort(), [0, 1]);
  const keys = (await controller.store.list()).map((run) => run.metadata?.durableTaskScheduleRunKey);
  assert.deepEqual(keys, ["nightly::report::report-20260902T020000Z"]);
});

test("fixed: fairness favours recent use by default, so an earlier busy tenant is not made to wait", () => {
  let now = 1_000;
  const queue = createWorkQueue({ now: () => now });
  const submit = (tenantId: string, n: number) =>
    queue.enqueue({ idempotencyKey: `${tenantId}-${n}`, kind: "report", payload: { n }, tenantId });

  // Yesterday: only "acme" had work, and all three jobs ran.
  for (let n = 1; n <= 3; n += 1) submit("acme", n);
  for (let n = 1; n <= 3; n += 1) queue.complete(queue.lease("worker")!.leaseId);

  // Today, a day later: acme submits first, globex a moment after.
  now += 86_400_000;
  for (let n = 4; n <= 6; n += 1) submit("acme", n);
  now += 1;
  for (let n = 1; n <= 3; n += 1) submit("globex", n);

  const served: string[] = [];
  for (let n = 1; n <= 4; n += 1) {
    const lease = queue.lease("worker")!;
    served.push(lease.item.tenantId!);
    queue.complete(lease.leaseId);
  }
  // The default window is one hour; `fairnessWindowMs: Infinity` restores counting every lease since the log began.
  assert.deepEqual(served, ["globex", "acme", "acme", "globex"]);
});

test("two queues on one log see each other's work: the same key is deduped, not queued twice", (t) => {
  const filePath = join(tempDir(t), "work.jsonl");
  const first = createWorkQueue({ filePath });
  const second = createWorkQueue({ filePath });

  const enqueued = first.enqueue({ idempotencyKey: "invoice-42", kind: "email", payload: { invoice: 42 } });
  assert.equal(second.list().length, 1, "the second queue sees the first one's item");

  const duplicate = second.enqueue({ idempotencyKey: "invoice-42", kind: "email", payload: { invoice: 42 } });
  assert.equal(duplicate.deduped, true, "the same key is not queued a second time");
  assert.equal(duplicate.item.id, enqueued.item.id);
  assert.equal(createWorkQueue({ filePath }).list({ state: "queued" }).length, 1);

  const lease = second.lease("worker-b")!;
  assert.equal(first.lease("worker-a"), undefined, "the item leased through the second queue is not leasable again through the first");
  second.complete(lease.leaseId);
  assert.equal(first.list({ state: "queued" }).length, 0);
});
test("omega durable-task due-run remembers when a schedule last ran (fixed: every call without --last-run-at used to queue a new epoch)", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "omega.agent.json"), JSON.stringify(reporter));
  // A daily schedule checked twice, five minutes apart.
  const dueRun = (now: string) => spawnSync(process.execPath, [
    CLI, "durable-task", "due-run", "--spec", "omega.agent.json",
    "--schedule-id", "nightly", "--task-id", "report", "--cadence", "daily",
    "--now", now, "--run-store", "runs.json", "--json"
  ], { cwd: dir, encoding: "utf8", env: { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1" }, timeout: 60_000 });
  const checks = ["2026-09-27T02:00:00.000Z", "2026-09-27T02:05:00.000Z"].map((now) => {
    const run = dueRun(now);
    assert.equal(run.status, 0, run.stderr);
    const { receipt } = JSON.parse(run.stdout) as {
      receipt: { counts: { queued: number }; records: { dueReason: string; nextEpochId: string }[] };
    };
    return [receipt.counts.queued, receipt.records[0]!.dueReason];
  });
  assert.deepEqual(checks, [[1, "never_run"], [0, "not_due"]], "two checks, one run");
});
