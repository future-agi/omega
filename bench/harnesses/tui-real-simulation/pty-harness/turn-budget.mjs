// Per-turn wall-clock budget policy for the PTY benchmark drive layer.
//
// DEFECT this addresses. The drivers had exactly ONE terminal condition — the
// composer returning to `status=ready` — and exactly one budget rule: a flat
// `Date.now() - start < timeoutMs` wall clock. Three consequences, all measured
// on the live corpus-10k campaign:
//
//   1. BUDGET EXPIRY DESTROYED DELIVERED WORK. `finish("timeout", true, false)`
//      hard-coded `settled=false` regardless of whether the agent had already
//      written its final answer. An agent that answers and then keeps browsing
//      to double-check its own answer (a GOOD behaviour) was scored as if the
//      harness had never obtained a result: the attempt left both the numerator
//      and the denominator. browsecomp-26 delivered a 424-char final answer that
//      the required oracle graded PASS, and was reported as "never reached a
//      terminal state".
//
//   2. THE BUDGET WAS INSENSITIVE TO WORK. `configuredNoProgressStallMs` returns
//      0 whenever an explicit `timeoutMs` is set, so on the campaign (every task
//      carries a timeout) the stall detector is OFF. A run that stalls silently
//      burns its entire budget, and a run that is making steady, visible forward
//      progress is killed at exactly the same instant. Elapsed time was the only
//      thing the budget measured.
//
//   3. EXPIRY WAS A KILL, NOT A DEADLINE. Real agent harnesses do not shoot the
//      agent at max-steps; they tell it the budget is gone and take its best
//      answer (smolagents' `provide_final_answer` on max-steps; codex CLI's
//      ESC-interrupt-then-continue; this repo's own `continuation.mjs`, whose
//      shape this module deliberately mirrors). We killed the PTY instead, so a
//      task that ran out of clock taught us nothing at all.
//
// FIX (this module is pure policy; the drivers own the PTY):
//   * `turnBudgetPhase` slides the deadline forward while the terminal is still
//     painting NEW meaningful content, bounded by a hard ceiling, and opens a
//     reserved finalization window before the effective deadline.
//   * `budgetExpiryDisposition` reads the SAME durable answer the grader reads
//     and reports budget-exhaustion-after-an-answer as terminal, so delivered
//     work is graded on its merits instead of silently dropped.
//   * `FINALIZE_PROMPT` is a fixed constant with no interpolation, exactly like
//     `CONTINUATION_PROMPT`: it is structurally incapable of carrying a task
//     answer, key, count or name, so no grader is loosened by it.
//
// Nothing here is benchmark-aware. There is no family, task id or category in
// this file, and the policy is driven entirely by (timeout, elapsed, progress).

export const TURN_BUDGET_CEILING_FACTOR_ENV = "TUI_SIM_TURN_BUDGET_CEILING_FACTOR";
export const TURN_BUDGET_PROGRESS_GRACE_ENV = "TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS";
export const TURN_FINALIZE_RESERVE_ENV = "TUI_SIM_TURN_FINALIZE_RESERVE_MS";
export const TURN_FINALIZE_ENV = "TUI_SIM_TURN_FINALIZE";
export const TURN_FINALIZE_GRACE_ENV = "TUI_SIM_TURN_FINALIZE_GRACE_MS";
export const TURN_BUDGET_MAX_EXTENSION_ENV = "TUI_SIM_TURN_BUDGET_MAX_EXTENSION_MS";
// The supervisor's OWN kill timer, declared to the runner by the process that
// owns it. Two layers must not hold two independent opinions about when this
// turn dies: if the runner plans past the supervisor's spawn timeout, the
// supervisor SIGKILLs it mid-turn and destroys the capture AND the JSON verdict,
// converting a finishable attempt into a runner crash.
export const TURN_OUTER_BOUND_ENV = "TUI_SIM_TURN_OUTER_BOUND_MS";

// A run that keeps painting new content is doing work; a run that has gone
// quiet for this long past its nominal budget is not going to finish.
export const DEFAULT_PROGRESS_GRACE_MS = 20_000;
// Absolute stop, as a multiple of the nominal budget. Deliberately modest: the
// point is to not decapitate a run that is one tool call from done, not to hand
// every task an open-ended budget.
export const DEFAULT_CEILING_FACTOR = 1.5;
export const MAX_CEILING_FACTOR = 4;
// …and an ABSOLUTE cap on the extension, so a long-budget family (toolathlon
// runs at 1 800 000 ms) is not handed a proportional blank cheque. A run that is
// still visibly working gets a couple more minutes to land its answer, never
// half its budget again.
export const DEFAULT_MAX_EXTENSION_MS = 120_000;
// Room left inside the supervisor's kill timer for shutdown: two interrupts,
// capture finalization and the action-log hash chain.
export const OUTER_BOUND_SAFETY_MS = 15_000;
// When NO outer bound is declared (a manual run, or a supervisor process that
// predates the declaration), assume the harness's historical contract —
// `batchOuterTimeoutMs` adds a 45 000 ms overhead — and stay well inside it.
// Being conservative here costs a little rescue time; being wrong costs the
// whole capture.
export const UNDECLARED_OUTER_EXTENSION_MS = 30_000;
// Reserved at the END of the budget so a forced finalization has room to land.
export const DEFAULT_FINALIZE_RESERVE_MS = 40_000;
// How long an ISSUED finalization gets to actually produce the answer.
//
// DEFECT this closes, measured on a live re-run of `browsecomp-869`: the
// finalize window opened at 190.7 s of a 230 s budget, the nudge was issued at
// 190.9 s — and the turn was killed at 230.6 s with `answerDelivered:false`. The
// harness asked the model a question and then shot it 39 seconds later. Worse,
// a reasoning model composing a final answer paints only a spinner, which
// `progress-watch.mjs` deliberately treats as NOT meaningful (correctly — it is
// what keeps the stall detector honest), so the progress extension cannot
// rescue it either.
//
// Once we have interrupted the agent and demanded an answer, the answer gets a
// bounded window of its own. Still clamped by the hard ceiling, so this can
// never turn into an open-ended budget.
export const DEFAULT_FINALIZE_GRACE_MS = 90_000;

// The GENERIC finalization nudge. Fixed constant, no interpolation, no task
// input — same contract as CONTINUATION_PROMPT in continuation.mjs.
//
// "Do not call any more tools" is load-bearing, measured on a live GAIA run
// (0a3cd321, 2026-08-23): the banner was delivered cleanly as a user turn and
// the model answered its 90 s grace by launching MORE doomed tool calls
// (network-none curls) instead of composing the answer — the window expired
// with answerDelivered:false. "Stop starting new work" left room to interpret
// a tool call as finishing existing work; naming the tool calls removes it.
export const FINALIZE_PROMPT =
  "Your time budget for this task is nearly exhausted. Do not call any more " +
  "tools or open any more pages — reply immediately with your best final " +
  "answer using only what you have already found. If you are not certain, " +
  "still commit to your single best answer rather than leaving the task " +
  "unanswered.";

// Takes NO arguments on purpose: a caller cannot inject task content into it.
export function finalizePrompt() {
  return FINALIZE_PROMPT;
}

function parseBoolean(value, fallback) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw.length === 0) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
}

function envNumber(env, name) {
  const raw = env?.[name];
  if (raw === undefined || String(raw).trim().length === 0) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Resolve the per-turn budget policy.
 *
 * `timeoutMs <= 0` means "no wall clock" (the Terminal-Bench release gate uses
 * it). The policy then reports `bounded:false` and every phase query returns
 * "running", so an unbounded attempt stays exactly as unbounded as before.
 */
export function resolveTurnBudgetPolicy(timeoutMs, env = {}, options = {}) {
  const nominalMs = Number(timeoutMs);
  if (!Number.isFinite(nominalMs) || nominalMs <= 0) {
    return {
      bounded: false,
      nominalMs: 0,
      ceilingMs: 0,
      progressGraceMs: 0,
      finalizeReserveMs: 0,
      finalizeEnabled: false,
    };
  }
  const rawFactor = envNumber(env, TURN_BUDGET_CEILING_FACTOR_ENV) ?? DEFAULT_CEILING_FACTOR;
  const ceilingFactor = Math.min(MAX_CEILING_FACTOR, Math.max(1, rawFactor));
  const progressGraceMs = Math.max(0, envNumber(env, TURN_BUDGET_PROGRESS_GRACE_ENV) ?? DEFAULT_PROGRESS_GRACE_MS);
  const maxExtensionMs = Math.max(0, envNumber(env, TURN_BUDGET_MAX_EXTENSION_ENV) ?? DEFAULT_MAX_EXTENSION_MS);
  // The ceiling can never outlive the supervisor's kill timer. When the owner of
  // that timer declares it, respect it minus shutdown room; when nobody declares
  // one, fall back to the historical overhead contract.
  // `ignoreOuterBound` is for the ONE caller that owns the supervisor timer: it
  // sizes its kill timer FROM this ceiling, so clamping the ceiling to the timer
  // it has not set yet would be circular and would shrink the budget each pass.
  const outerBoundMs = options.ignoreOuterBound === true ? undefined : envNumber(env, TURN_OUTER_BOUND_ENV);
  const outerCeilingMs = options.ignoreOuterBound === true
    ? Number.POSITIVE_INFINITY
    : outerBoundMs !== undefined && outerBoundMs > 0
      ? Math.max(nominalMs, outerBoundMs - OUTER_BOUND_SAFETY_MS)
      : nominalMs + UNDECLARED_OUTER_EXTENSION_MS;
  const ceilingMs = Math.min(
    Math.round(nominalMs * ceilingFactor),
    nominalMs + maxExtensionMs,
    outerCeilingMs,
  );
  // The reserve can never eat more than a QUARTER of the nominal budget: a
  // finalization window is a safety net for a run that is out of clock, not a
  // licence to interrupt a run that still has most of its budget left.
  const finalizeReserveMs = Math.max(
    0,
    Math.min(
      Math.floor(nominalMs / 4),
      envNumber(env, TURN_FINALIZE_RESERVE_ENV) ?? DEFAULT_FINALIZE_RESERVE_MS,
    ),
  );
  const finalizeEnabled = parseBoolean(env?.[TURN_FINALIZE_ENV], true) && finalizeReserveMs > 0;
  const finalizeGraceMs = Math.max(0, envNumber(env, TURN_FINALIZE_GRACE_ENV) ?? DEFAULT_FINALIZE_GRACE_MS);
  return {
    bounded: true,
    nominalMs,
    ceilingMs,
    maxExtensionMs,
    progressGraceMs,
    finalizeReserveMs,
    finalizeEnabled,
    finalizeGraceMs,
  };
}

/**
 * The effective deadline for this turn.
 *
 * It starts at the nominal budget and slides forward while the terminal keeps
 * producing new meaningful content, never earlier than nominal and never past
 * the hard ceiling. Passing `lastMeaningfulAt === undefined` (no progress
 * signal available) degrades to the old flat nominal deadline.
 */
export function effectiveTurnDeadlineAt(policy, startedAt, lastMeaningfulAt) {
  if (policy?.bounded !== true) return Number.POSITIVE_INFINITY;
  const nominalAt = startedAt + policy.nominalMs;
  if (!(policy.progressGraceMs > 0) || !Number.isFinite(Number(lastMeaningfulAt))) return nominalAt;
  const extendedAt = Number(lastMeaningfulAt) + policy.progressGraceMs;
  return Math.min(startedAt + policy.ceilingMs, Math.max(nominalAt, extendedAt));
}

/**
 * Phase of the turn against its budget.
 *
 *   "running"  — keep going.
 *   "finalize" — inside the reserved window before the effective deadline; the
 *                caller should ask for a final answer ONCE (it decides whether
 *                one is needed by reading the durable answer).
 *   "expired"  — the deadline has passed; stop.
 *
 * `reason` names WHICH rule ended the turn, so a capture can be audited without
 * re-deriving arithmetic: "hard-ceiling" vs "budget-exhausted".
 */
export function turnBudgetPhase({
  policy,
  startedAt,
  now,
  lastMeaningfulAt,
  finalizeIssued = false,
  finalizeIssuedAt,
} = {}) {
  if (policy?.bounded !== true) return { phase: "running", reason: "unbounded" };
  const ceilingAt = startedAt + policy.ceilingMs;
  const progressDeadlineAt = effectiveTurnDeadlineAt(policy, startedAt, lastMeaningfulAt);
  // An ISSUED finalization gets a bounded window to land its answer. Without
  // this the harness asks for a final answer inside the reserve and then kills
  // the turn at the original deadline, destroying the very artifact the nudge
  // exists to produce — and a reasoning model composing that answer paints only
  // a spinner, so the progress extension cannot save it.
  const finalizeDeadlineAt = Number.isFinite(Number(finalizeIssuedAt))
    ? Number(finalizeIssuedAt) + Math.max(0, Number(policy.finalizeGraceMs ?? 0))
    : -Infinity;
  const deadlineAt = Math.min(ceilingAt, Math.max(progressDeadlineAt, finalizeDeadlineAt));
  if (now >= ceilingAt) return { phase: "expired", reason: "hard-ceiling", deadlineAt, ceilingAt };
  if (now >= deadlineAt) {
    return {
      phase: "expired",
      reason: finalizeDeadlineAt > progressDeadlineAt ? "finalize-grace-exhausted" : "budget-exhausted",
      deadlineAt,
      ceilingAt,
    };
  }
  if (policy.finalizeEnabled && !finalizeIssued && now >= deadlineAt - policy.finalizeReserveMs) {
    return { phase: "finalize", reason: "finalize-reserve", deadlineAt, ceilingAt };
  }
  return { phase: "running", reason: "within-budget", deadlineAt, ceilingAt };
}

/**
 * What a budget expiry MEANS.
 *
 * The harness reaching its clock is a fact about the harness. Whether the
 * ATTEMPT is terminal is a fact about the agent, and the only honest evidence
 * for it is the durable final answer — the very artifact the grader reads. When
 * that answer exists, the attempt produced a gradeable result and must be
 * graded on its merits (which may of course be a FAIL); reporting it as
 * "never reached a terminal state" removes it from the numerator AND the
 * denominator, which flatters the pass rate exactly when the harness is least
 * healthy.
 *
 * When no answer exists, nothing changes: still `settled:false`, still
 * "timeout".
 */
export function budgetExpiryDisposition({ answer, reason = "budget-exhausted", finalizeIssued = false } = {}) {
  const delivered = String(answer ?? "").trim().length > 0;
  return {
    settled: delivered,
    why: delivered ? "budget-exhausted-after-answer" : "timeout",
    answerDelivered: delivered,
    budgetReason: reason,
    finalizeIssued: finalizeIssued === true,
  };
}
