/**
 * Runtime curiosity adapter (`omega-runtime-curiosity/v0`).
 *
 * Adapts the already-built continuous intrinsic-curiosity engine
 * (`./intrinsic-curiosity.ts`) to the OmegaRuntime agent turn loop. The runtime
 * calls `observeTurn(...)` ONCE per turn with REAL turn signals (progress,
 * repetition, the action's tool signature, tool count). This module:
 *
 *   1. Translates those signals into the engine's `CuriosityTickInput`:
 *        - a deterministic per-signature behavior embedding (for novelty),
 *        - an observedError that encodes turn PRODUCTIVITY (repetition without
 *          progress is maximally unproductive → high error → learnable frontier),
 *        - a region key = the turn's tool signature (or "idle").
 *   2. Maintains a minimal but genuine WorldModel — a per-region productivity
 *        belief (errorEwma) that actually LEARNS which action-regions pay off and
 *        backs the engine's predict()/incorporate() compression-progress signal.
 *   3. Surfaces a concise, ACTIONABLE next-turn HINT string when curiosity
 *        proposes an exploration. The hint is advisory only — NEVER auto-executed.
 *
 * Default-OFF posture is preserved at the runtime layer: a runtime that never
 * constructs a RuntimeCuriosity is byte-identical to today. This adapter is pure
 * and deterministic given identical options + identical observe sequences (it
 * threads injectedClock/injectedId into the engine and never calls Date.now /
 * Math.random itself).
 */

import {
  IntrinsicCuriosityEngine,
  createIntrinsicCuriosityEngine,
  type IntrinsicCuriosityConfig,
  type CuriosityBudget,
  type Experiment,
  type IntrinsicReward,
  type WorldModel,
  type Hypothesis
} from "./intrinsic-curiosity.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

export const OMEGA_RUNTIME_CURIOSITY_PROTOCOL = "omega-runtime-curiosity/v0" as const;

// ---------------------------------------------------------------------------
// Public contract
// ---------------------------------------------------------------------------

/** Options for `new RuntimeCuriosity(options)`, the component behind `OmegaRuntimeOptions.curiosity`. */
export interface RuntimeCuriosityOptions {
  /** Base RNG seed for the engine bandit (determinism). */
  readonly baseSeed: number;
  /** Max experiments proposed per tick. Default 1. */
  readonly maxExperimentsPerTick?: number;
  /**
   * The competence range `[low, high]` in which the agent is still learning, where competence is 1
   * minus the recent error rate. Only an activity inside the range gets an exploration hint. Default
   * `[0.05, 0.7]`.
   *
   * Below `low` an activity looks unlearnable; above `high` it is mastered, so neither gets a hint.
   * The default keeps "stuck repeating without progress" (high error, low competence) inside the range,
   * so curiosity suggests another approach, while an activity that keeps succeeding climbs out of it.
   */
  readonly learnabilityBand?: readonly [number, number];
  /**
   * The least reward a proposal needs before it becomes a hint; at 0, every proposal gives one.
   *
   * @default 0
   */
  readonly minRewardForHint?: number;
  /**
   * Beliefs about the task to track, each registered with the engine at construction. When set, a
   * proposed experiment can target an open hypothesis (kind `query` instead of `observe`), and a turn
   * that names a `hypothesisId` updates that hypothesis's probability. When absent, every proposal is
   * kind `observe`.
   */
  readonly hypotheses?: readonly Hypothesis[];
  /** Injected clock/id for deterministic tests. */
  readonly injectedClock?: () => number;
  /** Injected id generator for deterministic tests. */
  readonly injectedId?: () => string;
}

/** One finished turn's signals, reported to `RuntimeCuriosity.observeTurn`. */
export interface CuriosityObserveInput {
  /** The turn number (1-based). */
  readonly turn: number;
  /** A stable signature of this turn's action, such as the sorted tool names plus an argument key; `""` when no tool ran. */
  readonly toolSignature: string;
  /** True when the turn made new progress (a successful tool call with new arguments or a new result, or a change of state). */
  readonly progressed: boolean;
  /** True when this turn repeated the previous turn's action. */
  readonly repeated: boolean;
  /** How many tools the agent currently has. */
  readonly toolCount: number;
  /**
   * The id of a seeded hypothesis (see {@link RuntimeCuriosityOptions.hypotheses}) this turn is
   * evidence about. Its probability is then updated: by default a turn that progressed supports it and
   * one that did not counts against it. When absent, no hypothesis is updated.
   */
  readonly hypothesisId?: string;
  /**
   * A label for this turn's evidence, recorded on the hypothesis. When absent with a `hypothesisId`,
   * a label derived from the turn number.
   */
  readonly evidenceRef?: string;
  /**
   * Whether this turn's evidence supports the hypothesis. When absent, it follows `progressed`. Set it
   * when you have a better signal than progress.
   */
  readonly evidenceSupports?: boolean;
}

export interface CuriosityObserveResult {
  readonly reward: IntrinsicReward;
  readonly proposedExperiment: Experiment | null;
  readonly selectedRegionKey: string | null;
  /** A next-turn system hint when curiosity proposes exploring (else undefined). NEVER auto-executed. */
  readonly hint?: string;
  /** Running tick count. */
  readonly ticks: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Length of the deterministic behavior embedding derived from a tool signature. */
export const BEHAVIOR_EMBEDDING_DIM = 16;

/** Region key used when no tool ran this turn. */
const IDLE_REGION_KEY = "idle";

/** EWMA smoothing factor for the per-region productivity belief. */
const WORLD_MODEL_ALPHA = 0.3;

/**
 * Default learnability band on competence (= 1 - smoothed error).
 * Lower bound 0.05 (not 0.1) deliberately keeps a region pinned at the very high-error
 * "stuck" regime (competence ≈ 0.1, modulo float) inside the band so curiosity fires;
 * upper bound 0.7 starves regions the agent has effectively mastered.
 */
const DEFAULT_LEARNABILITY_BAND: readonly [number, number] = [0.05, 0.7];

/**
 * observedError lookup — the learning-progress driver, in [0,1].
 *
 * Repetition WITHOUT progress is maximally unproductive/surprising (the agent is
 * fixating and learning nothing) → highest error → strongest learnable frontier
 * → curiosity is most likely to propose a different approach. Genuine fresh
 * progress is low error (productive; nothing to explore away from).
 */
function observedErrorFor(progressed: boolean, repeated: boolean): number {
  if (repeated && !progressed) return 0.9;
  if (repeated && progressed) return 0.5;
  if (!repeated && progressed) return 0.15;
  return 0.6; // !repeated && !progressed — churning on something new but unproductive
}

// ---------------------------------------------------------------------------
// Behavior embedding (deterministic, fixed-length)
// ---------------------------------------------------------------------------

/**
 * Derive a deterministic fixed-length behavior embedding from a tool signature.
 *
 * Char codes are accumulated into `BEHAVIOR_EMBEDDING_DIM` buckets and the vector
 * is L2-normalized. Same signature → byte-identical embedding; different
 * signatures → (almost surely) different embeddings, so the engine's k-NN
 * novelty term is meaningful. The empty signature ("idle") maps to a fixed,
 * stable non-zero vector so novelty is still well-defined.
 *
 * Pure; no IO; exported for direct testability.
 */
export function behaviorEmbeddingFor(sig: string): number[] {
  const buckets = new Array<number>(BEHAVIOR_EMBEDDING_DIM).fill(0);
  if (sig.length === 0) {
    // Stable, distinct fixed point for the empty/idle signature.
    buckets[0] = 1;
    return buckets;
  }
  for (let i = 0; i < sig.length; i += 1) {
    const code = sig.charCodeAt(i);
    const bucket = (code + i) % BEHAVIOR_EMBEDDING_DIM;
    // Position-weighted accumulation so anagrams/permutations differ.
    buckets[bucket] = (buckets[bucket] ?? 0) + ((code % 31) + 1);
  }
  // L2-normalize for cosine stability.
  let norm = 0;
  for (const v of buckets) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) {
    buckets[0] = 1;
    return buckets;
  }
  for (let i = 0; i < buckets.length; i += 1) {
    buckets[i] = (buckets[i] ?? 0) / norm;
  }
  return buckets;
}

// ---------------------------------------------------------------------------
// World model (genuine per-region productivity belief)
// ---------------------------------------------------------------------------

interface RegionBelief {
  errorEwma: number;
  count: number;
}

/** Negative-log-likelihood of "this region is productive", bounded for stability. */
function regionNll(errorEwma: number): number {
  // High error → high productivity-NLL (surprising/unproductive region).
  const clamped = Math.max(1e-3, Math.min(1 - 1e-3, errorEwma));
  // -log(1 - error): error→1 ⇒ large NLL; error→0 ⇒ ~0 NLL. Bounded to [0,10].
  const nll = -Math.log(1 - clamped);
  return Math.max(0, Math.min(10, nll));
}

function ewmaStep(prev: number, observed: number): number {
  return (1 - WORLD_MODEL_ALPHA) * prev + WORLD_MODEL_ALPHA * observed;
}

// ---------------------------------------------------------------------------
// RuntimeCuriosity
// ---------------------------------------------------------------------------

export class RuntimeCuriosity {
  private readonly engine: IntrinsicCuriosityEngine;
  private readonly minRewardForHint: number;
  /** Genuine, learning per-region productivity beliefs (errorEwma). */
  private readonly regions = new Map<string, RegionBelief>();
  private _ticks = 0;

  constructor(options: RuntimeCuriosityOptions) {
    const budget: CuriosityBudget = {
      maxExperimentsPerTick: options.maxExperimentsPerTick ?? 1
    };
    const band = options.learnabilityBand ?? DEFAULT_LEARNABILITY_BAND;
    // Thread injected clock/id through to the engine for end-to-end determinism.
    const config: IntrinsicCuriosityConfig = {
      enabled: true,
      budget,
      learnabilityBand: band,
      baseSeed: options.baseSeed,
      ...(options.injectedClock !== undefined ? { injectedClock: options.injectedClock } : {}),
      ...(options.injectedId !== undefined ? { injectedId: options.injectedId } : {})
    };
    this.engine = createIntrinsicCuriosityEngine(config);
    // Register seed hypotheses into the engine's Bayesian belief store so the engine
    // can attach an OPEN hypothesis to proposals (kind → `query`) and revise its
    // posterior on evidence. No hypotheses → empty store → byte-identical to today.
    if (options.hypotheses !== undefined) {
      for (const h of options.hypotheses) {
        this.engine.addHypothesis(h);
      }
    }
    this.minRewardForHint = options.minRewardForHint ?? 0;
  }

  get ticks(): number {
    return this._ticks;
  }

  /**
   * Read the CURRENT (Bayesian-revised) state of a seeded hypothesis, or undefined if no
   * such hypothesis was seeded. Governance/observability surface: a runtime can inspect a
   * belief's posterior + status to decide whether the agent's working hypotheses have been
   * confirmed or refuted by recent turns. Returns the engine's immutable Hypothesis copy.
   */
  hypothesis(id: string): Hypothesis | undefined {
    return this.engine.state.hypotheses.get(id);
  }

  /**
   * Observe ONE agent turn. Feeds real turn productivity signals to the curiosity
   * engine and returns a reward, an optional exploration proposal, and an optional
   * advisory hint. NEVER throws — the engine tick is wrapped fail-soft.
   */
  observeTurn(input: CuriosityObserveInput): CuriosityObserveResult {
    this._ticks += 1;

    const regionKey = input.toolSignature.length > 0 ? input.toolSignature : IDLE_REGION_KEY;
    const observedError = observedErrorFor(input.progressed, input.repeated);
    const behaviorEmbedding = behaviorEmbeddingFor(input.toolSignature);

    // Build a genuine WorldModel over the current beliefs. predict() reports this
    // region's learned productivity; incorporate() actually moves the belief toward
    // the freshly observed error (so the model LEARNS which actions pay off) and
    // reports the NLL drop, which the engine reads as compression progress.
    const regions = this.regions;
    const worldModel: WorldModel = {
      beliefs: [] as readonly Hypothesis[],
      predict(_query: JsonObject): { prediction: ReturnType<WorldModel["predict"]>["prediction"]; nll: number } {
        const belief = regions.get(regionKey);
        const err = belief ? belief.errorEwma : 0.5;
        return { prediction: err, nll: regionNll(err) };
      },
      incorporate(_evidence: JsonObject): { nllBefore: number; nllAfter: number } {
        const belief = regions.get(regionKey);
        const before = belief ? belief.errorEwma : 0.5;
        const after = belief ? ewmaStep(before, observedError) : observedError;
        const next: RegionBelief = belief
          ? { errorEwma: after, count: belief.count + 1 }
          : { errorEwma: after, count: 1 };
        regions.set(regionKey, next);
        return { nllBefore: regionNll(before), nllAfter: regionNll(after) };
      }
    };

    // Bayesian-evidence threading (deep path). Only assembled when this turn names a
    // hypothesis; otherwise these keys are absent and the tick input is byte-identical
    // to the pre-deepening path (which never updated any hypothesis posterior).
    const hypothesisEvidence = input.hypothesisId !== undefined
      ? {
          hypothesisId: input.hypothesisId,
          // Stable, deterministic default ref (no wall-clock / RNG) when none supplied.
          evidenceRef: input.evidenceRef ?? `turn-${input.turn}`,
          // Derive support from action success unless the caller overrides it.
          evidenceSupports: input.evidenceSupports ?? input.progressed
        }
      : undefined;

    try {
      const output = this.engine.tick({
        worldModel,
        regionKey,
        observedError,
        behaviorEmbedding,
        currentToolCount: input.toolCount,
        predictQuery: { region: regionKey },
        incorporateEvidence: { region: regionKey, error: observedError },
        ...(hypothesisEvidence !== undefined ? hypothesisEvidence : {})
      });

      const proposed = output.proposedExperiment;
      const wantsHint = proposed !== null && output.reward.total >= this.minRewardForHint;
      const hint = wantsHint ? renderHint(output.selectedRegionKey ?? regionKey, proposed) : undefined;

      return {
        reward: output.reward,
        proposedExperiment: output.proposedExperiment,
        selectedRegionKey: output.selectedRegionKey,
        ...(hint !== undefined ? { hint } : {}),
        ticks: this._ticks
      };
    } catch {
      // Fail-soft: curiosity is a low-priority background organ. A tick failure
      // must never break the agent turn loop.
      return {
        reward: ZERO_REWARD,
        proposedExperiment: null,
        selectedRegionKey: null,
        ticks: this._ticks
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Hint rendering
// ---------------------------------------------------------------------------

const ZERO_REWARD: IntrinsicReward = {
  learningProgress: 0,
  compressionProgress: 0,
  novelty: 0,
  empowermentDelta: 0,
  epistemicValue: 0,
  total: 0
};

function renderHint(regionKey: string, experiment: Experiment): string {
  return (
    `[CURIOSITY] Low learning progress in "${regionKey}" (repeating without new information). ` +
    `Consider a DIFFERENT approach — explore ${experiment.kind} toward "${experiment.targetRegionKey}" ` +
    `(expected info gain ${experiment.expectedInfoGain.toFixed(2)}) rather than retrying the same action.`
  );
}
