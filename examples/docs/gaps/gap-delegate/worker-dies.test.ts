// "A worker dies mid-task", keyless: the mailbox, the snapshots and the recovery ledger are real
// files; the workers are the messages they sent. The second group of tests pins the limits the page
// states: recovery reads every snapshot you hand it, a later boot builds a new plan, a fresh
// snapshot counts as activity, and a worker that never spoke is not re-delivered.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  InMemoryOmegaWorkerRecoverySessionStore,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaWorkerRecoveryPlanFromSessions,
  recoverOmegaWorkerSessionsFromArtifacts
} from "@omega/core";
import { latestSnapshots, main, openStores, recoverOnBoot, runUntilCrash } from "./worker-dies.ts";

export const EXPECTED = [
  "recovery plan: degraded (1 resume, 1 restart, 1 needs input, 0 terminal)",
  "  lane-api: restart, idle 9 min",
  "  lane-docs: resume, idle 1 min",
  "  lane-ui: needs_input, idle 15 min",
  "applied: 1 re-delivered, 0 already, 3 transitions recorded",
  "applied again: 0 re-delivered, 1 already, 0 transitions recorded",
  "lane-api: the restarted worker claimed the re-delivered copy",
  "  brief: 6 turns, kept 2, rolled up 4; evidence kept: ci:run/5101",
  "  last turns: 2 of 40 upload tests still fail; fixing the jitter in the backoff",
  "  key event: drafted a backoff fix (carried_artifacts)",
  "  delegations: acknowledged, acknowledged",
  "chaos suite: passed: 4/4 worker-recovery chaos scenarios met expectation; 2 ready, 2 blocked.",
  "  chaos-worker-kill-after-claim: ready (expected ready)",
  "  chaos-recovery-reconciler-restart: ready (expected ready)",
  "  chaos-mailbox-missing-original: blocked (expected blocked)",
  "  chaos-unsafe-replan-after-partial-recovery: blocked (expected blocked)"
];

const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), "omega-worker-dies-test-")));
const at = (minute: number) => `2026-09-27T10:${String(minute).padStart(2, "0")}:00.000Z`;

test("the orphaned lane is re-delivered once, from files a new process reads", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result.plan.restart, ["lane-api"]);
  assert.equal(result.plan.redeliver.length, 1);
  assert.equal(result.execution.redeliveries[0]?.outcome, "redelivered");
  assert.equal(result.again.execution.redeliveries[0]?.outcome, "already_redelivered");
  // A new store over the same file sees the recorded transitions: the ledger is durable.
  const transitions = await openStores(result.dir).transitions.listTransitions();
  assert.deepEqual(transitions.map((transition) => transition.decision).sort(),
    ["needs_input", "restart", "resume"]);
  assert.equal(result.brief.rollup?.preservedArtifactRefs[0], "patch:upload-retry.diff");
  assert.equal(result.suite.status, "passed");
});

test("limit: recovery plans from every snapshot it is given, so a stale one re-delivers finished work", async () => {
  const dir = tempDir();
  const stores = openStores(dir);
  await runUntilCrash(stores);
  const everySnapshot = await recoverOmegaWorkerSessionsFromArtifacts({
    artifacts: stores.snapshots, // every saved snapshot, not the latest of each lane
    mailbox: stores.mailbox,
    sessions: new InMemoryOmegaWorkerRecoverySessionStore(),
    planOptions: { at: at(16) } // the 10:10 docs snapshot is now more than 5 minutes old
  });
  const docs = everySnapshot!.plan.decisions.filter((decision) => decision.sessionId === "lane-docs");
  assert.ok(docs.some((decision) => decision.decision === "restart"), "an old docs snapshot looks orphaned");
  const docsDeliveries = await stores.mailbox.listDeliveries({ sessionId: "lane-docs" });
  assert.ok(docsDeliveries.some((delivery) => delivery.parentDeliveryId !== undefined),
    "the finished docs delegation was re-delivered");
});

test("limit: a boot at another instant builds a new plan and re-delivers the same work again", async () => {
  const dir = tempDir();
  await runUntilCrash(openStores(dir));
  await recoverOnBoot(openStores(dir), at(15));
  const later = await recoverOnBoot(openStores(dir), at(16));
  assert.equal(later!.execution.counts.redelivered, 1, "a second copy");
  const api = await openStores(dir).mailbox.listDeliveries({ sessionId: "lane-api" });
  assert.equal(api.filter((delivery) => delivery.parentDeliveryId !== undefined).length, 2);
});

test("limit: a snapshot's capture time counts as activity; a silent worker is never re-delivered", async () => {
  const dir = tempDir();
  const stores = openStores(dir);
  await runUntilCrash(stores);
  const fresh = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(
    await stores.mailbox.snapshot("lane-api"), { capturedAt: at(14) });
  const plan = createOmegaWorkerRecoveryPlanFromSessions([fresh], { at: at(15) });
  assert.deepEqual(plan.resume, ["lane-api"], "last message 10:06, but captured 10:14: resumed");

  const records = await latestSnapshots(stores).list({ kind: "interactive_worker_session" });
  const ui = records.find((record) => (record.artifact as { sessionId: string }).sessionId === "lane-ui");
  const uiPlan = createOmegaWorkerRecoveryPlanFromSessions(
    [ui!.artifact as Parameters<typeof createOmegaWorkerRecoveryPlanFromSessions>[0][number]],
    { at: at(59) });
  assert.deepEqual(uiPlan.needsInput, ["lane-ui"], "59 minutes of silence is still needs_input");
  assert.deepEqual(uiPlan.redeliver, []);
});

test("boot recovery with no saved sessions does nothing", async () => {
  const stores = openStores(tempDir());
  const result = await recoverOmegaWorkerSessionsFromArtifacts({
    artifacts: stores.snapshots, mailbox: stores.mailbox, sessions: stores.transitions
  });
  assert.equal(result, undefined);
});
