/**
 * Cookbook 41: a nightly scheduled agent, driven by cron through the `omega` CLI.
 *
 * Two commands do the work. `omega durable-task due-run` decides whether tonight's run is due and
 * queues it at most once per night. `omega worker` drains the queue. The one thing the CLI does not
 * do is remember when the schedule last ran, so this recipe keeps `lastRunAt` in the schedule file
 * and moves it forward after a night's run succeeds. That bookkeeping is what makes a repeated or
 * late cron firing safe.
 *
 * The recipe replays two nights on a simulated clock (`--now`), so every epoch id is deterministic.
 * The agent runs on the CLI's built-in echo model, so no key and no network are needed. There is no
 * live mode: the CLI worker drains with echo, chat-completions or anthropic providers only.
 *
 *     node examples/cookbook/41-nightly-scheduled-agent/index.mjs
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
export const SCHEDULE_FILE = "nightly.schedule.json";
export const RUN_STORE = ".omega/runs.sqlite";

// The CLI runs in the project directory with its own HOME, so it never reads or writes your real
// ~/.omega. OMEGA_* and OTEL_* variables from your shell are dropped so trace export stays off.
export function omega(dir, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMEGA_|OTEL_)/.test(key)));
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...env, HOME: join(dir, ".home"), OMEGA_NO_UPDATE_CHECK: "1" },
    encoding: "utf8",
    timeout: 60_000
  });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

// 1. The project: an agent spec and a schedule file. The schedule file is the cron job's memory:
//    due-run reads lastRunAt from it, and drain() below writes it back.
export function createProject(dir = tempDir("omega-cookbook-41-")) {
  mkdirSync(join(dir, ".home"), { recursive: true });
  copyFileSync(join(HERE, "omega.agent.json"), join(dir, "omega.agent.json"));
  copyFileSync(join(HERE, SCHEDULE_FILE), join(dir, SCHEDULE_FILE));
  return dir;
}
export const readSchedule = (dir) => JSON.parse(readFileSync(join(dir, SCHEDULE_FILE), "utf8"));

// 2. Queue tonight's run if it is due. The epoch id is the time the run was due (lastRunAt plus one
//    day), so every call inside the same night names the same epoch, and due-run queues it once.
//    `now` simulates the clock; leave it out in production.
export function schedule(dir, { now } = {}) {
  const run = omega(dir, [
    "durable-task", "due-run",
    "--spec", "omega.agent.json",
    "--schedule-file", SCHEDULE_FILE,
    "--run-store", RUN_STORE,
    "--input-template", "Write the digest for {epochId}.",
    ...(now !== undefined ? ["--now", now] : []),
    "--json"
  ]);
  if (run.status !== 0) throw new Error(`due-run exited ${run.status}: ${run.stderr}`);
  return run.json;
}

// 3. Drain the queue, then move lastRunAt forward to the due time of the newest run of this schedule
//    that succeeded. A failed run leaves lastRunAt where it was, so the next firing retries it.
export function drain(dir) {
  const run = omega(dir, ["worker", "--run-store", RUN_STORE, "--max-runs", "10", "--json"]);
  const { scheduleId, ...rest } = readSchedule(dir);
  const ranUntil = run.json.worker.runs
    .filter((record) => record.status === "succeeded" && record.metadata?.durableTaskScheduleId === scheduleId)
    .map((record) => record.metadata.durableTaskScheduleDueState.nextRunAt)
    .filter((dueAt) => dueAt !== undefined)
    .sort()
    .at(-1);
  if (ranUntil !== undefined && ranUntil > (rest.lastRunAt ?? "")) {
    writeFileSync(join(dir, SCHEDULE_FILE), `${JSON.stringify({ scheduleId, ...rest, lastRunAt: ranUntil }, null, 2)}\n`);
  }
  return { exitCode: run.status, worker: run.json.worker, exit: run.json.exit, lastRunAt: readSchedule(dir).lastRunAt };
}

// 4. What cron runs: schedule, then drain.
export function tick(dir, { now } = {}) {
  return { due: schedule(dir, { now }), drained: drain(dir) };
}

// Two nights on a simulated clock. Night 2's first firing finds the worker host down, so its run
// waits in the queue; cron fires again and due-run does not queue the night twice.
export function replayTwoNights(dir = createProject()) {
  const timeline = [];
  const scheduled = (at, receipt) => {
    const [record] = receipt.receipt.records;
    timeline.push({ at, step: "schedule", dueReason: record.dueReason, epoch: record.nextEpochId, counts: receipt.receipt.counts });
  };
  const drained = (at, result) => {
    timeline.push({ at, step: "drain", exitCode: result.exitCode, ran: result.worker.runs.map((r) => `${r.metadata.durableTaskEpochId}:${r.status}`), lastRunAt: result.lastRunAt });
  };
  scheduled("2026-09-23T01:45:00Z", schedule(dir, { now: "2026-09-23T01:45:00Z" }));
  scheduled("2026-09-23T02:00:07Z", schedule(dir, { now: "2026-09-23T02:00:07Z" }));
  drained("2026-09-23T02:00:09Z", drain(dir));
  scheduled("2026-09-23T14:00:00Z", schedule(dir, { now: "2026-09-23T14:00:00Z" }));
  scheduled("2026-09-24T02:00:04Z", schedule(dir, { now: "2026-09-24T02:00:04Z" }));
  timeline.push({ at: "2026-09-24T02:00:06Z", step: "note", text: "worker host is down; nothing drains" });
  scheduled("2026-09-24T02:15:00Z", schedule(dir, { now: "2026-09-24T02:15:00Z" }));
  drained("2026-09-24T02:15:02Z", drain(dir));
  return { dir, timeline };
}

if (isMain(import.meta.url) && process.argv[2] === "tick") {
  // The cron entry point: node index.mjs tick <project dir> [--now <iso>]
  const nowAt = process.argv.indexOf("--now");
  const { due, drained } = tick(process.argv[3] ?? process.cwd(), nowAt === -1 ? {} : { now: process.argv[nowAt + 1] });
  const [record] = due.receipt.records;
  console.log(`schedule: ${record.dueReason} ${record.nextEpochId} queued=${due.receipt.counts.queued} alreadyQueued=${due.receipt.counts.alreadyQueued}`);
  console.log(`drain: exit ${drained.exitCode}, ran ${drained.worker.runs.length}; lastRunAt ${drained.lastRunAt}`);
  process.exitCode = drained.exitCode;
} else if (isMain(import.meta.url)) {
  const { timeline } = replayTwoNights();
  for (const entry of timeline) {
    if (entry.step === "schedule") {
      const { due, queued, alreadyQueued, skipped } = entry.counts;
      const epoch = due > 0 ? `epoch ${entry.epoch}` : "(not due)".padEnd(30);
      console.log(`${entry.at} schedule: ${entry.dueReason.padEnd(16)} ${epoch}  queued=${queued} alreadyQueued=${alreadyQueued} skipped=${skipped}`);
    } else if (entry.step === "note") {
      console.log(`${entry.at} (${entry.text})`);
    } else {
      console.log(`${entry.at} drain:    exit ${entry.exitCode}, ran ${entry.ran.join(", ") || "nothing"}; lastRunAt -> ${entry.lastRunAt}`);
    }
  }
}
