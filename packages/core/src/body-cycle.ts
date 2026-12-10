import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { JsonObject } from "./types.js";

// Organ imports — COMPOSED, not reimplemented.
import {
  assessSurvival,
  type SurvivalEntity,
  type SurvivalOptions,
  type SurvivalPressureReport
} from "./survival-pressure.js";
import {
  detectKnowledgeGaps,
  generateCuriosityGoals,
  type CuriosityExperienceSignal,
  type CuriosityGoal,
  type DetectKnowledgeGapsOptions,
  type GenerateCuriosityGoalsOptions
} from "./curiosity.js";
import {
  assessKnowledgeDisorder,
  type KnowledgeItem,
  type AssessKnowledgeDisorderOptions,
  type KnowledgeDisorderReport
} from "./entropy.js";
import {
  createDualProcessRouter,
  executeDualProcess,
  type DualProcessSignal,
  type DualProcessPolicy,
  type DualProcessDecisionRecord
} from "./dual-process.js";
import {
  assessSolvability,
  recommendPersistence,
  type EfficacySignals,
  type EfficacySolvabilityReceipt,
  type EfficacyPersistenceRecommendation,
  type EfficacyPersistencePolicy
} from "./efficacy.js";
import {
  createBiasGuard,
  type BiasGuardRecord,
  type BiasGuardResult,
  type BiasGuardConfig
} from "./bias-guard.js";
import {
  selectTeacher,
  type MentorshipTeacher
} from "./mentorship.js";
import type { PeerTrace } from "./social-learning.js";

/**
 * Body-cycle orchestrator (`omega-body-cycle/v0`).
 *
 * Composes the six body components into ONE deterministic governed TICK so they work as a system:
 *
 *   DRIVES   → survival pressure (innovationPressure) + entropy (maintenanceDebt) set the agenda.
 *   ATTEND   → curiosity detects the top knowledge gap(s); innovationPressure dials exploration.
 *   THINK    → dual-process routes the chosen action fast or slow (injected executors).
 *   PERSIST  → efficacy decides whether to keep going — evidence-based, not sunk-cost.
 *   GATE     → bias-guard + efficacy check the decision; bias or stopped persistence is held back.
 *   RECEIPT  → a typed cycle receipt is emitted; output is ADMITTED or HELD (governed).
 *
 * Design invariants:
 *   - DEFAULT-OFF: nothing constructs or runs this unless the caller wires it in.
 *   - DETERMINISTIC: pure composition of components; no wall-clock reads (injectable `at`), no
 *     Math.random. Same state → same receipt fingerprint.
 *   - GOVERNED: fail-closed on bias or stopped persistence; blocked decisions are HELD.
 *   - ADVISORY: the receipt is a proposal + audit trail; acting is the caller's decision.
 *   - COMPOSED: component outputs appear verbatim on the receipt; nothing is reimplemented.
 */

export const OMEGA_BODY_CYCLE_PROTOCOL = "omega-body-cycle/v0" as const;

// ---------------------------------------------------------------------------
// State — what the cycle reads from the environment
// ---------------------------------------------------------------------------

/**
 * The state snapshot the body-cycle inspects in one tick.
 *
 * Every field maps directly to what an component needs:
 *   - `entities`        → survival-pressure assessSurvival
 *   - `knowledgeItems`  → entropy assessKnowledgeDisorder
 *   - `experienceSignals` → curiosity detectKnowledgeGaps / generateCuriosityGoals
 *   - `thinkSignal`     → dual-process routing signal (novelty, confidence, risk)
 *   - `efficacySignals` → efficacy assessSolvability
 *   - `biasRecord`      → bias-guard detectBiases
 */
export interface BodyCycleState {
  /** Entities under selection (agents, skills, strategies). Forwarded to assessSurvival. */
  readonly entities: readonly SurvivalEntity[];
  /** Knowledge/memory items to assess for disorder/staleness. Forwarded to assessKnowledgeDisorder. */
  readonly knowledgeItems: readonly KnowledgeItem[];
  /** Running experience signals for curiosity gap detection. Forwarded to detectKnowledgeGaps. */
  readonly experienceSignals: readonly CuriosityExperienceSignal[];
  /** Signal for dual-process routing: novelty, confidence, risk. Forwarded to the router. */
  readonly thinkSignal: DualProcessSignal;
  /** Signals for efficacy / persistence assessment. Forwarded to assessSolvability. */
  readonly efficacySignals: EfficacySignals;
  /** The decision record for bias-guard to check. Forwarded to guard.evaluate(). */
  readonly biasRecord: BiasGuardRecord;

  // ---- Optional learning inputs (all default-OFF: absent = no learning decision is made) ----

  /**
   * Pool of available teachers (from `mentorship.ts`). When present, `selectTeacher` is called
   * against the chosen gap's ability to determine whether directed mentorship is possible.
   * Absent or empty ⇒ no teacher available; mode falls through to imitation / experiment.
   */
  readonly teachers?: readonly MentorshipTeacher[];

  /**
   * Pool of peer success traces (from `social-learning.ts`). When present, the cycle checks
   * whether any trace's topic matches the chosen gap's topic and has `outcome: "passed"`.
   * Absent or empty ⇒ no peer success available; mode falls through to experiment.
   */
  readonly peerSuccessTraces?: readonly PeerTrace[];
}

// ---------------------------------------------------------------------------
// Options — injected ports + organ config
// ---------------------------------------------------------------------------

/**
 * Injected execution ports. The cycle is the ORCHESTRATION SKELETON; the heavy lifting
 * (model calls, tool calls, learning) happens in these injected functions.
 */
export interface BodyCyclePorts<T> {
  /** Fast-path executor (cheap/cached reasoning). */
  readonly fast: (signal: DualProcessSignal) => T | Promise<T>;
  /** Slow-path executor (deep/deliberate reasoning, receives fast result if escalated). */
  readonly slow: (signal: DualProcessSignal, fastResult: T | undefined) => T | Promise<T>;
  /** Optional metacognitive verify (fast result → true = OK, false = escalate to slow). */
  readonly verify?: (fastResult: T) => boolean | Promise<boolean>;
}

export interface BodyCycleOptions<T> {
  /** Injected executors for the think step. */
  readonly ports: BodyCyclePorts<T>;

  // Organ configuration (all optional; organs apply their own defaults).
  readonly survivalOptions?: SurvivalOptions;
  readonly entropyOptions?: AssessKnowledgeDisorderOptions;
  readonly curiosityDetectOptions?: DetectKnowledgeGapsOptions;
  readonly curiosityGoalOptions?: GenerateCuriosityGoalsOptions;
  readonly dualProcessPolicy?: DualProcessPolicy;
  readonly efficacyPolicy?: EfficacyPersistencePolicy;
  readonly biasGuardConfig?: BiasGuardConfig;

  /**
   * Scale factor: when innovationPressure rises above this, escalate the top curiosity goal
   * count by 2× (high-pressure ⇒ explore more aggressively). Default 0.6.
   */
  readonly explorationEscalationThreshold?: number;

  /** Injected timestamp for determinism. Default nowIso(). */
  readonly at?: string;
  /** Optional metadata forwarded verbatim onto the receipt. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Learning-mode decision — additive, default-OFF
// ---------------------------------------------------------------------------

/**
 * Which learning mode the cycle chose for the current gap.
 *
 *   - "mentorship" : a teacher is available whose specialization matches the gap's ability.
 *                    The actual teaching (curriculum design, distillation) is an INJECTED port —
 *                    this module only DECIDES the mode and identifies the teacher.
 *   - "imitation"  : no competent teacher available, but at least one peer success trace exists
 *                    for the gap's topic. Pattern extraction is in `social-learning.ts`.
 *   - "experiment" : neither teacher nor peer trace available; variation→selection→retention via
 *                    `experiment.ts`.
 */
export type LearningMode = "mentorship" | "imitation" | "experiment";

/**
 * The learning-mode decision for a cycle tick. Recorded on the receipt as `learningDecision` when
 * the state carries learning inputs (`teachers` and/or `peerSuccessTraces`). Absent otherwise —
 * this is the DEFAULT-OFF guarantee: existing callers see a byte-identical receipt.
 *
 * The decision is DETERMINISTIC: same state → same mode. No model call; pure composition of
 * `selectTeacher` (mentorship.ts) and a peer-trace presence check (social-learning.ts).
 */
export interface LearningDecision {
  /** The chosen learning mode. */
  readonly mode: LearningMode;
  /**
   * Human-readable rationale explaining which signal drove the choice. Useful for audit trails.
   */
  readonly rationale: string;
  /**
   * The ability (topic/capability) this decision was made for — derived from the top chosen goal.
   * Undefined when no curiosity goals were generated for this tick.
   */
  readonly ability?: string;
  /**
   * For mode "mentorship": the teacher selected by `selectTeacher`. Undefined for other modes.
   * The actual mentorship execution (curriculum, distillation) is the caller's injected port.
   */
  readonly selectedTeacher?: MentorshipTeacher;
}

// ---------------------------------------------------------------------------
// Cycle receipt — the governed output
// ---------------------------------------------------------------------------

/**
 * Whether the cycle's output passed the governance gate.
 *   - "admitted" : governance found no disqualifying bias or efficacy stop signal; the decision
 *                  is safe to act on.
 *   - "held"     : bias-guard held back the decision (biased/over-confident) OR efficacy
 *                  recommended stopping; do not act until the blockers are resolved.
 */
export type BodyCycleAdmission = "admitted" | "held";

/**
 * The typed cycle receipt emitted by one `runBodyCycle` tick.
 *
 * Every component's output appears here so callers have full auditability. The receipt is the
 * ONLY observable output of the cycle — no store writes, no side effects.
 */
export interface BodyCycleReceipt<T> {
  readonly protocol: typeof OMEGA_BODY_CYCLE_PROTOCOL;

  // STEP 1 — DRIVES
  /** Innovation pressure from survival component (0..1; high = under threat, explore harder). */
  readonly innovationPressure: number;
  /** Maintenance debt from entropy component (0..1; high = knowledge is stale/contradicted). */
  readonly maintenanceDebt: number;
  /** Full survival report (all entity assessments). */
  readonly survivalReport: SurvivalPressureReport;
  /** Full entropy / disorder report. */
  readonly disorderReport: KnowledgeDisorderReport;

  // STEP 2 — ATTEND
  /** Top curiosity goal(s) selected as the focus for this tick. */
  readonly chosenGoals: readonly CuriosityGoal[];
  /**
   * Whether exploration was escalated because innovationPressure was above threshold.
   * When true, twice as many curiosity goals were requested.
   */
  readonly explorationEscalated: boolean;

  // STEP 3 — THINK
  /** The dual-process decision record (path, routing reason, result). */
  readonly thinkRecord: DualProcessDecisionRecord<T>;
  /** The result from the think step (fast or slow). */
  readonly thinkResult: T;

  // STEP 4 — PERSIST
  /** Efficacy solvability receipt (belief score + components). */
  readonly efficacyReceipt: EfficacySolvabilityReceipt;
  /** Persistence recommendation (persist / persist-cautiously / stop). */
  readonly persistenceRecommendation: EfficacyPersistenceRecommendation;

  // STEP 5 — GATE
  /** Bias-guard result (flags, score, should-hold-back). */
  readonly biasGuardResult: BiasGuardResult;

  // STEP 6 — ADMISSION
  /** "admitted" if governance did not flag a hold-back; "held" otherwise. */
  readonly admission: BodyCycleAdmission;

  // STEP 7 — LEARN (optional, default-OFF)
  /**
   * Learning-mode decision for the chosen gap. Present only when the state carries learning
   * inputs (`teachers` and/or `peerSuccessTraces`). Absent ⇒ byte-identical to a receipt
   * produced before this field existed.
   */
  readonly learningDecision?: LearningDecision;

  // Meta
  /** Stable fingerprint of the receipt (SHA-256 over the deterministic fields). */
  readonly fingerprint: string;
  readonly at: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Core function
// ---------------------------------------------------------------------------

/**
 * Run ONE deterministic governed body-cycle tick. Composes the components:
 *
 *   1. DRIVES  — assessSurvival + assessKnowledgeDisorder → innovationPressure, maintenanceDebt
 *   2. ATTEND  — detectKnowledgeGaps + generateCuriosityGoals → chosenGoals (escalated by pressure)
 *   3. THINK   — executeDualProcess (injected fast/slow/verify) → thinkResult
 *   4. PERSIST — assessSolvability + recommendPersistence → persistenceRecommendation
 *   5. GATE    — biasGuard.evaluate → biasGuardResult
 *   6. EMIT    — typed BodyCycleReceipt with admission verdict (admitted / held)
 *   7. LEARN   — (DEFAULT-OFF) when state carries `teachers`/`peerSuccessTraces`: decide learning
 *                mode (mentorship via selectTeacher / imitation / experiment) and record on receipt.
 *                Absent inputs ⇒ receipt byte-identical to pre-feature (no `learningDecision` key).
 *
 * All component calls are PURE / DETERMINISTIC; the only async work is in the injected ports (step 3).
 * Default-OFF: nothing runs unless the caller constructs the state + options and calls this function.
 */
export async function runBodyCycle<T>(
  state: BodyCycleState,
  options: BodyCycleOptions<T>
): Promise<BodyCycleReceipt<T>> {
  const at = options.at ?? nowIso();
  const escalationThreshold = options.explorationEscalationThreshold ?? 0.6;

  // -------------------------------------------------------------------------
  // STEP 1 — DRIVES
  // -------------------------------------------------------------------------

  // 1a. Survival pressure: assess population fitness → innovationPressure
  const survivalReport = assessSurvival(state.entities, options.survivalOptions);
  const innovationPressure = survivalReport.innovationPressure;

  // 1b. Entropy / disorder: assess knowledge staleness → maintenanceDebt
  const disorderReport = assessKnowledgeDisorder(state.knowledgeItems, options.entropyOptions);
  const maintenanceDebt = disorderReport.maintenanceDebt;

  // -------------------------------------------------------------------------
  // STEP 2 — ATTEND (curiosity)
  // -------------------------------------------------------------------------

  // High innovationPressure escalates exploration: request 2× more goals.
  const explorationEscalated = innovationPressure >= escalationThreshold;
  const baseMaxGoals = options.curiosityGoalOptions?.maxGoals ?? 3;
  const effectiveMaxGoals = explorationEscalated ? baseMaxGoals * 2 : baseMaxGoals;

  const gaps = detectKnowledgeGaps(state.experienceSignals, options.curiosityDetectOptions);
  const chosenGoals = generateCuriosityGoals(gaps, {
    ...options.curiosityGoalOptions,
    maxGoals: effectiveMaxGoals,
    at
  });

  // -------------------------------------------------------------------------
  // STEP 3 — THINK (dual-process)
  // -------------------------------------------------------------------------

  const router = createDualProcessRouter(options.dualProcessPolicy);
  // exactOptionalPropertyTypes: only include verify in the ports object when it is defined.
  const thinkPorts = options.ports.verify !== undefined
    ? { fast: options.ports.fast, slow: options.ports.slow, verify: options.ports.verify }
    : { fast: options.ports.fast, slow: options.ports.slow };
  const { result: thinkResult, record: thinkRecord } = await executeDualProcess<T>(
    state.thinkSignal,
    router,
    thinkPorts
  );

  // -------------------------------------------------------------------------
  // STEP 4 — PERSIST (efficacy)
  // -------------------------------------------------------------------------

  const efficacyReceipt = assessSolvability(state.efficacySignals);
  const persistenceRecommendation = recommendPersistence(efficacyReceipt, options.efficacyPolicy);

  // -------------------------------------------------------------------------
  // STEP 5 — GATE (bias-guard)
  // -------------------------------------------------------------------------

  const guard = createBiasGuard(options.biasGuardConfig);
  const biasGuardResult = guard.evaluate(state.biasRecord);

  // -------------------------------------------------------------------------
  // STEP 6 — EMIT receipt (governed admission)
  // -------------------------------------------------------------------------

  const admission: BodyCycleAdmission =
    biasGuardResult.shouldHoldBack || persistenceShouldHoldAdmission(persistenceRecommendation)
      ? "held"
      : "admitted";

  // -------------------------------------------------------------------------
  // STEP 7 — LEARN (default-OFF: only runs when state carries learning inputs)
  // -------------------------------------------------------------------------
  //
  // Decision is DETERMINISTIC and PURE: composes selectTeacher (mentorship.ts) + a peer-trace
  // presence check (social-learning.ts). No model call; no reimplementation of organ logic.
  //
  // The mode is decided iff the state has teachers OR peerSuccessTraces. When both are absent the
  // receipt is byte-identical to pre-feature (learningDecision field is omitted entirely).

  const hasLearningInputs =
    (state.teachers !== undefined && state.teachers.length > 0) ||
    (state.peerSuccessTraces !== undefined && state.peerSuccessTraces.length > 0);

  let learningDecision: LearningDecision | undefined;

  if (hasLearningInputs) {
    // Derive the ability from the top chosen curiosity goal (highest informationGain).
    // CuriosityGoal carries `topic` and optional `capability`; we prefer `capability` when set
    // as it maps 1:1 to a teacher's `specialization`.
    const topGoal =
      chosenGoals.length > 0
        ? chosenGoals.reduce((best, g) =>
            g.informationGain > best.informationGain ? g : best
          )
        : undefined;

    const ability = topGoal !== undefined
      ? (topGoal.capability ?? topGoal.topic)
      : undefined;

    const teachers = state.teachers ?? [];
    const peerTraces = state.peerSuccessTraces ?? [];

    // BRANCH 1: a competent teacher is available for this ability (mentorship — directed).
    const teacher = ability !== undefined ? selectTeacher(ability, teachers) : undefined;

    if (teacher !== undefined) {
      // ability is guaranteed defined when teacher is defined (selectTeacher requires a string).
      learningDecision = {
        mode: "mentorship",
        rationale:
          `Teacher "${teacher.teacherId}" (competence ${teacher.competenceScore}) ` +
          `specializes in "${ability ?? ""}"; directed mentorship selected.`,
        ...(ability !== undefined ? { ability } : {}),
        selectedTeacher: teacher
      };
    } else {
      // BRANCH 2: no teacher, but a peer success trace is available for the gap's topic.
      const hasPeerSuccess = peerTraces.some(
        (t) =>
          t.outcome === "passed" &&
          (ability === undefined || t.steps.length > 0) &&
          // Match by topic: check if the trace's steps or metadata mention the topic/ability,
          // or fall back to trusting any passed trace when ability is undefined.
          (ability === undefined ||
            (t.metadata !== undefined &&
              typeof (t.metadata as Record<string, unknown>)["topic"] === "string" &&
              (t.metadata as Record<string, unknown>)["topic"] === ability) ||
            t.steps.some((s) =>
              s.description !== undefined &&
              ability !== undefined &&
              s.description.includes(ability)
            ))
      );

      if (hasPeerSuccess) {
        learningDecision = {
          mode: "imitation",
          rationale:
            `No teacher found for "${ability ?? "(unknown)"}"; ` +
            `a peer success trace is available — imitation selected (social-learning.ts).`,
          ...(ability !== undefined ? { ability } : {})
        };
      } else {
        // BRANCH 3: neither teacher nor peer trace — experiment (variation → retain).
        learningDecision = {
          mode: "experiment",
          rationale:
            `No teacher and no peer success trace for "${ability ?? "(unknown)"}"; ` +
            `experimentation selected (experiment.ts).`,
          ...(ability !== undefined ? { ability } : {})
        };
      }
    }
  }

  // Fingerprint over the deterministic driving fields (not the thinkResult which may be T).
  const fingerprintInput = {
    protocol: OMEGA_BODY_CYCLE_PROTOCOL,
    innovationPressure,
    maintenanceDebt,
    explorationEscalated,
    chosenGoalIds: chosenGoals.map((g) => g.goalId),
    thinkPath: thinkRecord.routing.path,
    thinkReason: thinkRecord.routing.reason,
    producedBy: thinkRecord.producedBy,
    belief: efficacyReceipt.belief,
    persistenceAction: persistenceRecommendation.action,
    biasScore: biasGuardResult.biasScore,
    admission
  };
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(fingerprintInput))
    .digest("hex")
    .slice(0, 32);

  const receipt: BodyCycleReceipt<T> = {
    protocol: OMEGA_BODY_CYCLE_PROTOCOL,
    // DRIVES
    innovationPressure,
    maintenanceDebt,
    survivalReport,
    disorderReport,
    // ATTEND
    chosenGoals,
    explorationEscalated,
    // THINK
    thinkRecord,
    thinkResult,
    // PERSIST
    efficacyReceipt,
    persistenceRecommendation,
    // GATE
    biasGuardResult,
    // ADMISSION
    admission,
    // LEARN (optional — default-OFF; absent when state carries no learning inputs)
    ...(learningDecision !== undefined ? { learningDecision } : {}),
    // META
    fingerprint,
    at,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };

  return receipt;
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

export function isBodyCycleReceipt<T = unknown>(value: unknown): value is BodyCycleReceipt<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { protocol?: unknown }).protocol === OMEGA_BODY_CYCLE_PROTOCOL &&
    typeof (value as { fingerprint?: unknown }).fingerprint === "string" &&
    typeof (value as { admission?: unknown }).admission === "string"
  );
}

function persistenceShouldHoldAdmission(
  recommendation: EfficacyPersistenceRecommendation | undefined
): boolean {
  const action = recommendation?.action as string | undefined;
  return action === "stop" || action === "hold";
}
