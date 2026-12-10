/**
 * A payment saga. A checkout charges a card exactly once, even when the process is
 * killed halfway, and undoes its side effects in reverse order when a later step fails.
 *
 * Each step of the checkout is journaled under an idempotency key. The recipe kills a real child
 * process while the carrier call is in flight, then works through what an operator does next: plan
 * the recovery from the journal, queue one review for a person (a reviewer agent writes the brief),
 * and re-drive the checkout. The re-drive replays the card charge from the journal instead of
 * charging again. A second order whose shipment is rejected gets refunded and released.
 *
 * Keyless by default: no model is needed for the saga itself, and a scripted model plays the
 * reviewer. With OMEGA_LIVE_VERTEX=1 the reviewer runs on Gemini through Vertex AI (one call).
 *
 *     node main.mjs
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DurableRunController,
  DurableRunRecoveryActionScheduler,
  FileDurableRunStore,
  FileOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  applyOmegaDurableTaskRecoveryPlan,
  compensateOmegaDurableTaskEpoch,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch
} from "@omega/core";
import { appendJsonLine, isMain, readJsonLines, tempDir } from "./lib.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const STEP_IDS = ["reserve-stock", "charge-card", "ship-order", "receipt"];

// The outside world. Every side effect is one line in effects.jsonl, written by the "warehouse",
// the "bank" and the "carrier", so a test can count exactly how often each one fired.
const effectsFile = (dir) => join(dir, "effects.jsonl");
export const readEffects = (dir) => readJsonLines(effectsFile(dir));
export const openJournal = (dir) => new FileOmegaDurableTaskJournalStore(join(dir, "journal.json"));

// 1. The checkout as journaled steps. An "activity" is a side effect: once it has succeeded, a re-run
//    replays its journaled result instead of calling the handler again. A "compute" step always
//    re-runs, so it must be a pure function of earlier results. rollbackRefs mark what can be undone.
export function checkoutSteps(dir, order, { carrier = "accepts" } = {}) {
  return [
    {
      stepId: "reserve-stock",
      stepKind: "activity",
      input: { sku: order.sku, quantity: order.quantity },
      handler: () => {
        appendJsonLine(effectsFile(dir), { system: "warehouse", op: "reserve", orderId: order.id });
        return { result: { reservationId: `res_${order.id}` }, rollbackRefs: { rollbackBundleId: `release:res_${order.id}` } };
      }
    },
    {
      stepId: "charge-card",
      stepKind: "activity",
      input: { amountUsd: order.amountUsd },
      handler: () => {
        appendJsonLine(effectsFile(dir), { system: "bank", op: "charge", orderId: order.id, amountUsd: order.amountUsd });
        return { result: { chargeId: `ch_${order.id}`, amountUsd: order.amountUsd }, rollbackRefs: { rollbackBundleId: `refund:ch_${order.id}` } };
      }
    },
    {
      stepId: "ship-order",
      stepKind: "activity",
      handler: async ({ idempotencyKey }) => {
        // The request reaches the carrier with the step's idempotency key, so the carrier can
        // recognise a repeat. Then the carrier hangs, rejects the address, or accepts.
        appendJsonLine(effectsFile(dir), { system: "carrier", op: "ship", orderId: order.id, idempotencyKey });
        if (carrier === "hangs") await new Promise(() => setInterval(() => {}, 1_000));
        if (carrier === "rejects") throw new Error("carrier rejected the delivery address");
        return { result: { trackingId: `trk_${order.id}` } };
      }
    },
    {
      stepId: "receipt",
      stepKind: "compute",
      handler: ({ priorResults }) => ({
        result: `Order ${order.id}: charged $${priorResults["charge-card"].amountUsd.toFixed(2)} ` +
          `(${priorResults["charge-card"].chargeId}), tracking ${priorResults["ship-order"].trackingId}.`
      })
    }
  ];
}

export const ORDER = { id: "1042", sku: "espresso-machine", quantity: 1, amountUsd: 249 };
export const REJECTED_ORDER = { id: "1043", sku: "grinder", quantity: 2, amountUsd: 118 };
const taskOf = (order) => ({ taskId: `checkout-${order.id}`, epochId: "attempt-1" });

export function runCheckout(dir, order, { takeOverStepIds = [], ...options } = {}) {
  return runOmegaDurableTaskEpoch({ ...taskOf(order), steps: checkoutSteps(dir, order, options), journal: openJournal(dir), takeOverStepIds });
}

// 2. The crash. A child process runs the checkout with a carrier that never answers; the parent
//    waits until the carrier has been called and then kills the child with SIGKILL.
export async function crashMidCheckout(dir) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--checkout-with-hanging-carrier", dir], { stdio: "ignore" });
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
  for (const started = Date.now(); !readEffects(dir).some((effect) => effect.system === "carrier"); ) {
    if (child.exitCode !== null || Date.now() - started > 30_000) throw new Error("the checkout child never reached the carrier");
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  child.kill("SIGKILL");
  return exited;
}

// 3. The recovery plan, read from the journal. A started activity with no result is an unknown: the
//    carrier may or may not have shipped. Until the step has been idle for staleAfterMs (default
//    300 000 ms) the plan says "resume" (the process may still be alive). Once you know the process
//    is gone, pass staleAfterMs: 0 and the plan says "needs_review". The fixed planId is a readable
//    id; the default one is just as stable when the plan is recomputed (see Limits in the README).
export function planRecovery(dir, { staleAfterMs } = {}) {
  const { taskId, epochId } = taskOf(ORDER);
  return planOmegaDurableTaskRecovery({
    taskId,
    epochId,
    journal: openJournal(dir),
    expectedStepIds: STEP_IDS,
    planId: `${taskId}:${epochId}:recovery`,
    ...(staleAfterMs !== undefined ? { staleAfterMs } : {})
  });
}

// 4. One review for a person. The scheduler turns the plan's request_review action into a paused
//    durable run whose metadata carries the action key, so applying the same plan again adds nothing.
//    When the operator resumes that run, a reviewer agent writes the brief.
export const REVIEWER_TURNS = [
  (request) => {
    const brief = request.messages.findLast((message) => message.role === "user").content;
    const stuck = /Stuck step: (\S+) \(idempotency key (\S+)\)/.exec(brief);
    const charged = /- charge-card: succeeded/.test(brief);
    return {
      content: `Hold the re-drive until the carrier confirms: ${stuck[1]} was sent with key ${stuck[2]} and never answered. ` +
        (charged ? "The journal shows the card charge succeeded, so a re-drive replays it and re-sends only the shipment." : "")
    };
  }
];

export function createReviewerModel() {
  return liveOrScripted({ scripted: { id: "scripted-payment-reviewer", turns: REVIEWER_TURNS }, maxCalls: 1 });
}

function reviewDesk(dir, model) {
  const controller = new DurableRunController({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    store: new FileDurableRunStore(join(dir, "review-runs.json")),
    trace: new InMemoryTraceSink()
  });
  const reviewer = {
    id: "payment-reviewer",
    name: "Payment reviewer",
    instructions: "You brief an operator on a stuck payment saga. Say what is unknown and what to check before re-driving. Two sentences.",
    model: model.id
  };
  const scheduler = new DurableRunRecoveryActionScheduler({
    controller,
    resolveRun: async (action) => {
      const records = await openJournal(dir).list({ taskId: action.taskId, epochId: action.epochId });
      const stuck = records.find((record) => record.stepId === action.nextStepId);
      const lines = records.map((record) => `- ${record.stepId}: ${record.status}${record.result !== undefined ? ` ${JSON.stringify(record.result)}` : ""}`);
      const brief = [`Saga ${action.taskId}/${action.epochId} needs review (${action.decision}).`,
        `Stuck step: ${stuck.stepId} (idempotency key ${stuck.idempotencyKey})`, "Journal:", ...lines].join("\n");
      return { agent: reviewer, input: { input: brief } };
    }
  });
  return { controller, scheduler };
}

export async function requestReview(dir, plan, model) {
  return applyOmegaDurableTaskRecoveryPlan({ plan, actions: reviewDesk(dir, model).scheduler });
}

export async function resumeReviews(dir, model) {
  const { controller } = reviewDesk(dir, model);
  const paused = (await controller.store.list("paused")).filter((run) => run.metadata?.durableTaskRecoveryAction === "request_review");
  return Promise.all(paused.map((run) => controller.resume(run.id)));
}

// 5. A step that fails for good. The saga undoes every succeeded step that has rollbackRefs, newest
//    first, and journals each one as compensated, so a second pass finds nothing left to undo.
export async function refundRejectedOrder(dir) {
  const { taskId, epochId } = taskOf(REJECTED_ORDER);
  const journal = openJournal(dir);
  const undo = ({ stepId, rollbackRefs }) => {
    const [op, ref] = rollbackRefs.rollbackBundleId.split(":");
    appendJsonLine(effectsFile(dir), { system: op === "refund" ? "bank" : "warehouse", op, ref });
    return { undone: stepId };
  };
  const attempt = await runCheckout(dir, REJECTED_ORDER, { carrier: "rejects" });
  const plan = await planOmegaDurableTaskRecovery({ taskId, epochId, journal, expectedStepIds: STEP_IDS });
  const compensation = await compensateOmegaDurableTaskEpoch({ taskId, epochId, journal, compensate: undo });
  const secondPass = await compensateOmegaDurableTaskEpoch({ taskId, epochId, journal, compensate: undo });
  const planAfter = await planOmegaDurableTaskRecovery({ taskId, epochId, journal, expectedStepIds: STEP_IDS });
  return { attempt, plan, compensation, secondPass, planAfter };
}

export async function runSaga({ dir = tempDir("omega-cookbook-42-"), model = createReviewerModel() } = {}) {
  const crash = await crashMidCheckout(dir);
  const journalAfterCrash = await openJournal(dir).list({ taskId: taskOf(ORDER).taskId });
  const earlyPlan = await planRecovery(dir);
  const plan = await planRecovery(dir, { staleAfterMs: 0 });
  const review = await requestReview(dir, plan, model);
  const reviewAgain = await requestReview(dir, plan, model);
  const [reviewed] = await resumeReviews(dir, model);
  const redrive = await runCheckout(dir, ORDER, { takeOverStepIds: plan.unsafeStartedStepIds }); // the child is dead: take its claim over
  const rejected = await refundRejectedOrder(dir);
  return { dir, crash, journalAfterCrash, earlyPlan, plan, review, reviewAgain, reviewed, redrive, rejected, effects: readEffects(dir) };
}

/** The reviewer's line: its brief, or the error a failed reviewer turn (a vendor's 402 or 429) ended with. */
export function reviewerLine(reviewed) {
  const said = reviewed?.output?.content ?? reviewed?.error ?? "no reply";
  return `reviewer (${reviewed?.status ?? "missing"}): ${said}`;
}

/**
 * The exit code of a run (the hub contract: an entry whose own check fails exits non-zero): 0 when the
 * reviewer answered, the re-drive succeeded and the card was charged exactly once, else 1.
 */
export function exitCodeFor(saga) {
  const charges = saga.effects.filter((e) => e.system === "bank" && e.op === "charge" && e.orderId === ORDER.id).length;
  return saga.reviewed?.status === "succeeded" && saga.redrive?.status === "succeeded" && charges === 1 ? 0 : 1;
}

if (process.argv[2] === "--checkout-with-hanging-carrier") {
  await runCheckout(process.argv[3], ORDER, { carrier: "hangs" });
} else if (isMain(import.meta.url)) {
  const saga = await runSaga();
  const count = (system, op, orderId) => saga.effects.filter((e) => e.system === system && e.op === op && e.orderId === orderId).length;
  const shipKeys = new Set(saga.effects.filter((e) => e.op === "ship" && e.orderId === ORDER.id).map((e) => e.idempotencyKey));
  console.log(`crash: checkout child killed by ${saga.crash.signal} while the carrier call was in flight`);
  const bySequence = [...saga.journalAfterCrash].sort((a, b) => a.metadata.sequence - b.metadata.sequence);
  console.log(`journal after the crash: ${bySequence.map((r) => `${r.stepId}=${r.status}`).join(" ")}`);
  console.log(`recovery plan, default stale window: ${saga.earlyPlan.decision} (${saga.earlyPlan.recoveryStatus})`);
  console.log(`recovery plan, process known dead: ${saga.plan.decision} (${saga.plan.recoveryStatus}), unsafe: ${saga.plan.unsafeStartedStepIds.join(", ")}`);
  console.log(`review requested: ${saga.review.action} applied=${saga.review.applied}; same plan again: applied=${saga.reviewAgain.applied}`);
  console.log(reviewerLine(saga.reviewed));
  console.log(`re-drive: ${saga.redrive.status}; replayed: ${saga.redrive.steps.filter((s) => s.replayed).map((s) => s.stepId).join(", ")}; ran: ${saga.redrive.steps.filter((s) => !s.replayed).map((s) => s.stepId).join(", ")}`);
  console.log(`bank charges for ${ORDER.id}: ${count("bank", "charge", ORDER.id)}; carrier requests: ${count("carrier", "ship", ORDER.id)} with ${shipKeys.size} idempotency key`);
  console.log(`receipt: ${saga.redrive.steps.at(-1).result}`);
  console.log(`order ${REJECTED_ORDER.id}: ${saga.rejected.attempt.status} at ship-order; plan ${saga.rejected.plan.decision}`);
  console.log(`compensation: ${saga.rejected.compensation.steps.map((s) => s.rollbackRefs.rollbackBundleId).join(", ")}; second pass: ${saga.rejected.secondPass.compensated}; plan after: ${saga.rejected.planAfter.decision}`);
  process.exitCode = exitCodeFor(saga);
}
