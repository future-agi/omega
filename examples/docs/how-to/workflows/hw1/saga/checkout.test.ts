// "Make side effects idempotent": replay instead of re-charging, a real SIGKILL mid-checkout and its
// recovery, compensation newest first, and the journal refusing unsafe re-runs.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  omegaDurableTaskStepIdempotencyKey,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskJournalStore
} from "@omega/core";
import { tempDir } from "../plumbing.ts";
import { ORDER, REJECTED, crashDuringShipping, files } from "./check.ts";
import { STEP_IDS, checkout, checkoutSteps, main, openJournal, recover, taskOf, undo } from "./checkout.ts";
import { serviceCalls, useServiceLog } from "./services.ts";

function setUp(t: { after: (fn: () => void) => void }, prefix: string) {
  const dir = tempDir(prefix);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  useServiceLog(files(dir).services);
  return { dir, journal: openJournal(files(dir).journal), calls: (name: string) => serviceCalls(files(dir).services).filter((c) => c.call === name) };
}

test("steps 1-2: a second run replays every activity, re-runs the compute step, and charges once", async (t) => {
  const { dir, calls } = setUp(t, "omega-howto-saga-replay-");
  const first = await checkout(ORDER, openJournal(files(dir).journal));
  // A new store instance on the same file: the journal is on disk, not in memory.
  const again = await checkout(ORDER, openJournal(files(dir).journal));

  assert.equal(first.status, "succeeded");
  assert.deepEqual(first.steps.map((s) => s.replayed), [false, false, false, false]);
  assert.deepEqual(again.steps.map((s) => [s.stepId, s.replayed]), [["reserve", true], ["charge", true], ["ship", true], ["receipt", false]]);
  assert.equal(again.steps.at(-1)!.result, "Order 1042: charged ch_1042, tracking trk_1042.");
  assert.equal(calls("bank.charge").length, 1);
  assert.equal(calls("carrier.ship").length, 1);
  // The key each handler passes on is the journal key: a hash of the task, epoch and step ids.
  assert.equal(calls("bank.charge")[0]!.idempotencyKey, omegaDurableTaskStepIdempotencyKey({ ...taskOf(ORDER), stepId: "charge" }));
  assert.match(calls("bank.charge")[0]!.idempotencyKey!, /^dtsk-/);
});

test("step 3: after a real SIGKILL, the journal shows the interrupted step and a re-drive charges once", async (t) => {
  const { dir, journal, calls } = setUp(t, "omega-howto-saga-crash-");
  const crash = await crashDuringShipping(dir);
  assert.deepEqual(crash, { code: null, signal: "SIGKILL" });
  assert.deepEqual((await journal.list(taskOf(ORDER))).map((r) => [r.stepId, r.status]), [["reserve", "succeeded"], ["charge", "succeeded"], ["ship", "started"]]);

  // With the default stale window the journal cannot tell a dead process from a slow one.
  const cautious = await planOmegaDurableTaskRecovery({ ...taskOf(ORDER), journal, expectedStepIds: STEP_IDS });
  assert.equal(cautious.decision, "resume");
  assert.equal(cautious.staleAfterMs, 300_000);

  const { before, plan, receipt } = await recover(ORDER, journal);
  assert.deepEqual(before.steps.map((s) => [s.stepId, s.status]), [["reserve", "succeeded"], ["charge", "succeeded"], ["ship", "failed"], ["receipt", "failed"]]);
  assert.equal(before.steps[2]!.error, "Step ship started but has no terminal journal record (interrupted).");
  assert.equal(plan.decision, "needs_review");
  assert.equal(plan.recoveryStatus, "blocked");
  assert.deepEqual(plan.unsafeStartedStepIds, ["ship"]);
  assert.equal(receipt!.status, "succeeded");
  assert.deepEqual(receipt!.steps.map((s) => [s.stepId, s.replayed]), [["reserve", true], ["charge", true], ["ship", false], ["receipt", false]]);
  assert.equal(calls("warehouse.reserve").length, 1);
  assert.equal(calls("bank.charge").length, 1);
  assert.deepEqual(new Set(calls("carrier.ship").map((c) => c.idempotencyKey)).size, 1);
  assert.equal(calls("carrier.ship").length, 2);
});

test("step 3: a re-drive that does not take over the killed process's claim is refused and ships nothing", async (t) => {
  const { dir, journal, calls } = setUp(t, "omega-howto-saga-claim-");
  await crashDuringShipping(dir);
  const refused = await checkout(ORDER, journal);
  assert.equal(refused.status, "failed");
  assert.deepEqual(refused.steps.map((s) => [s.stepId, s.status]), [["reserve", "succeeded"], ["charge", "succeeded"], ["ship", "failed"]]);
  assert.match(refused.steps[2]!.error!, /claimed by another driver/);
  assert.equal(calls("carrier.ship").length, 1);
  assert.equal(calls("bank.charge").length, 1);
});

test("step 4: a failed step undoes the succeeded ones newest first, once", async (t) => {
  const { journal, calls, dir } = setUp(t, "omega-howto-saga-undo-");
  useServiceLog(files(dir).services, "rejects");
  const attempt = await checkout(REJECTED, journal);
  assert.equal(attempt.status, "failed");
  assert.deepEqual(attempt.steps.map((s) => [s.stepId, s.status]), [["reserve", "succeeded"], ["charge", "succeeded"], ["ship", "failed"]]);

  const { plan, undone } = await recover(REJECTED, journal);
  assert.equal(plan.decision, "needs_compensation");
  assert.deepEqual(undone!.steps.map((s) => s.stepId), ["charge", "reserve"]);
  assert.deepEqual(serviceCalls(files(dir).services).slice(-2).map((c) => `${c.call} ${c.ref}`), ["bank.refund ch_1043", "warehouse.release res_1043"]);
  assert.equal((await undo(REJECTED, journal)).compensated, 0, "a second pass finds nothing to undo");
  assert.equal((await planOmegaDurableTaskRecovery({ ...taskOf(REJECTED), journal })).decision, "terminal");
  assert.equal(calls("bank.refund").length, 1);

  // A compensated epoch cannot run again under the same epoch id.
  await assert.rejects(checkout(REJECTED, journal), /journal transition conflict for dtsk-\S+: cannot replace compensated with started/);
});

test("a compute step that returns something else on a re-run makes the re-run reject", async (t) => {
  const { journal } = setUp(t, "omega-howto-saga-compute-");
  let counter = 0;
  const steps = [{ stepId: "stamp", stepKind: "compute" as const, handler: () => ({ result: (counter += 1) }) }];
  const task = { taskId: "stamp", epochId: "e1", journal: journal as OmegaDurableTaskJournalStore };
  await runOmegaDurableTaskEpoch({ ...task, steps });
  await assert.rejects(runOmegaDurableTaskEpoch({ ...task, steps }), /journal transition conflict for dtsk-\S+: cannot replace succeeded with succeeded/);
});

test("a succeeded activity replays its first result even when its input changed", async (t) => {
  const { journal } = setUp(t, "omega-howto-saga-input-");
  const charge = (amountUsd: number) => [{
    stepId: "charge",
    stepKind: "activity" as const,
    input: { amountUsd },
    handler: () => ({ result: { charged: amountUsd } })
  }];
  const task = { taskId: "checkout-9", epochId: "attempt-1", journal: journal as OmegaDurableTaskJournalStore };
  await runOmegaDurableTaskEpoch({ ...task, steps: charge(249) });
  const again = await runOmegaDurableTaskEpoch({ ...task, steps: charge(199) });
  assert.equal(again.steps[0]!.replayed, true);
  assert.deepEqual(again.steps[0]!.result, { charged: 249 });
});

test("a failed epoch cannot run again under the same epoch id", async (t) => {
  const { journal, dir } = setUp(t, "omega-howto-saga-failed-");
  useServiceLog(files(dir).services, "rejects");
  await checkout(REJECTED, journal);
  useServiceLog(files(dir).services, "answers");
  await assert.rejects(checkout(REJECTED, journal), /journal transition conflict for dtsk-\S+: cannot replace failed with started/);
});

test("checkoutSteps marks the side effects as activities and the receipt as compute", () => {
  assert.deepEqual(checkoutSteps(ORDER).map((s) => [s.stepId, s.stepKind]), [["reserve", "activity"], ["charge", "activity"], ["ship", "activity"], ["receipt", "compute"]]);
  assert.deepEqual(STEP_IDS, ["reserve", "charge", "ship", "receipt"]);
});

test("main runs one checkout", async (t) => {
  const { dir } = setUp(t, "omega-howto-saga-main-");
  t.mock.method(console, "log", () => {});
  const receipt = await main(join(dir, "journal.json"));
  assert.equal(receipt.status, "succeeded");
});
