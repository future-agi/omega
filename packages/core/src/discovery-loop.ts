import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import {
  detectKnowledgeGaps,
  generateCuriosityGoals,
  type CuriosityGapKind,
  type CuriosityGoalAction,
  type CuriosityExperienceSignal,
  type CuriosityKnowledgeGap,
  type DetectKnowledgeGapsOptions,
  type GenerateCuriosityGoalsOptions
} from "./curiosity.js";
import {
  conjectureToExperimentVariant,
  imagine,
  type ImaginationConjecture,
  type ImaginationKnowledgeItem,
  type ImagineOptions
} from "./imagination.js";
import {
  isExperimentBlocked,
  runExperiment,
  type ExperimentOutcome,
  type ExperimentVariant,
  type ExperimentVariantResult,
  type VariantEvaluator
} from "./experiment.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * Discovery-path loop (`omega-discovery-loop/v0`).
 *
 * The owner's "FIRST path": creativity + imagining + curiosity. This module is the ORCHESTRATOR
 * that composes the three discovery components into a single governed arc — it reimplements NOTHING.
 *
 *   curiosity  → detects a knowledge GAP worth closing (the "I don't know, and it matters" signal)
 *   imagination → turns that gap into bold what-if CONJECTURES (proposals beyond the known)
 *   experiment  → turns conjectures into VARIANTS, scores them, selects a winner (variation→selection)
 *   discovery   → the winner becomes a reversible DISCOVERY PROPOSAL (retention, never auto-applied)
 *
 * The arc is the inverse of Omega's reactive learning rail: instead of waiting for a failure, the
 * agent PROACTIVELY notices its own frontier, imagines past it, and tests the imaginings. It is the
 * "imagine → conjecture → experiment" arc named in `imagination.ts`, with curiosity supplying the
 * WHICH (which gap to imagine about) at the front.
 *
 * Design constraints (the house posture — identical to curiosity/imagination/experiment):
 *   - DEFAULT-OFF: nothing here runs unless a caller explicitly invokes `runDiscoveryLoop`. There is
 *     no hot-path hook and no auto-execution. The loop only PROPOSES a discovery; applying it is the
 *     caller's gated decision.
 *   - MODEL STEPS INJECTED: the two non-deterministic, judgment-bearing steps are ports the caller
 *     supplies — the conjecture TEXT generator (`imagineOptions.generator`) and the variant EVALUATOR
 *     (`evaluator`). The structural/orchestration core (gap detection, conjecture structure, variant
 *     bridging, winner selection, proposal assembly) is pure. With deterministic ports the WHOLE loop
 *     output is deterministic and unit-testable without any LLM.
 *   - DETERMINISTIC: given a fixed `at` and deterministic injected ports, the `DiscoveryProposal` is a
 *     pure function of `state`. The proposalId is a stable fingerprint of the gap + winning conjecture
 *     (NOT of the experiment's wall-clock id), so re-runs are byte-identical. The underlying experiment
 *     still mints a fresh runtime id internally; the loop deliberately does NOT surface it in any
 *     equality-critical field.
 *   - REVERSIBLE / ADVISORY: a discovery is a PROPOSAL (`applied: false`) carrying a `rollbackRef`
 *     (the baseline variant id). It re-prioritizes what to pursue next; it never overrides a safety,
 *     approval, or spend gate, and it is never auto-applied.
 *   - FAIL-SOFT / FAIL-CLOSED: no detected gap ⇒ nothing imagined ⇒ nothing tested ⇒ `outcome:"no_gap"`
 *     and no proposal (the loop is a no-op, not an error). A gap that yields no testable conjecture, or
 *     an experiment that produces no winner clearing the baseline, ⇒ a non-proposing outcome that
 *     still reports WHY (auditable). Only a winner that clears the baseline margin yields a proposal.
 *
 * Compose READ-ONLY: this module imports the three components and calls their public functions. It does
 * not duplicate gap scoring, conjecture structures, or selection logic.
 */
export const OMEGA_DISCOVERY_LOOP_PROTOCOL = "omega-discovery-loop/v0" as const;

/**
 * The discovery-loop is DEFAULT-OFF. A caller flips this (or passes `enabled: true` to
 * `runDiscoveryLoop`) to opt in. With it off, the loop returns a `disabled` outcome and runs none of
 * the components — byte-identical to an agent that never had the loop.
 */
export const DISCOVERY_LOOP_DEFAULT_ENABLED = false;

/** Default cap on conjectures (and therefore experiment variants) the loop explores for the top gap. */
export const DISCOVERY_LOOP_DEFAULT_MAX_CONJECTURES = 8;

/**
 * Default minimum improvement over baseline for the experiment to emit a winner the loop will promote
 * to a discovery proposal. 0 = any strict improvement promotes (matches `experiment.ts` default).
 */
export const DISCOVERY_LOOP_DEFAULT_BASELINE_MARGIN = 0;

// ---------------------------------------------------------------------------
// Input state
// ---------------------------------------------------------------------------

/**
 * The state the discovery loop reads. The state supplies the raw material for each component:
 *   - `signals`: running-experience signals curiosity inspects to detect gaps (the WHICH).
 *   - `knowledge`: the knowledge base imagination draws conjectures from (the WHAT-IF).
 *   - `evaluator`: the INJECTED model/simulation port that scores each experiment variant.
 *
 * Everything else is an option with a house default. The loop is a pure function of this state given
 * a fixed `at` and deterministic injected ports.
 */
export interface DiscoveryLoopState {
  /** Running-experience signals curiosity detects gaps from. */
  readonly signals: readonly CuriosityExperienceSignal[];
  /** The knowledge base imagination generates conjectures from. */
  readonly knowledge: readonly ImaginationKnowledgeItem[];
  /** INJECTED port: scores a single experiment variant against the discovery goal. */
  readonly evaluator: VariantEvaluator;
  /** Master switch. Default-OFF unless `true` (or `DISCOVERY_LOOP_DEFAULT_ENABLED` is overridden). */
  readonly enabled?: boolean;
  /** Curiosity gap-detection knobs (thresholds / which kinds). Passed through read-only. */
  readonly detectOptions?: DetectKnowledgeGapsOptions;
  /** Curiosity goal-generation knobs (min information gain / scoring). Passed through read-only. */
  readonly goalOptions?: Omit<GenerateCuriosityGoalsOptions, "at">;
  /** Imagination knobs (structures / generator / scoring hints / min interestingness). Read-only. */
  readonly imagineOptions?: Omit<ImagineOptions, "at" | "maxConjectures">;
  /** Cap on conjectures (= experiment variants) explored for the chosen gap. Default 8. */
  readonly maxConjectures?: number;
  /**
   * Optional baseline variant the winner must beat for a discovery proposal to be emitted. If omitted,
   * the experiment uses a synthetic zero-score baseline (any positive winner clears margin 0).
   */
  readonly baseline?: ExperimentVariant;
  /** Minimum improvement over baseline for a winner to be promoted to a proposal. Default 0. */
  readonly baselineMargin?: number;
  /** Injected timestamp for determinism. Default `nowIso()`. */
  readonly at?: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** Why the loop ended. Exactly one applies. */
export type DiscoveryLoopOutcome =
  | "disabled" // loop is default-OFF and was not enabled — ran nothing
  | "no_gap" // curiosity detected no learning-worthy gap — nothing to imagine about
  | "no_conjecture" // a gap was found but imagination produced no testable conjecture
  | "no_winner" // conjectures were tested but none beat the baseline margin — no discovery
  | "discovered"; // a winner cleared the baseline — a reversible discovery proposal was produced

/** The executable next-step surface a caller can dispatch, gated by its own runtime policy. */
export type DiscoveryActionKind = "probe" | "try_approach" | "query";

/**
 * A concrete, machine-readable next action selected by the discovery loop.
 *
 * This is the actuation surface missing from a prompt-only curiosity hint: it names the kind of action,
 * the exact curiosity-gap target, the winning experiment variant to execute from, and the bounded
 * expected-learning-progress score that made the target worth pursuing. It is still a proposal, never
 * auto-executed; callers decide whether/how to run `payload`.
 */
export interface DiscoveryActionProposal {
  readonly protocol: typeof OMEGA_DISCOVERY_LOOP_PROTOCOL;
  /** Stable fingerprint of {gap, goal action, winning conjecture}. */
  readonly actionId: string;
  /** Concrete action primitive a caller can route to a tool/model/runtime handler. */
  readonly kind: DiscoveryActionKind;
  /** The real curiosity frontier target. This must be the selected gap's topic. */
  readonly target: string;
  readonly targetGapId: string;
  readonly targetGapKind: CuriosityGapKind;
  readonly capability?: string;
  /** The concrete curiosity question/probe produced by `generateCuriosityGoals`. */
  readonly question: string;
  /** The selected experiment variant that should drive this action. */
  readonly experimentVariantId: string;
  readonly conjectureId: string;
  /** Bounded [0,1] expected learning-progress score inherited from curiosity goal ranking. */
  readonly expectedLearningProgress: number;
  /** Machine-readable execution payload; no prose parsing required. */
  readonly payload: JsonObject;
  readonly rationale: string;
}

/**
 * The reversible discovery proposal — the loop's RETENTION step. It packages the winning conjecture
 * (the imagined what-if that survived experimental selection) as a never-auto-applied recommendation,
 * with full provenance back through experiment → imagination → curiosity and a rollback ref.
 */
export interface DiscoveryProposal {
  readonly protocol: typeof OMEGA_DISCOVERY_LOOP_PROTOCOL;
  /** Stable fingerprint of {gap, winning conjecture} — deterministic across re-runs. */
  readonly proposalId: string;
  /** The discovery goal the experiment optimized (derived from the curiosity gap). */
  readonly goal: string;
  /** The curiosity gap that seeded this discovery (the WHICH). */
  readonly gapId: string;
  /** The imagined conjecture that won experimental selection (the WHAT-IF that survived). */
  readonly conjectureId: string;
  /** The winning variant's human-readable label. */
  readonly winnerName: string | undefined;
  /** The winner's score on the evaluator's scale. */
  readonly winnerScore: number;
  /** Improvement over the baseline (absolute, evaluator scale). */
  readonly improvement: number;
  /** Concrete next action a caller can execute to pursue the selected curiosity gap. */
  readonly action: DiscoveryActionProposal;
  /**
   * Rollback reference: the baseline variant id. A caller applying this discovery can always revert by
   * reinstating the variant with this id. Surfaced straight from the experiment retain proposal.
   */
  readonly rollbackRef: string;
  /** Always false — a discovery is a PROPOSAL, never auto-applied. */
  readonly applied: false;
  /** Human-readable provenance trail for audit surfaces. */
  readonly rationale: string;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

/**
 * The full, deterministic record of one discovery-loop run. Carries the proposal (when discovered) AND
 * the intermediate component artifacts so the whole arc is auditable: which gap, which conjectures, which
 * variants, which winner, and why. The runtime experiment id is intentionally NOT a top-level field
 * (it is non-deterministic) — only the deterministic `proposalId` identifies a discovery.
 */
export interface DiscoveryLoopResult {
  readonly protocol: typeof OMEGA_DISCOVERY_LOOP_PROTOCOL;
  readonly outcome: DiscoveryLoopOutcome;
  /** The gap curiosity selected to imagine about (highest information gain). Absent when no_gap. */
  readonly gap: CuriosityKnowledgeGap | undefined;
  /** The discovery goal derived from the gap. Absent when disabled/no_gap. */
  readonly goal: string | undefined;
  /** The conjectures imagination produced for the gap (ranked). Empty unless a gap was imagined about. */
  readonly conjectures: readonly ImaginationConjecture[];
  /** The experiment variants bridged from the conjectures. Empty unless conjectures existed. */
  readonly variants: readonly ExperimentVariant[];
  /** Per-variant evaluator results. Empty unless an experiment ran. */
  readonly variantResults: readonly ExperimentVariantResult[];
  /** The winning variant id (deterministic tie-break). Absent unless an experiment produced a winner. */
  readonly winnerId: string | undefined;
  /** Concrete action proposal — present ONLY when `outcome === "discovered"`. */
  readonly action: DiscoveryActionProposal | undefined;
  /** The reversible discovery proposal — present ONLY when `outcome === "discovered"`. */
  readonly proposal: DiscoveryProposal | undefined;
  /** Human-readable reason the loop ended (always present, even on success). */
  readonly reason: string;
  readonly createdAt: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Core function: runDiscoveryLoop
// ---------------------------------------------------------------------------

/**
 * Run the discovery-path loop once: curiosity → imagination → experiment → reversible discovery.
 *
 * Pipeline (each step composes the corresponding component, read-only):
 *   1. CURIOSITY: `detectKnowledgeGaps(signals)` then `generateCuriosityGoals(gaps)` to pick the
 *      single HIGHEST-information-gain gap worth pursuing. No gap ⇒ `outcome:"no_gap"`, no proposal.
 *   2. IMAGINATION: `imagine(knowledge)` to generate bold what-if conjectures for that gap, ranked by
 *      interestingness × testability. No testable conjecture ⇒ `outcome:"no_conjecture"`.
 *   3. EXPERIMENT: bridge each conjecture via `conjectureToExperimentVariant`, then `runExperiment`
 *      with the INJECTED evaluator to score them and select a winner (variation → selection). No
 *      winner clearing the baseline margin ⇒ `outcome:"no_winner"`.
 *   4. DISCOVERY: package the winner as a reversible `DiscoveryProposal` (retention). ⇒ "discovered".
 *
 * DEFAULT-OFF: returns `outcome:"disabled"` and runs none of the components unless `state.enabled === true`
 * (or `DISCOVERY_LOOP_DEFAULT_ENABLED` has been overridden to true by the caller's build).
 *
 * DETERMINISTIC: with a fixed `at` and deterministic injected ports (generator + evaluator), the
 * returned `DiscoveryLoopResult` is a pure function of `state` — proposalId and all surfaced fields are
 * reproducible across re-runs.
 */
export async function runDiscoveryLoop(state: DiscoveryLoopState): Promise<DiscoveryLoopResult> {
  const at = state.at ?? nowIso();
  const enabled = state.enabled ?? DISCOVERY_LOOP_DEFAULT_ENABLED;

  const base = {
    protocol: OMEGA_DISCOVERY_LOOP_PROTOCOL,
    conjectures: [] as readonly ImaginationConjecture[],
    variants: [] as readonly ExperimentVariant[],
    variantResults: [] as readonly ExperimentVariantResult[],
    winnerId: undefined as string | undefined,
    action: undefined as DiscoveryActionProposal | undefined,
    proposal: undefined as DiscoveryProposal | undefined,
    createdAt: at
  };

  // DEFAULT-OFF: opt-in required. Run nothing.
  if (!enabled) {
    return finalize({
      ...base,
      outcome: "disabled",
      gap: undefined,
      goal: undefined,
      reason: "Discovery loop is default-OFF; it was not enabled, so no organ ran.",
      metadata: state.metadata
    });
  }

  // -------------------------------------------------------------------------
  // 1. CURIOSITY — detect gaps, pick the single highest-information-gain gap.
  // -------------------------------------------------------------------------
  const gaps = detectKnowledgeGaps(state.signals, state.detectOptions);
  const goals = generateCuriosityGoals(gaps, { ...state.goalOptions, at });

  if (goals.length === 0) {
    return finalize({
      ...base,
      outcome: "no_gap",
      gap: undefined,
      goal: undefined,
      reason:
        gaps.length === 0
          ? "Curiosity detected no knowledge gap in the supplied experience signals — nothing to imagine about."
          : "Curiosity detected gaps but none cleared the information-gain threshold (mastered/unlearnable/aleatoric) — no learning-worthy gap to pursue.",
      metadata: state.metadata
    });
  }

  // The top goal carries the gapId of the most learning-worthy gap (already ranked by the organ).
  const topGoal = goals[0]!;
  const gap = gaps.find((g) => g.gapId === topGoal.gapId);
  // gap is guaranteed present (goals derive from gaps), but stay fail-soft.
  if (!gap) {
    return finalize({
      ...base,
      outcome: "no_gap",
      gap: undefined,
      goal: undefined,
      reason: "Curiosity goal referenced a gap that could not be resolved — no gap to pursue.",
      metadata: state.metadata
    });
  }

  // The discovery goal the experiment optimizes is the curiosity question for this gap.
  const goal = topGoal.question;

  // -------------------------------------------------------------------------
  // 2. IMAGINATION — bold what-if conjectures for the chosen gap.
  // -------------------------------------------------------------------------
  const maxConjectures = Math.max(0, state.maxConjectures ?? DISCOVERY_LOOP_DEFAULT_MAX_CONJECTURES);
  const conjectures = imagine(state.knowledge, {
    ...state.imagineOptions,
    maxConjectures,
    at
  });

  if (conjectures.length === 0) {
    return finalize({
      ...base,
      outcome: "no_conjecture",
      gap,
      goal,
      reason:
        "Curiosity found a gap but imagination produced no testable conjecture from the knowledge base — nothing to experiment with.",
      metadata: state.metadata
    });
  }

  // -------------------------------------------------------------------------
  // 3. EXPERIMENT — conjectures become variants; select a winner (variation→selection).
  // -------------------------------------------------------------------------
  const variants = conjectures.map((c) => conjectureToExperimentVariant(c));
  const outcome: ExperimentOutcome = await runExperiment({
    goal,
    variants,
    evaluator: state.evaluator,
    ...(state.baseline !== undefined ? { baseline: state.baseline } : {}),
    baselineMargin: state.baselineMargin ?? DISCOVERY_LOOP_DEFAULT_BASELINE_MARGIN,
    ...(state.metadata !== undefined ? { metadata: state.metadata } : {})
  });

  // Fail-closed echo: an empty variant set is impossible here (conjectures.length > 0), but if the
  // experiment ever blocks, surface it as no_conjecture rather than crashing.
  if (isExperimentBlocked(outcome)) {
    return finalize({
      ...base,
      outcome: "no_conjecture",
      gap,
      goal,
      reason: `Experiment could not run: ${outcome.blockedReason}`,
      metadata: state.metadata
    });
  }

  // -------------------------------------------------------------------------
  // 4. DISCOVERY — the winner becomes a reversible proposal (retention), or no_winner.
  // -------------------------------------------------------------------------
  const winningConjecture =
    conjectures.find((c) => c.conjectureId === outcome.winner.id) ?? conjectures[0]!;

  if (outcome.retainProposal === undefined) {
    return finalize({
      ...base,
      outcome: "no_winner",
      gap,
      goal,
      conjectures,
      variants,
      variantResults: outcome.variantResults,
      winnerId: outcome.winner.id,
      reason: `Best conjecture scored ${outcome.winnerScore} but did not beat the baseline (${outcome.baselineScore}) by the required margin — no discovery to retain.`,
      metadata: state.metadata
    });
  }

  const retain = outcome.retainProposal;
  const proposalId = `disc-${stableFingerprint({
    protocol: OMEGA_DISCOVERY_LOOP_PROTOCOL,
    gapId: gap.gapId,
    conjectureId: winningConjecture.conjectureId
  }).slice(0, 16)}`;
  const action = buildDiscoveryAction({
    gap,
    goal,
    curiosityGoalAction: topGoal.action,
    question: topGoal.question,
    expectedLearningProgress: topGoal.informationGain,
    winningConjecture,
    winningVariant: retain.winner,
    winnerScore: retain.winnerScore,
    improvement: retain.improvement
  });

  const proposal: DiscoveryProposal = cleanObject<DiscoveryProposal>({
    protocol: OMEGA_DISCOVERY_LOOP_PROTOCOL,
    proposalId,
    goal,
    gapId: gap.gapId,
    conjectureId: winningConjecture.conjectureId,
    winnerName: retain.winner.name,
    winnerScore: retain.winnerScore,
    improvement: retain.improvement,
    action,
    rollbackRef: retain.rollbackRef,
    applied: false,
    rationale:
      `Curiosity flagged gap '${gap.topic}' (${gap.kind}); imagination conjectured via ${winningConjecture.structure} ` +
      `("${truncate(winningConjecture.text, 100)}"); experiment scored it ${retain.winnerScore}, ` +
      `+${retain.improvement} over baseline. Reversible (rollbackRef ${retain.rollbackRef}); not auto-applied.`,
    createdAt: at,
    metadata: state.metadata
  });

  return finalize({
    ...base,
    outcome: "discovered",
    gap,
    goal,
    conjectures,
    variants,
    variantResults: outcome.variantResults,
    winnerId: outcome.winner.id,
    action,
    proposal,
    reason: `Discovered: conjecture '${winningConjecture.conjectureId}' won with score ${retain.winnerScore} (+${retain.improvement}).`,
    metadata: state.metadata
  });
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** Type-guard: the loop produced a reversible discovery proposal. */
export function hasDiscovery(
  result: DiscoveryLoopResult
): result is DiscoveryLoopResult & { proposal: DiscoveryProposal; outcome: "discovered" } {
  return result.outcome === "discovered" && result.proposal !== undefined;
}

/** Type-guard: a value is a `DiscoveryProposal`. */
export function isDiscoveryProposal(value: unknown): value is DiscoveryProposal {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_DISCOVERY_LOOP_PROTOCOL &&
    typeof value.proposalId === "string" &&
    value.applied === false
  );
}

/** Type-guard: a value is a concrete discovery action proposal. */
export function isDiscoveryActionProposal(value: unknown): value is DiscoveryActionProposal {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_DISCOVERY_LOOP_PROTOCOL &&
    typeof value.actionId === "string" &&
    (value.kind === "probe" || value.kind === "try_approach" || value.kind === "query") &&
    typeof value.target === "string" &&
    typeof value.expectedLearningProgress === "number"
  );
}

// ---------------------------------------------------------------------------
// Helpers (pure)
// ---------------------------------------------------------------------------

/** Assemble the result, filling the discriminated fields not explicitly set by each branch. */
function finalize(input: {
  protocol: typeof OMEGA_DISCOVERY_LOOP_PROTOCOL;
  outcome: DiscoveryLoopOutcome;
  gap: CuriosityKnowledgeGap | undefined;
  goal: string | undefined;
  conjectures?: readonly ImaginationConjecture[];
  variants?: readonly ExperimentVariant[];
  variantResults?: readonly ExperimentVariantResult[];
  winnerId?: string | undefined;
  action?: DiscoveryActionProposal | undefined;
  proposal?: DiscoveryProposal | undefined;
  reason: string;
  createdAt: string;
  metadata?: JsonObject | undefined;
}): DiscoveryLoopResult {
  return {
    protocol: input.protocol,
    outcome: input.outcome,
    gap: input.gap,
    goal: input.goal,
    conjectures: input.conjectures ?? [],
    variants: input.variants ?? [],
    variantResults: input.variantResults ?? [],
    winnerId: input.winnerId,
    action: input.action,
    proposal: input.proposal,
    reason: input.reason,
    createdAt: input.createdAt,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  };
}

function buildDiscoveryAction(input: {
  readonly gap: CuriosityKnowledgeGap;
  readonly goal: string;
  readonly curiosityGoalAction: CuriosityGoalAction;
  readonly question: string;
  readonly expectedLearningProgress: number;
  readonly winningConjecture: ImaginationConjecture;
  readonly winningVariant: ExperimentVariant;
  readonly winnerScore: number;
  readonly improvement: number;
}): DiscoveryActionProposal {
  const kind = discoveryActionKindForGoal(input.curiosityGoalAction);
  const actionId = `disc-action-${stableFingerprint({
    protocol: OMEGA_DISCOVERY_LOOP_PROTOCOL,
    gapId: input.gap.gapId,
    curiosityGoalAction: input.curiosityGoalAction,
    conjectureId: input.winningConjecture.conjectureId,
    kind
  }).slice(0, 16)}`;

  return cleanObject<DiscoveryActionProposal>({
    protocol: OMEGA_DISCOVERY_LOOP_PROTOCOL,
    actionId,
    kind,
    target: input.gap.topic,
    targetGapId: input.gap.gapId,
    targetGapKind: input.gap.kind,
    capability: input.gap.capability,
    question: input.question,
    experimentVariantId: input.winningVariant.id,
    conjectureId: input.winningConjecture.conjectureId,
    expectedLearningProgress: round4(input.expectedLearningProgress),
    payload: cleanObject<JsonObject>({
      goal: input.goal,
      action: {
        kind,
        target: input.gap.topic,
        question: input.question
      },
      gap: {
        id: input.gap.gapId,
        topic: input.gap.topic,
        kind: input.gap.kind,
        capability: input.gap.capability,
        evidenceRefs: [...input.gap.evidenceRefs],
        learningProgress: input.gap.learningProgress,
        novelty: input.gap.novelty
      },
      experiment: {
        variantId: input.winningVariant.id,
        variantName: input.winningVariant.name,
        winnerScore: input.winnerScore,
        improvement: input.improvement,
        descriptor: input.winningVariant.descriptor
      },
      conjecture: {
        id: input.winningConjecture.conjectureId,
        structure: input.winningConjecture.structure,
        text: input.winningConjecture.text,
        sourceIds: [...input.winningConjecture.sourceIds],
        rankScore: input.winningConjecture.rankScore
      }
    }),
    rationale:
      `Pursue ${kind} on curiosity gap '${input.gap.topic}' (${input.gap.kind}) because ` +
      `expected learning progress is ${round4(input.expectedLearningProgress)} and experiment variant ` +
      `'${input.winningVariant.id}' won from conjecture '${input.winningConjecture.conjectureId}'.`
  });
}

function discoveryActionKindForGoal(action: CuriosityGoalAction): DiscoveryActionKind {
  switch (action) {
    case "probe_tool":
      return "probe";
    case "explore_task":
      return "try_approach";
    case "ask_question":
      return "query";
  }
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return textStart(text, maxLen - 1) + "…";
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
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
import { textStart } from "./society-text-cut.js";
