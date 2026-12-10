/**
 * Pressure component (`omega-war-pressure/v1`).
 *
 * Fast, within-task adaptation under threat — the mechanism that lets a system
 * reorganize in one crisis instead of across generations. The naive model was
 * `escalate(exploration) ∝ failures × clock_drain`: monotone "more failure ⇒ explore
 * harder." Human-performance research says that is wrong (see
 * the pressure-psychology literature). The same high-pressure signals demand
 * OPPOSITE responses depending on appraisal, controllability, and arousal vs the
 * task-complexity-dependent optimum:
 *
 *   - uncontrollable repeated failure → restore a lever (change action class), NOT more search
 *   - working-context saturation / arousal overshoot → protect WM (de-arouse, compress), NOT escalate
 *   - threat with control intact → reframe: decompose to a winnable sub-goal + forge/recall, focus ONE thread
 *   - genuine challenge with headroom → THIS is where you broaden, forge, raise risk, mobilize
 *
 * Grounded in Yerkes–Dodson (inverted-U, lower optimum for hard tasks), Lazarus–Folkman /
 * Blascovich (challenge vs threat = resource − demand), Staw threat-rigidity, Fredrickson
 * broaden-and-build, Amabile (time pressure narrows to one mission), Beilock (protect WM),
 * Maier–Seligman (controllability inhibits freeze), Bandura (efficacy), Gross (antecedent
 * reappraisal — change the signals, then re-run).
 *
 * Everything here is deterministic and default-OFF: callers opt in by reading the policy.
 */

export const OMEGA_WAR_PRESSURE_PROTOCOL = "omega-war-pressure/v1" as const;

// Regime decision thresholds (free params; calibrated against the TB failure taxonomy).
const THREAT_APPRAISAL = 0; // appraisal = resource − demand; < 0 ⇒ threat
const FREEZE_CONTROLLABILITY_MAX = 0.25; // controllability at/below this under threat ⇒ freeze
const CHOKE_CONTEXT_PRESSURE = 0.6; // working-context saturation that trips the choke guard
const CHOKE_OVERSHOOT = 0.2; // arousal-above-optimum that trips the choke guard
const OVERSHOOT_EPS = 0.02; // arousal at/below optimum + this ⇒ "left of peak"
const CHALLENGE_ROOM_MIN = 0.12; // headroom below the optimum needed to justify broadening
const CHALLENGE_NOVELTY_MIN = 0.4;
const CHALLENGE_OPEN_SCOPE_MIN = 0.5;

// Inverted-U optimum endpoints: harder/novel tasks peak at LOWER arousal (Yerkes–Dodson).
const AROUSAL_OPTIMUM_HIGH = 0.75;
const AROUSAL_OPTIMUM_LOW = 0.35;

export type PressureRegime =
  | "steady"
  | "challenge-broaden"
  | "threat-reframe"
  | "choke-guard"
  | "freeze-break";

/**
 * Live run signals. NOT just failure-rate — appraisal needs both demand and resource,
 * and the freeze gate needs controllability (which a pure failure count cannot express).
 */
export interface PressureSignals {
  // demand drivers
  readonly clockConsumed: number; // time budget consumed [0,1]
  readonly turnBudgetConsumed: number; // turn budget consumed [0,1]
  readonly failureDensity: number; // recent failure rate [0,1]
  readonly novelty: number; // task unfamiliarity [0,1]
  readonly openScope: number; // breadth of unfinished work [0,1]
  readonly blockers: number; // hard blockers in the way [0,1]
  // resource drivers
  readonly subGoalWinRate: number; // recent sub-goal success [0,1] (efficacy)
  readonly similarTaskSuccess: number; // prior similar-task mastery [0,1] (efficacy)
  readonly progressSlope: number; // useful progress per recent turn [0,1] (efficacy + control)
  readonly thrash: number; // wasted oscillation [0,1] (lowers efficacy)
  readonly remainingBudget: number; // budget still available [0,1]
  readonly relevantRecallHits: number; // memory that bears on the task [0,1]
  readonly relevantTools: number; // tools/skills available [0,1]
  readonly contextHeadroom: number; // working-context room left [0,1] (1 = lots)
  // controllability + arousal shape
  readonly repeatedIdenticalFailure: number; // same action ⇒ same failure [0,1] (kills controllability)
  readonly complexity: number; // task complexity [0,1] (lowers the arousal optimum)
}

export interface PressureAssessment {
  readonly demand: number; // [0,1]
  readonly resource: number; // [0,1]
  readonly efficacy: number; // [0,1]
  readonly controllability: number; // [0,1]
  readonly appraisal: number; // resource − demand ∈ [−1,1]
  readonly arousal: number; // valence-neutral activation [0,1]
  readonly arousalOptimum: number; // complexity-dependent peak [0,1]
  readonly overshoot: number; // max(0, arousal − optimum)
  readonly leftOfPeakRoom: number; // max(0, optimum − arousal)
  readonly contextPressure: number; // 1 − contextHeadroom
  readonly threat: boolean; // appraisal < THREAT_APPRAISAL
}

/**
 * The action-space the policy actually changes. Each regime sets a DIFFERENT profile —
 * this is not a single monotone ramp. `explorationBoost` is a multiplier (1 = neutral).
 */
export interface PressurePolicy {
  readonly regime: PressureRegime;
  readonly explorationBoost: number; // <1 narrows, >1 broadens
  readonly forge: boolean; // may forge a new tool this regime
  readonly riskTolerance: number; // [0,1]
  readonly parallelism: number; // concurrent threads (>1 only when broadening)
  readonly deArouse: boolean; // shed parallel threads / lower activation
  readonly compressContext: boolean; // reclaim working-context budget
  readonly decomposeToSubGoal: boolean; // narrow to one winnable sub-goal
  readonly changeActionClass: boolean; // try a NEW class of action (restore a lever)
  readonly focusSingleThread: boolean; // pour effort into one thread ("on a mission")
  readonly monitorRoutines: boolean; // false ⇒ stop re-deriving working routines
  readonly mobilized: boolean; // all-in broadening (challenge only)
  readonly rationale: string;
}

export type CountermeasureKind =
  | "restore-controllability"
  | "de-arouse"
  | "compress-context"
  | "reappraise";

export interface Countermeasure {
  readonly kind: CountermeasureKind;
  readonly trigger: string;
  readonly transform: string;
  readonly rationale: string;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function weighted(pairs: ReadonlyArray<readonly [number, number]>): number {
  let sum = 0;
  for (const [w, v] of pairs) sum += w * clamp01(v);
  return clamp01(sum);
}

function computeEfficacy(s: PressureSignals): number {
  // σ-like saturating combination; thrash subtracts. Baseline lift keeps neutral inputs mid.
  return clamp01(
    0.4 * clamp01(s.subGoalWinRate) +
      0.25 * clamp01(s.similarTaskSuccess) +
      0.25 * clamp01(s.progressSlope) -
      0.3 * clamp01(s.thrash) +
      0.15
  );
}

/**
 * Map live signals to the appraisal/arousal/controllability assessment. Pure.
 */
export function assessPressure(signals: PressureSignals): PressureAssessment {
  const efficacy = computeEfficacy(signals);

  const demand = weighted([
    [0.18, signals.clockConsumed],
    [0.18, signals.turnBudgetConsumed],
    [0.22, signals.failureDensity],
    [0.12, signals.novelty],
    [0.15, signals.openScope],
    [0.15, signals.blockers],
  ]);

  const resource = weighted([
    [0.34, efficacy],
    [0.18, signals.remainingBudget],
    [0.18, signals.relevantRecallHits],
    [0.16, signals.relevantTools],
    [0.14, signals.contextHeadroom],
  ]);

  // Controllability: same-action⇒same-failure drives it to zero (Maier–Seligman);
  // a positive progress slope is evidence of an action↔outcome contingency.
  const controllability = clamp01(
    0.5 + 0.5 * clamp01(signals.progressSlope) - clamp01(signals.repeatedIdenticalFailure)
  );

  const appraisal = round4(resource - demand);

  // Valence-neutral activation.
  const arousal = clamp01(
    0.45 * demand +
      0.3 * clamp01(signals.failureDensity) +
      0.15 * clamp01(signals.clockConsumed) +
      0.1 * (1 - clamp01(signals.contextHeadroom))
  );
  const arousalOptimum = round4(
    AROUSAL_OPTIMUM_HIGH - (AROUSAL_OPTIMUM_HIGH - AROUSAL_OPTIMUM_LOW) * clamp01(signals.complexity)
  );
  const overshoot = round4(Math.max(0, arousal - arousalOptimum));
  const leftOfPeakRoom = round4(Math.max(0, arousalOptimum - arousal));
  const contextPressure = round4(1 - clamp01(signals.contextHeadroom));

  return {
    demand: round4(demand),
    resource: round4(resource),
    efficacy: round4(efficacy),
    controllability: round4(controllability),
    appraisal,
    arousal: round4(arousal),
    arousalOptimum,
    overshoot,
    leftOfPeakRoom,
    contextPressure,
    threat: appraisal < THREAT_APPRAISAL,
  };
}

function broadenGain(a: PressureAssessment, s: PressureSignals): number {
  // How aggressively to broaden when in the challenge regime: scales with appraisal,
  // headroom below the arousal peak, available novelty/scope, and efficacy.
  const roomTerm = clamp01(a.leftOfPeakRoom / 0.4);
  const opportunity = clamp01(0.5 * clamp01(s.novelty) + 0.5 * clamp01(s.openScope));
  return clamp01(0.4 * clamp01(a.appraisal) + 0.3 * roomTerm + 0.2 * opportunity + 0.1 * a.efficacy);
}

const STEADY_POLICY: Omit<PressurePolicy, "rationale"> = {
  regime: "steady",
  explorationBoost: 1,
  forge: false,
  riskTolerance: 0.3,
  parallelism: 1,
  deArouse: false,
  compressContext: false,
  decomposeToSubGoal: false,
  changeActionClass: false,
  focusSingleThread: false,
  monitorRoutines: true,
  mobilized: false,
};

/**
 * The four-quadrant policy, checked in severity order. Pure.
 *
 * Order matters: freeze (uncontrollable) → choke (WM saturated / overshoot) →
 * threat-reframe (threat, control intact) → challenge (broaden) → steady.
 */
export function pressurePolicy(a: PressureAssessment, signals: PressureSignals): PressurePolicy {
  // 1. Freeze gate — uncontrollable failure under threat. Restore a LEVER, not more search.
  if (a.controllability <= FREEZE_CONTROLLABILITY_MAX && a.threat) {
    return {
      regime: "freeze-break",
      explorationBoost: 1.3, // one bounded broadening sweep to find a new contingency — NOT max
      forge: false, // don't forge while frozen; first establish a response that moves the outcome
      riskTolerance: 0.3,
      parallelism: 1,
      deArouse: true,
      compressContext: false,
      decomposeToSubGoal: false,
      changeActionClass: true, // THE lever: change the class of action
      focusSingleThread: true,
      monitorRoutines: false,
      mobilized: false,
      rationale:
        `freeze: controllability ${a.controllability.toFixed(2)} ≤ ${FREEZE_CONTROLLABILITY_MAX} under threat ` +
        `(appraisal ${a.appraisal.toFixed(2)}) — change action class to restore a contingency, not escalate search`,
    };
  }

  // 2. Choke guard — working-context saturation or arousal overshoot. Protect WM.
  if (a.contextPressure >= CHOKE_CONTEXT_PRESSURE || a.overshoot >= CHOKE_OVERSHOOT) {
    return {
      regime: "choke-guard",
      explorationBoost: 0.8, // narrow
      forge: false, // no new forging while WM-saturated
      riskTolerance: 0.2,
      parallelism: 1,
      deArouse: true,
      compressContext: true, // THE lever: reclaim context budget
      decomposeToSubGoal: true, // narrow to one winnable sub-goal under the draining clock (Amabile)
      changeActionClass: false,
      focusSingleThread: true,
      monitorRoutines: false, // stop re-deriving routines that already work (Beilock)
      mobilized: false,
      rationale:
        `choke: contextPressure ${a.contextPressure.toFixed(2)} / overshoot ${a.overshoot.toFixed(2)} ` +
        `— de-arouse + compress context, do not broaden`,
    };
  }

  // 3. Threat-rigidity reframe — threat with control intact. Reappraise threat→challenge.
  if (a.threat) {
    return {
      regime: "threat-reframe",
      explorationBoost: 0.9, // focused, NOT fanned out
      forge: true, // recall/forge a relevant tool to raise resource
      riskTolerance: 0.4,
      parallelism: 1, // one thread, on a mission
      deArouse: false,
      compressContext: false,
      decomposeToSubGoal: true, // THE lever: decompose to a winnable sub-goal (lowers demand)
      changeActionClass: false,
      focusSingleThread: true,
      monitorRoutines: true,
      mobilized: false,
      rationale:
        `threat-reframe: appraisal ${a.appraisal.toFixed(2)} < 0 with controllability ${a.controllability.toFixed(2)} ` +
        `intact — decompose to a winnable sub-goal + forge/recall, focus one thread`,
    };
  }

  // 4. Challenge / broaden — resources ≥ demand and left of the arousal peak. ESCALATE here.
  const leftOfPeak = a.overshoot <= OVERSHOOT_EPS;
  const worthBroadening =
    a.leftOfPeakRoom >= CHALLENGE_ROOM_MIN &&
    (signals.novelty >= CHALLENGE_NOVELTY_MIN || signals.openScope >= CHALLENGE_OPEN_SCOPE_MIN);
  if (a.appraisal >= THREAT_APPRAISAL && leftOfPeak && worthBroadening) {
    const gain = broadenGain(a, signals);
    const parallelism = 1 + Math.round(2 * gain);
    return {
      regime: "challenge-broaden",
      explorationBoost: round4(1 + 2 * gain),
      forge: true,
      riskTolerance: round4(0.5 + 0.4 * gain),
      parallelism,
      deArouse: false,
      compressContext: false,
      decomposeToSubGoal: false,
      changeActionClass: false,
      focusSingleThread: false, // fan out
      monitorRoutines: true,
      mobilized: parallelism >= 2, // committing >1 thread = mobilized (decentralized slack)
      rationale:
        `challenge: appraisal ${a.appraisal.toFixed(2)} ≥ 0, headroom ${a.leftOfPeakRoom.toFixed(2)} below peak ` +
        `— broaden (x${round4(1 + 2 * gain)}), forge, mobilize ${parallelism} threads`,
    };
  }

  // 5. Steady — healthy, exploit. No escalation warranted.
  return {
    ...STEADY_POLICY,
    rationale: `steady: appraisal ${a.appraisal.toFixed(2)}, arousal ${a.arousal.toFixed(2)} near optimum ${a.arousalOptimum.toFixed(2)} — exploit`,
  };
}

/** Convenience: signals → policy in one call. */
export function pressurePolicyForSignals(signals: PressureSignals): PressurePolicy {
  return pressurePolicy(assessPressure(signals), signals);
}

/**
 * Antecedent-focused countermeasures (Gross): change the SIGNALS, then re-run the policy.
 * Recommended before concluding "threat" or "freeze" is terminal.
 */
export function recommendCountermeasures(a: PressureAssessment): readonly Countermeasure[] {
  const out: Countermeasure[] = [];
  if (a.controllability <= FREEZE_CONTROLLABILITY_MAX) {
    out.push({
      kind: "restore-controllability",
      trigger: `controllability ${a.controllability.toFixed(2)} ≤ ${FREEZE_CONTROLLABILITY_MAX}`,
      transform: "try a new action class to break same-action⇒same-failure",
      rationale: "install a response→outcome contingency (Maier–Seligman) instead of trying harder",
    });
  }
  if (a.contextPressure >= CHOKE_CONTEXT_PRESSURE) {
    out.push({
      kind: "compress-context",
      trigger: `contextPressure ${a.contextPressure.toFixed(2)} ≥ ${CHOKE_CONTEXT_PRESSURE}`,
      transform: "summarize + drop stale context to reclaim working-memory budget",
      rationale: "protect WM so worry/monitoring stops consuming it (Beilock)",
    });
  }
  if (a.overshoot >= CHOKE_OVERSHOOT) {
    out.push({
      kind: "de-arouse",
      trigger: `overshoot ${a.overshoot.toFixed(2)} ≥ ${CHOKE_OVERSHOOT}`,
      transform: "shed parallel threads, lower activation toward the optimum",
      rationale: "right-of-peak arousal degrades performance (Yerkes–Dodson)",
    });
  }
  if (a.threat && a.controllability > FREEZE_CONTROLLABILITY_MAX) {
    out.push({
      kind: "reappraise",
      trigger: `appraisal ${a.appraisal.toFixed(2)} < 0 with control intact`,
      transform: "decompose to a winnable sub-goal (−demand) and recall/forge a tool (+resource)",
      rationale: "shift the resource−demand ratio so the situation appraises as challenge, not threat",
    });
  }
  return out;
}

/**
 * Apply a countermeasure's antecedent transform to the signals (deterministic model of
 * what changes once the agent acts on the recommendation), so the policy can be re-run.
 */
export function applyCountermeasure(signals: PressureSignals, kind: CountermeasureKind): PressureSignals {
  switch (kind) {
    case "restore-controllability":
      // Trying a new action class breaks the same-action⇒same-failure loop.
      return { ...signals, repeatedIdenticalFailure: 0, progressSlope: clamp01(signals.progressSlope + 0.2) };
    case "compress-context":
      return { ...signals, contextHeadroom: clamp01(signals.contextHeadroom + 0.4) };
    case "de-arouse":
      return { ...signals, openScope: clamp01(signals.openScope - 0.2), failureDensity: clamp01(signals.failureDensity - 0.1) };
    case "reappraise":
      // Decompose lowers demand (open scope), forge/recall raises resource (tools, recall).
      return {
        ...signals,
        openScope: clamp01(signals.openScope - 0.3),
        relevantTools: clamp01(signals.relevantTools + 0.25),
        relevantRecallHits: clamp01(signals.relevantRecallHits + 0.2),
      };
    default:
      return signals;
  }
}

/**
 * Preview the policy after applying all recommended countermeasures once — antecedent-focused
 * (Gross): the policy is re-run on the transformed signals, not on the original threat reading.
 */
export function previewAfterCountermeasures(signals: PressureSignals): {
  readonly before: PressurePolicy;
  readonly applied: readonly CountermeasureKind[];
  readonly after: PressurePolicy;
  readonly signalsAfter: PressureSignals;
} {
  const before = pressurePolicyForSignals(signals);
  const recommended = recommendCountermeasures(assessPressure(signals));
  let working = signals;
  const applied: CountermeasureKind[] = [];
  for (const cm of recommended) {
    working = applyCountermeasure(working, cm.kind);
    applied.push(cm.kind);
  }
  return { before, applied, after: pressurePolicyForSignals(working), signalsAfter: working };
}

/** Options for `new RuntimePressure(options)`, the component behind `OmegaRuntimeOptions.pressure`. */
export interface RuntimePressureOptions {
  /**
   * How many recent turns the failure rate and progress trend are measured over.
   *
   * @default 5
   */
  readonly recentWindow?: number;
  /**
   * A `progressDelta` at or below this counts as little progress.
   *
   * @default 0.05
   */
  readonly lowProgressThreshold?: number;
}

/** One finished turn's signals for `RuntimePressure.observeTurn`. Every number is a fraction from 0 to 1. */
export interface PressureObserveInput {
  /** Whether the turn failed. */
  readonly failed: boolean;
  /** How much useful progress the turn made, from 0 (none) to 1. */
  readonly progressDelta: number; // [0,1]
  /** Same action class as last turn (drives repeated-identical-failure when it also failed). */
  readonly repeatedAction?: boolean;
  /** How much of the time budget is used. */
  readonly clockConsumed: number;
  /** How much of the turn budget is used. */
  readonly turnBudgetConsumed: number;
  /** How much budget is left. */
  readonly remainingBudget: number;
  /** How much room is left in the working context (1 means plenty). */
  readonly contextHeadroom: number;
  /** How unfamiliar the task is. */
  readonly novelty: number;
  /** How much unfinished work remains open. */
  readonly openScope: number;
  /** How much hard blockers stand in the way. */
  readonly blockers: number;
  /** How much recalled memory bears on the task. */
  readonly relevantRecallHits: number;
  /** How well the available tools and skills fit the task. */
  readonly relevantTools: number;
  /** How well the agent has done on similar tasks before. */
  readonly similarTaskSuccess: number;
  /** How complex the task is; higher complexity lowers the ideal level of urgency. */
  readonly complexity: number;
}

export interface PressureObserveResult {
  readonly protocol: typeof OMEGA_WAR_PRESSURE_PROTOCOL;
  readonly ticks: number;
  readonly signals: PressureSignals;
  readonly assessment: PressureAssessment;
  readonly policy: PressurePolicy;
  readonly countermeasures: readonly Countermeasure[];
}

/**
 * Runtime adapter: feed one completed turn per call; it maintains recent failure density,
 * progress slope, low-progress streak, and same-action-failure state, then derives the
 * full signal vector and runs the four-quadrant policy. Apply result.policy to the next turn.
 */
export class RuntimePressure {
  private readonly recentWindow: number;
  private readonly lowProgressThreshold: number;
  private readonly recentFailures: boolean[] = [];
  private readonly recentProgress: number[] = [];
  private _ticks = 0;
  private _repeatedIdenticalFailure = 0;
  private _consecutiveSameFailures = 0;

  constructor(options: RuntimePressureOptions = {}) {
    this.recentWindow = Math.max(1, Math.floor(options.recentWindow ?? 5));
    this.lowProgressThreshold = clamp01(options.lowProgressThreshold ?? 0.05);
  }

  get ticks(): number {
    return this._ticks;
  }

  observeTurn(input: PressureObserveInput): PressureObserveResult {
    this._ticks += 1;

    this.recentFailures.push(input.failed);
    while (this.recentFailures.length > this.recentWindow) this.recentFailures.shift();
    const progress = clamp01(input.progressDelta);
    this.recentProgress.push(progress);
    while (this.recentProgress.length > this.recentWindow) this.recentProgress.shift();

    // Same action that failed again ⇒ controllability erodes; a non-repeat or any progress resets it.
    if (input.failed && input.repeatedAction === true) {
      this._consecutiveSameFailures += 1;
    } else {
      this._consecutiveSameFailures = 0;
    }
    this._repeatedIdenticalFailure = clamp01(this._consecutiveSameFailures / 3);

    const failureDensity =
      this.recentFailures.filter(Boolean).length / this.recentFailures.length;
    const progressSlope =
      this.recentProgress.reduce((sum, p) => sum + p, 0) / this.recentProgress.length;
    const subGoalWinRate =
      this.recentProgress.filter((p) => p > this.lowProgressThreshold).length /
      this.recentProgress.length;
    const thrash = input.failed && input.repeatedAction === true ? clamp01(this._repeatedIdenticalFailure) : 0;

    const signals: PressureSignals = {
      clockConsumed: clamp01(input.clockConsumed),
      turnBudgetConsumed: clamp01(input.turnBudgetConsumed),
      failureDensity: round4(failureDensity),
      novelty: clamp01(input.novelty),
      openScope: clamp01(input.openScope),
      blockers: clamp01(input.blockers),
      subGoalWinRate: round4(subGoalWinRate),
      similarTaskSuccess: clamp01(input.similarTaskSuccess),
      progressSlope: round4(progressSlope),
      thrash,
      remainingBudget: clamp01(input.remainingBudget),
      relevantRecallHits: clamp01(input.relevantRecallHits),
      relevantTools: clamp01(input.relevantTools),
      contextHeadroom: clamp01(input.contextHeadroom),
      repeatedIdenticalFailure: round4(this._repeatedIdenticalFailure),
      complexity: clamp01(input.complexity),
    };

    const assessment = assessPressure(signals);
    return {
      protocol: OMEGA_WAR_PRESSURE_PROTOCOL,
      ticks: this._ticks,
      signals,
      assessment,
      policy: pressurePolicy(assessment, signals),
      countermeasures: recommendCountermeasures(assessment),
    };
  }
}
