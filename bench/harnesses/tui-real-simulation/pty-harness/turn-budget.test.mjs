import { strict as assert } from "node:assert";
import test from "node:test";
import {
  DEFAULT_CEILING_FACTOR,
  DEFAULT_FINALIZE_GRACE_MS,
  DEFAULT_FINALIZE_RESERVE_MS,
  TURN_FINALIZE_GRACE_ENV,
  DEFAULT_MAX_EXTENSION_MS,
  DEFAULT_PROGRESS_GRACE_MS,
  FINALIZE_PROMPT,
  MAX_CEILING_FACTOR,
  OUTER_BOUND_SAFETY_MS,
  UNDECLARED_OUTER_EXTENSION_MS,
  budgetExpiryDisposition,
  effectiveTurnDeadlineAt,
  finalizePrompt,
  resolveTurnBudgetPolicy,
  turnBudgetPhase,
} from "./turn-budget.mjs";

// Tests that exercise the ceiling FACTOR must state the supervisor bound they
// run under, because the ceiling is min(factor, absolute cap, supervisor bound).
// Without a declared bound the policy conservatively assumes the harness's
// historical 45 000 ms spawn overhead, which is its own tested behaviour below.
const ROOMY_OUTER = { TUI_SIM_TURN_OUTER_BOUND_MS: "3600000" };

test("an unbounded budget stays unbounded", () => {
  for (const value of [0, -1, Number.NaN, undefined, "not-a-number"]) {
    const policy = resolveTurnBudgetPolicy(value, {});
    assert.equal(policy.bounded, false);
    assert.equal(effectiveTurnDeadlineAt(policy, 0, 0), Number.POSITIVE_INFINITY);
    assert.deepEqual(turnBudgetPhase({ policy, startedAt: 0, now: 1e12 }), {
      phase: "running",
      reason: "unbounded",
    });
  }
});

test("defaults are the documented ones and the ceiling factor is clamped", () => {
  const policy = resolveTurnBudgetPolicy(230_000, ROOMY_OUTER);
  assert.equal(policy.bounded, true);
  assert.equal(policy.nominalMs, 230_000);
  assert.equal(policy.ceilingMs, Math.round(230_000 * DEFAULT_CEILING_FACTOR));
  assert.equal(policy.progressGraceMs, DEFAULT_PROGRESS_GRACE_MS);
  assert.equal(policy.finalizeReserveMs, DEFAULT_FINALIZE_RESERVE_MS);
  assert.equal(policy.finalizeEnabled, true);

  assert.equal(resolveTurnBudgetPolicy(1000, { ...ROOMY_OUTER, TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "0.1" }).ceilingMs, 1000);
  assert.equal(
    resolveTurnBudgetPolicy(1000, { ...ROOMY_OUTER, TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "99" }).ceilingMs,
    1000 * MAX_CEILING_FACTOR,
  );
});

test("the finalize reserve can never eat more than a quarter of the nominal budget", () => {
  assert.equal(resolveTurnBudgetPolicy(20_000, { TUI_SIM_TURN_FINALIZE_RESERVE_MS: "600000" }).finalizeReserveMs, 5_000);
  // A short bfcl-scale budget is protected from a 40s default reserve too.
  assert.equal(resolveTurnBudgetPolicy(120_000, {}).finalizeReserveMs, 30_000);
});

test("finalization can be switched off explicitly", () => {
  assert.equal(resolveTurnBudgetPolicy(230_000, { TUI_SIM_TURN_FINALIZE: "0" }).finalizeEnabled, false);
  assert.equal(resolveTurnBudgetPolicy(230_000, { TUI_SIM_TURN_FINALIZE_RESERVE_MS: "0" }).finalizeEnabled, false);
});

test("without a progress signal the deadline is exactly the old flat wall clock", () => {
  const policy = resolveTurnBudgetPolicy(100_000, {});
  assert.equal(effectiveTurnDeadlineAt(policy, 1_000, undefined), 101_000);
  const disabled = resolveTurnBudgetPolicy(100_000, { TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "0" });
  assert.equal(effectiveTurnDeadlineAt(disabled, 1_000, 99_999_999), 101_000);
});

test("the deadline slides forward with meaningful progress, bounded by the ceiling", () => {
  const policy = resolveTurnBudgetPolicy(100_000, {
    ...ROOMY_OUTER,
    TUI_SIM_TURN_BUDGET_PROGRESS_GRACE_MS: "20000",
    TUI_SIM_TURN_BUDGET_CEILING_FACTOR: "1.5",
  });
  const startedAt = 0;
  // Progress at 95s => extended to 115s, past the 100s nominal.
  assert.equal(effectiveTurnDeadlineAt(policy, startedAt, 95_000), 115_000);
  // Progress never drags the deadline EARLIER than nominal.
  assert.equal(effectiveTurnDeadlineAt(policy, startedAt, 10_000), 100_000);
  // The ceiling is absolute.
  assert.equal(effectiveTurnDeadlineAt(policy, startedAt, 149_000), 150_000);
});

test("a run that keeps working past nominal is not killed at nominal", () => {
  const policy = resolveTurnBudgetPolicy(100_000, {});
  const working = turnBudgetPhase({
    policy,
    startedAt: 0,
    now: 100_500,
    lastMeaningfulAt: 100_000,
    finalizeIssued: true,
  });
  assert.equal(working.phase, "running");

  const quiet = turnBudgetPhase({
    policy,
    startedAt: 0,
    now: 100_500,
    lastMeaningfulAt: 60_000,
    finalizeIssued: true,
  });
  assert.equal(quiet.phase, "expired");
  assert.equal(quiet.reason, "budget-exhausted");
});

test("the hard ceiling stops even a permanently busy run", () => {
  const policy = resolveTurnBudgetPolicy(100_000, ROOMY_OUTER);
  const verdict = turnBudgetPhase({
    policy,
    startedAt: 0,
    now: 150_000,
    lastMeaningfulAt: 149_999,
    finalizeIssued: true,
  });
  assert.equal(verdict.phase, "expired");
  assert.equal(verdict.reason, "hard-ceiling");
});

test("the finalize window opens once, inside the reserve, before the deadline", () => {
  const policy = resolveTurnBudgetPolicy(200_000, { TUI_SIM_TURN_FINALIZE_RESERVE_MS: "40000" });
  assert.equal(policy.finalizeReserveMs, 40_000);
  const at = (now, finalizeIssued) =>
    turnBudgetPhase({ policy, startedAt: 0, now, lastMeaningfulAt: undefined, finalizeIssued });
  assert.equal(at(159_000, false).phase, "running");
  assert.equal(at(160_000, false).phase, "finalize");
  assert.equal(at(160_000, false).reason, "finalize-reserve");
  // Only once: after it has been issued the turn simply keeps running.
  assert.equal(at(160_000, true).phase, "running");
  // Expiry always wins over the finalize window.
  assert.equal(at(200_000, false).phase, "expired");
});

test("budget expiry AFTER a delivered answer is terminal, and reports as such", () => {
  const delivered = budgetExpiryDisposition({ answer: "Exact Answer: Abdisalam Ibrahim", reason: "hard-ceiling" });
  assert.equal(delivered.settled, true);
  assert.equal(delivered.why, "budget-exhausted-after-answer");
  assert.equal(delivered.answerDelivered, true);
  assert.equal(delivered.budgetReason, "hard-ceiling");
});

test("budget expiry with no answer is unchanged: not settled, why=timeout", () => {
  for (const answer of [undefined, "", "   \n\t "]) {
    const verdict = budgetExpiryDisposition({ answer });
    assert.equal(verdict.settled, false);
    assert.equal(verdict.why, "timeout");
    assert.equal(verdict.answerDelivered, false);
  }
});

test("the finalize nudge carries no task content and takes no arguments", () => {
  assert.equal(finalizePrompt.length, 0);
  assert.equal(finalizePrompt(), FINALIZE_PROMPT);
  assert.ok(!/\$\{|%s|\{\{/.test(FINALIZE_PROMPT));
});

test("regression: browsecomp-26 — 230s budget, answer delivered before the cut", () => {
  // Measured from the live campaign: the turn ran the full 230 000 ms budget and
  // the durable session store held a 424-character final answer that the
  // required BrowseComp oracle graded PASS. The old code hard-coded
  // settled=false here, which removed a correct attempt from BOTH the numerator
  // and the denominator.
  const policy = resolveTurnBudgetPolicy(230_000, ROOMY_OUTER);
  const expiry = turnBudgetPhase({ policy, startedAt: 0, now: 345_000, lastMeaningfulAt: 344_000 });
  assert.equal(expiry.phase, "expired");
  const disposition = budgetExpiryDisposition({
    answer: "Explanation: Abdisalam Ibrahim was born in Mogadishu, Somalia…\nExact Answer: Abdisalam Ibrahim",
    reason: expiry.reason,
  });
  assert.equal(disposition.settled, true);
  assert.equal(disposition.why, "budget-exhausted-after-answer");
});

test("the extension is capped ABSOLUTELY as well as proportionally", () => {
  // toolathlon runs at 1 800 000 ms. A 1.5× ceiling would hand it 15 extra
  // minutes of campaign clock for no reason; the absolute cap keeps the rescue
  // to the couple of minutes an answer actually needs to land.
  const long = resolveTurnBudgetPolicy(1_800_000, ROOMY_OUTER);
  assert.equal(long.ceilingMs, 1_800_000 + DEFAULT_MAX_EXTENSION_MS);
  // Short budgets are still governed by the factor, not the absolute cap.
  assert.equal(resolveTurnBudgetPolicy(120_000, ROOMY_OUTER).ceilingMs, 180_000);
  assert.equal(resolveTurnBudgetPolicy(230_000, ROOMY_OUTER).ceilingMs, 345_000);
  // The cap is configurable and can be disabled down to zero extension.
  assert.equal(resolveTurnBudgetPolicy(230_000, { ...ROOMY_OUTER, TUI_SIM_TURN_BUDGET_MAX_EXTENSION_MS: "0" }).ceilingMs, 230_000);
});

test("the ceiling never outlives the supervisor's kill timer", () => {
  // REGRESSION for a hazard this very change created: the runner's budget and
  // the supervisor's spawnSync timeout were two independent opinions about when
  // the turn dies. A runner planning past the kill timer is SIGKILLed mid-turn,
  // which destroys the capture and the JSON verdict — strictly worse than the
  // timeout it was trying to avoid.
  const declared = resolveTurnBudgetPolicy(230_000, { TUI_SIM_TURN_OUTER_BOUND_MS: "390000" });
  assert.equal(declared.ceilingMs, 345_000);
  assert.ok(declared.ceilingMs <= 390_000 - OUTER_BOUND_SAFETY_MS);

  // A tighter declared bound wins over the factor: no extension at all. The
  // clamp floors at the NOMINAL budget rather than going below it — shortening a
  // task's contracted budget would be a worse defect than not extending it, and
  // nominal is what the supervisor's own timer was sized from in the first place.
  const tight = resolveTurnBudgetPolicy(230_000, { TUI_SIM_TURN_OUTER_BOUND_MS: "240000" });
  assert.equal(tight.ceilingMs, 230_000);
  assert.equal(tight.ceilingMs, tight.nominalMs);

  // Nobody declared one: fall back to the historical 45 000 ms overhead contract
  // and stay inside it. (A supervisor process started before this change still
  // kills at nominal + 45 000.)
  const undeclared = resolveTurnBudgetPolicy(230_000, {});
  assert.equal(undeclared.ceilingMs, 230_000 + UNDECLARED_OUTER_EXTENSION_MS);
  assert.ok(undeclared.ceilingMs < 230_000 + 45_000);

  // The clamp can never drag the ceiling BELOW the nominal budget.
  assert.equal(resolveTurnBudgetPolicy(230_000, { TUI_SIM_TURN_OUTER_BOUND_MS: "1000" }).ceilingMs, 230_000);
});

// ---------------------------------------------------------------------------
// An ISSUED finalization must be given time to land.
//
// Live evidence (b2-nonterminal-rerun2, browsecomp-869, 230 000 ms budget):
//   06:22:31.554  turn_finalize_window     elapsedMs 190694, needsAnswer true
//   06:22:33.888  turn_finalize_requested  issued true
//   06:23:11.497  finish_requested         why "timeout", answerDelivered false
// The harness asked for a final answer and killed the turn 39 s later. A
// reasoning model composing that answer paints only a spinner, which
// progress-watch.mjs deliberately does NOT count as meaningful, so the progress
// extension cannot rescue it either.
// ---------------------------------------------------------------------------

test("an issued finalization gets its own bounded window before the turn is cut", () => {
  const policy = resolveTurnBudgetPolicy(230_000, ROOMY_OUTER);
  const startedAt = 0;
  const issuedAt = 190_900;
  // Without the grace this is expired: the progress deadline is the nominal
  // 230 000 ms and nothing meaningful has painted since 190 000 ms.
  const withoutGrace = turnBudgetPhase({
    policy, startedAt, now: 231_000, lastMeaningfulAt: 190_000, finalizeIssued: true,
  });
  assert.equal(withoutGrace.phase, "expired");
  const withGrace = turnBudgetPhase({
    policy, startedAt, now: 231_000, lastMeaningfulAt: 190_000, finalizeIssued: true, finalizeIssuedAt: issuedAt,
  });
  assert.equal(withGrace.phase, "running");
  assert.equal(withGrace.deadlineAt, issuedAt + DEFAULT_FINALIZE_GRACE_MS);
});

test("the finalization window is still clamped by the hard ceiling", () => {
  const policy = resolveTurnBudgetPolicy(230_000, ROOMY_OUTER);
  const ceilingAt = policy.ceilingMs;
  const phase = turnBudgetPhase({
    policy,
    startedAt: 0,
    now: ceilingAt + 1,
    lastMeaningfulAt: ceilingAt,
    finalizeIssued: true,
    // A nudge issued right at the ceiling cannot buy time past it.
    finalizeIssuedAt: ceilingAt,
  });
  assert.equal(phase.phase, "expired");
  assert.equal(phase.reason, "hard-ceiling");
});

test("finalization grace expiry is named distinctly from an ordinary budget expiry", () => {
  const policy = resolveTurnBudgetPolicy(230_000, ROOMY_OUTER);
  const issuedAt = 190_900;
  const phase = turnBudgetPhase({
    policy,
    startedAt: 0,
    now: issuedAt + DEFAULT_FINALIZE_GRACE_MS + 1,
    lastMeaningfulAt: 190_000,
    finalizeIssued: true,
    finalizeIssuedAt: issuedAt,
  });
  assert.equal(phase.phase, "expired");
  assert.equal(phase.reason, "finalize-grace-exhausted");
});

test("the finalization grace is configurable and cannot go negative", () => {
  assert.equal(resolveTurnBudgetPolicy(120_000, { [TURN_FINALIZE_GRACE_ENV]: "5000" }).finalizeGraceMs, 5_000);
  assert.equal(resolveTurnBudgetPolicy(120_000, { [TURN_FINALIZE_GRACE_ENV]: "-1" }).finalizeGraceMs, 0);
  assert.equal(resolveTurnBudgetPolicy(120_000, {}).finalizeGraceMs, DEFAULT_FINALIZE_GRACE_MS);
});

test("a turn that never issued a finalization is timed exactly as before", () => {
  const policy = resolveTurnBudgetPolicy(120_000, ROOMY_OUTER);
  const phase = turnBudgetPhase({
    policy, startedAt: 0, now: 120_001, lastMeaningfulAt: 60_000, finalizeIssued: true,
  });
  assert.equal(phase.phase, "expired");
  assert.equal(phase.reason, "budget-exhausted");
});
