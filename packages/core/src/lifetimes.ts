import { createHash } from "node:crypto";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-lifetimes/v0` — the Samsara learning loop.
 *
 * Grounded in the Bhagavad Gita / Puranas: each "life" (a run / episode / training iteration)
 * carries its KARMA forward — its consolidated learnings, promoted skills, and archived mistakes
 * (saṃskāras) — into the NEXT life, which starts wiser and improves. The arc bends toward the
 * optimal agent (a moksha-like convergence). Mechanically this is continual-learning across
 * episodes with governed carry-forward.
 *
 * Design principles:
 * - Pure / deterministic: identical inputs → identical outputs. No I/O, no Math.random.
 * - Governed: a viveka (discernment) gate decides WHAT karma is worthy of carry-forward.
 *   Not everything carries — only the gated-worthy learnings persist.
 * - Reversible: every carry-forward operation records a rollback ref (the prior life's snapshot
 *   fingerprint) so the transition can be inspected or undone.
 * - Default-OFF: nothing in existing hot paths constructs this; byte-identical to pre-lifetimes
 *   behavior when unused.
 *
 * Core concepts:
 *   {@link LifeRecord}         — one iteration (outcome, learnings, fitness score, karma).
 *   {@link carryForward}       — viveka gate: selects WORTHY karma for the next life.
 *   {@link nextLife}           — seeds a new life with the accumulated carried wisdom.
 *   {@link lifetimeImprovement} — measures the rising competence curve across lives.
 */
export const OMEGA_LIFETIMES_PROTOCOL = "omega-lifetimes/v0" as const;

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

/**
 * The outcome of a single life (iteration / episode). Mirrors the self-learning loop's terminal
 * states, collapsed into the four samsaric states meaningful at the cross-life level.
 */
export type LifeOutcome =
  | "promoted"      // the agent improved and the improvement was gated as valid
  | "rejected"      // the agent tried but the gate rejected the improvement
  | "aborted"       // the life stopped early (not-ready, empty-split, etc.)
  | "lightweight";  // a lightweight surface fix was chosen (no weight change)

/**
 * A consolidated memory entry — one unit of learning carried across lives.
 * Corresponds to a promoted competency from the self-learning loop.
 */
export interface ConsolidatedMemory {
  /** The capability this memory is about (e.g. "citation-retrieval"). */
  readonly capability: string;
  /** A human-readable summary of what was learned. */
  readonly summary: string;
  /** The life index at which this was first consolidated. */
  readonly consolidatedAtLife: number;
  /** Free-form structured evidence or context for this memory. */
  readonly evidence?: JsonObject;
}

/**
 * A promoted skill — a concrete capability the agent has developed and gated.
 * These are the saṃskāras of positive experience.
 */
export interface PromotedSkill {
  /** The skill name / capability. */
  readonly skill: string;
  /** Opaque reference to the model or adapter weights that embody this skill. */
  readonly weightsRef?: string;
  /** The life index at which this skill was first promoted. */
  readonly promotedAtLife: number;
  /** The fitness score of the life that promoted this skill. */
  readonly promotedAtFitness: number;
}

/**
 * An archived mistake — a negative learning record the agent must NEVER repeat.
 * These are the saṃskāras of negative experience (the karma not to repeat).
 * Carrying these forward ensures the next life avoids the known-bad paths.
 */
export interface ArchivedMistake {
  /** A short identifier for this mistake class. */
  readonly mistakeId: string;
  /** What the mistake was (human-readable). */
  readonly description: string;
  /** Why it was rejected / why it is bad. */
  readonly regressionReasons: readonly string[];
  /** The cohort fingerprint this mistake is keyed to (mirrors negative-learning-store key). */
  readonly cohortFingerprint: string;
  /** The base model this mistake applies to. */
  readonly baseModel: string;
  /** The life index at which this mistake was archived. */
  readonly archivedAtLife: number;
}

/**
 * The karma of a life — what it accumulated (positive and negative).
 * This is the structure evaluated by the viveka gate in `carryForward`.
 */
export interface LifeKarma {
  /** Consolidated memories (positive saṃskāras). */
  readonly consolidatedMemory: readonly ConsolidatedMemory[];
  /** Promoted skills (embodied positive knowledge). */
  readonly promotedSkills: readonly PromotedSkill[];
  /** Archived mistakes (negative saṃskāras — avoid in future lives). */
  readonly archivedMistakes: readonly ArchivedMistake[];
}

/**
 * One life record — a single iteration / episode / training run.
 *
 * Analogous to one human lifetime: it has a beginning (prior state), a middle (what it did),
 * and an end (outcome + karma accumulated). The fitness score is the quantitative measure of
 * how well this life performed — the competence at end of life.
 */
export interface LifeRecord {
  /** Stable identity of this life. */
  readonly lifeId: string;
  /** Deterministic fingerprint over the life's content. */
  readonly fingerprint: string;
  /** Zero-based index of this life in the sequence (0 = first life). */
  readonly lifeIndex: number;
  /** ISO timestamp when this life was completed. */
  readonly completedAt: string;
  /** The terminal outcome of this life's learning attempt. */
  readonly outcome: LifeOutcome;
  /**
   * Fitness / competence score at the end of this life (0..1).
   * Higher is better. Used by `lifetimeImprovement` to measure the rising curve.
   * 0.0 = worst observed, 1.0 = optimal / moksha-convergence.
   */
  readonly fitnessScore: number;
  /**
   * Number of tasks / holdout rows the agent was evaluated on in this life.
   * Used to weight the fitness score in aggregate improvement metrics.
   */
  readonly evaluatedTaskCount: number;
  /**
   * The karma accumulated in this life — what it learned (positive) and what
   * mistakes it made (negative). The viveka gate in `carryForward` evaluates
   * this to decide what carries into the next life.
   */
  readonly karma: LifeKarma;
  /**
   * The fingerprint of the prior life's carried state (the "state at birth" of this life).
   * Used as the rollback reference — if this life's karma is later found to be bad,
   * the system can revert to the prior life's state.
   */
  readonly priorStateFingerprint?: string;
  /** Human-readable summary of this life. */
  readonly summary: string;
  /** Free-form provenance metadata. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// CarryForward — the viveka (discernment) gate
// ---------------------------------------------------------------------------

/**
 * The result of the viveka gate: what karma was selected as WORTHY for carry-forward,
 * what was dropped, and the rollback reference for reversibility.
 */
export interface CarriedKarma {
  readonly protocol: typeof OMEGA_LIFETIMES_PROTOCOL;
  /**
   * Stable fingerprint over the carried karma content.
   * Serves as the rollback reference for the NEXT life: the next life's
   * `priorStateFingerprint` is set to this value.
   */
  readonly fingerprint: string;
  /** The life this karma was carried FROM. */
  readonly fromLifeId: string;
  /** The life index this karma was carried from. */
  readonly fromLifeIndex: number;
  /**
   * The carried consolidated memories (those that passed the gate).
   * Only memories from PROMOTED lives carry forward by default — rejected / aborted lives
   * produced no gated improvements worth persisting.
   */
  readonly carriedMemory: readonly ConsolidatedMemory[];
  /**
   * The carried promoted skills (those that passed the gate).
   */
  readonly carriedSkills: readonly PromotedSkill[];
  /**
   * The carried archived mistakes (ALWAYS carry forward — the next life must NOT repeat them).
   * This is unconditional: negative karma always transfers, regardless of the gate outcome,
   * because avoiding known-bad paths is as important as retaining positive knowledge.
   */
  readonly carriedMistakes: readonly ArchivedMistake[];
  /**
   * Dropped memories (those that failed the gate).
   * Recorded for auditability — you can always see what was discarded.
   */
  readonly droppedMemory: readonly ConsolidatedMemory[];
  /**
   * Dropped skills (those that failed the gate).
   */
  readonly droppedSkills: readonly PromotedSkill[];
  /**
   * The gate policy that was applied. Null = default (promote-only gate).
   */
  readonly gatePolicyLabel: string;
  /**
   * Human-readable reasons for the gate decisions.
   */
  readonly reasons: readonly string[];
}

/**
 * The viveka gate policy — what the discernment gate uses to evaluate karma worthiness.
 * "viveka" (विवेक) in the Gita is the faculty of discernment: knowing what is real/worthy
 * from what is not, separating the eternal from the transient.
 */
export interface VivekaGatePolicy {
  /**
   * Minimum fitness score a life must have had to have its POSITIVE karma (memories, skills)
   * carried forward. Lives that performed poorly (below this threshold) had their positive
   * karma accumulated under too much noise — it is not yet trustworthy enough to carry.
   * Default: 0.0 (any promoted life's positive karma carries).
   */
  readonly minFitnessForPositiveKarma?: number;
  /**
   * Only carry memories/skills from lives whose outcome was "promoted" (the default).
   * When false, lightweight and aborted lives' partial learnings may also carry.
   * Default: true (promoted-only — strictest gate).
   */
  readonly promotedOnly?: boolean;
  /**
   * Maximum number of consolidated memories to carry (oldest/lowest-fitness are dropped
   * when this cap is exceeded). Prevents unbounded accumulation across many lives.
   * Default: no cap.
   */
  readonly maxCarriedMemories?: number;
  /**
   * Maximum number of promoted skills to carry.
   * Default: no cap.
   */
  readonly maxCarriedSkills?: number;
}

/**
 * `carryForward` — the viveka (discernment) gate.
 *
 * Selects WORTHY karma from `life` to persist into the next life. Not everything carries:
 *   - Positive karma (memories, skills): only from PROMOTED lives (by default) that meet the
 *     fitness threshold — the viveka gate discerns what is worth keeping.
 *   - Negative karma (archived mistakes): ALWAYS carry forward, unconditionally. The next life
 *     must know what paths are bad.
 *   - Rollback ref: the carried karma's fingerprint becomes the next life's `priorStateFingerprint`.
 *
 * Pure / deterministic: identical inputs → identical output.
 */
export function carryForward(life: LifeRecord, gate?: VivekaGatePolicy): CarriedKarma {
  const policy: Required<VivekaGatePolicy> = {
    minFitnessForPositiveKarma: gate?.minFitnessForPositiveKarma ?? 0.0,
    promotedOnly: gate?.promotedOnly ?? true,
    maxCarriedMemories: gate?.maxCarriedMemories ?? Number.MAX_SAFE_INTEGER,
    maxCarriedSkills: gate?.maxCarriedSkills ?? Number.MAX_SAFE_INTEGER
  };

  const reasons: string[] = [];

  // --- Gate 1: outcome check ---
  // Positive karma only carries from the right outcome class.
  const positiveKarmaEligible =
    !policy.promotedOnly || life.outcome === "promoted";

  if (!positiveKarmaEligible) {
    reasons.push(
      `Life ${life.lifeId} outcome="${life.outcome}" — positive karma gated out (promotedOnly=true); only negative karma carries.`
    );
  }

  // --- Gate 2: fitness threshold ---
  const meetsThreshold = life.fitnessScore >= policy.minFitnessForPositiveKarma;
  if (!meetsThreshold) {
    reasons.push(
      `Life ${life.lifeId} fitnessScore=${life.fitnessScore} below threshold ${policy.minFitnessForPositiveKarma} — positive karma dropped.`
    );
  }

  const shouldCarryPositive = positiveKarmaEligible && meetsThreshold;

  // --- Positive karma selection ---
  let candidateMemories = shouldCarryPositive
    ? [...life.karma.consolidatedMemory]
    : [];
  let candidateSkills = shouldCarryPositive
    ? [...life.karma.promotedSkills]
    : [];

  const droppedMemory: ConsolidatedMemory[] = shouldCarryPositive
    ? []
    : [...life.karma.consolidatedMemory];
  const droppedSkills: PromotedSkill[] = shouldCarryPositive
    ? []
    : [...life.karma.promotedSkills];

  // --- Cap enforcement (oldest/lowest-fitness dropped first) ---
  if (candidateMemories.length > policy.maxCarriedMemories) {
    // Keep the most recently consolidated (highest consolidatedAtLife) up to the cap.
    const sorted = [...candidateMemories].sort(
      (a, b) => b.consolidatedAtLife - a.consolidatedAtLife
    );
    const dropped = sorted.slice(policy.maxCarriedMemories);
    candidateMemories = sorted.slice(0, policy.maxCarriedMemories);
    droppedMemory.push(...dropped);
    reasons.push(
      `maxCarriedMemories=${policy.maxCarriedMemories} cap: dropped ${dropped.length} older consolidated memories.`
    );
  }

  if (candidateSkills.length > policy.maxCarriedSkills) {
    // Keep the highest-fitness promoted skills up to the cap.
    const sorted = [...candidateSkills].sort(
      (a, b) => b.promotedAtFitness - a.promotedAtFitness
    );
    const dropped = sorted.slice(policy.maxCarriedSkills);
    candidateSkills = sorted.slice(0, policy.maxCarriedSkills);
    droppedSkills.push(...dropped);
    reasons.push(
      `maxCarriedSkills=${policy.maxCarriedSkills} cap: dropped ${dropped.length} lower-fitness skills.`
    );
  }

  // --- Negative karma: ALWAYS carries, unconditionally ---
  const carriedMistakes = [...life.karma.archivedMistakes];
  if (carriedMistakes.length > 0) {
    reasons.push(
      `Negative karma: ${carriedMistakes.length} archived mistake(s) carry unconditionally (next life must avoid known-bad paths).`
    );
  }

  if (shouldCarryPositive && candidateMemories.length > 0) {
    reasons.push(
      `Positive karma: ${candidateMemories.length} consolidated memory(s) + ${candidateSkills.length} skill(s) carried (life outcome="${life.outcome}", fitness=${life.fitnessScore}).`
    );
  }

  const gatePolicyLabel = policy.promotedOnly
    ? `promoted-only(minFitness=${policy.minFitnessForPositiveKarma})`
    : `any-outcome(minFitness=${policy.minFitnessForPositiveKarma})`;

  const carriedKarma: Omit<CarriedKarma, "fingerprint"> = {
    protocol: OMEGA_LIFETIMES_PROTOCOL,
    fromLifeId: life.lifeId,
    fromLifeIndex: life.lifeIndex,
    carriedMemory: candidateMemories,
    carriedSkills: candidateSkills,
    carriedMistakes,
    droppedMemory,
    droppedSkills,
    gatePolicyLabel,
    reasons
  };

  const fingerprint = stableFingerprint({
    protocol: OMEGA_LIFETIMES_PROTOCOL,
    fromLifeId: life.lifeId,
    fromLifeIndex: life.lifeIndex,
    carriedMemory: candidateMemories.map((m) => ({ capability: m.capability, consolidatedAtLife: m.consolidatedAtLife })),
    carriedSkills: candidateSkills.map((s) => ({ skill: s.skill, promotedAtLife: s.promotedAtLife })),
    carriedMistakes: carriedMistakes.map((m) => ({ mistakeId: m.mistakeId, cohortFingerprint: m.cohortFingerprint })),
    gatePolicyLabel
  } as JsonValue);

  return { ...carriedKarma, fingerprint };
}

// ---------------------------------------------------------------------------
// NextLife — seed a new iteration with carried wisdom
// ---------------------------------------------------------------------------

/**
 * The starting state of a new life, seeded with carried wisdom from prior lives.
 */
export interface NewLifeSeed {
  readonly protocol: typeof OMEGA_LIFETIMES_PROTOCOL;
  /** The index this new life will have (= priorLives.length). */
  readonly lifeIndex: number;
  /**
   * The merged carried wisdom from all prior lives — the "state at birth" of this iteration.
   * Memories, skills, and mistakes are merged across all prior `CarriedKarma` entries,
   * deduplicating by capability/skill/mistakeId (latest consolidation wins for memories + skills;
   * union for mistakes — you never forget a mistake once archived).
   */
  readonly startingMemory: readonly ConsolidatedMemory[];
  readonly startingSkills: readonly PromotedSkill[];
  readonly startingMistakes: readonly ArchivedMistake[];
  /**
   * The fingerprint of the last carried state — this is the rollback ref the new life should
   * store as its `priorStateFingerprint`. If the new life's karma is later found to be bad,
   * the system reverts to this state.
   */
  readonly rollbackRef: string;
  /** ISO timestamp of seeding. */
  readonly seededAt: string;
  /** Provenance: which prior lives contributed to this seed. */
  readonly priorLifeIds: readonly string[];
  /** Human-readable summary of the seed state. */
  readonly summary: string;
}

/**
 * `nextLife` — seed a new iteration with the accumulated carried wisdom.
 *
 * Merges all `CarriedKarma` from prior lives (in order, oldest first) and returns the
 * starting state for the next life. Later lives' knowledge supersedes earlier lives' for
 * the same capability/skill (the most recent promotion wins). Archived mistakes accumulate
 * as a union — you never forget a mistake once it has been archived.
 *
 * Pure / deterministic: identical `priorLives` + `carried` → identical seed.
 */
export function nextLife(
  priorLives: readonly LifeRecord[],
  carried: readonly CarriedKarma[],
  seededAt?: string
): NewLifeSeed {
  const lifeIndex = priorLives.length;
  const at = seededAt ?? "1970-01-01T00:00:00.000Z";

  // Merge memories: later lives' memories for the same capability supersede earlier ones.
  const memoryByCapability = new Map<string, ConsolidatedMemory>();
  for (const c of carried) {
    for (const mem of c.carriedMemory) {
      const existing = memoryByCapability.get(mem.capability);
      if (existing === undefined || mem.consolidatedAtLife > existing.consolidatedAtLife) {
        memoryByCapability.set(mem.capability, mem);
      }
    }
  }
  const startingMemory = Array.from(memoryByCapability.values()).sort(
    (a, b) => a.capability.localeCompare(b.capability)
  );

  // Merge skills: later promotions for the same skill supersede earlier ones.
  const skillByName = new Map<string, PromotedSkill>();
  for (const c of carried) {
    for (const skill of c.carriedSkills) {
      const existing = skillByName.get(skill.skill);
      if (existing === undefined || skill.promotedAtLife > existing.promotedAtLife) {
        skillByName.set(skill.skill, skill);
      }
    }
  }
  const startingSkills = Array.from(skillByName.values()).sort(
    (a, b) => a.skill.localeCompare(b.skill)
  );

  // Merge mistakes: union — once archived, always archived.
  const mistakeById = new Map<string, ArchivedMistake>();
  for (const c of carried) {
    for (const mistake of c.carriedMistakes) {
      if (!mistakeById.has(mistake.mistakeId)) {
        mistakeById.set(mistake.mistakeId, mistake);
      }
    }
  }
  const startingMistakes = Array.from(mistakeById.values()).sort(
    (a, b) => a.mistakeId.localeCompare(b.mistakeId)
  );

  // Rollback ref = last carried fingerprint (or a constant if no carries).
  const lastCarried = carried[carried.length - 1];
  const rollbackRef = lastCarried?.fingerprint ?? "omega-lifetimes:genesis";

  const priorLifeIds = priorLives.map((l) => l.lifeId);

  const summary =
    priorLives.length === 0
      ? "First life — no prior karma. Starting from genesis."
      : `Life ${lifeIndex} seeded with ${startingMemory.length} memory(s), ${startingSkills.length} skill(s), ${startingMistakes.length} archived mistake(s) from ${priorLives.length} prior life(s).`;

  return {
    protocol: OMEGA_LIFETIMES_PROTOCOL,
    lifeIndex,
    startingMemory,
    startingSkills,
    startingMistakes,
    rollbackRef,
    seededAt: at,
    priorLifeIds,
    summary
  };
}

// ---------------------------------------------------------------------------
// LifetimeImprovement — measuring the rising competence curve
// ---------------------------------------------------------------------------

/**
 * A per-life data point in the competence curve.
 */
export interface LifetimeCompetencePoint {
  /** Zero-based life index. */
  readonly lifeIndex: number;
  /** The life's identity. */
  readonly lifeId: string;
  /** The life's outcome. */
  readonly outcome: LifeOutcome;
  /** Raw fitness score for this life (0..1). */
  readonly fitnessScore: number;
  /**
   * Running average fitness over all lives up to and including this one.
   * This is the "trend" value — a smoothed estimate of the agent's current competence level.
   */
  readonly runningAverageFitness: number;
  /**
   * Whether this life REGRESSED relative to the immediately preceding promoted life.
   * True when this life's fitnessScore < the last promoted life's fitnessScore.
   * False for the first life (nothing to compare to) or when there is no prior promoted life.
   */
  readonly isRegression: boolean;
  /**
   * The delta from the previous promoted life's fitness to this life's fitness.
   * Positive = improvement, negative = regression, undefined for the first promoted life.
   */
  readonly deltaFromPriorPromoted?: number;
}

/**
 * The result of `lifetimeImprovement` — the full competence curve across lives.
 */
export interface LifetimeImprovementReport {
  readonly protocol: typeof OMEGA_LIFETIMES_PROTOCOL;
  /** Stable fingerprint over the report content. */
  readonly fingerprint: string;
  /** Total number of lives in the input sequence. */
  readonly totalLives: number;
  /** Number of lives with outcome === "promoted". */
  readonly promotedLives: number;
  /** Per-life competence points (the curve). */
  readonly competenceCurve: readonly LifetimeCompetencePoint[];
  /**
   * Whether the curve is rising (the fitness trend is improving across promoted lives).
   * True iff no promoted life has a lower fitness than its predecessor promoted life.
   * Vacuously true with < 2 promoted lives.
   */
  readonly isRisingCurve: boolean;
  /**
   * The life indices where a REGRESSION was detected (a promoted life performed worse
   * than the prior promoted life). Empty = no regressions = clean rising curve.
   */
  readonly regressionAtLives: readonly number[];
  /**
   * Overall trend: the average fitness across ALL lives.
   */
  readonly overallAverageFitness: number;
  /**
   * The fitness delta from the first promoted life to the last promoted life.
   * Positive = net improvement across the agent's history. Undefined when < 2 promoted lives.
   */
  readonly firstToLastPromotedDelta?: number;
  /** Human-readable summary of the competence arc. */
  readonly summary: string;
}

/**
 * `lifetimeImprovement` — measure whether successive lives are IMPROVING.
 *
 * Produces the rising competence curve across lives + flags any regression. The arc toward
 * the optimal agent (moksha-convergence) is represented as a monotonically non-decreasing
 * fitness curve across promoted lives.
 *
 * Pure / deterministic: identical `lives` → identical report.
 */
export function lifetimeImprovement(lives: readonly LifeRecord[]): LifetimeImprovementReport {
  if (lives.length === 0) {
    const fingerprint = stableFingerprint({ protocol: OMEGA_LIFETIMES_PROTOCOL, lives: [] } as JsonValue);
    return {
      protocol: OMEGA_LIFETIMES_PROTOCOL,
      fingerprint,
      totalLives: 0,
      promotedLives: 0,
      competenceCurve: [],
      isRisingCurve: true,
      regressionAtLives: [],
      overallAverageFitness: 0,
      summary: "No lives to evaluate — curve is vacuously rising."
    };
  }

  const competenceCurve: LifetimeCompetencePoint[] = [];
  const regressionAtLives: number[] = [];
  let fitnessSum = 0;
  let promotedCount = 0;
  let lastPromotedFitness: number | undefined;
  let firstPromotedFitness: number | undefined;
  let lastPromotedFitnessForLast: number | undefined;
  let isRisingCurve = true;

  for (let i = 0; i < lives.length; i++) {
    const life = lives[i];
    if (life === undefined) continue;

    fitnessSum += life.fitnessScore;
    const runningAverageFitness = fitnessSum / (i + 1);

    let isRegression = false;
    let deltaFromPriorPromoted: number | undefined;

    if (life.outcome === "promoted") {
      promotedCount += 1;
      if (firstPromotedFitness === undefined) {
        firstPromotedFitness = life.fitnessScore;
      }

      if (lastPromotedFitness !== undefined) {
        deltaFromPriorPromoted = life.fitnessScore - lastPromotedFitness;
        if (life.fitnessScore < lastPromotedFitness) {
          isRegression = true;
          regressionAtLives.push(i);
          isRisingCurve = false;
        }
      }

      lastPromotedFitness = life.fitnessScore;
      lastPromotedFitnessForLast = life.fitnessScore;
    }

    const point: LifetimeCompetencePoint = {
      lifeIndex: i,
      lifeId: life.lifeId,
      outcome: life.outcome,
      fitnessScore: life.fitnessScore,
      runningAverageFitness,
      isRegression,
      ...(deltaFromPriorPromoted !== undefined ? { deltaFromPriorPromoted } : {})
    };

    competenceCurve.push(point);
  }

  const overallAverageFitness = lives.length > 0 ? fitnessSum / lives.length : 0;

  let firstToLastPromotedDelta: number | undefined;
  if (firstPromotedFitness !== undefined && lastPromotedFitnessForLast !== undefined && promotedCount >= 2) {
    firstToLastPromotedDelta = lastPromotedFitnessForLast - firstPromotedFitness;
  }

  const summary = buildImprovementSummary({
    totalLives: lives.length,
    promotedLives: promotedCount,
    isRisingCurve,
    regressionCount: regressionAtLives.length,
    overallAverageFitness,
    ...(firstToLastPromotedDelta !== undefined ? { firstToLastPromotedDelta } : {})
  });

  const fingerprint = stableFingerprint({
    protocol: OMEGA_LIFETIMES_PROTOCOL,
    totalLives: lives.length,
    promotedLives: promotedCount,
    isRisingCurve,
    overallAverageFitness,
    regressionAtLives
  } as JsonValue);

  return {
    protocol: OMEGA_LIFETIMES_PROTOCOL,
    fingerprint,
    totalLives: lives.length,
    promotedLives: promotedCount,
    competenceCurve,
    isRisingCurve,
    regressionAtLives,
    overallAverageFitness,
    ...(firstToLastPromotedDelta !== undefined ? { firstToLastPromotedDelta } : {}),
    summary
  };
}

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

/**
 * Guard: true iff `value` is a valid `LifeRecord`.
 */
export function isLifeRecord(value: unknown): value is LifeRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r["lifeId"] === "string" &&
    typeof r["fingerprint"] === "string" &&
    typeof r["lifeIndex"] === "number" &&
    typeof r["completedAt"] === "string" &&
    typeof r["outcome"] === "string" &&
    typeof r["fitnessScore"] === "number"
  );
}

/**
 * Guard: true iff `value` is a valid `CarriedKarma`.
 */
export function isCarriedKarma(value: unknown): value is CarriedKarma {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    r["protocol"] === OMEGA_LIFETIMES_PROTOCOL &&
    typeof r["fingerprint"] === "string" &&
    typeof r["fromLifeId"] === "string" &&
    Array.isArray(r["carriedMemory"]) &&
    Array.isArray(r["carriedSkills"]) &&
    Array.isArray(r["carriedMistakes"])
  );
}

// ---------------------------------------------------------------------------
// Helpers: LifeRecord factory
// ---------------------------------------------------------------------------

/**
 * Build a deterministic `LifeRecord` fingerprint from its stable content.
 * Call this from your integration code to populate `LifeRecord.fingerprint`.
 */
export function lifeRecordFingerprint(input: {
  readonly lifeId: string;
  readonly lifeIndex: number;
  readonly outcome: LifeOutcome;
  readonly fitnessScore: number;
  readonly karma: LifeKarma;
}): string {
  return stableFingerprint({
    protocol: OMEGA_LIFETIMES_PROTOCOL,
    lifeId: input.lifeId,
    lifeIndex: input.lifeIndex,
    outcome: input.outcome,
    fitnessScore: input.fitnessScore,
    consolidatedMemoryCount: input.karma.consolidatedMemory.length,
    promotedSkillCount: input.karma.promotedSkills.length,
    archivedMistakeCount: input.karma.archivedMistakes.length
  } as JsonValue);
}

// ---------------------------------------------------------------------------
// Private utilities
// ---------------------------------------------------------------------------

function buildImprovementSummary(opts: {
  readonly totalLives: number;
  readonly promotedLives: number;
  readonly isRisingCurve: boolean;
  readonly regressionCount: number;
  readonly overallAverageFitness: number;
  readonly firstToLastPromotedDelta?: number;
}): string {
  const { totalLives, promotedLives, isRisingCurve, regressionCount, overallAverageFitness, firstToLastPromotedDelta } = opts;
  const avgPct = (overallAverageFitness * 100).toFixed(1);
  const curveDesc = isRisingCurve
    ? "rising curve (no regressions — converging toward optimum)"
    : `non-monotonic curve (${regressionCount} regression(s) detected — agent got worse)`;
  const deltaDesc =
    firstToLastPromotedDelta !== undefined
      ? ` net delta first→last promoted: ${firstToLastPromotedDelta >= 0 ? "+" : ""}${(firstToLastPromotedDelta * 100).toFixed(1)}%`
      : "";

  return `Lifetimes: ${totalLives} life(s), ${promotedLives} promoted; avg fitness ${avgPct}%;${deltaDesc} ${curveDesc}.`;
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
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
