// Keyless test for cookbook 41. Run: node --test examples/cookbook/41-nightly-scheduled-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { SqliteDurableRunStore } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { RUN_STORE, createProject, drain, initProject, omega, readSchedule, replayTwoNights, schedule } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const RECIPE = fileURLToPath(new URL("./index.mjs", import.meta.url));
const storeRuns = async (dir) => {
  const store = await SqliteDurableRunStore.open(join(dir, RUN_STORE));
  try {
    return await store.list();
  } finally {
    store.close();
  }
};
const dueRun = (dir, ...args) => omega(dir, ["durable-task", "due-run", "--spec", "omega.agent.json", "--run-store", RUN_STORE, "--json", ...args]);

let replay;
before(() => {
  replay = replayTwoNights();
});

test("two nights: each epoch is queued once, drained once, and lastRunAt follows the due time", async () => {
  const schedules = replay.timeline.filter((entry) => entry.step === "schedule");
  assert.deepEqual(
    schedules.map((entry) => [entry.at, entry.dueReason, entry.counts.queued, entry.counts.alreadyQueued, entry.counts.skipped]),
    [
      ["2026-09-23T01:45:00Z", "not_due", 0, 0, 1],
      ["2026-09-23T02:00:07Z", "interval_elapsed", 1, 0, 0],
      ["2026-09-23T14:00:00Z", "not_due", 0, 0, 1],
      ["2026-09-24T02:00:04Z", "interval_elapsed", 1, 0, 0],
      ["2026-09-24T02:15:00Z", "interval_elapsed", 0, 1, 0]
    ]
  );
  // The epoch is the due time, not the time cron fired: both night-2 firings name the same epoch.
  assert.deepEqual(schedules.filter((e) => e.counts.due > 0).map((e) => e.epoch), [
    "digest-20260923T020000Z",
    "digest-20260924T020000Z",
    "digest-20260924T020000Z"
  ]);

  const drains = replay.timeline.filter((entry) => entry.step === "drain");
  assert.deepEqual(drains.map((d) => [d.exitCode, d.ran, d.lastRunAt]), [
    [0, ["digest-20260923T020000Z:succeeded"], "2026-09-23T02:00:00.000Z"],
    [0, ["digest-20260924T020000Z:succeeded"], "2026-09-24T02:00:00.000Z"]
  ]);
  assert.equal(readSchedule(replay.dir).lastRunAt, "2026-09-24T02:00:00.000Z");

  // Two runs in the store, one per night, and each agent saw its own epoch in its input.
  const runs = await storeRuns(replay.dir);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((r) => r.status), ["succeeded", "succeeded"]);
  assert.deepEqual(
    runs.map((r) => r.output.content).sort(),
    ["Echo: Write the digest for digest-20260923T020000Z.", "Echo: Write the digest for digest-20260924T020000Z."]
  );
  assert.deepEqual(new Set(runs.map((r) => r.metadata.durableTaskScheduleRunKey)).size, 2);
});

test("after missed nights, each tick catches up one night, oldest first", () => {
  const dir = createProject();
  writeFileSync(join(dir, "nightly.schedule.json"), JSON.stringify({ scheduleId: "nightly-digest", taskId: "digest", cadence: "daily", lastRunAt: "2026-09-24T02:00:00.000Z" }));
  const first = schedule(dir, { now: "2026-09-27T03:00:00Z" });
  assert.equal(first.receipt.records[0].nextEpochId, "digest-20260925T020000Z");
  assert.equal(drain(dir).lastRunAt, "2026-09-25T02:00:00.000Z");
  const second = schedule(dir, { now: "2026-09-27T03:15:00Z" });
  assert.equal(second.receipt.records[0].nextEpochId, "digest-20260926T020000Z");
});

test("without --cadence the schedule is manual and nothing is queued", () => {
  const dir = createProject();
  const run = dueRun(dir, "--schedule-id", "nightly-digest", "--task-id", "digest", "--now", "2026-09-23T02:00:07Z");
  assert.equal(run.status, 0);
  assert.deepEqual(run.json.receipt.counts, { schedules: 1, due: 0, skipped: 1, queued: 0, alreadyQueued: 0 });
  assert.equal(run.json.receipt.records[0].dueReason, "manual");
});

test("without --last-run-at the run store anchors the night, so a repeated cron firing queues once", async () => {
  const dir = createProject();
  const args = ["--schedule-id", "nightly-digest", "--task-id", "digest", "--cadence", "daily"];
  const first = dueRun(dir, ...args, "--now", "2026-09-23T02:00:07Z");
  const second = dueRun(dir, ...args, "--now", "2026-09-23T02:00:08Z");
  assert.deepEqual([first.json.receipt.counts.queued, second.json.receipt.counts.queued], [1, 0]);
  assert.deepEqual(
    [first.json.receipt.records[0], second.json.receipt.records[0]].map((r) => [r.dueReason, r.nextEpochId]),
    [["never_run", "digest-20260923T020007Z"], ["not_due", "digest-20260923T020008Z"]]
  );
  assert.equal((await storeRuns(dir)).length, 1);
});

test("a failed night is queued again, up to three runs in all; after that only --force queues it", async () => {
  const dir = createProject();
  // An agent with a blocking guardrail that no check enforces: its run is refused, so it fails.
  const guardrails = [{ id: "unchecked", description: "Has no check.", severity: "block" }];
  writeFileSync(join(dir, "omega.agent.json"), JSON.stringify({ id: "nightly-digest", name: "Nightly digest", instructions: "Digest.", model: "echo", guardrails }));
  const first = schedule(dir, { now: "2026-09-23T02:00:07Z" });
  assert.equal(first.receipt.counts.queued, 1);
  const epoch = first.receipt.records[0].nextEpochId;

  // Each failed run leaves lastRunAt where it was, so the next firing names the same epoch and,
  // while fewer than three runs for it have failed, queues it again.
  const firings = ["2026-09-23T02:15:00Z", "2026-09-23T02:30:00Z", "2026-09-23T02:45:00Z"];
  for (const [index, now] of firings.entries()) {
    const failed = drain(dir);
    assert.equal(failed.exitCode, 2);
    assert.match(failed.exit.reason, /^1 drained run failed: durable_run_/);
    assert.match(failed.worker.runs[0].error, /declares block guardrail "unchecked" with no check/);
    assert.equal(failed.lastRunAt, "2026-09-22T02:00:00.000Z");
    const next = schedule(dir, { now });
    assert.equal(next.receipt.records[0].nextEpochId, epoch);
    assert.deepEqual(
      next.receipt.counts,
      index < 2
        ? { schedules: 1, due: 1, skipped: 0, queued: 1, alreadyQueued: 0 }
        : { schedules: 1, due: 1, skipped: 0, queued: 0, alreadyQueued: 1 }
    );
  }
  const runs = (await storeRuns(dir)).filter((record) => record.metadata?.durableTaskScheduleId !== undefined);
  assert.deepEqual(runs.map((record) => [record.status, record.metadata.durableTaskScheduleAttempt]).sort(), [
    ["failed", 1], ["failed", 2], ["failed", 3]
  ]);

  const forced = dueRun(dir, "--schedule-file", "nightly.schedule.json", "--force", "--now", "2026-09-23T03:00:00Z");
  assert.equal(forced.json.receipt.counts.queued, 1);
  assert.deepEqual([forced.json.receipt.records[0].dueReason, forced.json.receipt.records[0].nextEpochId], ["forced", "digest-20260923T030000Z"]);
});

test("a night whose model the worker does not serve waits in the queue for a worker that does", async () => {
  const dir = createProject();
  writeFileSync(join(dir, "omega.agent.json"), JSON.stringify({ id: "nightly-digest", name: "Nightly digest", instructions: "Digest.", model: "gpt-nightly" }));
  schedule(dir, { now: "2026-09-23T02:00:07Z" });
  const left = drain(dir);
  assert.equal(left.exitCode, 2);
  assert.match(left.exit.reason, /^1 queued run waits for a worker with a provider for its model: durable_run_/);
  assert.equal(left.lastRunAt, "2026-09-22T02:00:00.000Z");
  assert.equal(schedule(dir, { now: "2026-09-23T02:15:00Z" }).receipt.counts.alreadyQueued, 1);
  assert.deepEqual((await storeRuns(dir)).map((record) => record.status), ["queued"]);
});

test("node index.mjs tick <dir> runs one cron tick and exits with the worker's code", () => {
  const dir = createProject();
  const run = spawnSync(process.execPath, [RECIPE, "tick", dir, "--now", "2026-09-23T02:00:07Z"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^schedule: interval_elapsed digest-20260923T020000Z queued=1 alreadyQueued=0$/m);
  assert.match(run.stdout, /^drain: exit 0, ran 1; lastRunAt 2026-09-23T02:00:00.000Z$/m);
  assert.equal(readSchedule(dir).lastRunAt, "2026-09-23T02:00:00.000Z");
});

test("node index.mjs init <dir> starts a real job at the latest 02:00 that has passed, so no past night is replayed", async () => {
  // A directory that does not exist yet, as ~/digest does on a fresh machine.
  const dir = join(tempDir("omega-cookbook-41-init-"), "home", "digest");
  const init = spawnSync(process.execPath, [RECIPE, "init", dir, "--now", "2026-12-13T15:00:00Z"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /lastRunAt 2026-12-13T02:00:00.000Z; next run due 2026-12-14T02:00:00.000Z$/m);
  assert.deepEqual(readSchedule(dir), { scheduleId: "nightly-digest", taskId: "digest", cadence: "daily", lastRunAt: "2026-12-13T02:00:00.000Z" });

  // The first tick reports not_due instead of queueing 23 September.
  const first = spawnSync(process.execPath, [RECIPE, "tick", dir, "--now", "2026-12-13T15:15:00Z"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^schedule: not_due \S+ queued=0 alreadyQueued=0$/m);
  assert.match(first.stdout, /^drain: exit 0, ran 0; lastRunAt 2026-12-13T02:00:00.000Z$/m);

  // Tonight's 02:00 tick queues and runs tonight's digest.
  const tonight = spawnSync(process.execPath, [RECIPE, "tick", dir, "--now", "2026-12-14T02:00:07Z"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(tonight.status, 0, tonight.stderr);
  assert.match(tonight.stdout, /^schedule: interval_elapsed digest-20261214T020000Z queued=1 alreadyQueued=0$/m);
  assert.match(tonight.stdout, /^drain: exit 0, ran 1; lastRunAt 2026-12-14T02:00:00.000Z$/m);
  const runs = await storeRuns(dir);
  assert.deepEqual(runs.map((r) => r.metadata.durableTaskEpochId), ["digest-20261214T020000Z"]);

  // Before 02:00 the latest due time is the previous night's, so the next run is due at 02:00 that morning.
  assert.equal(initProject(join(dir, "..", "early"), { now: "2026-12-13T01:59:59Z" }).lastRunAt, "2026-12-12T02:00:00.000Z");
  // init never overwrites a schedule file, so it cannot reset a running job's lastRunAt.
  assert.throws(() => initProject(dir, { now: "2026-12-20T00:00:00Z" }), /already exists/);
  assert.equal(readSchedule(dir).lastRunAt, "2026-12-14T02:00:00.000Z");
});

test("node examples/cookbook/41-nightly-scheduled-agent/index.mjs prints the two-night timeline", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [RECIPE], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^2026-09-23T02:00:07Z schedule: interval_elapsed epoch digest-20260923T020000Z {2}queued=1 alreadyQueued=0 skipped=0$/m);
  assert.match(run.stdout, /^2026-09-24T02:15:00Z schedule: interval_elapsed epoch digest-20260924T020000Z {2}queued=0 alreadyQueued=1 skipped=0$/m);
  assert.match(run.stdout, /^2026-09-24T02:15:02Z drain: {4}exit 0, ran digest-20260924T020000Z:succeeded; lastRunAt -> 2026-09-24T02:00:00.000Z$/m);
});
