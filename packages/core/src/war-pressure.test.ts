import { describe, expect, it } from "vitest";
import {
  OMEGA_WAR_PRESSURE_PROTOCOL,
  RuntimePressure,
  assessPressure,
  pressurePolicy,
  pressurePolicyForSignals,
  previewAfterCountermeasures,
  type PressureObserveInput,
  type PressureSignals,
} from "./war-pressure.js";

// A neutral, low-pressure baseline; each scenario overrides only what it needs.
function signals(overrides: Partial<PressureSignals>): PressureSignals {
  return {
    clockConsumed: 0.2,
    turnBudgetConsumed: 0.2,
    failureDensity: 0.1,
    novelty: 0.3,
    openScope: 0.3,
    blockers: 0.1,
    subGoalWinRate: 0.6,
    similarTaskSuccess: 0.6,
    progressSlope: 0.4,
    thrash: 0.05,
    remainingBudget: 0.8,
    relevantRecallHits: 0.5,
    relevantTools: 0.5,
    contextHeadroom: 0.8,
    repeatedIdenticalFailure: 0,
    complexity: 0.4,
    ...overrides,
  };
}

// === Scenario fixtures, calibrated against the TB failure taxonomy ===

// Early-stop ≈ uncontrollable repeated failure under threat. Clock is NOT the binding
// constraint — efficacy and controllability are. The naive model would (wrongly) escalate.
const EARLY_STOP = signals({
  failureDensity: 0.8,
  repeatedIdenticalFailure: 0.9,
  subGoalWinRate: 0.0,
  similarTaskSuccess: 0.1,
  progressSlope: 0.0,
  thrash: 0.3,
  novelty: 0.4,
  openScope: 0.5,
  blockers: 0.4,
  relevantRecallHits: 0.1,
  relevantTools: 0.1,
  remainingBudget: 0.6,
  contextHeadroom: 0.7,
  complexity: 0.6,
});

// Turn-cap ≈ demand overshoot: clock/budget nearly spent, scope wide, working-context saturated,
// but control is intact (progress was being made). The naive model would ALSO escalate.
const TURN_CAP = signals({
  clockConsumed: 0.95,
  turnBudgetConsumed: 0.95,
  openScope: 0.8,
  novelty: 0.5,
  blockers: 0.3,
  failureDensity: 0.4,
  subGoalWinRate: 0.5,
  similarTaskSuccess: 0.5,
  progressSlope: 0.3,
  thrash: 0.2,
  repeatedIdenticalFailure: 0.1,
  contextHeadroom: 0.2,
  relevantRecallHits: 0.3,
  relevantTools: 0.3,
  remainingBudget: 0.1,
  complexity: 0.5,
});

// Threat with control intact: demand > resource, but no repeated-identical-failure and
// context is fine. The right move is to reframe, not freeze and not choke.
const THREAT = signals({
  failureDensity: 0.5,
  novelty: 0.7,
  openScope: 0.7,
  blockers: 0.5,
  clockConsumed: 0.4,
  turnBudgetConsumed: 0.4,
  subGoalWinRate: 0.3,
  similarTaskSuccess: 0.3,
  progressSlope: 0.1,
  thrash: 0.2,
  repeatedIdenticalFailure: 0.1,
  contextHeadroom: 0.6,
  relevantRecallHits: 0.3,
  relevantTools: 0.4,
  remainingBudget: 0.5,
  complexity: 0.6,
});

// Genuine challenge: resources ≥ demand, left of the arousal peak, novelty/scope to explore.
const CHALLENGE = signals({
  failureDensity: 0.1,
  novelty: 0.6,
  openScope: 0.4,
  blockers: 0.1,
  clockConsumed: 0.2,
  turnBudgetConsumed: 0.2,
  subGoalWinRate: 0.8,
  similarTaskSuccess: 0.7,
  progressSlope: 0.6,
  thrash: 0.05,
  repeatedIdenticalFailure: 0,
  contextHeadroom: 0.8,
  relevantRecallHits: 0.6,
  relevantTools: 0.6,
  remainingBudget: 0.8,
  complexity: 0.4,
});

describe("omega-war-pressure/v1 — four-quadrant policy (psychology-grounded)", () => {
  it("freeze gate: uncontrollable repeated failure restores a LEVER, it does not escalate search", () => {
    const a = assessPressure(EARLY_STOP);
    expect(a.controllability).toBeLessThanOrEqual(0.25);
    expect(a.threat).toBe(true);

    const policy = pressurePolicy(a, EARLY_STOP);
    expect(policy.regime).toBe("freeze-break");
    // THE lever: change action class to install a new contingency.
    expect(policy.changeActionClass).toBe(true);
    // NOT escalation: single thread, no max exploration, no forging while frozen.
    expect(policy.parallelism).toBe(1);
    expect(policy.mobilized).toBe(false);
    expect(policy.forge).toBe(false);
    expect(policy.explorationBoost).toBeLessThanOrEqual(1.5);
  });

  it("choke guard: turn-cap overshoot de-arouses and compresses context, it does not broaden", () => {
    const a = assessPressure(TURN_CAP);
    expect(a.controllability).toBeGreaterThan(0.25); // control intact ⇒ not freeze
    expect(a.contextPressure).toBeGreaterThanOrEqual(0.6);

    const policy = pressurePolicy(a, TURN_CAP);
    expect(policy.regime).toBe("choke-guard");
    expect(policy.deArouse).toBe(true);
    expect(policy.compressContext).toBe(true);
    expect(policy.parallelism).toBe(1);
    expect(policy.mobilized).toBe(false);
    expect(policy.explorationBoost).toBeLessThanOrEqual(1);
  });

  it("threat-reframe: threat with control intact decomposes + forges, focused on one thread (not fan-out)", () => {
    const a = assessPressure(THREAT);
    expect(a.threat).toBe(true);
    expect(a.controllability).toBeGreaterThan(0.25);
    expect(a.contextPressure).toBeLessThan(0.6);

    const policy = pressurePolicy(a, THREAT);
    expect(policy.regime).toBe("threat-reframe");
    expect(policy.decomposeToSubGoal).toBe(true);
    expect(policy.forge).toBe(true); // recall/forge to raise resource
    expect(policy.focusSingleThread).toBe(true);
    expect(policy.parallelism).toBe(1); // NOT fanned out
    expect(policy.mobilized).toBe(false);
  });

  it("challenge-broaden: resources + headroom is the ONLY regime that mobilizes and broadens", () => {
    const a = assessPressure(CHALLENGE);
    expect(a.appraisal).toBeGreaterThanOrEqual(0);
    expect(a.overshoot).toBeLessThanOrEqual(0.02);

    const policy = pressurePolicy(a, CHALLENGE);
    expect(policy.regime).toBe("challenge-broaden");
    expect(policy.explorationBoost).toBeGreaterThan(1);
    expect(policy.parallelism).toBeGreaterThan(1);
    expect(policy.forge).toBe(true);
    expect(policy.focusSingleThread).toBe(false);
  });

  it("CALIBRATION: early-stop and turn-cap demand OPPOSITE fixes — the naive monotone model gets one wrong", () => {
    const freeze = pressurePolicyForSignals(EARLY_STOP);
    const choke = pressurePolicyForSignals(TURN_CAP);
    const challenge = pressurePolicyForSignals(CHALLENGE);

    // Different regimes for the two co-dominant TB failure clusters.
    expect(freeze.regime).toBe("freeze-break");
    expect(choke.regime).toBe("choke-guard");

    // OPPOSITE signature levers: freeze changes action class; choke compresses context.
    expect(freeze.changeActionClass).toBe(true);
    expect(choke.changeActionClass).toBe(false);
    expect(choke.compressContext).toBe(true);
    expect(freeze.compressContext).toBe(false);

    // The naive "more failure/clock ⇒ escalate everything" prediction is FALSE here:
    // neither high-pressure failure cluster mobilizes; only genuine challenge does.
    expect(freeze.mobilized).toBe(false);
    expect(choke.mobilized).toBe(false);
    expect(freeze.parallelism).toBe(1);
    expect(choke.parallelism).toBe(1);
    expect(challenge.mobilized).toBe(true);
    expect(challenge.parallelism).toBeGreaterThan(freeze.parallelism);
  });

  it("antecedent reappraisal (Gross): restoring controllability flips freeze off on the re-run", () => {
    const preview = previewAfterCountermeasures(EARLY_STOP);
    expect(preview.before.regime).toBe("freeze-break");
    expect(preview.applied).toContain("restore-controllability");
    // After changing action class the same-action⇒same-failure loop is broken, controllability
    // recovers, and the policy is no longer a freeze — the transform changed the SIGNALS.
    expect(preview.signalsAfter.repeatedIdenticalFailure).toBe(0);
    expect(assessPressure(preview.signalsAfter).controllability).toBeGreaterThan(0.25);
    expect(preview.after.regime).not.toBe("freeze-break");
  });

  it("steady: a healthy run with little to explore stays in exploit mode (no escalation)", () => {
    const policy = pressurePolicyForSignals(signals({}));
    expect(policy.regime).toBe("steady");
    expect(policy.explorationBoost).toBe(1);
    expect(policy.parallelism).toBe(1);
    expect(policy.mobilized).toBe(false);
    expect(policy.changeActionClass).toBe(false);
    expect(policy.compressContext).toBe(false);
  });
});

describe("RuntimePressure — live adapter erodes controllability into the freeze gate", () => {
  function turn(overrides: Partial<PressureObserveInput>): PressureObserveInput {
    return {
      failed: false,
      progressDelta: 0.6,
      clockConsumed: 0.2,
      turnBudgetConsumed: 0.2,
      remainingBudget: 0.8,
      contextHeadroom: 0.8,
      novelty: 0.4,
      openScope: 0.4,
      blockers: 0.2,
      relevantRecallHits: 0.2,
      relevantTools: 0.2,
      similarTaskSuccess: 0.2,
      complexity: 0.6,
      ...overrides,
    };
  }

  it("repeated same-action failures (not raw failure count) drive the freeze gate", () => {
    const pressure = new RuntimePressure({ recentWindow: 5 });
    let last = pressure.observeTurn(turn({ failed: false, progressDelta: 0.5 }));
    expect(last.protocol).toBe(OMEGA_WAR_PRESSURE_PROTOCOL);

    // Same action class fails over and over: controllability must collapse and freeze fire.
    for (let i = 0; i < 4; i += 1) {
      last = pressure.observeTurn(
        turn({ failed: true, repeatedAction: true, progressDelta: 0, relevantTools: 0.1, relevantRecallHits: 0.1 })
      );
    }
    expect(last.assessment.controllability).toBeLessThanOrEqual(0.25);
    expect(last.policy.regime).toBe("freeze-break");
    expect(last.policy.changeActionClass).toBe(true);
    expect(last.countermeasures.some((c) => c.kind === "restore-controllability")).toBe(true);
  });

  it("a healthy progressing run never leaves steady/challenge — it does not invent pressure", () => {
    const pressure = new RuntimePressure({ recentWindow: 5 });
    const regimes = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const r = pressure.observeTurn(turn({ failed: false, progressDelta: 0.7, novelty: 0.2, openScope: 0.2 }));
      regimes.add(r.policy.regime);
    }
    expect([...regimes].every((r) => r === "steady" || r === "challenge-broaden")).toBe(true);
  });
});
