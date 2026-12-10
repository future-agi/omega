import { nowIso } from "./id.js";
import type { JsonObject } from "./types.js";

// Compose the REAL curiosity organ — do NOT reimplement learning-progress math.
import {
  detectKnowledgeGaps,
  generateCuriosityGoals,
  scoreInformationGain,
  OMEGA_CURIOSITY_PROTOCOL,
  type CuriosityExperienceSignal,
  type CuriosityGoal,
  type CuriosityKnowledgeGap,
  type GenerateCuriosityGoalsOptions,
  type DetectKnowledgeGapsOptions,
  type CuriosityScoringPolicy
} from "./curiosity.js";

/**
 * Embodied Curiosity Loop (`omega-embodied-curiosity-loop/v0`).
 *
 * Targets the failure mode observed in hard and long-horizon Terminal-Bench tasks: an agent that
 * keeps replaying the same failing sub-strategy, making no new information available to the model
 * ("looping in place"). The loop is the STALL DETECTOR + EXPLORATION PROPOSER bridge:
 *
 *   1. `detectStall` watches an agent's turn-by-turn progress signals. When N consecutive turns
 *      produce no new information (repeated identical failures, zero learning progress, no novel
 *      observations), the loop declares a stall.
 *
 *   2. `proposeExploration` (called when stalled) consults the curiosity component to rank candidate
 *      exploratory subgoals by EXPECTED LEARNING PROGRESS (Schmidhuber/Oudeyer), not raw novelty.
 *      The highest-information-gain REDUCIBLE FRONTIER subgoal is proposed first so the agent
 *      shifts to the subgoal most likely to reduce its prediction error — not just the most
 *      surprising or novel distraction (noisy-TV guard inherited from the curiosity component).
 *
 * Design constraints honored (same posture as context-rot / reliability-policy / curiosity):
 *   - DEFAULT-OFF: nothing runs unless a caller explicitly invokes it. An agent that never calls
 *     `detectStall` or `proposeExploration` is byte-identical to today.
 *   - DETERMINISTIC + PURE core: stall detection and exploration ranking are pure functions of
 *     injected inputs (no wall-clock, no random) so they are reproducible and unit-testable.
 *   - ADVISORY, never authoritative: `proposeExploration` returns PROPOSALS with provenance; it
 *     never executes them, never overrides safety/approval gates, and never spends resources.
 *   - COMPOSE, never reimplement: the learning-progress ranking is entirely delegated to
 *     `detectKnowledgeGaps` + `generateCuriosityGoals` from `curiosity.ts`. This module adds only
 *     the stall-detection window and the state-to-signal translation layer.
 */
export const OMEGA_EMBODIED_CURIOSITY_LOOP_PROTOCOL = "omega-embodied-curiosity-loop/v0" as const;

// ---------------------------------------------------------------------------
// Progress signal — what an agent emits each turn
// ---------------------------------------------------------------------------

/**
 * A progress signal the agent emits at the end of each turn. All numeric fields in [0,1].
 *
 * - `newInformationGained`: how much new, useful information the turn produced (0 = nothing new,
 *   e.g. same error re-observed; 1 = rich new observation). Primary stall indicator.
 * - `predictionError` + `priorError`: this turn's prediction error and the prior window's error on
 *   the same `topic`. When error is HIGH and FLAT (priorError ≈ predictionError), learning progress
 *   is zero — the canonical noisy-TV symptom that also signals a stall.
 * - `confidence`: agent's confidence in its current approach. Falling confidence alone is not a
 *   stall, but it is a gap signal the curiosity component can use to rank alternatives.
 * - `novelty`: how novel this turn's observation was relative to prior experience. A high-novelty,
 *   zero-learning-progress observation is the noisy-TV trap — the loop deprioritizes it.
 * - `aleatoric`: true when the agent knows the uncertainty on this topic is irreducible. Such turns
 *   count toward the stall window but never produce a rewarded curiosity goal.
 * - `topic`: the sub-problem or sub-skill the agent was working on. Required for curiosity ranking.
 */
export interface EmbodiedProgressSignal {
  readonly topic: string;
  readonly newInformationGained: number; // [0,1]; 0 = nothing new this turn
  readonly predictionError?: number; // [0,1]; current error on this topic
  readonly priorError?: number; // [0,1]; error on this topic one window ago
  readonly confidence?: number; // [0,1]; agent's confidence in its current approach
  readonly novelty?: number; // [0,1]; novelty of this turn's observation
  readonly aleatoric?: boolean; // true iff uncertainty is irreducible
  readonly capability?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Stall detector
// ---------------------------------------------------------------------------

export interface StallDetectorConfig {
  /**
   * Number of consecutive turns with no new information required to declare a stall. Default 3.
   * A turn has "no new information" when `newInformationGained < noProgressThreshold`.
   */
  readonly stallWindowTurns?: number;
  /**
   * A `newInformationGained` value at or below this is considered "no progress". Default 0.1.
   * Keeps the stall detector from triggering on a turn that produced even a small gain.
   */
  readonly noProgressThreshold?: number;
}

/**
 * A stall detector that watches a sliding window of progress signals. Stateless per call — it
 * consumes the FULL history of signals the caller supplies (most recent last) and checks whether
 * the tail matches the stall window. PURE, deterministic, default-OFF.
 *
 * Stall criteria (all must hold for the trailing `stallWindowTurns` signals):
 *   1. `newInformationGained <= noProgressThreshold` (the primary criterion: no new info)
 *   OR
 *   2. `predictionError` is provided AND `priorError` is provided AND learning progress <= 0
 *      (error is flat or rising — the noisy-TV indicator at the signal level).
 *
 * Either criterion on every signal in the window is sufficient.
 */
export function detectStall(
  signals: readonly EmbodiedProgressSignal[],
  config: StallDetectorConfig = {}
): boolean {
  const windowSize = config.stallWindowTurns ?? 3;
  const noProgressThreshold = config.noProgressThreshold ?? 0.1;

  if (signals.length < windowSize) {
    // Not enough history to declare a stall.
    return false;
  }

  const tail = signals.slice(-windowSize);

  return tail.every((signal) => isNoProgress(signal, noProgressThreshold));
}

/** True when a single signal represents no usable progress this turn. PURE. */
function isNoProgress(signal: EmbodiedProgressSignal, noProgressThreshold: number): boolean {
  // Primary criterion: no new information gained.
  if (signal.newInformationGained <= noProgressThreshold) {
    return true;
  }

  // Secondary: learning progress is non-positive (error flat or rising).
  if (
    typeof signal.predictionError === "number" &&
    typeof signal.priorError === "number"
  ) {
    const learningProgress = signal.priorError - signal.predictionError;
    if (learningProgress <= 0) {
      return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Exploration state
// ---------------------------------------------------------------------------

/**
 * The state the agent passes when it wants to explore out of a stall. Contains:
 *   - `recentSignals`: the progress signals from recent turns (most recent last). Used to build
 *     the curiosity experience signals the component will rank.
 *   - `candidateSubgoals`: optional explicit list of subgoals the agent is considering. Each maps
 *     to a curiosity signal so the component can rank them by expected learning progress. When absent,
 *     the loop synthesizes signals directly from `recentSignals`.
 *   - `at`: injected timestamp for determinism (default `nowIso()`).
 */
export interface EmbodiedExplorationState {
  readonly recentSignals: readonly EmbodiedProgressSignal[];
  readonly candidateSubgoals?: readonly EmbodiedSubgoalCandidate[];
  readonly at?: string;
  readonly scoringPolicy?: CuriosityScoringPolicy;
  readonly detectionOptions?: DetectKnowledgeGapsOptions;
  readonly goalOptions?: Omit<GenerateCuriosityGoalsOptions, "at" | "scoring">;
}

/**
 * A candidate subgoal the agent is considering. Maps to a curiosity experience signal so the component
 * can rank it. When `predictionError` and `priorError` are both provided, learning progress is
 * computed; a subgoal with flat/rising error (noisy-TV) will be deprioritized automatically.
 */
export interface EmbodiedSubgoalCandidate {
  readonly topic: string;
  readonly description: string;
  /** Agent's current prediction error on this subgoal, in [0,1]. 0 = already known; 1 = max uncertainty. */
  readonly predictionError?: number;
  /** Prior prediction error on this subgoal (error at t-τ). Drives learning-progress calculation. */
  readonly priorError?: number;
  readonly confidence?: number;
  readonly novelty?: number;
  readonly knowledgeFraction?: number;
  readonly aleatoric?: boolean;
  readonly capability?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Exploration proposal
// ---------------------------------------------------------------------------

/**
 * The result of `proposeExploration`. Contains the ranked list of exploratory curiosity goals
 * (highest expected learning progress first), plus provenance so a caller can audit the ranking.
 */
export interface EmbodiedExplorationProposal {
  readonly protocol: typeof OMEGA_EMBODIED_CURIOSITY_LOOP_PROTOCOL;
  /** Ranked curiosity goals, highest information-gain first. Delegate to the curiosity component. */
  readonly rankedGoals: readonly CuriosityGoal[];
  /** The knowledge gaps the component detected from the exploration state. */
  readonly detectedGaps: readonly CuriosityKnowledgeGap[];
  /** True when rankedGoals is non-empty (a frontier subgoal was found). */
  readonly hasReducibleFrontier: boolean;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

/**
 * Propose ranked exploratory subgoals for an agent that is stalled.
 *
 * Translates the agent's `EmbodiedExplorationState` into curiosity experience signals and delegates
 * ALL ranking to `detectKnowledgeGaps` + `generateCuriosityGoals` from the curiosity component.
 * The highest-information-gain REDUCIBLE FRONTIER goal is returned first; noisy-TV candidates
 * (high error, flat learning progress, or explicitly aleatoric) are deprioritized by the component.
 *
 * This function NEVER executes the proposed goal — it only proposes. Execution is the caller's
 * injected port. PURE given a fixed `at` (no side effects, no wall-clock, no random in ranking).
 */
export function proposeExploration(
  state: EmbodiedExplorationState
): EmbodiedExplorationProposal {
  const at = state.at ?? nowIso();

  // Build curiosity experience signals from the state.
  const experienceSignals: CuriosityExperienceSignal[] = buildExperienceSignals(state);

  // Delegate gap detection to the curiosity organ (pure, deterministic).
  const detectedGaps = detectKnowledgeGaps(experienceSignals, state.detectionOptions);

  // Delegate ranking to the curiosity organ's scoring + goal generation (pure, deterministic).
  // exactOptionalPropertyTypes: only spread `scoring` when it is actually defined.
  const goalOpts: GenerateCuriosityGoalsOptions = {
    ...state.goalOptions,
    at,
    ...(state.scoringPolicy !== undefined ? { scoring: state.scoringPolicy } : {})
  };
  const rankedGoals = generateCuriosityGoals(detectedGaps, goalOpts);

  return {
    protocol: OMEGA_EMBODIED_CURIOSITY_LOOP_PROTOCOL,
    rankedGoals,
    detectedGaps,
    hasReducibleFrontier: rankedGoals.length > 0,
    createdAt: at,
    ...(state.goalOptions?.metadata !== undefined ? { metadata: state.goalOptions.metadata } : {})
  };
}

// ---------------------------------------------------------------------------
// Signal translation (pure helpers)
// ---------------------------------------------------------------------------

/**
 * Translate an `EmbodiedExplorationState` into curiosity experience signals.
 *
 * Priority: if `candidateSubgoals` is provided, map each subgoal to a signal (the explicit
 * candidate list is the preferred source when the agent knows what alternatives it is weighing).
 * Otherwise fall through to synthesizing from `recentSignals` (the implicit source — the agent's
 * recent history tells us what topics are currently producing errors or surprises).
 */
function buildExperienceSignals(state: EmbodiedExplorationState): CuriosityExperienceSignal[] {
  if (state.candidateSubgoals !== undefined && state.candidateSubgoals.length > 0) {
    return state.candidateSubgoals.map(subgoalToExperienceSignal);
  }
  return state.recentSignals.map(progressSignalToExperienceSignal);
}

/**
 * Map an explicit subgoal candidate to a curiosity experience signal. The subgoal's
 * `predictionError` and `priorError` drive the learning-progress calculation in the curiosity
 * organ: a subgoal with flat/rising error is the noisy-TV pattern and will be deprioritized.
 */
function subgoalToExperienceSignal(candidate: EmbodiedSubgoalCandidate): CuriosityExperienceSignal {
  return {
    topic: candidate.topic,
    ...(candidate.confidence !== undefined ? { confidence: candidate.confidence } : {}),
    ...(candidate.predictionError !== undefined ? { predictionError: candidate.predictionError } : {}),
    ...(candidate.priorError !== undefined ? { priorError: candidate.priorError } : {}),
    ...(candidate.novelty !== undefined ? { novelty: candidate.novelty } : {}),
    ...(candidate.knowledgeFraction !== undefined ? { knowledgeFraction: candidate.knowledgeFraction } : {}),
    ...(candidate.aleatoric !== undefined ? { aleatoric: candidate.aleatoric } : {}),
    ...(candidate.capability !== undefined ? { capability: candidate.capability } : {}),
    ...(candidate.evidenceRefs !== undefined ? { evidenceRefs: candidate.evidenceRefs } : {}),
    ...(candidate.metadata !== undefined ? { metadata: candidate.metadata } : {})
  };
}

/**
 * Map an agent's progress signal (from the recent stall window) to a curiosity experience signal.
 * The mapping is straightforward: the same fields have the same semantics in both types.
 */
function progressSignalToExperienceSignal(signal: EmbodiedProgressSignal): CuriosityExperienceSignal {
  return {
    topic: signal.topic,
    ...(signal.confidence !== undefined ? { confidence: signal.confidence } : {}),
    ...(signal.predictionError !== undefined ? { predictionError: signal.predictionError } : {}),
    ...(signal.priorError !== undefined ? { priorError: signal.priorError } : {}),
    ...(signal.novelty !== undefined ? { novelty: signal.novelty } : {}),
    ...(signal.aleatoric !== undefined ? { aleatoric: signal.aleatoric } : {}),
    ...(signal.capability !== undefined ? { capability: signal.capability } : {}),
    ...(signal.evidenceRefs !== undefined ? { evidenceRefs: signal.evidenceRefs } : {}),
    ...(signal.metadata !== undefined ? { metadata: signal.metadata } : {})
  };
}

// ---------------------------------------------------------------------------
// Convenience: score a single gap (re-exports the curiosity organ's scorer)
// ---------------------------------------------------------------------------

/**
 * Score a single knowledge gap's expected information gain, delegating to the curiosity organ.
 * Exposed so callers can audit how individual gaps were ranked without re-entering the organ.
 */
export { scoreInformationGain } from "./curiosity.js";

// Re-export the curiosity protocol constant so callers can validate the curiosity goals inside
// the proposal without importing from curiosity.ts directly.
export { OMEGA_CURIOSITY_PROTOCOL };

// Re-export the curiosity goal type so callers have a single import point.
export type {
  CuriosityGoal,
  CuriosityKnowledgeGap,
  CuriosityExperienceSignal,
  CuriosityScoringPolicy
};
