/**
 * ============================================================================
 * ORGAN 7 — pressure-policy  (`omega-pressure-policy/v1`)
 * A NON-monotone, psychology-grounded regime switch for within-task adaptation
 * under pressure. Pure module: imported by the org, the TB2 bridge, and ANY
 * society. No benchmark/bridge glue inside.
 * ============================================================================
 *
 * GROUNDING HEADER
 * ----------------
 * GITA (principle): (principle) — Karma-yoga / samatvam.
 *   2.47  "karmaṇy-evādhikāras te mā phaleṣu kadāchana" — you have authority over
 *         the ACTION alone, never over its fruits. Decouple the controllable
 *         (the action) from the uncontrollable (the outcome).
 *   2.48  "siddhy-asiddhyoḥ samo bhūtvā samatvaṁ yoga uchyate" — established in
 *         yoga, act EVEN-MINDED in success and failure; this equanimity IS yoga.
 *   the student's collapse on the battlefield (viṣāda, ch.1 — "drop the bow") is the
 *   FREEZE regime: the threat appraisal of the fruits triggers the dominant
 *   threat-rigidity response. the teacher prescription is not "try harder" but
 *   antecedent reappraisal: change WHAT you attend to (action, not fruit), which
 *   lowers the threat appraisal so arousal returns toward the optimum. samatvam
 *   = refusing the monotone "more failure ⇒ panic harder" reflex.
 * grounding: iterative refinement (iterative refinement) — productive output lives only
 *   in a BOUNDED, BALANCED, SUPPORTED band of opposed tension (Devas/Asuras pull
 *   Vasuki). Too little pull ⇒ nothing churns (apathy / under-arousal); too much ⇒
 *   Vasuki breaks / Mandara sinks (collapse). Kurma bears the overshoot from below
 *   = the choke-guard. poison (a regression) (poison) surfaces BEFORE improvement = thrash/
 *   confident-wrong must be CONTAINED, not escalated through. Peak output is in a
 *   guarded band, never at the monotone maximum.
 *
 * THE FORMAL LAW (the inverted-U made mechanistic, 1908→2013):
 *   Performance P(a) is CONCAVE in arousal a (single interior peak), and the
 *   optimal arousal a* DECREASES with task complexity c. The optimum is INTERIOR
 *   (not "max effort") because the cost of control is CONVEX (EVC). The mechanism
 *   that PRODUCES the concave curve is sigmoidal gain modulation of signal-to-
 *   noise (Servan-Schreiber–Printz–Cohen) — it is a theorem about logistic gain,
 *   not a tuned curve. The control law over that gain is a regime SWITCH (phasic
 *   exploit / tonic explore), driven by estimated utility & controllability — NOT
 *   a scalar failure-count ramp. The four corrective regimes are the cross-product
 *   of appraisal-sign (challenge/threat = resource−demand, Lazarus-Folkman) ×
 *   controllability (Maier-Seligman freeze gate) × arousal-vs-optimum (choke
 *   guard), which is exhaustive over the (appraisal, controllability, arousal)
 *   state space. Under same-action⇒same-failure the action↔outcome contingency
 *   →0, so the correct response is to INSTALL A NEW CONTINGENCY (change action
 *   class), provably distinct from escalating the same action.
 *
 * KEY PAPERS:
 *   - Yerkes RM & Dodson JD (1908). The relation of strength of stimulus to
 *     rapidity of habit-formation. J. Comp. Neurol. & Psych. 18:459-482 — the
 *     inverted-U and its complexity-dependent optimum.
 *   - Servan-Schreiber D, Printz H & Cohen JD (1990). A network model of
 *     catecholamine effects: gain, signal-to-noise ratio, and behavior.
 *     Science 249:892-895 — the inverted-U DERIVED from sigmoidal gain→SNR.
 *   - Aston-Jones G & Cohen JD (2005). Adaptive gain and optimal performance of
 *     LC-NE. Annu. Rev. Neurosci. 28:403-450 — phasic(exploit)/tonic(explore)
 *     regime switch (justifies non-monotone, not a ramp).
 *   - Lazarus RS & Folkman S (1984). Stress, Appraisal, and Coping —
 *     stress = demand-vs-resource appraisal.
 *   - Shenhav A, Botvinick MM & Cohen JD (2013). The expected value of control.
 *     Neuron 79:217-240 — EVC = payoff − CONVEX cost ⇒ optimum is INTERIOR,
 *     proving max-effort is wrong.
 *   - Maier SF & Seligman MEP (2016). Learned helplessness at fifty.
 *     Psych. Review 123:349-367 — controllability gating ⇒ change action class.
 *   (also: Easterbrook 1959 cue-utilization; Staw et al. 1981 threat-rigidity;
 *    Fredrickson 2001 broaden-and-build; Amabile et al. 2002 time-pressure;
 *    Beilock & Carr 2005 choking/WM; Gross 1998 antecedent reappraisal; Bandura
 *    1977/1997 self-efficacy; Csikszentmihalyi 1975/1990 flow channel.)
 *
 * DETERMINISTIC CORE: 100% of the assessment, the quadrant/regime selection, and
 *   every parameter value (explorationBoost, parallelism, riskTolerance, forge,
 *   the levers) are computed deterministically from numeric signals — there is NO
 *   model token in the decision. The ONLY thing that touches a prompt is the
 *   `directive` STRING the chosen regime injects into the next-turn prompt so the
 *   model EXECUTES the regime rather than choosing the pressure response by
 *   prompt-luck. This is the anti-theater bar: the organ changes the ACTION-SPACE
 *   (parallelism, risk, forge-availability, exploration multiplier) AND the prompt.
 *
 * NON-MONOTONICITY (load-bearing): the two co-dominant failure clusters — early-
 *   stop (low controllability ⇒ FREEZE ⇒ change action class) and turn-cap
 *   exhaustion (overshoot ⇒ CHOKE ⇒ compress + decompose) — demand OPPOSITE
 *   directives. A monotone "more failure ⇒ explore harder" model necessarily gets
 *   at least one wrong. The self-test below proves freeze and choke produce
 *   opposite directives and that a mid-arousal healthy state produces no switch.
 *
 * Extraction source: packages/core/src/war-pressure.ts (shipped, deterministic,
 *   default-OFF) — re-exported here as a clean, single-arg-policy organ.
 */

export const OMEGA_PRESSURE_POLICY_PROTOCOL = "omega-pressure-policy/v1";

// ── Regime decision thresholds (free params; calibrated vs the TB failure taxonomy) ──
const THREAT_APPRAISAL = 0; // appraisal = resource − demand; < 0 ⇒ threat
const FREEZE_CONTROLLABILITY_MAX = 0.25; // controllability ≤ this under threat ⇒ freeze
const CHOKE_CONTEXT_PRESSURE = 0.6; // working-context saturation that trips the choke guard
const CHOKE_OVERSHOOT = 0.2; // arousal-above-optimum that trips the choke guard
const OVERSHOOT_EPS = 0.02; // arousal at/below optimum + this ⇒ "left of peak"
const CHALLENGE_ROOM_MIN = 0.12; // headroom below the optimum to justify broadening
const CHALLENGE_NOVELTY_MIN = 0.4;
const CHALLENGE_OPEN_SCOPE_MIN = 0.5;
// Inverted-U optimum endpoints: harder/novel tasks peak at LOWER arousal (Yerkes–Dodson).
const AROUSAL_OPTIMUM_HIGH = 0.75;
const AROUSAL_OPTIMUM_LOW = 0.35;

// ── deterministic helpers ──
function clamp01(n) {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}
function round4(n) {
  return Number(n.toFixed(4));
}
function weighted(pairs) {
  let sum = 0;
  for (const [w, v] of pairs) sum += w * clamp01(v);
  return clamp01(sum);
}
function num(v, dflt = 0) {
  return Number.isFinite(v) ? v : dflt;
}

function computeEfficacy(s) {
  // σ-like saturating combination (Bandura); thrash subtracts; baseline lift keeps neutral mid.
  return clamp01(
    0.4 * clamp01(s.subGoalWinRate) +
      0.25 * clamp01(s.similarTaskSuccess) +
      0.25 * clamp01(s.progressSlope) -
      0.3 * clamp01(s.thrash) +
      0.15,
  );
}

/**
 * assessPressure(signals) → assessment (carries `quadrant`).
 *
 * Maps live numeric signals to the appraisal / arousal / controllability state
 * and labels the FOUR-QUADRANT psychology. Pure & deterministic — no model.
 *
 * `quadrant` ∈ {"freeze","choke","threat","challenge","steady"} is the cross-
 * product of appraisal-sign × controllability × arousal-vs-optimum, in the same
 * severity order the policy resolves. The assessment also re-carries the two raw
 * signals the broaden gate needs (novelty, openScope) so `pressurePolicy` is a
 * pure single-arg function of the assessment.
 */
export function assessPressure(signals) {
  const s = signals ?? {};
  const efficacy = computeEfficacy(s);
  const demand = weighted([
    [0.18, s.clockConsumed],
    [0.18, s.turnBudgetConsumed],
    [0.22, s.failureDensity],
    [0.12, s.novelty],
    [0.15, s.openScope],
    [0.15, s.blockers],
  ]);
  const resource = weighted([
    [0.34, efficacy],
    [0.18, s.remainingBudget],
    [0.18, s.relevantRecallHits],
    [0.16, s.relevantTools],
    [0.14, s.contextHeadroom],
  ]);
  // Controllability: same-action⇒same-failure drives it to 0 (Maier–Seligman);
  // a positive progress slope is evidence of an action↔outcome contingency.
  const controllability = clamp01(
    0.5 + 0.5 * clamp01(s.progressSlope) - clamp01(s.repeatedIdenticalFailure),
  );
  const appraisal = round4(resource - demand);
  // Valence-neutral activation.
  const arousal = clamp01(
    0.45 * demand +
      0.3 * clamp01(s.failureDensity) +
      0.15 * clamp01(s.clockConsumed) +
      0.1 * (1 - clamp01(s.contextHeadroom)),
  );
  const arousalOptimum = round4(
    AROUSAL_OPTIMUM_HIGH - (AROUSAL_OPTIMUM_HIGH - AROUSAL_OPTIMUM_LOW) * clamp01(s.complexity),
  );
  const overshoot = round4(Math.max(0, arousal - arousalOptimum));
  const leftOfPeakRoom = round4(Math.max(0, arousalOptimum - arousal));
  const contextPressure = round4(1 - clamp01(s.contextHeadroom));
  const threat = appraisal < THREAT_APPRAISAL;

  // The four-quadrant label, severity-ordered (matches the policy switch exactly).
  const novelty = clamp01(s.novelty);
  const openScope = clamp01(s.openScope);
  let quadrant;
  if (controllability <= FREEZE_CONTROLLABILITY_MAX && threat) {
    quadrant = "freeze";
  } else if (contextPressure >= CHOKE_CONTEXT_PRESSURE || overshoot >= CHOKE_OVERSHOOT) {
    quadrant = "choke";
  } else if (threat) {
    quadrant = "threat";
  } else if (
    appraisal >= THREAT_APPRAISAL &&
    overshoot <= OVERSHOOT_EPS &&
    leftOfPeakRoom >= CHALLENGE_ROOM_MIN &&
    (novelty >= CHALLENGE_NOVELTY_MIN || openScope >= CHALLENGE_OPEN_SCOPE_MIN)
  ) {
    quadrant = "challenge";
  } else {
    quadrant = "steady";
  }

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
    threat,
    quadrant,
    // raw signals the broaden gate needs, so pressurePolicy is pure single-arg:
    novelty,
    openScope,
  };
}

function broadenGain(a) {
  // How aggressively to broaden in the challenge regime: scales with appraisal,
  // headroom below the arousal peak, available novelty/scope, and efficacy.
  const roomTerm = clamp01(a.leftOfPeakRoom / 0.4);
  const opportunity = clamp01(0.5 * clamp01(a.novelty) + 0.5 * clamp01(a.openScope));
  return clamp01(0.4 * clamp01(a.appraisal) + 0.3 * roomTerm + 0.2 * opportunity + 0.1 * a.efficacy);
}

const STEADY_POLICY = {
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
 * pressurePolicy(assessment) → policy (carries `regimeSwitch` + `directive`).
 *
 * The four-quadrant policy, resolved in SEVERITY order. Pure & deterministic.
 *
 *   freeze-break → choke-guard → threat-reframe → challenge-broaden → steady
 *
 * Returns the full action-space policy PLUS:
 *   - regimeSwitch: the regime name (the switch the runtime should regime into).
 *   - directive:    the antecedent-focused STRING injected into the next-turn
 *                   prompt (the ONLY prompt-touching output; the verdict itself
 *                   is computed, never prompted).
 *
 * NON-MONOTONE BY CONSTRUCTION: freeze ⇒ CHANGE THE CLASS OF ACTION (broaden a
 * single sweep to install a new contingency); choke ⇒ COMPRESS + DECOMPOSE +
 * de-arouse (the OPPOSITE: narrow, protect WM). Not a ramp.
 */
export function pressurePolicy(a) {
  // 1. Freeze gate — uncontrollable failure under threat. Restore a LEVER, not more search.
  if (a.controllability <= FREEZE_CONTROLLABILITY_MAX && a.threat) {
    const directive =
      "[PRESSURE:freeze] Repeated identical failure with control lost — CHANGE THE CLASS OF ACTION " +
      "(a different method/tool/representation) to install a new response→outcome contingency. Do NOT " +
      "retry the same action harder or fan out a broad search.";
    return withSwitch({
      regime: "freeze-break",
      explorationBoost: 1.3, // ONE bounded broadening sweep to find a new contingency — NOT max
      forge: false, // don't forge while frozen; first establish a response that moves the outcome
      riskTolerance: 0.3,
      parallelism: 1,
      deArouse: true,
      compressContext: false,
      decomposeToSubGoal: false,
      changeActionClass: true, // THE lever
      focusSingleThread: true,
      monitorRoutines: false,
      mobilized: false,
      directive,
      rationale:
        `freeze: controllability ${a.controllability.toFixed(2)} ≤ ${FREEZE_CONTROLLABILITY_MAX} under threat ` +
        `(appraisal ${a.appraisal.toFixed(2)}) — change action class to restore a contingency, not escalate search`,
    });
  }
  // 2. Choke guard — working-context saturation or arousal overshoot. Protect WM.
  if (a.contextPressure >= CHOKE_CONTEXT_PRESSURE || a.overshoot >= CHOKE_OVERSHOOT) {
    const directive =
      "[PRESSURE:choke] Working context saturated / arousal past the optimum — COMPRESS context (summarize + " +
      "drop stale) and DECOMPOSE to one winnable sub-goal; stop re-deriving routines that already work. " +
      "Do NOT broaden or open new threads.";
    return withSwitch({
      regime: "choke-guard",
      explorationBoost: 0.8, // narrow
      forge: false, // no new forging while WM-saturated
      riskTolerance: 0.2,
      parallelism: 1,
      deArouse: true,
      compressContext: true, // THE lever: reclaim context budget
      decomposeToSubGoal: true, // narrow to one winnable sub-goal (Amabile)
      changeActionClass: false,
      focusSingleThread: true,
      monitorRoutines: false, // stop re-deriving routines that already work (Beilock)
      mobilized: false,
      directive,
      rationale:
        `choke: contextPressure ${a.contextPressure.toFixed(2)} / overshoot ${a.overshoot.toFixed(2)} ` +
        `— de-arouse + compress context, do not broaden`,
    });
  }
  // 3. Threat-rigidity reframe — threat with control intact. Reappraise threat→challenge.
  if (a.threat) {
    const directive =
      "[PRESSURE:threat] Under threat but control intact — REAPPRAISE: decompose to a winnable sub-goal " +
      "(lower demand) and recall/forge a relevant tool (raise resource); focus ONE thread on the mission.";
    return withSwitch({
      regime: "threat-reframe",
      explorationBoost: 0.9, // focused, NOT fanned out
      forge: true, // recall/forge a relevant tool to raise resource
      riskTolerance: 0.4,
      parallelism: 1,
      deArouse: false,
      compressContext: false,
      decomposeToSubGoal: true, // THE lever: decompose to a winnable sub-goal (lowers demand)
      changeActionClass: false,
      focusSingleThread: true,
      monitorRoutines: true,
      mobilized: false,
      directive,
      rationale:
        `threat-reframe: appraisal ${a.appraisal.toFixed(2)} < 0 with controllability ${a.controllability.toFixed(2)} ` +
        `intact — decompose to a winnable sub-goal + forge/recall, focus one thread`,
    });
  }
  // 4. Challenge / broaden — resources ≥ demand and left of the arousal peak. ESCALATE here.
  const leftOfPeak = a.overshoot <= OVERSHOOT_EPS;
  const worthBroadening =
    a.leftOfPeakRoom >= CHALLENGE_ROOM_MIN &&
    (a.novelty >= CHALLENGE_NOVELTY_MIN || a.openScope >= CHALLENGE_OPEN_SCOPE_MIN);
  if (a.appraisal >= THREAT_APPRAISAL && leftOfPeak && worthBroadening) {
    const gain = broadenGain(a);
    const parallelism = 1 + Math.round(2 * gain);
    const directive =
      `[PRESSURE:challenge] Resources exceed demand and you are left of the arousal peak — BROADEN ` +
      `(x${round4(1 + 2 * gain)}), forge tools, raise risk tolerance, mobilize ${parallelism} parallel threads.`;
    return withSwitch({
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
      directive,
      rationale:
        `challenge: appraisal ${a.appraisal.toFixed(2)} ≥ 0, headroom ${a.leftOfPeakRoom.toFixed(2)} below peak ` +
        `— broaden (x${round4(1 + 2 * gain)}), forge, mobilize ${parallelism} threads`,
    });
  }
  // 5. Steady — healthy, exploit. No regime switch, no directive injected.
  return withSwitch({
    ...STEADY_POLICY,
    directive: null, // steady ⇒ no prompt injection (no switch)
    rationale:
      `steady: appraisal ${a.appraisal.toFixed(2)}, arousal ${a.arousal.toFixed(2)} near optimum ${a.arousalOptimum.toFixed(2)} — exploit`,
  });
}

// Attach the spec'd `regimeSwitch` field: the regime name for the corrective
// regimes, null for steady (no switch — exploit the current regime).
function withSwitch(policy) {
  return { ...policy, regimeSwitch: policy.regime === "steady" ? null : policy.regime };
}

/** Convenience: signals → policy in one call. */
export function pressurePolicyForSignals(signals) {
  return pressurePolicy(assessPressure(signals));
}

/**
 * Antecedent-focused countermeasures (Gross): change the SIGNALS, then re-run the
 * policy — BEFORE concluding "threat" or "freeze" is terminal.
 */
export function recommendCountermeasures(a) {
  const out = [];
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
 * Apply a countermeasure's antecedent transform to the signals (a deterministic
 * model of what changes once the agent acts on the recommendation), so the
 * policy can be re-run on the transformed signals.
 */
export function applyCountermeasure(signals, kind) {
  switch (kind) {
    case "restore-controllability":
      return { ...signals, repeatedIdenticalFailure: 0, progressSlope: clamp01(num(signals.progressSlope) + 0.2) };
    case "compress-context":
      return { ...signals, contextHeadroom: clamp01(num(signals.contextHeadroom) + 0.4) };
    case "de-arouse":
      return {
        ...signals,
        openScope: clamp01(num(signals.openScope) - 0.2),
        failureDensity: clamp01(num(signals.failureDensity) - 0.1),
      };
    case "reappraise":
      return {
        ...signals,
        openScope: clamp01(num(signals.openScope) - 0.3),
        relevantTools: clamp01(num(signals.relevantTools) + 0.25),
        relevantRecallHits: clamp01(num(signals.relevantRecallHits) + 0.2),
      };
    default:
      return signals;
  }
}

/**
 * Preview the policy after applying all recommended countermeasures once —
 * antecedent-focused (Gross): re-run the policy on the TRANSFORMED signals, not
 * on the original threat reading.
 */
export function previewAfterCountermeasures(signals) {
  const before = pressurePolicyForSignals(signals);
  const recommended = recommendCountermeasures(assessPressure(signals));
  let working = signals;
  const applied = [];
  for (const cm of recommended) {
    working = applyCountermeasure(working, cm.kind);
    applied.push(cm.kind);
  }
  return { before, applied, after: pressurePolicyForSignals(working), signalsAfter: working };
}

/**
 * Runtime adapter: feed one completed turn per call; it maintains recent failure
 * density, progress slope, and same-action-failure state, derives the full signal
 * vector, and runs the four-quadrant policy. Apply result.policy to the NEXT turn.
 */
export class RuntimePressure {
  recentWindow;
  lowProgressThreshold;
  recentFailures = [];
  recentProgress = [];
  _ticks = 0;
  _repeatedIdenticalFailure = 0;
  _consecutiveSameFailures = 0;

  constructor(options = {}) {
    this.recentWindow = Math.max(1, Math.floor(options.recentWindow ?? 5));
    this.lowProgressThreshold = clamp01(options.lowProgressThreshold ?? 0.05);
  }

  get ticks() {
    return this._ticks;
  }

  observeTurn(input) {
    this._ticks += 1;
    this.recentFailures.push(Boolean(input.failed));
    while (this.recentFailures.length > this.recentWindow) this.recentFailures.shift();
    const progress = clamp01(input.progressDelta);
    this.recentProgress.push(progress);
    while (this.recentProgress.length > this.recentWindow) this.recentProgress.shift();
    // Same action that failed again ⇒ controllability erodes; non-repeat or progress resets it.
    if (input.failed && input.repeatedAction === true) {
      this._consecutiveSameFailures += 1;
    } else {
      this._consecutiveSameFailures = 0;
    }
    this._repeatedIdenticalFailure = clamp01(this._consecutiveSameFailures / 3);
    const failureDensity = this.recentFailures.filter(Boolean).length / this.recentFailures.length;
    const progressSlope = this.recentProgress.reduce((sum, p) => sum + p, 0) / this.recentProgress.length;
    const subGoalWinRate =
      this.recentProgress.filter((p) => p > this.lowProgressThreshold).length / this.recentProgress.length;
    const thrash = input.failed && input.repeatedAction === true ? clamp01(this._repeatedIdenticalFailure) : 0;
    const signals = {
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
      protocol: OMEGA_PRESSURE_POLICY_PROTOCOL,
      ticks: this._ticks,
      signals,
      assessment,
      policy: pressurePolicy(assessment),
      countermeasures: recommendCountermeasures(assessment),
    };
  }
}

// ===========================================================================
// SELF-TEST — proves the PRINCIPLE: non-monotone (inverted-U) regime switch.
//   (1) freeze and choke signals produce DIFFERENT (opposite) directives;
//   (2) a mid-arousal healthy state produces NO switch (regimeSwitch === null);
//   (3) the same high-pressure magnitude maps to opposite responses depending
//       on controllability/arousal (the refutation of a monotone ramp).
// Run: node pressure-policy.mjs
// ===========================================================================
function selfTest() {
  let passed = 0;
  let failed = 0;
  const check = (name, cond, detail = "") => {
    if (cond) {
      passed++;
      console.log(`  ✓ ${name}`);
    } else {
      failed++;
      console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
    }
  };

  // ── FREEZE signals: repeated identical failure ⇒ control lost, under threat ──
  const freezeSignals = {
    clockConsumed: 0.5,
    turnBudgetConsumed: 0.5,
    failureDensity: 0.9,
    novelty: 0.3,
    openScope: 0.3,
    blockers: 0.6,
    subGoalWinRate: 0.0,
    similarTaskSuccess: 0.1,
    progressSlope: 0.0,
    thrash: 1.0,
    remainingBudget: 0.4,
    relevantRecallHits: 0.1,
    relevantTools: 0.1,
    contextHeadroom: 0.5, // NOT saturated, so choke doesn't pre-empt freeze
    repeatedIdenticalFailure: 1.0, // ⇒ controllability → 0
    complexity: 0.5,
  };
  const fa = assessPressure(freezeSignals);
  const fp = pressurePolicy(fa);

  // ── CHOKE signals: context saturated / arousal overshoot, BUT control intact ──
  const chokeSignals = {
    clockConsumed: 0.95,
    turnBudgetConsumed: 0.9,
    failureDensity: 0.6,
    novelty: 0.2,
    openScope: 0.4,
    blockers: 0.3,
    subGoalWinRate: 0.5,
    similarTaskSuccess: 0.5,
    progressSlope: 0.4, // positive ⇒ controllability stays high (no freeze)
    thrash: 0.0,
    remainingBudget: 0.1,
    relevantRecallHits: 0.5,
    relevantTools: 0.5,
    contextHeadroom: 0.05, // ⇒ contextPressure ≈ 0.95 ⇒ choke
    repeatedIdenticalFailure: 0.0,
    complexity: 0.9, // hard task ⇒ low arousal optimum ⇒ overshoot too
  };
  const ca = assessPressure(chokeSignals);
  const cp = pressurePolicy(ca);

  // ── STEADY signals: healthy, mid-arousal, resources ≥ demand, near optimum ──
  const steadySignals = {
    clockConsumed: 0.2,
    turnBudgetConsumed: 0.2,
    failureDensity: 0.05,
    novelty: 0.1, // below challenge novelty threshold
    openScope: 0.1, // below challenge open-scope threshold ⇒ no broaden
    blockers: 0.0,
    subGoalWinRate: 0.8,
    similarTaskSuccess: 0.8,
    progressSlope: 0.3,
    thrash: 0.0,
    remainingBudget: 0.8,
    relevantRecallHits: 0.7,
    relevantTools: 0.7,
    contextHeadroom: 0.9,
    repeatedIdenticalFailure: 0.0,
    complexity: 0.5,
  };
  const sa = assessPressure(steadySignals);
  const sp = pressurePolicy(sa);

  console.log("pressure-policy self-test (non-monotone inverted-U regime switch)\n");
  console.log(`  freeze  quadrant=${fa.quadrant} regime=${fp.regime}`);
  console.log(`  choke   quadrant=${ca.quadrant} regime=${cp.regime}`);
  console.log(`  steady  quadrant=${sa.quadrant} regime=${sp.regime}\n`);

  // (1) Correct quadrants / regimes.
  check("freeze signals ⇒ freeze quadrant", fa.quadrant === "freeze", `got ${fa.quadrant}`);
  check("freeze signals ⇒ freeze-break regime", fp.regime === "freeze-break", `got ${fp.regime}`);
  check("choke signals ⇒ choke quadrant", ca.quadrant === "choke", `got ${ca.quadrant}`);
  check("choke signals ⇒ choke-guard regime", cp.regime === "choke-guard", `got ${cp.regime}`);

  // (2) THE PRINCIPLE — freeze and choke produce OPPOSITE directives.
  //   freeze: change action class, do NOT compress/decompose.
  //   choke:  compress + decompose, do NOT change action class.
  check("freeze ⇒ changeActionClass", fp.changeActionClass === true);
  check("freeze ⇒ NOT compressContext", fp.compressContext === false);
  check("freeze ⇒ NOT decomposeToSubGoal", fp.decomposeToSubGoal === false);
  check("choke ⇒ compressContext", cp.compressContext === true);
  check("choke ⇒ decomposeToSubGoal", cp.decomposeToSubGoal === true);
  check("choke ⇒ NOT changeActionClass", cp.changeActionClass === false);
  check(
    "freeze & choke levers are OPPOSITE (changeActionClass XOR compressContext)",
    fp.changeActionClass !== cp.changeActionClass && fp.compressContext !== cp.compressContext,
  );
  check(
    "freeze & choke directives differ",
    typeof fp.directive === "string" &&
      typeof cp.directive === "string" &&
      fp.directive !== cp.directive,
  );
  // Non-monotone signature: freeze BROADENS (>1) one sweep, choke NARROWS (<1).
  check(
    "non-monotone: freeze explorationBoost > 1 while choke < 1",
    fp.explorationBoost > 1 && cp.explorationBoost < 1,
    `freeze=${fp.explorationBoost} choke=${cp.explorationBoost}`,
  );

  // (3) Mid-arousal healthy state ⇒ NO regime switch.
  check("steady ⇒ steady quadrant", sa.quadrant === "steady", `got ${sa.quadrant}`);
  check("steady ⇒ steady regime", sp.regime === "steady", `got ${sp.regime}`);
  check("steady ⇒ regimeSwitch is null (no switch)", sp.regimeSwitch === null);
  check("steady ⇒ no directive injected", sp.directive === null);
  check("freeze ⇒ regimeSwitch set", fp.regimeSwitch === "freeze-break");
  check("choke ⇒ regimeSwitch set", cp.regimeSwitch === "choke-guard");

  // (3b) Refutation of a monotone ramp: choke has HIGHER raw failure-pressure inputs
  //   than nothing-special, yet does NOT explore harder — it narrows. A monotone
  //   "more pressure ⇒ explore harder" model cannot produce both freeze(broaden)
  //   and choke(narrow); the opposite explorationBoost above already proves it.
  check(
    "RuntimePressure adapter runs & returns a policy",
    (() => {
      const rt = new RuntimePressure({ recentWindow: 4 });
      let last;
      for (let i = 0; i < 4; i++) {
        last = rt.observeTurn({
          failed: true,
          repeatedAction: true,
          progressDelta: 0,
          clockConsumed: 0.5,
          turnBudgetConsumed: 0.5,
          novelty: 0.3,
          openScope: 0.3,
          blockers: 0.5,
          similarTaskSuccess: 0.1,
          remainingBudget: 0.4,
          relevantRecallHits: 0.1,
          relevantTools: 0.1,
          contextHeadroom: 0.6,
          complexity: 0.5,
        });
      }
      return last && last.policy && typeof last.policy.regime === "string" && rt.ticks === 4;
    })(),
  );

  console.log(`\n  ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  } else {
    console.log("  PRINCIPLE PROVEN: non-monotone — freeze and choke get OPPOSITE directives; mid-arousal ⇒ no switch.");
  }
}

// Run the self-test only when executed directly (never on import).
if (import.meta.url === `file://${process.argv[1]}`) {
  selfTest();
}
