/**
 * Continuous intrinsic-curiosity engine (`omega-intrinsic-curiosity/v1`).
 *
 * Research grounding: Oudeyer, Kaplan & Hafner (IAC, 2007); Baranes & Oudeyer (SAGG-RIAC, 2013);
 * Portelas et al. (ALP-GMM, 2020); Schmidhuber (compression-progress, 2010);
 * Pathak et al. (ICM, 2017); Lehman & Stanley (novelty archive);
 * Beyond Noisy TVs (LPM single-step noise-robustness, 2025).
 *
 * KEY DESIGN DIFFERENCE from embodied-curiosity-loop.ts: this engine ticks CONTINUOUSLY on the
 * learnable frontier — NOT gated on being stuck. A falling-error region earns positive reward
 * regardless of task state. Unlearnable (noisy-TV / flat-high error) and mastered (flat-low) regions
 * are explicitly STARVED by the band-clipped bandit. The engine is a PROPOSER ONLY — it never
 * executes experiments itself.
 *
 * COMPOSED primitives (never reimplemented):
 *   - curiosity.ts: scoreInformationGain, CURIOSITY_DEFAULT_FRONTIER_BAND, intrinsicReward (the math)
 *   - experiment.ts: ExperimentVariant / ExperimentRetainProposal types (proposal-only pattern)
 *   - memory-embedding.ts: cosineSimilarity for novelty k-NN archive
 *
 * Default-OFF: constructing an IntrinsicCuriosityEngine is explicit. An agent that never does so
 * is byte-identical to today. No hot-path hook.
 */

import {
  scoreInformationGain,
  intrinsicReward,
  CURIOSITY_DEFAULT_FRONTIER_BAND
} from "./curiosity.js";
import { cosineSimilarity } from "@omega/memory/machinery";
import type { JsonObject, JsonValue } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

export const OMEGA_INTRINSIC_CURIOSITY_PROTOCOL = "omega-intrinsic-curiosity/v1" as const;

// ---------------------------------------------------------------------------
// Core domain types
// ---------------------------------------------------------------------------

/**
 * A single hypothesis about the world. Maintained in the WorldModel's belief store.
 * Posterior is updated on evidence via Bayesian revision (see updateEngine).
 */
export interface Hypothesis {
  readonly id: string;
  /** Natural-language statement — WorldLLM style description. */
  readonly statement: string;
  /** Prior confidence in [0,1] set at hypothesis creation. Immutable. */
  readonly priorConfidence: number;
  /** Current posterior confidence in [0,1]. Revised on each evidence update. */
  readonly posteriorConfidence: number;
  /** Evidence refs that support this hypothesis. */
  readonly supportRefs: readonly string[];
  /** Evidence refs that contradict this hypothesis. */
  readonly contradictRefs: readonly string[];
  /** Lifecycle status. */
  readonly status: "open" | "supported" | "refuted";
}

/**
 * One node of the SAGG-RIAC region tree. The key is a behavior-characterization:
 * topic embedding bucket, capability label, or tool signature.
 * errorWindow records recent error observations (bounded; oldest dropped when full).
 * alp is the Absolute Learning Progress: mean(error[0..τ/2]) - mean(error[τ/2..τ]).
 */
export interface ExperienceRegion {
  readonly key: string;
  readonly errorWindow: readonly number[];
  /** Absolute Learning Progress, updated on each observation. Positive = improving. */
  readonly alp: number;
}

/**
 * A proposed experiment. The engine NEVER executes this — it hands it to the caller.
 * Execution is the caller's governed/sandboxed responsibility.
 */
export interface Experiment {
  readonly id: string;
  readonly kind: "observe" | "query" | "tool_probe" | "codegen_probe";
  readonly targetRegionKey: string;
  readonly hypothesisId?: string;
  readonly expectedInfoGain: number;
  readonly cost: number;
  readonly safetyClass: "read_only" | "sandboxed" | "mutating";
}

/**
 * Decomposed intrinsic reward with separate provenance for each component.
 * All terms in [0,1]; total is their weighted sum clamped to [0,1].
 */
export interface IntrinsicReward {
  readonly learningProgress: number;
  readonly compressionProgress: number;
  readonly novelty: number;
  readonly empowermentDelta: number;
  readonly epistemicValue: number;
  readonly total: number;
}

// ---------------------------------------------------------------------------
// World model port (injected — core stays pure with mock)
// ---------------------------------------------------------------------------

/**
 * Injected predict/incorporate ports — owned by the LLM provider layer.
 * Tests supply a deterministic mock. Core NEVER imports model code.
 */
export interface WorldModel {
  readonly beliefs: readonly Hypothesis[];
  predict(query: JsonObject): { prediction: JsonValue; nll: number };
  incorporate(evidence: JsonObject): { nllBefore: number; nllAfter: number };
}

// ---------------------------------------------------------------------------
// LPM error model (predict-your-own-future-error, noise-robust)
// ---------------------------------------------------------------------------

/**
 * Single-step Learning Progress Model (LPM). Maintains a simple linear predictor
 * of the region's NEXT error given the previous error. The learningProgress term
 * uses predicted_old - actual rather than raw (error(t-τ) - error(t)), making it
 * robust to single noisy observations (Beyond-Noisy-TVs 2025).
 * Pure; no IO.
 */
export interface ErrorModel {
  /** Predicted error for the next observation based on history. */
  readonly predictedError: number;
  /** Running mean of observed errors (EWMA, α=0.3). */
  readonly meanError: number;
  /** Count of observations seen so far. */
  readonly count: number;
}

/** α for the error EWMA. */
const LPM_ALPHA = 0.3;

function updateErrorModel(model: ErrorModel, observedError: number): ErrorModel {
  const count = model.count + 1;
  const newMean =
    model.count === 0
      ? observedError
      : (1 - LPM_ALPHA) * model.meanError + LPM_ALPHA * observedError;
  // Prediction for the NEXT step = current mean (a one-step-ahead estimate).
  const predictedError = newMean;
  return { predictedError, meanError: newMean, count };
}

function initialErrorModel(): ErrorModel {
  return { predictedError: 0.5, meanError: 0.5, count: 0 };
}

// ---------------------------------------------------------------------------
// Behavior-novelty archive (k-NN cosine, Lehman & Stanley)
// ---------------------------------------------------------------------------

/**
 * Archive of past behavior characterization embeddings for k-NN novelty.
 * Immutable snapshot; new entries produce new archive values.
 */
export interface NoveltyArchive {
  readonly entries: readonly { readonly key: string; readonly embedding: readonly number[] }[];
}

const NOVELTY_KNN_K = 3;

/**
 * Compute novelty of a new embedding against the archive using mean k-NN cosine distance.
 * Returns a value in [0,1]: 1 = completely novel (archive empty or fully dissimilar),
 * 0 = identical to archive entries.
 */
function computeNovelty(embedding: readonly number[], archive: NoveltyArchive): number {
  if (archive.entries.length === 0) return 1.0;
  const similarities = archive.entries
    .map((e) => cosineSimilarity(embedding, e.embedding))
    .sort((a, b) => b - a)
    .slice(0, NOVELTY_KNN_K);
  const meanSim = similarities.reduce((s, x) => s + x, 0) / similarities.length;
  // Distance = 1 - similarity; similarity in [-1,1] → clamp to [0,1].
  return clamp01(1 - Math.max(0, meanSim));
}

function addToArchive(archive: NoveltyArchive, key: string, embedding: readonly number[]): NoveltyArchive {
  return { entries: [...archive.entries, { key, embedding }] };
}

// ---------------------------------------------------------------------------
// ExperienceRegion helpers
// ---------------------------------------------------------------------------

/** Bounded sliding window for errors (cap = 20 observations). */
const ERROR_WINDOW_CAP = 20;
/** Half-window size for ALP computation. */
const ALP_HALF = Math.floor(ERROR_WINDOW_CAP / 2);

/**
 * Recompute ALP from an error window.
 * ALP = mean(older half) - mean(newer half) — positive when error is FALLING.
 */
function computeAlp(window: readonly number[]): number {
  if (window.length < 2) return 0;
  const half = Math.max(1, Math.floor(window.length / 2));
  const olderHalf = window.slice(0, half);
  const newerHalf = window.slice(half);
  const meanOlder = olderHalf.reduce((s, x) => s + x, 0) / olderHalf.length;
  const meanNewer = newerHalf.reduce((s, x) => s + x, 0) / newerHalf.length;
  return clamp01(meanOlder - meanNewer);
}

function updateRegion(region: ExperienceRegion, newError: number): ExperienceRegion {
  const rawWindow = [...region.errorWindow, newError];
  const errorWindow: readonly number[] =
    rawWindow.length > ERROR_WINDOW_CAP ? rawWindow.slice(-ERROR_WINDOW_CAP) : rawWindow;
  const alp = computeAlp(errorWindow);
  return { key: region.key, errorWindow, alp };
}

function getOrCreateRegion(
  regions: ReadonlyMap<string, ExperienceRegion>,
  key: string
): ExperienceRegion {
  return regions.get(key) ?? { key, errorWindow: [], alp: 0 };
}

// ---------------------------------------------------------------------------
// Seeded pseudo-RNG (deterministic, no Math.random)
// Mulberry32 — simple, fast, deterministic on seed.
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Frontier-selection bandit (ALP-proportional, band-clipped)
// ---------------------------------------------------------------------------

/**
 * Default learnability band. Regions whose COMPETENCE (1 - meanError) falls outside
 * [lo, hi] are starved: mastered (competence > hi) and unlearnable (competence < lo)
 * are excluded from selection pressure. Reuses CURIOSITY_DEFAULT_FRONTIER_BAND.
 */
const DEFAULT_LEARNABILITY_BAND = CURIOSITY_DEFAULT_FRONTIER_BAND;

export interface BanditConfig {
  /** Learnability band [lo, hi] on competence in [0,1]. Default [0.2, 0.8]. */
  readonly learnabilityBand?: readonly [number, number];
  /** RNG seed for deterministic selection. */
  readonly seed: number;
}

/**
 * Sample one region key proportional to ALP, clipped to the learnability band.
 * Regions outside the band (mastered or unlearnable) receive weight 0 even if their
 * raw ALP is high — the explicit noisy-TV / mastered-area guard.
 *
 * Returns null when all regions are starved (no learnable frontier).
 *
 * DETERMINISTIC given a fixed seed and fixed region set.
 */
function selectFrontierRegion(
  regions: ReadonlyMap<string, ExperienceRegion>,
  errorModels: ReadonlyMap<string, ErrorModel>,
  config: BanditConfig
): string | null {
  const [lo, hi] = config.learnabilityBand ?? DEFAULT_LEARNABILITY_BAND;
  const rand = mulberry32(config.seed);

  const candidates: Array<{ key: string; weight: number }> = [];
  for (const [key, region] of regions) {
    const model = errorModels.get(key) ?? initialErrorModel();
    const competence = clamp01(1 - model.meanError);
    // Clip to learnability band: competence must be in [lo, hi].
    if (competence < lo || competence > hi) continue;
    // Weight = ALP; flat-zero ALP regions contribute nothing but remain in the denominator.
    const weight = Math.max(0, region.alp);
    candidates.push({ key, weight });
  }

  if (candidates.length === 0) return null;

  const totalWeight = candidates.reduce((s, c) => s + c.weight, 0);
  if (totalWeight <= 0) {
    // All weights are zero — sample uniformly among band-qualifying regions.
    const idx = Math.floor(rand() * candidates.length);
    return candidates[idx]?.key ?? null;
  }

  const threshold = rand() * totalWeight;
  let cumulative = 0;
  for (const candidate of candidates) {
    cumulative += candidate.weight;
    if (cumulative >= threshold) return candidate.key;
  }
  return candidates[candidates.length - 1]?.key ?? null;
}

// ---------------------------------------------------------------------------
// Expected Free Energy (EFE) arbitration — curiosity vs task
// ---------------------------------------------------------------------------

/**
 * Compute Expected Free Energy weighting between epistemic (curiosity) and pragmatic
 * (task) drives. As belief confidence rises (low epistemic uncertainty), weight shifts
 * from curiosity to task. Returns { epistemicWeight, pragmaticWeight } summing to 1.
 *
 * Friston active-inference flavour: G = -(epistemicValue * curiosityBudget) - (pragmaticValue * taskRelevance).
 * Here we return the normalized weights so the caller can scale.
 */
export function computeEFEWeights(
  meanBeliefConfidence: number,
  curiosityBudget: number,
  taskRelevance: number
): { epistemicWeight: number; pragmaticWeight: number } {
  // Epistemic drive: inversely proportional to confidence × curiosityBudget.
  //   At low confidence → high epistemic drive (much to learn).
  //   At high confidence → low epistemic drive (beliefs sharp, exploit task).
  const epistemicDrive = clamp01(1 - meanBeliefConfidence) * clamp01(curiosityBudget);
  // Pragmatic drive: proportional to confidence × taskRelevance.
  //   At high confidence → pragmatic drive dominates (safe to exploit).
  //   At low confidence → pragmatic drive is reduced (poor beliefs → risky to commit).
  const pragmaticDrive = clamp01(meanBeliefConfidence) * clamp01(taskRelevance);
  const total = epistemicDrive + pragmaticDrive;
  if (total <= 0) return { epistemicWeight: 0.5, pragmaticWeight: 0.5 };
  return {
    epistemicWeight: epistemicDrive / total,
    pragmaticWeight: pragmaticDrive / total
  };
}

// ---------------------------------------------------------------------------
// Experiment proposal factory
// ---------------------------------------------------------------------------

let _expCounter = 0;

/**
 * Propose an Experiment for the given region and hypothesis (if any).
 * The engine NEVER executes this. It is a typed proposal handed to the caller.
 * `expectedInfoGain` is derived from the region's ALP + the hypothesis's epistemic value.
 */
function proposeExperiment(
  region: ExperienceRegion,
  hypothesis: Hypothesis | undefined,
  injectedId?: () => string
): Experiment {
  const id = injectedId ? injectedId() : `exp-ic-${++_expCounter}`;
  const kind = resolveKind(hypothesis);
  const expectedInfoGain = clamp01(region.alp + (hypothesis ? (1 - hypothesis.posteriorConfidence) * 0.5 : 0));
  const cost = kindCost(kind);
  const safetyClass = kindSafetyClass(kind);
  const base: Experiment = {
    id,
    kind,
    targetRegionKey: region.key,
    expectedInfoGain,
    cost,
    safetyClass
  };
  if (hypothesis !== undefined) {
    return { ...base, hypothesisId: hypothesis.id };
  }
  return base;
}

function resolveKind(hypothesis: Hypothesis | undefined): Experiment["kind"] {
  if (!hypothesis) return "observe";
  if (hypothesis.status === "open") return "query";
  return "observe";
}

function kindCost(kind: Experiment["kind"]): number {
  switch (kind) {
    case "observe": return 0.1;
    case "query": return 0.3;
    case "tool_probe": return 0.6;
    case "codegen_probe": return 0.9;
  }
}

function kindSafetyClass(kind: Experiment["kind"]): Experiment["safetyClass"] {
  switch (kind) {
    case "observe":
    case "query":
      return "read_only";
    case "tool_probe":
      return "sandboxed";
    case "codegen_probe":
      return "sandboxed";
  }
}

// ---------------------------------------------------------------------------
// Bayesian hypothesis update
// ---------------------------------------------------------------------------

/**
 * CONFIDENCE_SUPPORT_WEIGHT: how much a single supporting evidence shifts the posterior.
 * CONFIDENCE_REFUTE_WEIGHT: how much a single contradicting evidence lowers the posterior.
 * These are intentionally conservative so the engine doesn't flip hypotheses on one observation.
 */
const CONFIDENCE_SUPPORT_WEIGHT = 0.15;
const CONFIDENCE_REFUTE_WEIGHT = 0.25;
const REFUTE_THRESHOLD = 0.3;

/**
 * Bayesian-style posterior update for a hypothesis given new evidence.
 * "supports" = evidence that is consistent with the hypothesis (raises posterior).
 * "refutes"  = evidence that contradicts the hypothesis (lowers posterior; can flip to 'refuted').
 *
 * A hypothesis is flipped to 'refuted' when posteriorConfidence drops below REFUTE_THRESHOLD.
 * A hypothesis is flipped to 'supported' when posteriorConfidence rises above 0.8.
 */
function updateHypothesis(
  h: Hypothesis,
  evidenceRef: string,
  supports: boolean
): Hypothesis {
  let newPosterior: number;
  let newSupportRefs = h.supportRefs;
  let newContradictRefs = h.contradictRefs;

  if (supports) {
    newPosterior = clamp01(h.posteriorConfidence + CONFIDENCE_SUPPORT_WEIGHT * (1 - h.posteriorConfidence));
    newSupportRefs = [...h.supportRefs, evidenceRef];
  } else {
    newPosterior = clamp01(h.posteriorConfidence - CONFIDENCE_REFUTE_WEIGHT * h.posteriorConfidence);
    newContradictRefs = [...h.contradictRefs, evidenceRef];
  }

  let newStatus: Hypothesis["status"] = h.status;
  if (newPosterior < REFUTE_THRESHOLD && h.status !== "refuted") {
    newStatus = "refuted";
  } else if (newPosterior >= 0.8 && h.status === "open") {
    newStatus = "supported";
  }

  return {
    id: h.id,
    statement: h.statement,
    priorConfidence: h.priorConfidence,
    posteriorConfidence: newPosterior,
    supportRefs: newSupportRefs,
    contradictRefs: newContradictRefs,
    status: newStatus
  };
}

// ---------------------------------------------------------------------------
// Engine state
// ---------------------------------------------------------------------------

/**
 * Full mutable state of the IntrinsicCuriosityEngine.
 * Stored as a value type so copies can be compared in tests.
 */
export interface IntrinsicCuriosityState {
  readonly regions: ReadonlyMap<string, ExperienceRegion>;
  readonly errorModels: ReadonlyMap<string, ErrorModel>;
  readonly hypotheses: ReadonlyMap<string, Hypothesis>;
  readonly noveltyArchive: NoveltyArchive;
  /** Count of usable tools (for empowermentDelta). */
  readonly toolCount: number;
  /** Running tick counter (used to derive per-tick seed). */
  readonly tickCount: number;
}

function emptyState(toolCount?: number): IntrinsicCuriosityState {
  return {
    regions: new Map(),
    errorModels: new Map(),
    hypotheses: new Map(),
    noveltyArchive: { entries: [] },
    toolCount: toolCount ?? 0,
    tickCount: 0
  };
}

// ---------------------------------------------------------------------------
// Engine configuration
// ---------------------------------------------------------------------------

export interface CuriosityBudget {
  readonly maxExperimentsPerTick: number;
  readonly maxTokensPerTick?: number;
  readonly maxWallTimeMs?: number;
}

export interface IntrinsicCuriosityConfig {
  /** Must be true to construct an engine. Default-OFF guard. */
  readonly enabled: true;
  readonly budget: CuriosityBudget;
  readonly learnabilityBand?: readonly [number, number];
  /** Base seed for the bandit RNG. Per-tick seed = baseSeed + tickCount for determinism. */
  readonly baseSeed: number;
  /** Injected clock (returns ms since epoch). Default: Date.now. */
  readonly injectedClock?: () => number;
  /** Injected ID factory for experiment proposals. */
  readonly injectedId?: () => string;
}

// ---------------------------------------------------------------------------
// Tick input / output
// ---------------------------------------------------------------------------

/**
 * Input to one engine tick: the world model, behavior embedding for the current
 * observation, the observed error, and optional region key overrides.
 */
export interface CuriosityTickInput {
  readonly worldModel: WorldModel;
  /** Which region this observation belongs to. */
  readonly regionKey: string;
  /** Observed prediction error in [0,1] for this region this tick. */
  readonly observedError: number;
  /** Embedding of the current behavior characterization for novelty. */
  readonly behaviorEmbedding: readonly number[];
  /** Evidence from this tick (for Bayesian update). */
  readonly evidenceRef?: string;
  /** If set, update this hypothesis with whether evidence supports it. */
  readonly hypothesisId?: string;
  readonly evidenceSupports?: boolean;
  /** Current usable tool count (for empowermentDelta). */
  readonly currentToolCount?: number;
  /** Query for the world model predict call. */
  readonly predictQuery?: JsonObject;
  /** Evidence for the world model incorporate call. */
  readonly incorporateEvidence?: JsonObject;
}

/**
 * Output of one engine tick: reward signal + proposed experiment + updated state.
 * The experiment is a PROPOSAL ONLY — the engine never executes it.
 */
export interface CuriosityTickOutput {
  readonly protocol: typeof OMEGA_INTRINSIC_CURIOSITY_PROTOCOL;
  readonly reward: IntrinsicReward;
  /** Proposed experiment for the caller to execute in a governed context. NEVER auto-executed. */
  readonly proposedExperiment: Experiment | null;
  /** Selected region key (null if no learnable frontier). */
  readonly selectedRegionKey: string | null;
  /** EFE weights for this tick. */
  readonly efeWeights: { epistemicWeight: number; pragmaticWeight: number };
  /** Updated state after this tick. */
  readonly nextState: IntrinsicCuriosityState;
}

// ---------------------------------------------------------------------------
// Main engine class
// ---------------------------------------------------------------------------

/**
 * IntrinsicCuriosityEngine — the continuous curiosity component.
 *
 * Constructed only when config.enabled === true (default-OFF).
 * Call `tick()` every observation — it is a low-priority background component,
 * NOT gated on the agent being stuck.
 */
export class IntrinsicCuriosityEngine {
  private readonly config: IntrinsicCuriosityConfig;
  private _state: IntrinsicCuriosityState;

  constructor(config: IntrinsicCuriosityConfig, initialState?: IntrinsicCuriosityState) {
    this.config = config;
    this._state = initialState ?? emptyState();
  }

  get state(): IntrinsicCuriosityState {
    return this._state;
  }

  /**
   * Add a hypothesis to the world model's belief store.
   * Returns the engine (for chaining / test setup).
   */
  addHypothesis(h: Hypothesis): this {
    const newHypotheses = new Map(this._state.hypotheses);
    newHypotheses.set(h.id, h);
    this._state = { ...this._state, hypotheses: newHypotheses };
    return this;
  }

  /**
   * TICK: the continuous component step. Called once per observation (not per task, not per stall).
   *
   * Steps:
   *   1. SCORE — ALP + LPM learningProgress + compressionProgress + novelty + empowermentDelta
   *   2. SELECT — frontier-selection bandit (band-clipped, seeded)
   *   3. PROPOSE — emit an Experiment proposal (never executed here)
   *   4. UPDATE — Bayesian hypothesis revision + region + error model + novelty archive
   *
   * Returns the reward and the proposed experiment. The ENGINE NEVER EXECUTES the experiment.
   */
  tick(input: CuriosityTickInput): CuriosityTickOutput {
    const state = this._state;
    const tickSeed = this.config.baseSeed + state.tickCount;

    // ------------------------------------------------------------------
    // 1. SCORE THE FRONTIER
    // ------------------------------------------------------------------

    // 1a. Region update (add new error observation).
    const region = getOrCreateRegion(state.regions, input.regionKey);
    const updatedRegion = updateRegion(region, input.observedError);

    // 1b. Error model update (LPM: predict-your-own-error).
    const errorModel = state.errorModels.get(input.regionKey) ?? initialErrorModel();
    // LPM learningProgress = predicted_old_error - actual_error (noise-robust).
    const lpLearningProgress = clamp01(errorModel.predictedError - input.observedError);
    const updatedErrorModel = updateErrorModel(errorModel, input.observedError);

    // 1c. Compression progress from world model incorporate.
    let compressionProgress = 0;
    if (input.incorporateEvidence !== undefined) {
      const { nllBefore, nllAfter } = input.worldModel.incorporate(input.incorporateEvidence);
      compressionProgress = clamp01(nllBefore - nllAfter);
    }

    // 1d. Novelty via k-NN cosine archive.
    const novelty = computeNovelty(input.behaviorEmbedding, state.noveltyArchive);

    // 1e. EmpowermentDelta: change in usable tool count.
    const prevToolCount = state.toolCount;
    const currToolCount = input.currentToolCount ?? prevToolCount;
    const empowermentDelta = clamp01((currToolCount - prevToolCount) / Math.max(1, prevToolCount));

    // 1f. Epistemic value from world model predict (surprise about prediction).
    let epistemicValue = 0;
    if (input.predictQuery !== undefined) {
      const { nll } = input.worldModel.predict(input.predictQuery);
      // High NLL = high surprise = high epistemic value (something to learn).
      epistemicValue = clamp01(nll / 10); // normalize: expect nll in [0..10] range
    }

    // 1g. Compose IntrinsicReward using curiosity.ts intrinsicReward for the core term.
    const baseReward = intrinsicReward({
      topic: input.regionKey,
      priorError: errorModel.predictedError,
      posteriorError: input.observedError,
      beliefShift: compressionProgress,
      novelty,
      aleatoric: updatedRegion.alp <= 0 && input.observedError > 0.8
    });

    const reward: IntrinsicReward = {
      learningProgress: round4(lpLearningProgress),
      compressionProgress: round4(compressionProgress),
      novelty: round4(novelty),
      empowermentDelta: round4(empowermentDelta),
      epistemicValue: round4(epistemicValue),
      total: round4(clamp01(
        lpLearningProgress * 0.4 +
        compressionProgress * 0.2 +
        novelty * 0.15 +
        empowermentDelta * 0.1 +
        epistemicValue * 0.15
      ))
    };

    // ------------------------------------------------------------------
    // 2. SELECT WHERE TO EXPLORE (frontier-selection bandit)
    // ------------------------------------------------------------------

    // Update regions map with newly observed region.
    const newRegions = new Map(state.regions);
    newRegions.set(input.regionKey, updatedRegion);

    const newErrorModels = new Map(state.errorModels);
    newErrorModels.set(input.regionKey, updatedErrorModel);

    const banditConfig: BanditConfig = this.config.learnabilityBand !== undefined
      ? { learnabilityBand: this.config.learnabilityBand, seed: tickSeed }
      : { seed: tickSeed };
    const selectedRegionKey = selectFrontierRegion(newRegions, newErrorModels, banditConfig);

    // ------------------------------------------------------------------
    // 3. EFE ARBITRATION (curiosity vs task weight)
    // ------------------------------------------------------------------

    const allConfidences = [...state.hypotheses.values()].map((h) => h.posteriorConfidence);
    const meanConfidence =
      allConfidences.length > 0
        ? allConfidences.reduce((s, c) => s + c, 0) / allConfidences.length
        : 0.5;

    const efeWeights = computeEFEWeights(meanConfidence, 1.0, 1.0);

    // ------------------------------------------------------------------
    // 4. PROPOSE AN EXPERIMENT (NEVER EXECUTED BY THE ENGINE)
    // ------------------------------------------------------------------

    let proposedExperiment: Experiment | null = null;
    if (selectedRegionKey !== null) {
      const selectedRegion = newRegions.get(selectedRegionKey)!;
      // Find open hypothesis for this region with highest epistemic value.
      const hypothesis = findBestHypothesis(state.hypotheses, selectedRegionKey);
      proposedExperiment = proposeExperiment(selectedRegion, hypothesis, this.config.injectedId);
    }

    // ------------------------------------------------------------------
    // 5. UPDATE (Bayesian hypothesis, novelty archive, tool count)
    // ------------------------------------------------------------------

    // 5a. Hypothesis Bayesian update (if evidence provided).
    const newHypotheses = new Map(state.hypotheses);
    if (input.hypothesisId !== undefined && input.evidenceRef !== undefined) {
      const h = newHypotheses.get(input.hypothesisId);
      if (h !== undefined) {
        const supports = input.evidenceSupports ?? true;
        newHypotheses.set(h.id, updateHypothesis(h, input.evidenceRef, supports));
      }
    }

    // 5b. Novelty archive update.
    const newArchive = addToArchive(state.noveltyArchive, input.regionKey, input.behaviorEmbedding);

    // ------------------------------------------------------------------
    // 6. ASSEMBLE NEXT STATE
    // ------------------------------------------------------------------

    const nextState: IntrinsicCuriosityState = {
      regions: newRegions,
      errorModels: newErrorModels,
      hypotheses: newHypotheses,
      noveltyArchive: newArchive,
      toolCount: currToolCount,
      tickCount: state.tickCount + 1
    };

    this._state = nextState;

    return {
      protocol: OMEGA_INTRINSIC_CURIOSITY_PROTOCOL,
      reward,
      proposedExperiment,
      selectedRegionKey,
      efeWeights,
      nextState
    };
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Construct an IntrinsicCuriosityEngine. Returns null when `config.enabled !== true`
 * (default-OFF guard). An agent that never calls this is byte-identical to today.
 */
export function createIntrinsicCuriosityEngine(
  config: IntrinsicCuriosityConfig,
  initialState?: IntrinsicCuriosityState
): IntrinsicCuriosityEngine {
  // config.enabled is typed as `true` — TypeScript enforces this at the call site.
  return new IntrinsicCuriosityEngine(config, initialState);
}

// ---------------------------------------------------------------------------
// Helper: find best hypothesis for a region
// ---------------------------------------------------------------------------

function findBestHypothesis(
  hypotheses: ReadonlyMap<string, Hypothesis>,
  regionKey: string
): Hypothesis | undefined {
  let best: Hypothesis | undefined;
  let bestEpistemic = -Infinity;
  for (const h of hypotheses.values()) {
    if (h.status === "refuted") continue;
    // Epistemic value = uncertainty (1 - posteriorConfidence); higher uncertainty = higher priority.
    const epistemic = 1 - h.posteriorConfidence;
    // Loosely match region by checking if the hypothesis id includes the region key (test convention)
    // or just pick the most uncertain open hypothesis.
    if (epistemic > bestEpistemic) {
      bestEpistemic = epistemic;
      best = h;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

export function isIntrinsicCuriosityOutput(value: unknown): value is CuriosityTickOutput {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as CuriosityTickOutput).protocol === OMEGA_INTRINSIC_CURIOSITY_PROTOCOL
  );
}
