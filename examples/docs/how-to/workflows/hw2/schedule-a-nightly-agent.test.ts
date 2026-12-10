// "Schedule a nightly agent": a tick queues the night's run once it is due and never twice, runs it
// with the agent's tool, and moves lastRunAt to the night's due time; a night that fails still moves
// the schedule on, while a lastRunAt left behind would stall every later night; `force` queues a new
// epoch named after the current time.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  InMemoryDurableRunStore,
  createOmega,
  runDueOmegaDurableTaskSchedules
} from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { vendorEndpoint, withReplay } from "@omega/core/testing";
import { DIGESTS, nightExchanges, nightlyExchanges } from "./replies.ts";
import { digest, main, schedule, tick } from "./schedule-a-nightly-agent.ts";

test("the displayed blocks compile into an executable tick that initializes a fresh schedule", async (t) => {
  const root = new URL("../../../../../", import.meta.url);
  const page = readFileSync(new URL(
    "docs/public-docs/how-to/workflows/schedule-a-nightly-agent.md", root
  ), "utf8");
  const source = [...page.matchAll(/```ts\n([\s\S]*?)\n```/g)]
    .map((match) => match[1]!).join("\n\n");
  const scratch = fileURLToPath(new URL(".omega/", root));
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "nightly-excerpts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = join(dir, "tick.js");
  writeFileSync(compiled, ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText);
  t.mock.method(console, "log", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-25T02:00:07.000Z") });
  const argv = process.argv;
  process.argv = [process.execPath, compiled, dir];
  try {
    const { requests } = await withReplay({ exchanges: nightlyExchanges.slice(0, 2) }, async () => {
      await import(pathToFileURL(compiled).href);
      assert.ok(existsSync(join(dir, "nightly.schedule.json")), "the displayed script initializes the schedule");
    });
    assert.equal(requests.length, 2, "the executable entry point actually runs the due agent and its tool");
    assert.equal(readSchedule(dir).lastRunAt, "2026-09-25T02:00:00.000Z");
    // A second cron invocation keeps the saved schedule and does not repeat the same night.
    await withReplay({ exchanges: [] }, () => import(`${pathToFileURL(compiled).href}?second-tick`));
    assert.equal(readSchedule(dir).lastRunAt, "2026-09-25T02:00:00.000Z");
  } finally {
    process.argv = argv;
  }
});

function projectDir(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-nightly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "nightly.schedule.json"), `${JSON.stringify(schedule, null, 2)}\n`);
  return dir;
}
const readSchedule = (dir: string) =>
  JSON.parse(readFileSync(join(dir, "nightly.schedule.json"), "utf8")) as typeof schedule;

test("step 2: before 02:00 nothing is queued; at 02:00 the night runs once, with its tool", async (t) => {
  const dir = projectDir(t);
  const early = await tick(dir, "2026-09-25T01:45:00.000Z");
  assert.deepEqual(early.due.counts, { schedules: 1, due: 0, skipped: 1, queued: 0, alreadyQueued: 0 });
  assert.equal(early.drained.dispatched, 0);

  const { result: night, requests } = await withReplay({ exchanges: nightlyExchanges.slice(0, 2) }, () =>
    tick(dir, "2026-09-25T02:00:07.000Z")
  );
  assert.equal(night.due.records[0]!.nextEpochId, "digest-20260925T020000Z");
  assert.equal(night.due.counts.queued, 1);
  const [run] = night.drained.runs;
  assert.equal(run!.status, "succeeded");
  assert.equal(run!.output?.content, DIGESTS[0]);
  assert.equal(run!.agent.id, digest.id);
  assert.equal(run!.metadata?.durableTaskScheduleRunKey, "nightly-digest::digest::digest-20260925T020000Z");
  // The agent was asked about the alerts since the last run, and read them with its tool.
  assert.equal(requests.length, 2);
  assert.match(requests[0]!.view.messages.at(-1)!.text, /since 2026-09-24T02:00:00\.000Z/);
});

test("step 3: lastRunAt moves to the night's due time, however late the tick ran", async (t) => {
  const dir = projectDir(t);
  await withReplay({ exchanges: nightlyExchanges.slice(0, 2) }, () =>
    tick(dir, "2026-09-25T02:40:00.000Z")
  );
  assert.equal(readSchedule(dir).lastRunAt, "2026-09-25T02:00:00.000Z");
  const later = await tick(dir, "2026-09-25T03:00:00.000Z");
  assert.equal(later.due.records[0]!.dueReason, "not_due");
  assert.equal(later.drained.dispatched, 0);
});

test("a check that finds tonight already queued queues nothing more", async () => {
  const controller = new DurableRunController({
    runtime: createOmega().runtime,
    store: new InMemoryDurableRunStore()
  });
  const queue = new DurableRunDueTaskScheduler({
    controller,
    resolveRun: () => ({ agent: digest, input: { input: "digest" } })
  });
  const first = await runDueOmegaDurableTaskSchedules({
    schedules: [schedule], queue, now: "2026-09-25T02:00:07.000Z"
  });
  const second = await runDueOmegaDurableTaskSchedules({
    schedules: [schedule], queue, now: "2026-09-25T02:15:00.000Z"
  });
  assert.equal(first.counts.queued, 1);
  assert.deepEqual([second.counts.queued, second.counts.alreadyQueued], [0, 1]);
  assert.equal((await controller.store.list()).length, 1);

  // A lastRunAt left behind names the same epoch every night after, so nothing is queued again.
  const nextNight = await runDueOmegaDurableTaskSchedules({
    schedules: [schedule], queue, now: "2026-09-26T02:00:00.000Z"
  });
  assert.equal(nextNight.records[0]!.nextEpochId, "digest-20260925T020000Z");
  assert.deepEqual([nextNight.counts.queued, nextNight.counts.alreadyQueued], [0, 1]);

  // force queues a new epoch, named after the current time.
  const forced = await runDueOmegaDurableTaskSchedules({
    schedules: [schedule], queue, now: "2026-09-26T09:30:00.000Z", force: true
  });
  assert.equal(forced.records[0]!.nextEpochId, "digest-20260926T093000Z");
  assert.equal(forced.counts.queued, 1);
});

test("a night that fails still moves the schedule on, so the next night runs", async (t) => {
  const dir = projectDir(t);
  const { url } = vendorEndpoint(MODELS.openai);
  const outage = {
    request: { method: "POST", url },
    response: { status: 500, json: { error: { message: "The server had an error." } } }
  };
  const { result: failedNight } = await withReplay({ exchanges: [outage] }, () =>
    tick(dir, "2026-09-25T02:00:07.000Z")
  );
  assert.equal(failedNight.drained.runs[0]!.status, "failed");
  assert.match(failedNight.drained.runs[0]!.error ?? "", /500/);
  assert.equal(readSchedule(dir).lastRunAt, "2026-09-25T02:00:00.000Z");

  const { result: nextNight } = await withReplay(
    { exchanges: nightExchanges("2026-09-25T02:00:00.000Z", DIGESTS[1]!, 2) },
    () => tick(dir, "2026-09-26T02:00:04.000Z")
  );
  assert.equal(nextNight.due.records[0]!.nextEpochId, "digest-20260926T020000Z");
  assert.equal(nextNight.drained.runs[0]!.status, "succeeded");
});

test("main writes the schedule once, then ticks once per clock reading", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-nightly-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = [
    "2026-09-25T01:45:00.000Z",
    "2026-09-25T02:00:07.000Z",
    "2026-09-25T02:15:00.000Z",
    "2026-09-26T02:00:04.000Z"
  ];
  await withReplay({ exchanges: nightlyExchanges.slice(0, 2) }, () => main(dir, clock.slice(0, 2)));
  // A second call keeps the schedule file, and so the lastRunAt the first call moved on.
  await withReplay({ exchanges: nightlyExchanges.slice(2) }, () => main(dir, clock.slice(2)));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["09-25 01:45  not_due           queued 0  ran nothing  lastRunAt 2026-09-24T02:00:00.000Z"],
    ["09-25 02:00  interval_elapsed  queued 1  ran digest-20260925T020000Z succeeded  " +
      "lastRunAt 2026-09-25T02:00:00.000Z"],
    ["09-25 02:15  not_due           queued 0  ran nothing  lastRunAt 2026-09-25T02:00:00.000Z"],
    ["09-26 02:00  interval_elapsed  queued 1  ran digest-20260926T020000Z succeeded  " +
      "lastRunAt 2026-09-26T02:00:00.000Z"]
  ]);
});
