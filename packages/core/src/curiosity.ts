import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * Curiosity component (`omega-curiosity/v0`).
 *
 * The missing primitive for an agent that can say "I don't know — and that gap is worth closing."
 * Everything Omega already learns from is REACTIVE: a task fails an eval, a correction is captured,
 * and the weak-task rail turns that into a trainable row. Curiosity is the PROACTIVE half: from the
 * agent's own running experience it detects knowledge GAPS, scores each by EXPECTED LEARNING PROGRESS
 * (Oudeyer's zone of maximal learnability), and emits prioritized curiosity GOALS/QUESTIONS that feed
 * the weak-task dataset BEFORE a failure forces the issue. It also exposes an intrinsic-reward signal
 * (novelty + surprise + learning progress) the runtime can consult to value an observation for itself.
 *
 * The single load-bearing design choice (Schmidhuber / Oudeyer): we reward the DERIVATIVE of error,
 * not raw error or raw novelty. A topic whose prediction error stays HIGH but FLAT (a noisy/random/
 * contested source — the "noisy-TV" trap) yields zero learning progress and is DEPRIORITIZED, exactly
 * like an already-mastered topic (error already low). Curiosity chases only the REDUCIBLE (epistemic)
 * uncertainty band where error is high AND falling — the frontier of intermediate novelty.
 *
 * Design constraints honored (the house posture — matches context-rot/reliability-policy):
 *   - DEFAULT-OFF: nothing here runs unless a caller explicitly invokes it; an agent that never calls
 *     the component is byte-identical to today. There is no hot-path hook and no auto-execution — the component
 *     only PROPOSES goals/questions; answering them (model/search/tool) is an INJECTED port the caller
 *     owns and gates.
 *   - DETERMINISTIC + PURE core: gap detection, scoring, goal generation, and intrinsic reward are pure
 *     functions of their inputs (no wall-clock/random in the scoring core), so results are reproducible
 *     and unit-testable. `at`/timestamps are injectable.
 *   - ADVISORY, never authoritative: goals are proposals with provenance + evidence; they re-prioritize
 *     what to learn, never override safety/approval gates or spend beyond an explicit caller budget.
 *   - LEARNING-PROGRESS, not raw novelty: the noisy-TV guard is a first-class requirement — an
 *     unlearnable region scores LOW even though its raw novelty/error is HIGH.
 */
export const OMEGA_CURIOSITY_PROTOCOL = "omega-curiosity/v0" as const;

/** Default learnability band (Oudeyer zone). Gaps whose competence sits in this band score highest. */
export const CURIOSITY_DEFAULT_FRONTIER_BAND: readonly [number, number] = [0.2, 0.8];
/** Default minimum information-gain score for a gap to become a curiosity goal. */
export const CURIOSITY_DEFAULT_MIN_INFORMATION_GAIN = 0.1;
/** Default cap on goals emitted per `generateCuriosityGoals` call (highest-value first). */
export const CURIOSITY_DEFAULT_MAX_GOALS = 16;

/**
 * The typed kinds of knowledge gap the component recognizes from experience signals. The kinds mirror the
 * "I-don't-know" triggers in the research: low-confidence outcomes, surprising/high-error events,
 * unresolved references, and novel inputs with no anchor in prior knowledge.
 */
export type CuriosityGapKind =
  | "low_confidence" // the agent produced an outcome it is not confident in
  | "high_surprise" // an observation moved beliefs a lot (high prediction error / Bayesian surprise)
  | "unresolved_reference" // a referenced entity/id/path the agent could not resolve
  | "novel_input"; // an input unlike anything in the agent's prior experience

export const CURIOSITY_GAP_KINDS_ALL: readonly CuriosityGapKind[] = [
  "low_confidence",
  "high_surprise",
  "unresolved_reference",
  "novel_input"
];

/**
 * One unit of running experience the component inspects. All fields are optional except `topic` so a
 * caller can feed whatever signal it has. Scores are normalized to [0,1]:
 *   - `confidence`: how sure the agent was in its outcome (1 = certain). Low ⇒ low_confidence gap.
 *   - `predictionError`: how wrong the agent's model was about this observation NOW (1 = max error).
 *     High ⇒ candidate high_surprise gap — but only REWARDED if it is FALLING (see priorError).
 *   - `priorError`: the agent's prediction error on this topic a window ago (error(t-τ)). Learning
 *     progress = priorError - predictionError. This is what separates a reducible (falling-error)
 *     gap from an unlearnable noisy-TV one (high but flat/rising error).
 *   - `novelty`: 1 - similarity to the closest thing already known. High ⇒ novel_input candidate.
 *   - `knowledgeFraction`: how much of this topic the agent already knows (Loewenstein inverted-U /
 *     gap-adjacency). Curiosity peaks at MODERATE values; ~0 (no anchor) and ~1 (mastered) both flat.
 *   - `unresolvedReference`: a token the agent could not resolve ⇒ unresolved_reference gap.
 *   - `aleatoric`: true if the topic's uncertainty is known IRREDUCIBLE (genuinely random/contested).
 *     Such gaps are marked and DEPRIORITIZED regardless of novelty/error (epistemic vs aleatoric).
 */
export interface CuriosityExperienceSignal {
  readonly topic: string;
  readonly confidence?: number;
  readonly predictionError?: number;
  readonly priorError?: number;
  readonly novelty?: number;
  readonly knowledgeFraction?: number;
  readonly unresolvedReference?: string;
  readonly aleatoric?: boolean;
  readonly capability?: string;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

/** A typed knowledge gap detected from one or more experience signals. */
export interface CuriosityKnowledgeGap {
  readonly gapId: string;
  readonly kind: CuriosityGapKind;
  readonly topic: string;
  readonly capability?: string;
  /** Best estimate of current competence on this topic in [0,1] (drives the Oudeyer band check). */
  readonly competence: number;
  /** Current prediction error on this topic in [0,1]. */
  readonly error: number;
  /** Learning progress = priorError - error, clamped to [0,1]. <=0 means no reducible signal. */
  readonly learningProgress: number;
  /** Raw novelty in [0,1]. */
  readonly novelty: number;
  /** True if this gap's uncertainty is irreducible (aleatoric) — marked, never chased. */
  readonly aleatoric: boolean;
  readonly evidenceRefs: readonly string[];
  readonly detail: string;
  readonly metadata?: JsonObject;
}

/**
 * An injected estimator can OVERRIDE the pure score for a gap — e.g. a learned model that predicts
 * expected information gain better than the heuristic. Must be pure/deterministic for a deterministic
 * pipeline; if it throws or returns a non-finite number the heuristic score is used (fail-soft).
 */
export interface CuriosityInformationGainEstimator {
  estimate(gap: CuriosityKnowledgeGap): number;
}

export interface CuriosityScoringPolicy {
  /** Oudeyer zone: competence inside this band scores highest. Default [0.2, 0.8]. */
  readonly frontierBand?: readonly [number, number];
  /** Optional estimator port that overrides the heuristic information-gain score. */
  readonly estimator?: CuriosityInformationGainEstimator;
}

/**
 * The expected-learning-progress / information-gain score for ONE gap, in [0,1]. PURE.
 *
 * The mechanic (research synthesis): reward the reducible frontier, decline both the known and the
 * unlearnable.
 *   - Aleatoric (irreducible) gaps score 0 — never chase a noisy/contested source.
 *   - Learning progress (error falling) is the core multiplicand; a gap whose error is HIGH but FLAT
 *     (noisy-TV) has learningProgress <= 0 and therefore scores ~0 even with max novelty.
 *   - A frontier weight peaks when competence is mid-band (Oudeyer / Loewenstein inverted-U): a topic
 *     with no anchor (competence ~0) or already mastered (competence ~1) is down-weighted.
 *   - Novelty contributes but cannot rescue a non-reducible gap (it is a multiplicative floor, not a
 *     sum), so raw novelty alone never wins.
 * An injected estimator may override the result; a non-finite/throwing estimator falls back to the
 * heuristic (fail-soft, still deterministic for a deterministic estimator).
 */
export function scoreInformationGain(gap: CuriosityKnowledgeGap, policy: CuriosityScoringPolicy = {}): number {
  const heuristic = heuristicInformationGain(gap, policy.frontierBand ?? CURIOSITY_DEFAULT_FRONTIER_BAND);
  if (policy.estimator) {
    try {
      const override = policy.estimator.estimate(gap);
      if (Number.isFinite(override)) {
        return clamp01(override);
      }
    } catch {
      // fail-soft: fall through to the heuristic
    }
  }
  return heuristic;
}

function heuristicInformationGain(gap: CuriosityKnowledgeGap, band: readonly [number, number]): number {
  // Epistemic-only: an irreducible gap is worth nothing to explore.
  if (gap.aleatoric) return 0;

  // Learning progress is the load-bearing term. error(t-τ) - error(t); <=0 ⇒ nothing to gain.
  const lp = clamp01(gap.learningProgress);
  if (lp <= 0) return 0;

  // Frontier weight (Oudeyer zone / Loewenstein inverted-U): peaks mid-band, ~0 at the extremes.
  const frontier = frontierWeight(gap.competence, band);

  // Novelty as a multiplicative floor — present uncertainty that is worth resolving — but it cannot
  // by itself rescue a gap with no learning progress (lp already gates that above). Keep a floor so a
  // low-novelty-but-clearly-reducible gap still scores.
  const noveltyFactor = 0.5 + 0.5 * clamp01(gap.novelty);

  return clamp01(lp * frontier * noveltyFactor);
}

/**
 * Frontier weight: a smooth inverted-U over competence that is 1.0 at the band midpoint and decays to
 * 0 outside [0,1]. Competence inside the band stays high; competence near 0 (no anchor) or near 1
 * (mastered) is down-weighted. Pure, deterministic, no magic constants beyond the band itself.
 */
function frontierWeight(competence: number, band: readonly [number, number]): number {
  const c = clamp01(competence);
  const [lo, hi] = band;
  const mid = (lo + hi) / 2;
  const halfWidth = Math.max(1e-6, (hi - lo) / 2 + (1 - (hi - lo)) / 2);
  // Triangular kernel centered on the band midpoint, full width spanning [mid-halfWidth, mid+halfWidth].
  const distance = Math.abs(c - mid);
  return clamp01(1 - distance / halfWidth);
}

export interface DetectKnowledgeGapsOptions {
  /** Which gap kinds to detect. Default: all four. */
  readonly kinds?: readonly CuriosityGapKind[];
  /** A confidence at or below this is a low_confidence gap. Default 0.5. */
  readonly lowConfidenceThreshold?: number;
  /** A predictionError at or above this is a high_surprise candidate. Default 0.5. */
  readonly highSurpriseThreshold?: number;
  /** A novelty at or above this is a novel_input candidate. Default 0.6. */
  readonly noveltyThreshold?: number;
}

/**
 * Detect typed knowledge gaps from a batch of experience signals. PURE + DETERMINISTIC: a function of
 * the signals + thresholds, emitted in a stable order (by gapId). One signal may yield multiple gaps
 * (e.g. both low confidence AND high surprise). An aleatoric signal still produces a gap (so it is
 * VISIBLE and auditable) but the gap is marked `aleatoric:true` and will score 0 / be deprioritized.
 */
export function detectKnowledgeGaps(
  signals: readonly CuriosityExperienceSignal[],
  options: DetectKnowledgeGapsOptions = {}
): CuriosityKnowledgeGap[] {
  const enabled = new Set(options.kinds ?? CURIOSITY_GAP_KINDS_ALL);
  const lowConfidence = options.lowConfidenceThreshold ?? 0.5;
  const highSurprise = options.highSurpriseThreshold ?? 0.5;
  const noveltyFloor = options.noveltyThreshold ?? 0.6;

  const gaps: CuriosityKnowledgeGap[] = [];

  for (const signal of signals) {
    const topic = signal.topic.trim();
    if (topic.length === 0) continue;

    const confidence = finiteOr(signal.confidence, 1);
    const error = clamp01(finiteOr(signal.predictionError, 1 - confidence));
    const priorError = clamp01(finiteOr(signal.priorError, error));
    const learningProgress = clamp01(priorError - error);
    const novelty = clamp01(finiteOr(signal.novelty, 0));
    const aleatoric = signal.aleatoric === true;
    // Competence: prefer explicit knowledgeFraction; else infer from confidence (1 - error fallback).
    const competence = clamp01(finiteOr(signal.knowledgeFraction, confidence));
    const evidenceRefs = uniqueStrings(signal.evidenceRefs ?? []);

    const push = (kind: CuriosityGapKind, detail: string): void => {
      if (!enabled.has(kind)) return;
      gaps.push(
        buildGap({ kind, topic, competence, error, learningProgress, novelty, aleatoric, evidenceRefs, detail, signal })
      );
    };

    if (confidence <= lowConfidence) {
      push("low_confidence", `Outcome on '${topic}' was produced with low confidence (${round2(confidence)}).`);
    }
    if (error >= highSurprise) {
      push(
        "high_surprise",
        `Observation on '${topic}' was surprising (prediction error ${round2(error)}, learning progress ${round2(learningProgress)}).`
      );
    }
    const ref = signal.unresolvedReference?.trim();
    if (ref && ref.length > 0) {
      push("unresolved_reference", `Reference '${ref}' on topic '${topic}' could not be resolved from prior knowledge.`);
    }
    if (novelty >= noveltyFloor) {
      push("novel_input", `Input on '${topic}' is novel (novelty ${round2(novelty)}) relative to prior experience.`);
    }
  }

  return gaps.sort((a, b) => (a.gapId < b.gapId ? -1 : a.gapId > b.gapId ? 1 : 0));
}

function buildGap(input: {
  kind: CuriosityGapKind;
  topic: string;
  competence: number;
  error: number;
  learningProgress: number;
  novelty: number;
  aleatoric: boolean;
  evidenceRefs: readonly string[];
  detail: string;
  signal: CuriosityExperienceSignal;
}): CuriosityKnowledgeGap {
  const fingerprint = stableFingerprint({
    protocol: OMEGA_CURIOSITY_PROTOCOL,
    kind: input.kind,
    topic: input.topic,
    capability: input.signal.capability ?? null,
    reference: input.signal.unresolvedReference ?? null
  });
  return cleanObject<CuriosityKnowledgeGap>({
    gapId: `cur-gap-${fingerprint.slice(0, 16)}`,
    kind: input.kind,
    topic: input.topic,
    capability: input.signal.capability,
    competence: input.competence,
    error: input.error,
    learningProgress: input.learningProgress,
    novelty: input.novelty,
    aleatoric: input.aleatoric,
    evidenceRefs: input.evidenceRefs,
    detail: input.detail,
    metadata: input.signal.metadata
  });
}

/** The kind of action a curiosity goal proposes. Answering is an INJECTED port; the component never acts. */
export type CuriosityGoalAction = "ask_question" | "probe_tool" | "explore_task";

/**
 * A prioritized curiosity goal: a knowledge gap turned into a concrete, scored question/probe that
 * can be fed to the weak-task dataset (as a proactive "task the agent should learn") or surfaced to a
 * user. PROPOSAL ONLY — never executed by the component. `informationGain` is the ranking key.
 */
export interface CuriosityGoal {
  readonly protocol: typeof OMEGA_CURIOSITY_PROTOCOL;
  readonly goalId: string;
  readonly action: CuriosityGoalAction;
  readonly topic: string;
  readonly capability?: string;
  readonly question: string;
  readonly informationGain: number;
  readonly learningProgress: number;
  readonly novelty: number;
  readonly gapKind: CuriosityGapKind;
  readonly gapId: string;
  readonly evidenceRefs: readonly string[];
  readonly rationale: string;
  readonly status: "proposal";
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

export interface GenerateCuriosityGoalsOptions {
  readonly scoring?: CuriosityScoringPolicy;
  /** Minimum information-gain score for a gap to become a goal. Default 0.1. Drops mastered/unlearnable. */
  readonly minInformationGain?: number;
  /** Cap on goals returned (highest information-gain first). Default 16. */
  readonly maxGoals?: number;
  /** Injected timestamp for determinism. Default nowIso(). */
  readonly at?: string;
  readonly metadata?: JsonObject;
}

/**
 * Turn detected gaps into prioritized curiosity goals/questions. PURE given a fixed `at`.
 *
 * Each surviving gap (informationGain >= minInformationGain, AND not aleatoric — its score is already
 * 0 so the threshold drops it) becomes one goal whose `action` is chosen from the gap kind:
 *   - unresolved_reference ⇒ probe_tool (go resolve the dangling id/path)
 *   - novel_input          ⇒ explore_task (go try the novel thing)
 *   - low_confidence / high_surprise ⇒ ask_question (ask/learn to close the belief gap)
 * Goals are ranked by information gain (desc), then by gapId for a deterministic tie-break, and capped.
 * The returned `question` text is the concrete probe; the actual answering (model/search/tool) is the
 * caller's INJECTED port and is never performed here.
 */
export function generateCuriosityGoals(
  gaps: readonly CuriosityKnowledgeGap[],
  options: GenerateCuriosityGoalsOptions = {}
): CuriosityGoal[] {
  const minGain = options.minInformationGain ?? CURIOSITY_DEFAULT_MIN_INFORMATION_GAIN;
  const maxGoals = Math.max(0, options.maxGoals ?? CURIOSITY_DEFAULT_MAX_GOALS);
  const at = options.at ?? nowIso();
  const scoring = options.scoring ?? {};

  const scored = gaps
    .map((gap) => ({ gap, gain: scoreInformationGain(gap, scoring) }))
    .filter((entry) => entry.gain >= minGain)
    .sort((a, b) =>
      b.gain - a.gain || (a.gap.gapId < b.gap.gapId ? -1 : a.gap.gapId > b.gap.gapId ? 1 : 0)
    );

  const limited = maxGoals === 0 ? [] : scored.slice(0, maxGoals);

  return limited.map(({ gap, gain }) => {
    const action = goalActionForKind(gap.kind);
    const question = curiosityQuestion(gap, action);
    const goalFingerprint = stableFingerprint({
      protocol: OMEGA_CURIOSITY_PROTOCOL,
      gapId: gap.gapId,
      action,
      question
    });
    return cleanObject<CuriosityGoal>({
      protocol: OMEGA_CURIOSITY_PROTOCOL,
      goalId: `cur-goal-${goalFingerprint.slice(0, 16)}`,
      action,
      topic: gap.topic,
      capability: gap.capability,
      question,
      informationGain: round4(gain),
      learningProgress: round4(gap.learningProgress),
      novelty: round4(gap.novelty),
      gapKind: gap.kind,
      gapId: gap.gapId,
      evidenceRefs: gap.evidenceRefs,
      rationale: `Expected learning progress ${round2(gap.learningProgress)} on a topic at competence ${round2(gap.competence)} (Oudeyer frontier); information gain ${round2(gain)}.`,
      status: "proposal",
      createdAt: at,
      metadata: options.metadata
    });
  });
}

function goalActionForKind(kind: CuriosityGapKind): CuriosityGoalAction {
  switch (kind) {
    case "unresolved_reference":
      return "probe_tool";
    case "novel_input":
      return "explore_task";
    case "low_confidence":
    case "high_surprise":
      return "ask_question";
  }
}

function curiosityQuestion(gap: CuriosityKnowledgeGap, action: CuriosityGoalAction): string {
  switch (action) {
    case "probe_tool":
      return `What does '${gap.topic}' refer to, and how do I resolve it?`;
    case "explore_task":
      return `How does '${gap.topic}' work? It is novel and adjacent to what I know — worth learning.`;
    case "ask_question":
      return `What is the correct understanding of '${gap.topic}'? My current model is uncertain or was surprised.`;
  }
}

/**
 * A weak-task-shaped seed a curiosity goal contributes to the learning loop. This is the bridge to the
 * weak-task dataset: a curiosity goal becomes a PROACTIVE "task the agent should learn" alongside the
 * reactive failed-eval rows. Intentionally NOT an `OmegaWeakTaskDatasetRow` (those require a real
 * failure + correction); this is a typed seed the caller can persist or convert once an answer port
 * produces a correction. Pure / advisory / proposal.
 */
export interface CuriosityWeakTaskSeed {
  readonly protocol: typeof OMEGA_CURIOSITY_PROTOCOL;
  readonly seedId: string;
  readonly capability: string;
  readonly taskInput: string;
  readonly informationGain: number;
  readonly gapKind: CuriosityGapKind;
  readonly goalId: string;
  readonly evidenceRefs: readonly string[];
  readonly source: "curiosity";
}

/**
 * Project curiosity goals into weak-task seeds for the learning dataset. `capability` falls back to
 * the topic when a goal has no explicit capability, so every seed is bucketable by the weak-task
 * cohort curator. Deterministic, advisory, no answering performed.
 */
export function curiosityGoalsToWeakTaskSeeds(goals: readonly CuriosityGoal[]): CuriosityWeakTaskSeed[] {
  return goals.map((goal) =>
    cleanObject<CuriosityWeakTaskSeed>({
      protocol: OMEGA_CURIOSITY_PROTOCOL,
      seedId: `cur-seed-${goal.goalId.replace(/^cur-goal-/, "")}`,
      capability: goal.capability ?? goal.topic,
      taskInput: goal.question,
      informationGain: goal.informationGain,
      gapKind: goal.gapKind,
      goalId: goal.goalId,
      evidenceRefs: goal.evidenceRefs,
      source: "curiosity"
    })
  );
}

/**
 * The outcome of resolving a curiosity goal (or any observation), used to compute intrinsic reward and
 * to close the loop by updating the agent's competence estimate. All scores in [0,1].
 */
export interface CuriosityOutcome {
  readonly topic: string;
  /** Prediction error BEFORE ingesting this outcome (error(t-τ)). */
  readonly priorError: number;
  /** Prediction error AFTER ingesting this outcome (error(t)). */
  readonly posteriorError: number;
  /** How much the agent's beliefs MOVED (Bayesian-surprise analog), in [0,1]. */
  readonly beliefShift?: number;
  /** Raw novelty of the outcome, in [0,1]. */
  readonly novelty?: number;
  /** True if the source is known irreducible/aleatoric — intrinsic reward must collapse to ~0. */
  readonly aleatoric?: boolean;
}

/** The intrinsic-reward signal for one outcome. */
export interface CuriosityIntrinsicReward {
  readonly protocol: typeof OMEGA_CURIOSITY_PROTOCOL;
  readonly topic: string;
  /** The reward (in [0,1]) the agent grants ITSELF: learning progress, gated by reducibility. */
  readonly reward: number;
  /** Learning progress = priorError - posteriorError, clamped to [0,1]. The core of the reward. */
  readonly learningProgress: number;
  /** Belief movement (surprise) component, in [0,1]. */
  readonly surprise: number;
  /** Raw novelty component, in [0,1]. */
  readonly novelty: number;
  /** True if the reward was zeroed because the source is irreducible. */
  readonly aleatoric: boolean;
}

/**
 * Compute the intrinsic reward for an outcome. PURE.
 *
 * The canonical Schmidhuber/Oudeyer signal: reward the DERIVATIVE of error (bits saved / error fallen),
 * NOT raw surprise or novelty. Concretely reward = learningProgress, modestly amplified by belief
 * shift + novelty (which sharpen WHERE the progress came from) but FLOORED by learning progress:
 *   - An outcome that did NOT reduce error (priorError <= posteriorError) ⇒ learningProgress 0 ⇒
 *     reward ~0, even if it was novel/surprising. This is the noisy-TV guard: staring at random static
 *     is forever novel + surprising but never reduces error, so it earns nothing.
 *   - An aleatoric outcome ⇒ reward 0 (irreducible source, never rewarded).
 *   - An outcome that sharply reduced error ⇒ high reward, scaled up by how much beliefs moved.
 */
export function intrinsicReward(outcome: CuriosityOutcome): CuriosityIntrinsicReward {
  const priorError = clamp01(finiteOr(outcome.priorError, 0));
  const posteriorError = clamp01(finiteOr(outcome.posteriorError, priorError));
  const learningProgress = clamp01(priorError - posteriorError);
  const surprise = clamp01(finiteOr(outcome.beliefShift, learningProgress));
  const novelty = clamp01(finiteOr(outcome.novelty, 0));
  const aleatoric = outcome.aleatoric === true;

  // Reward is learning-progress GATED: lp is the multiplicand, so no progress ⇒ no reward regardless
  // of surprise/novelty (noisy-TV). Surprise + novelty only amplify a progress that actually happened.
  const amplifier = 1 + 0.5 * surprise + 0.25 * novelty; // in [1, 1.75]
  const reward = aleatoric ? 0 : clamp01(learningProgress * amplifier);

  return {
    protocol: OMEGA_CURIOSITY_PROTOCOL,
    topic: outcome.topic,
    reward: round4(reward),
    learningProgress: round4(learningProgress),
    surprise: round4(surprise),
    novelty: round4(novelty),
    aleatoric
  };
}

export function isCuriosityGoal(value: unknown): value is CuriosityGoal {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_CURIOSITY_PROTOCOL &&
    typeof value.goalId === "string" &&
    typeof value.informationGain === "number" &&
    value.status === "proposal"
  );
}

// ---------------------------------------------------------------------------
// helpers (pure)
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
