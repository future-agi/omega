// The approval workflow tutorial: one test per step, each checking the step's Checkpoint output and
// what the step adds (the stop at sign-off, the store another process reads, the saved progress a
// crash leaves behind, and a schedule that starts one release per night).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WORKFLOW_RUN_LINEAGE_METADATA_KEY } from "@future-agi/omega-core";
import { withReplay } from "@future-agi/omega-core/testing";
import { main as step1, readEffects, releaseWorkflow } from "./01-draft-and-wait.ts";
import { decide as decideOnce, pendingSignOffs, runStore, startRelease } from "./02-decide-later.ts";
import { decide, main as releaseDesk, recover, saveProgress } from "./03-survive-a-crash.ts";
import { main as nightly, readSchedule, tick } from "./04-run-nightly.ts";
import {
  LAST_NIGHT,
  NIGHTLY,
  RELEASE_2_4,
  TICKS,
  approveAndCrash,
  draftExchange,
  main as checkpoint,
  notesFor,
  runStep
} from "./checkpoint.ts";

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "omega-approval-workflow-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const quiet = <T>(run: () => Promise<T>) => async () => {
  const log = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
  }
};

test("checkpoint 1: the run drafts the notes, then stops at sign_off with nothing released", async () => {
  const run = await runStep("1");
  try {
    assert.deepEqual(run.printed, [
      "waiting at sign_off: Read the notes, then approve or reject the release.",
      ...notesFor(RELEASE_2_4).split("\n")
    ]);
    assert.equal(run.requests.length, 1, "one model call: the draft");
    assert.deepEqual(run.requests[0]!.view.tools, [], "the writer is offered no tools");
    assert.deepEqual(readEffects(run.dir), [], "nothing is tagged, published or held before sign-off");
  } finally {
    run.cleanup();
  }
});

test("step 1: the graph branches on the decision, and a waiting run ends on a waiting checkpoint", async () => {
  const edges = releaseWorkflow.workflow.edges.filter((edge) => edge.source === "sign_off");
  assert.deepEqual(edges.map((edge) => [edge.target, edge.kind]), [["tag", "branch"], ["hold", "fallback"]]);
  const { dir, cleanup } = tempDir();
  try {
    const { result } = await withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, quiet(() => step1(dir)));
    assert.equal(result.status, "waiting");
    assert.equal(result.checkpoints.at(-1)!.phase, "waiting");
    assert.deepEqual(result.checkpoints.at(-1)!.nextNodeIds, ["sign_off"]);
  } finally {
    cleanup();
  }
});

test("checkpoint 2: an approved release is published, a rejected one is held", async () => {
  const run = await runStep("2");
  try {
    assert.deepEqual(run.printed, [
      "release-manager to sign off: Release 2.4.0",
      "release-manager to sign off: Release 2.5.0",
      "succeeded: input -> draft -> sign_off -> tag -> publish -> announce -> result",
      "succeeded: input -> draft -> sign_off -> hold -> result",
      "effects: tag 2.4.0, publish 2.4.0, announce 2.4.0, hold 2.5.0",
      "still waiting: 0"
    ]);
    assert.equal(run.requests.length, 2, "the drafts ran once each; deciding calls no model");
    const records = await runStore(run.dir).list();
    assert.equal(records.length, 2, "each decision updated its run in place");
    assert.deepEqual(records.map((record) => record.run.output), [
      { version: "2.4.0", approved: true },
      { version: "2.5.0", approved: false }
    ]);
    const lineage = records[0]!.metadata?.[WORKFLOW_RUN_LINEAGE_METADATA_KEY] as { continuations: unknown[] };
    assert.equal(lineage.continuations.length, 1);
  } finally {
    run.cleanup();
  }
});

test("step 2: deciding a run that already finished, or one that does not exist, throws", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const { result: record } = await withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, () =>
      startRelease(dir, RELEASE_2_4));
    await decideOnce(dir, record.id, { approved: true, reason: "Notes match." });
    await assert.rejects(decideOnce(dir, record.id, { approved: true, reason: "Again." }), /already succeeded/);
    await assert.rejects(decideOnce(dir, "workflow_run_missing", { approved: true, reason: "?" }), /No release run/);
    assert.equal(readEffects(dir).filter((effect) => effect.op === "publish").length, 1);
  } finally {
    cleanup();
  }
});

test("checkpoint 3: killed while publishing, the release resumes from its last saved checkpoint", async () => {
  const run = await runStep("3");
  try {
    assert.deepEqual(run.printed, [
      "approve: the process was killed by SIGKILL while publish_package ran",
      "saved: after_superstep 4, next: publish",
      "recover: succeeded; ran again: publish, announce, result",
      "publish_package on recovery: repeated=true",
      "effects: tag 2.4.0, publish 2.4.0, announce 2.4.0"
    ]);
    assert.deepEqual(readdirSync(join(run.dir, "in-progress")), [], "recover removes the progress file");
    const [record] = await runStore(run.dir).list();
    assert.equal(record!.status, "succeeded");
    assert.deepEqual(await pendingSignOffs(run.dir), []);
  } finally {
    run.cleanup();
  }
});

test("step 3: without the saved progress, deciding again after a crash tags the release twice", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const { result: record } = await withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, () =>
      startRelease(dir, RELEASE_2_4));
    await approveAndCrash(dir, record.id);
    assert.equal((await runStore(dir).get(record.id))!.status, "waiting", "the store still says waiting");
    await decideOnce(dir, record.id, { approved: true, reason: "Notes match." });
    assert.deepEqual(readEffects(dir).map((effect) => effect.op), ["tag", "publish", "tag", "announce"]);
  } finally {
    cleanup();
  }
});

test("step 3: progress is written whole, and a finished decision leaves no progress behind", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const save = saveProgress(dir, "workflow_run_x", { input: "x" });
    const checkpoint = { id: "c1", phase: "after_superstep" as const, superstep: 1, createdAt: "t", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["b"], state: {} };
    await save({ kind: "workflow.started", timestamp: "t", workflowId: "w", workflowRunId: "r", traceId: "t" });
    assert.deepEqual(readdirSync(join(dir, "in-progress")), [], "only checkpoints are saved");
    await save({ kind: "workflow.checkpointed", timestamp: "t", workflowId: "w", workflowRunId: "r", traceId: "t", checkpoint });
    assert.deepEqual(readdirSync(join(dir, "in-progress")), ["workflow_run_x.json"], "no .tmp file is left");
    rmSync(join(dir, "in-progress"), { recursive: true });

    const { result: record } = await withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, () =>
      startRelease(dir, RELEASE_2_4));
    const saved = await decide(dir, record.id, { approved: false, reason: "Not tonight." });
    assert.equal(saved.status, "succeeded");
    assert.deepEqual(readdirSync(join(dir, "in-progress")), []);
    assert.deepEqual(await recover(dir), [], "nothing to recover");
  } finally {
    cleanup();
  }
});

test("step 3: the release desk commands list, approve and recover", async (t) => {
  const { dir, cleanup } = tempDir();
  const log = t.mock.method(console, "log", () => {});
  try {
    const { result: record } = await withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, () =>
      startRelease(dir, RELEASE_2_4));
    await releaseDesk(dir, ["pending"]);
    await releaseDesk(dir, ["approve", record.id, "Notes", "match."]);
    await releaseDesk(dir, ["recover"]);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      `${record.id}: Release 2.4.0`,
      `${record.id}: succeeded`
    ]);
    const stored = await runStore(dir).get(record.id);
    assert.equal((stored!.run.steps.find((step) => step.nodeId === "sign_off" && step.status === "succeeded")!.output as { reason: string }).reason, "Notes match.");
  } finally {
    cleanup();
  }
});

test("checkpoint 4: the nightly tick starts one release when it falls due", async () => {
  const run = await runStep("4");
  try {
    assert.deepEqual(run.printed, [
      "2026-09-25T01:45:00Z not_due: started nothing",
      "2026-09-25T02:00:07Z interval_elapsed: started release-20260925T020000Z",
      "2026-09-25T02:15:00Z not_due: started nothing",
      "<run-1>: Release nightly-2026-09-25",
      "schedule.json lastRunAt: 2026-09-25T02:00:00.000Z"
    ]);
    const [record] = await runStore(run.dir).list();
    assert.deepEqual(record!.input.input, { version: NIGHTLY.version, changes: NIGHTLY.changes });
    assert.equal(record!.metadata?.scheduleRunKey, "nightly-release::release::release-20260925T020000Z");
  } finally {
    run.cleanup();
  }
});

test("step 4: a tick that finds tonight's release already started starts nothing", async () => {
  const { dir, cleanup } = tempDir();
  const schedule = JSON.stringify({ scheduleId: "nightly-release", taskId: "release", cadence: "daily", lastRunAt: LAST_NIGHT });
  try {
    writeFileSync(join(dir, "schedule.json"), schedule);
    await withReplay({ exchanges: [draftExchange({ version: "nightly-2026-09-25", changes: [] })] }, () =>
      tick(dir, TICKS[1]));
    writeFileSync(join(dir, "schedule.json"), schedule); // as if the schedule write had been lost
    const again = await withReplay({ exchanges: [] }, () => tick(dir, TICKS[2]));
    assert.deepEqual(again.result.counts, { schedules: 1, due: 1, skipped: 0, queued: 0, alreadyQueued: 1 });
    assert.equal((await runStore(dir).list()).length, 1);
  } finally {
    cleanup();
  }
});

test("step 4: a release whose draft the vendor refuses fails the tick, and the next tick starts it again", async () => {
  const { dir, cleanup } = tempDir();
  const night = { version: "nightly-2026-09-25", changes: [] };
  const refused = { ...draftExchange(night), response: { status: 429, json: { error: { message: "Rate limit reached" } } } };
  try {
    writeFileSync(join(dir, "schedule.json"), JSON.stringify({ scheduleId: "nightly-release", taskId: "release", cadence: "daily", lastRunAt: LAST_NIGHT }));
    // The failed run must not count as tonight's release: the tick says so, and the schedule stays due.
    await assert.rejects(withReplay({ exchanges: [refused] }, () => tick(dir, TICKS[1])), /release-20260925T020000Z failed: .*429/);
    assert.equal(readSchedule(dir).lastRunAt, LAST_NIGHT);
    const again = await withReplay({ exchanges: [draftExchange(night)] }, () => tick(dir, TICKS[2]));
    assert.deepEqual(again.result.counts, { schedules: 1, due: 1, skipped: 0, queued: 1, alreadyQueued: 0 });
    assert.deepEqual((await runStore(dir).list()).map((run) => run.status).sort(), ["failed", "waiting"]);
    assert.equal((await pendingSignOffs(dir)).length, 1, "the retried release waits for sign-off");
  } finally {
    cleanup();
  }
});

test("step 4: with no schedule file the schedule is daily and due at once; other commands go to the desk", async (t) => {
  const { dir, cleanup } = tempDir();
  const log = t.mock.method(console, "log", () => {});
  try {
    assert.deepEqual(readSchedule(dir), { scheduleId: "nightly-release", taskId: "release", cadence: "daily" });
    await withReplay({ exchanges: [draftExchange({ version: "nightly-2026-09-25", changes: [] })] }, () =>
      nightly(dir, ["tick", TICKS[0]!]));
    assert.equal(log.mock.calls[0]!.arguments[0], "2026-09-25T01:45:00Z never_run: started release-20260925T014500Z");
    assert.equal(JSON.parse(readFileSync(join(dir, "schedule.json"), "utf8")).lastRunAt, TICKS[0]);
    await nightly(dir, ["pending"]);
    assert.match(String(log.mock.calls[1]!.arguments[0]), /^workflow_run_[\w-]+: Release nightly-2026-09-25$/);
    assert.equal(existsSync(join(dir, "effects.jsonl")), false);
  } finally {
    cleanup();
  }
});

test("the whole story: a nightly release, a crash while publishing, and recovery", async () => {
  const run = await runStep("all");
  try {
    assert.deepEqual(run.printed, [
      "$ tick 2026-09-25T02:00:07Z",
      "2026-09-25T02:00:07Z interval_elapsed: started release-20260925T020000Z",
      "$ pending",
      "<run-1>: Release nightly-2026-09-25",
      "$ approve <run-1> Notes match.",
      "(the process is killed by SIGKILL while publish_package runs)",
      "$ recover",
      "recovered <run-1>: succeeded",
      "effects: tag nightly-2026-09-25, publish nightly-2026-09-25, announce nightly-2026-09-25"
    ]);
  } finally {
    run.cleanup();
  }
});

test("checkpoint.ts prints a step and refuses an unknown one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await checkpoint("1");
  assert.equal(log.mock.calls[0]!.arguments[0], "waiting at sign_off: Read the notes, then approve or reject the release.");
  await assert.rejects(checkpoint("9"), /No tutorial step 9/);
});
