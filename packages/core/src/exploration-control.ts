/**
 * exploration-control.ts — the curiosity/exploration controller (supersedes the crude route-control v0).
 *
 * It decides, from an agent's OWN telemetry, whether to REFINE the current approach, EXPLORE a new one, or
 * ABANDON a dead route — as CONTROL (an enforced decision the orchestrator acts on), never a prompt hint.
 *
 * Grounded in a convergence of five independent sources (researched and independently reviewed), each
 * contributing one piece the others underspecify:
 *   • Western intrinsic-motivation lineage — curiosity = LEARNING-PROGRESS / info-gain, NOT raw novelty
 *     (Schmidhuber compression-progress → Oudeyer learning-progress → VIME info-gain). The "noisy-TV" lesson:
 *     reward the DERIVATIVE of competence, so a stuck/unlearnable route self-extinguishes.
 *   • Indic philosophy — the GUṆA state-machine: the SAME move ("explore") is the cure under tamas (stuck) and
 *     the disease under rajas (thrash), so the controller must CLASSIFY the dynamical state, not run a flat
 *     bandit. Niṣkāma karma: switch on PROGRESS, detached from the branch's value (anti-fixation). Equanimity
 *     (samatvam) = hysteresis: act on TRENDS, not single-sample spikes. Saṃhāra: abandonment is a generative
 *     recurring phase (prune dead routes), with a keep-BEST guard.
 *   • Classical Indian math — chakravāla: pick the move that shrinks a monotone invariant κ (= distance-to-pass);
 *     Mādhava end-correction: estimate convergence RATE from recent change (the learning-progress/stop signal);
 *     Brahmagupta two-sign algebra: ZERO progress (plateau → explore/decompose) ≠ NEGATIVE progress
 *     (regression/"debt" → abandon + restore best). These are categorically distinct, never one scalar.
 *
 * Task knowledge stays OUT: the caller supplies the executed verdict + a normalized distance-to-pass + raw
 * diagnostic signals; the controller does the state classification + decision. It is deterministic + testable.
 */

/** The outcome of one attempt, as the controller observes it. The verdict + distance come from the proof gate. */
export interface AttemptOutcome {
  /** Stable id of the APPROACH (e.g. a hash of the deliverable/method). Same id = the agent took the same route. */
  readonly approachId: string;
  /** The SACRED executed verdict (the real proof). Never softened. */
  readonly proven: boolean;
  /** Normalized distance-to-pass in [0,1] — the chakravāla invariant κ. 0 = solved; 1 = nowhere. From the proof
   *  gate (e.g. fraction of failed checks). For a binary proof, pass⇒0 / fail⇒1 (coarse, but novelty still flows). */
  readonly errorDistance: number;
  /** Raw diagnostics / error tags for this attempt. NOVELTY among these (new tags) proxies information gain. */
  readonly signals?: readonly string[];
  readonly cost?: number;
}

/** The dynamical state the controller classifies the agent into (Gita ch.14). */
export type GunaState = "sattva" | "rajas" | "tamas";

/** An ENFORCED decision the orchestrator acts on (revoke / reroute / restore), not advice to the model. */
export type ExplorationDecision =
  | { readonly kind: "refine"; readonly approachId: string; readonly guna: GunaState; readonly reason: string }
  | { readonly kind: "explore"; readonly guna: GunaState; readonly reason: string }
  | { readonly kind: "abandon"; readonly approachId: string; readonly restoreBest: boolean; readonly guna: GunaState; readonly reason: string };

export interface ExplorationControllerOptions {
  /** EMA smoothing for learning-progress + info-gain (equanimity / Mādhava). Higher = more reactive. Default 0.5. */
  readonly emaAlpha?: number;
  /** |learning-progress| below this counts as a PLATEAU (tamas / Brahmagupta zero). Default 0.02. */
  readonly plateauEps?: number;
  /** Consecutive plateau/regression decisions on a route before it is declared dead. Hysteresis. Default 2. */
  readonly deadRouteThreshold?: number;
  /** Recent approach-switch fraction above which the agent is THRASHING (rajas). Default 0.6. */
  readonly rajasSwitchRate?: number;
  /** A sacred-verdict improvement (errorDistance drop) at least this large FORCES refine — capitalize on real
   *  progress regardless of the progress-channel (the cross-model "detachment-paralysis" safety). Default 0.03. */
  readonly sacredImproveForcesRefine?: number;
}

interface ApproachState {
  N: number;
  bestError: number;
  lastError: number;
  lpEma: number;        // EMA of (lastError − error) = convergence rate; >0 converging, ~0 plateau, <0 regressing
  infoGainEma: number;  // EMA of the fraction of NEW diagnostic signals this attempt
  deadCount: number;    // consecutive plateau/regression decisions (hysteresis toward abandon)
}

const DEFAULTS = { emaAlpha: 0.5, plateauEps: 0.02, deadRouteThreshold: 2, rajasSwitchRate: 0.6, sacredImproveForcesRefine: 0.03 };

export class ExplorationController {
  private readonly opt: Required<ExplorationControllerOptions>;
  private readonly approaches = new Map<string, ApproachState>();
  private readonly seenSignals = new Set<string>();
  private readonly recentApproaches: string[] = [];
  private globalBestError = 1;

  constructor(options: ExplorationControllerOptions = {}) {
    this.opt = { ...DEFAULTS, ...options };
  }

  /** Record an attempt's outcome (updates the per-approach progress + info-gain estimators). */
  observe(outcome: AttemptOutcome): void {
    const a = outcome.approachId;
    const prev = this.approaches.get(a);
    const novel = (outcome.signals ?? []).filter((s) => !this.seenSignals.has(s));
    for (const s of outcome.signals ?? []) this.seenSignals.add(s);
    const infoGain = (outcome.signals && outcome.signals.length > 0) ? novel.length / outcome.signals.length : 0;
    const alpha = this.opt.emaAlpha;
    if (prev === undefined) {
      this.approaches.set(a, { N: 1, bestError: outcome.errorDistance, lastError: outcome.errorDistance, lpEma: 0, infoGainEma: infoGain, deadCount: 0 });
    } else {
      const lp = prev.lastError - outcome.errorDistance; // Mādhava: rate of error reduction (Brahmagupta-signed)
      prev.N += 1;
      prev.lpEma = alpha * lp + (1 - alpha) * prev.lpEma;
      prev.infoGainEma = alpha * infoGain + (1 - alpha) * prev.infoGainEma;
      prev.lastError = outcome.errorDistance;
      prev.bestError = Math.min(prev.bestError, outcome.errorDistance);
    }
    this.globalBestError = Math.min(this.globalBestError, outcome.errorDistance);
    this.recentApproaches.push(a);
    if (this.recentApproaches.length > 8) this.recentApproaches.shift();
  }

  /** Classify the current dynamical state (guṇa) from the active approach's progress + the recent switch-rate. */
  private classify(approachId: string): GunaState {
    const st = this.approaches.get(approachId);
    const switchRate = this.recentSwitchRate();
    if (switchRate >= this.opt.rajasSwitchRate) return "rajas";           // thrashing across approaches
    if (st === undefined) return "sattva";
    if (st.lpEma > this.opt.plateauEps) return "sattva";                   // converging
    return "tamas";                                                        // plateau / regression
  }

  private recentSwitchRate(): number {
    if (this.recentApproaches.length < 2) return 0;
    let switches = 0;
    for (let i = 1; i < this.recentApproaches.length; i += 1) {
      if (this.recentApproaches[i] !== this.recentApproaches[i - 1]) switches += 1;
    }
    return switches / (this.recentApproaches.length - 1);
  }

  /**
   * Decide the enforced next move for the given just-attempted approach. SATTVA → refine (chakravāla: the route
   * is shrinking κ, keep it). A real verdict improvement forces refine (capitalize). RAJAS → refine the
   * best-known route (damp the thrash, commit). TAMAS → on a plateau (Brahmagupta zero) explore a new route;
   * on sustained regression (Brahmagupta debt) abandon + restore best (saṃhāra). Hysteresis via deadCount.
   */
  decide(approachId: string): ExplorationDecision {
    const st = this.approaches.get(approachId);
    // A genuine just-achieved improvement on the SACRED verdict forces exploitation (anti-paralysis safety).
    if (st !== undefined && st.lpEma >= this.opt.sacredImproveForcesRefine) {
      st.deadCount = 0;
      return { kind: "refine", approachId, guna: "sattva", reason: `real progress (lp=${st.lpEma.toFixed(3)}) — capitalize, keep refining` };
    }
    const guna = this.classify(approachId);
    if (guna === "sattva") {
      if (st !== undefined) st.deadCount = 0;
      return { kind: "refine", approachId, guna, reason: "converging (lp>0) — refine the current route" };
    }
    if (guna === "rajas") {
      const best = this.bestApproachId();
      return { kind: "refine", approachId: best ?? approachId, guna, reason: "thrashing — DAMP: commit to the best-known route and exploit" };
    }
    // tamas: plateau or regression. Accumulate (hysteresis) before declaring the route dead.
    if (st !== undefined) {
      st.deadCount += 1;
      const regressing = st.lpEma < -this.opt.plateauEps; // Brahmagupta "debt": made it worse
      if (st.deadCount >= this.opt.deadRouteThreshold) {
        st.deadCount = 0;
        if (regressing) {
          return { kind: "abandon", approachId, restoreBest: true, guna, reason: `regression (lp=${st.lpEma.toFixed(3)} < 0) — abandon this route and RESTORE the best snapshot (saṃhāra)` };
        }
        return { kind: "explore", guna, reason: `plateau (lp≈0) for ${this.opt.deadRouteThreshold} decisions — EXPLORE a new approach (highest info-gain), pruning the dead route` };
      }
    }
    return { kind: "refine", approachId, guna, reason: "plateau, within hysteresis window — one more refine before switching" };
  }

  /** The approach with the lowest best-error so far (for the rajas "commit to the best" damp). */
  private bestApproachId(): string | undefined {
    let best: string | undefined;
    let bestErr = Infinity;
    for (const [id, st] of this.approaches) {
      if (st.bestError < bestErr) { bestErr = st.bestError; best = id; }
    }
    return best;
  }

  /** Telemetry snapshot (for logging/audit). */
  snapshot(): { globalBestError: number; approaches: number; switchRate: number } {
    return { globalBestError: this.globalBestError, approaches: this.approaches.size, switchRate: this.recentSwitchRate() };
  }
}
