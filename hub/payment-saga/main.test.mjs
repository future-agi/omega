// Keyless test: the crash, the recovery plan, the review and the refund.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { FileOmegaDurableTaskJournalStore, planOmegaDurableTaskRecovery, runOmegaDurableTaskEpoch } from "@omega/core";
import { tempDir } from "./lib.mjs";
import {
  ORDER,
  REJECTED_ORDER,
  createReviewerModel,
  crashMidCheckout,
  exitCodeFor,
  reviewerLine,
  openJournal,
  planRecovery,
  readEffects,
  refundRejectedOrder,
  requestReview,
  resumeReviews,
  runCheckout,
  STEP_IDS
} from "./main.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

// The stages build on each other (crash, plan, review, re-drive), so they share one directory and run in order.
const dir = tempDir("omega-cookbook-42-test-");
const effectsOf = (orderId, system, op) => readEffects(dir).filter((e) => e.orderId === orderId && e.system === system && e.op === op);
let crash;
before(async () => {
  crash = await crashMidCheckout(dir);
});

test("a SIGKILL during the carrier call leaves the charge journaled and the shipment started", async () => {
  assert.deepEqual(crash, { code: null, signal: "SIGKILL" });
  assert.equal(effectsOf(ORDER.id, "warehouse", "reserve").length, 1);
  assert.equal(effectsOf(ORDER.id, "bank", "charge").length, 1);
  assert.equal(effectsOf(ORDER.id, "carrier", "ship").length, 1);

  const journal = await openJournal(dir).list({ taskId: `checkout-${ORDER.id}` });
  const status = Object.fromEntries(journal.map((record) => [record.stepId, record.status]));
  assert.deepEqual(status, { "reserve-stock": "succeeded", "charge-card": "succeeded", "ship-order": "started" });
  assert.deepEqual(journal.find((r) => r.stepId === "charge-card").result, { chargeId: "ch_1042", amountUsd: 249 });
});

test("the plan says resume inside the stale window and needs_review once the process is known dead", async () => {
  const early = await planRecovery(dir);
  assert.equal(early.staleAfterMs, 300_000);
  assert.equal(early.decision, "resume");
  assert.equal(early.recoveryStatus, "ready");
  assert.equal(early.nextStepId, "ship-order");

  const plan = await planRecovery(dir, { staleAfterMs: 0 });
  assert.equal(plan.decision, "needs_review");
  assert.equal(plan.recoveryStatus, "blocked");
  assert.deepEqual(plan.unsafeStartedStepIds, ["ship-order"]);
  assert.deepEqual(plan.replayableStepIds, ["charge-card", "reserve-stock"]);
  assert.deepEqual(plan.pendingStepIds, ["ship-order", "receipt"]);
});

test("without a fixed planId, re-planning the same journal later keeps the plan id (W-009)", async () => {
  // The default plan id leaves out the planning clock (`at` and each step's idleMs), so the recovery
  // action key, which embeds it, is the same for a plan recomputed a minute later.
  const plan = (offsetMs) =>
    planOmegaDurableTaskRecovery({
      taskId: `checkout-${ORDER.id}`,
      epochId: "attempt-1",
      journal: openJournal(dir),
      expectedStepIds: STEP_IDS,
      staleAfterMs: 0,
      at: new Date(Date.now() + offsetMs).toISOString()
    });
  const [early, late] = [await plan(1_000), await plan(61_000)];
  assert.match(early.planId, /^dtrp-[0-9a-f]{16}$/);
  assert.equal(late.planId, early.planId);
  assert.equal(late.decision, early.decision);
  // The fingerprint still hashes the whole plan, idle times included, so it differs.
  assert.notEqual(late.fingerprint, early.fingerprint);
});

test("the review request lands once as a paused run, and the reviewer is shown the stuck step", async () => {
  const model = createReviewerModel();
  const first = await requestReview(dir, await planRecovery(dir, { staleAfterMs: 0 }), model);
  // Recomputed later, the plan's idle times moved on, but its planId, and so the action key, did not.
  const again = await requestReview(dir, await planRecovery(dir, { staleAfterMs: 0 }), model);
  assert.equal(first.action, "request_review");
  assert.equal(first.applied, true);
  assert.equal(again.applied, false);
  assert.equal(again.counts.alreadyApplied, 1);
  assert.equal(model.calls, 0, "queuing a review calls no model");

  const reviews = await resumeReviews(dir, model);
  assert.equal(reviews.length, 1);
  const [review] = reviews;
  assert.equal(review.status, "succeeded");
  assert.equal(review.metadata.durableTaskRecoveryAction, "request_review");
  assert.deepEqual(review.metadata.durableTaskUnsafeStartedStepIds, ["ship-order"]);
  assert.deepEqual(review.checkpoints.map((c) => c.status), ["paused", "queued"]);

  assert.equal(model.calls, 1);
  const brief = model.requests[0].messages.findLast((m) => m.role === "user").content;
  const key = readEffects(dir).find((e) => e.system === "carrier").idempotencyKey;
  assert.match(brief, new RegExp(`Stuck step: ship-order \\(idempotency key ${key}\\)`));
  assert.match(brief, /- charge-card: succeeded \{"chargeId":"ch_1042","amountUsd":249\}/);
  assert.match(review.output.content, new RegExp(`^Hold the re-drive until the carrier confirms: ship-order was sent with key ${key}`));
  assert.equal((await resumeReviews(dir, model)).length, 0, "nothing is left paused");
});

test("a re-drive that does not take over the killed child's claim is refused and ships nothing", async () => {
  const refused = await runCheckout(dir, ORDER);
  assert.equal(refused.status, "failed");
  assert.deepEqual(refused.steps.map((s) => `${s.stepId}:${s.status}`), ["reserve-stock:succeeded", "charge-card:succeeded", "ship-order:failed"]);
  assert.match(refused.steps.at(-1).error, /claimed by another driver/);
  assert.equal(effectsOf(ORDER.id, "carrier", "ship").length, 1);
  assert.equal((await planRecovery(dir, { staleAfterMs: 0 })).decision, "needs_review");
});

test("the re-drive takes the claim over, replays the charge and re-sends only the shipment, with the same idempotency key", async () => {
  const { unsafeStartedStepIds } = await planRecovery(dir, { staleAfterMs: 0 });
  const redrive = await runCheckout(dir, ORDER, { takeOverStepIds: unsafeStartedStepIds });
  assert.equal(redrive.status, "succeeded");
  assert.deepEqual(redrive.steps.map((s) => [s.stepId, s.replayed]), [
    ["reserve-stock", true],
    ["charge-card", true],
    ["ship-order", false],
    ["receipt", false]
  ]);
  assert.equal(redrive.steps.at(-1).result, "Order 1042: charged $249.00 (ch_1042), tracking trk_1042.");

  assert.equal(effectsOf(ORDER.id, "bank", "charge").length, 1, "the card is charged once across the crash");
  assert.equal(effectsOf(ORDER.id, "warehouse", "reserve").length, 1);
  const ships = effectsOf(ORDER.id, "carrier", "ship");
  assert.equal(ships.length, 2, "the in-flight shipment is sent again: at-least-once for the step that was running");
  assert.equal(new Set(ships.map((s) => s.idempotencyKey)).size, 1);

  const plan = await planRecovery(dir, { staleAfterMs: 0 });
  assert.equal(plan.decision, "terminal");
});

test("a rejected shipment is compensated newest-first, once, and the epoch cannot be re-run", async () => {
  const { attempt, plan, compensation, secondPass, planAfter } = await refundRejectedOrder(dir);
  assert.equal(attempt.status, "failed");
  assert.deepEqual(attempt.steps.map((s) => `${s.stepId}:${s.status}`), ["reserve-stock:succeeded", "charge-card:succeeded", "ship-order:failed"]);
  assert.match(attempt.steps.at(-1).error, /carrier rejected the delivery address/);
  assert.equal(plan.decision, "needs_compensation");
  assert.deepEqual(plan.rollbackStepIds, ["charge-card", "reserve-stock"]);

  assert.equal(compensation.compensated, 2);
  assert.deepEqual(compensation.steps.map((s) => s.stepId), ["charge-card", "reserve-stock"]);
  const undone = readEffects(dir).filter((e) => e.op === "refund" || e.op === "release");
  assert.deepEqual(undone, [
    { system: "bank", op: "refund", ref: "ch_1043" },
    { system: "warehouse", op: "release", ref: "res_1043" }
  ]);
  assert.equal(secondPass.compensated, 0);
  assert.equal(planAfter.decision, "terminal");

  // A compensated epoch is closed: re-running it throws instead of charging again. Retry under a new epoch id.
  await assert.rejects(runCheckout(dir, REJECTED_ORDER), /cannot replace compensated with started/);
  assert.equal(effectsOf(REJECTED_ORDER.id, "bank", "charge").length, 1);
});

test("a compute step that returns something else on a re-run makes the re-run reject with the real conflict (W-030)", async () => {
  const journal = new FileOmegaDurableTaskJournalStore(join(tempDir("omega-cookbook-42-compute-"), "journal.json"));
  let calls = 0;
  const steps = [{ stepId: "count", stepKind: "compute", handler: () => ({ result: { counter: ++calls } }) }];
  const epoch = () => runOmegaDurableTaskEpoch({ taskId: "counter", epochId: "attempt-1", steps, journal });
  await epoch();
  // A compute step always re-runs, and the journal refuses to change a succeeded result.
  await assert.rejects(epoch(), /journal transition conflict for dtsk-[0-9a-f]+: cannot replace succeeded with succeeded/);
  const [record] = await journal.list();
  assert.deepEqual([record.status, record.result], ["succeeded", { counter: 1 }]);
});

test("node main.mjs prints the saga", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./main.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^crash: checkout child killed by SIGKILL while the carrier call was in flight$/m);
  assert.match(run.stdout, /^journal after the crash: reserve-stock=succeeded charge-card=succeeded ship-order=started$/m);
  assert.match(run.stdout, /^recovery plan, process known dead: needs_review \(blocked\), unsafe: ship-order$/m);
  assert.match(run.stdout, /^review requested: request_review applied=true; same plan again: applied=false$/m);
  assert.match(run.stdout, /^re-drive: succeeded; replayed: reserve-stock, charge-card; ran: ship-order, receipt$/m);
  assert.match(run.stdout, /^bank charges for 1042: 1; carrier requests: 2 with 1 idempotency key$/m);
  assert.match(run.stdout, /^compensation: refund:ch_1043, release:res_1043; second pass: 0; plan after: terminal$/m);
});

// A live reviewer that fails (OpenRouter's 402 when the credit runs out) leaves the run with no output.
// The run used to crash on `reviewed.output.content` with a TypeError that hid the vendor's message.
test("a failed reviewer turn is printed with its error, and the run exits non-zero", () => {
  const failed = { status: "failed", error: "Model provider openrouter:openai/gpt-4o-mini failed: 402" };
  assert.equal(reviewerLine(failed), "reviewer (failed): Model provider openrouter:openai/gpt-4o-mini failed: 402");
  assert.equal(reviewerLine({ status: "succeeded", output: { content: "Check the carrier." } }), "reviewer (succeeded): Check the carrier.");
  const good = { reviewed: { status: "succeeded", output: { content: "ok" } }, redrive: { status: "succeeded" }, effects: [{ system: "bank", op: "charge", orderId: ORDER.id }] };
  assert.equal(exitCodeFor(good), 0);
  assert.equal(exitCodeFor({ ...good, reviewed: failed }), 1);
  assert.equal(exitCodeFor({ ...good, redrive: { status: "failed" } }), 1);
  assert.equal(exitCodeFor({ ...good, effects: [...good.effects, ...good.effects] }), 1, "a second charge fails the run");
});
