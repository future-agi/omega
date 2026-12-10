import { createHash } from "node:crypto";

/**
 * Survival pressure (`omega-survival-pressure/v0`) — the meta-driver of innovation. Per the
 * body-for-the-brain architecture, the faculty that *forces* all the others (curiosity, experiment,
 * society, learning) to run harder: the threat of death. Grounded in evolution and made governed:
 *
 *  - NATURAL SELECTION (Darwin; Campbell's blind-variation-selective-retention): under a carrying
 *    capacity, only the fittest entities (agents / skills / strategies / configs) survive; the unfit
 *    are culled — but reversibly (archived, not deleted; the moat: a culled thing can be revived).
 *  - NECESSITY → INVENTION (constraint-driven creativity): resource scarcity raises an INNOVATION
 *    PRESSURE signal that callers use to dial UP exploration/experimentation — the system innovates
 *    *because* it must, not idly.
 *  - RED QUEEN (Van Valen): a competitor threat raises the same pressure — keep innovating just to stay alive.
 *  - ANTIFRAGILITY (Taleb): a survived near-death (a fitness crash that did not cull) is recorded as a
 *    resilience lesson, so stress makes the population stronger (feeds negative-learning / collective-knowledge).
 *
 * Selection is a reversible PROPOSAL (never an auto-delete); deterministic; default-OFF (nothing
 * constructs it unless wired). The innovation-pressure signal is what the curiosity (`curiosity.ts`)
 * and experiment (`experiment.ts`) components read to escalate under threat.
 */

export const OMEGA_SURVIVAL_PRESSURE_PROTOCOL = "omega-survival-pressure/v0" as const;

export type SurvivalStatus = "thriving" | "viable" | "at_risk" | "culled";

/** A generic entity under selection — an agent, skill, strategy, or config competing to persist. */
export interface SurvivalEntity {
  readonly id: string;
  /** What kind of thing is competing to survive (agent/skill/strategy/config/...). */
  readonly kind: string;
  /** Fitness component: how often it succeeds (0..1). */
  readonly successRate: number;
  /** Fitness component: value per unit resource (0 wasteful … 1 efficient). Scarcity weighs this. */
  readonly costEfficiency?: number;
  /** Recency it last produced value (ms epoch); staleness pushes toward at_risk (use it or lose it). */
  readonly lastValuableAt?: number;
  readonly sampleSize: number;
}

export interface SurvivalAssessment {
  readonly entityId: string;
  readonly kind: string;
  /** Composite fitness 0..1 (success, weighted by efficiency, decayed by staleness). */
  readonly fitness: number;
  readonly status: SurvivalStatus;
}

export interface SurvivalOptions {
  /** Fitness strictly below ⇒ at_risk. Default 0.4. */
  readonly atRiskBelow?: number;
  /** Fitness at/above ⇒ thriving. Default 0.75. */
  readonly thrivingAtOrAbove?: number;
  /** Weight of cost-efficiency in fitness (scarcity sensitivity). Default 0.3. */
  readonly costWeight?: number;
  /** If set, an entity not valuable within this window is pushed at_risk (staleness pressure). */
  readonly stalenessMs?: number;
  /** Now (ms epoch) for staleness; required if stalenessMs is set. */
  readonly now?: number;
  /** Ignore fitness/cull decisions on entities with fewer samples than this. Default 1. */
  readonly minSampleSize?: number;
}

export interface SurvivalSelectionOptions extends SurvivalOptions {
  /**
   * When true, entities assessed as at_risk are culled even when the population is
   * at or below carrying capacity. Default false preserves the original
   * capacity-only selection semantics.
   */
  readonly cullAtRisk?: boolean;
}

export interface ThreatSignals {
  /** Mean population fitness (0..1). Low ⇒ pressure. */
  readonly populationFitness: number;
  /** Resource scarcity (0 abundant … 1 starving). High ⇒ pressure (necessity → invention). */
  readonly resourceScarcity?: number;
  /** A competitor is gaining (0..1). High ⇒ pressure (Red Queen). */
  readonly competitorThreat?: number;
  /** Recent failure rate (0..1). High ⇒ pressure. */
  readonly recentFailureRate?: number;
}

export interface SurvivalPressureReport {
  readonly protocol: typeof OMEGA_SURVIVAL_PRESSURE_PROTOCOL;
  readonly assessments: readonly SurvivalAssessment[];
  readonly populationFitness: number;
  readonly atRiskCount: number;
  /** 0..1 — rises as fitness falls / resources scarce / competitor threatens. Callers escalate exploration. */
  readonly innovationPressure: number;
  readonly fingerprint: string;
}

export interface SurvivalSelection {
  readonly protocol: typeof OMEGA_SURVIVAL_PRESSURE_PROTOCOL;
  /** The fittest entities that survive within the carrying capacity, fittest-first. */
  readonly survivors: readonly string[];
  /** The culled — a REVERSIBLE proposal (archived, not deleted). */
  readonly culled: readonly { readonly entityId: string; readonly kind: string; readonly fitness: number; readonly reason: string }[];
  readonly carryingCapacity: number;
  readonly innovationPressure: number;
  /** Restore-to: revive the culled. The moat — selection is reversible. */
  readonly rollbackRef: string;
  /** Always false — a proposal applied only by a governed step. */
  readonly applied: false;
  readonly fingerprint: string;
}

export interface SurvivalReproductionContext {
  readonly parentId: string;
  readonly offspringId: string;
  readonly generation: number;
}

export interface SurvivalReproductionOptions<TEntity> extends SurvivalReproductionContext {
  /** Human-readable trait names the offspring inherits from the parent. */
  readonly inheritedTraits: readonly string[];
  /** Builds the offspring entity from the parent and reproduction context. */
  readonly inherit: (parent: TEntity, context: SurvivalReproductionContext) => TEntity;
}

export interface SurvivalOffspringProposal<TEntity> {
  readonly protocol: typeof OMEGA_SURVIVAL_PRESSURE_PROTOCOL;
  readonly parentId: string;
  readonly offspringId: string;
  readonly generation: number;
  readonly entity: TEntity;
  readonly inheritedTraits: readonly string[];
  /** Restore-to: remove the offspring and return to the pre-reproduction roster. */
  readonly rollbackRef: string;
  /** Always false — a governed caller applies the offspring to live state. */
  readonly applied: false;
  readonly fingerprint: string;
}

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

function fitnessOf(e: SurvivalEntity, costWeight: number, stalenessMs: number | undefined, now: number | undefined): number {
  let f = (1 - costWeight) * clamp01(e.successRate) + costWeight * clamp01(e.costEfficiency ?? e.successRate);
  if (stalenessMs !== undefined && now !== undefined && e.lastValuableAt !== undefined) {
    const age = now - e.lastValuableAt;
    if (age > stalenessMs) {
      // staleness decay: the longer unused past the window, the more fitness erodes (use it or lose it)
      const overdue = Math.min(1, (age - stalenessMs) / stalenessMs);
      f = f * (1 - 0.5 * overdue);
    }
  }
  return clamp01(f);
}

/** Necessity → invention: combine threat signals into a single 0..1 innovation-pressure. */
export function innovationPressureFrom(signals: ThreatSignals): number {
  const lowFitness = 1 - clamp01(signals.populationFitness);
  const scarcity = clamp01(signals.resourceScarcity ?? 0);
  const competitor = clamp01(signals.competitorThreat ?? 0);
  const failure = clamp01(signals.recentFailureRate ?? 0);
  // weighted: survival-relevant threats add pressure; weights sum to 1.
  return clamp01(0.4 * lowFitness + 0.25 * scarcity + 0.2 * competitor + 0.15 * failure);
}

/** Assess each entity's fitness + survival status and the population's innovation pressure. */
export function assessSurvival(entities: readonly SurvivalEntity[], options: SurvivalOptions = {}): SurvivalPressureReport {
  const atRiskBelow = options.atRiskBelow ?? 0.4;
  const thrivingAtOrAbove = options.thrivingAtOrAbove ?? 0.75;
  const costWeight = options.costWeight ?? 0.3;

  const minSampleSize = Math.max(0, options.minSampleSize ?? 1);

  const assessments: SurvivalAssessment[] = entities.map((e) => {
    const fitness = fitnessOf(e, costWeight, options.stalenessMs, options.now);
    // Insufficient evidence is not unfitness: an entity with fewer samples than minSampleSize is
    // never classified at_risk (it has not had the chance to prove itself), so cullAtRisk cannot
    // remove it as "unfit". It still competes on rank for capacity-overflow trimming — carrying
    // capacity is a physical limit, but "unfit" requires actual observed failure.
    const status: SurvivalStatus =
      e.sampleSize < minSampleSize
        ? "viable"
        : fitness < atRiskBelow
          ? "at_risk"
          : fitness >= thrivingAtOrAbove
            ? "thriving"
            : "viable";
    return { entityId: e.id, kind: e.kind, fitness: Number(fitness.toFixed(4)), status };
  });

  const populationFitness = assessments.length === 0 ? 1 : assessments.reduce((s, a) => s + a.fitness, 0) / assessments.length;
  const atRiskCount = assessments.filter((a) => a.status === "at_risk").length;
  const innovationPressure = Number(innovationPressureFrom({ populationFitness, recentFailureRate: assessments.length ? atRiskCount / assessments.length : 0 }).toFixed(4));

  return {
    protocol: OMEGA_SURVIVAL_PRESSURE_PROTOCOL,
    assessments,
    populationFitness: Number(populationFitness.toFixed(4)),
    atRiskCount,
    innovationPressure,
    fingerprint: fingerprint(assessments)
  };
}

/**
 * Select survivors under a carrying capacity (scarcity forces selection): the fittest persist, the rest
 * are culled as a reversible proposal. The innovation pressure rises with how tight the capacity is.
 */
export function selectSurvivors(
  entities: readonly SurvivalEntity[],
  carryingCapacity: number,
  options: SurvivalSelectionOptions = {}
): SurvivalSelection {
  const report = assessSurvival(entities, options);
  const ranked = [...report.assessments].sort((a, b) => (b.fitness - a.fitness) || (a.entityId < b.entityId ? -1 : 1));
  const cap = Math.max(0, Math.floor(carryingCapacity));
  const survivorCandidates = options.cullAtRisk === true
    ? ranked.filter((a) => a.status !== "at_risk")
    : ranked;
  const survivors = survivorCandidates.slice(0, cap);
  const survivorIds = survivors.map((a) => a.entityId);
  const survivorIdSet = new Set(survivorIds);
  const culledAssessments = ranked.filter((a) => !survivorIdSet.has(a.entityId));
  const culled = culledAssessments.map((a) => ({
    entityId: a.entityId,
    kind: a.kind,
    fitness: a.fitness,
    reason: a.status === "at_risk" ? "unfit" : "over_capacity"
  }));

  // scarcity = how much the population exceeds capacity; tighter ⇒ more innovation pressure.
  const scarcity = entities.length === 0 ? 0 : clamp01((entities.length - cap) / entities.length);
  const innovationPressure = Number(innovationPressureFrom({
    populationFitness: report.populationFitness,
    resourceScarcity: scarcity,
    recentFailureRate: entities.length ? report.atRiskCount / entities.length : 0
  }).toFixed(4));

  return {
    protocol: OMEGA_SURVIVAL_PRESSURE_PROTOCOL,
    survivors: survivorIds,
    culled,
    carryingCapacity: cap,
    innovationPressure,
    rollbackRef: `revive-culled://${fingerprint(culled.map((c) => c.entityId))}`,
    applied: false,
    fingerprint: fingerprint({ survivors: survivorIds, culled })
  };
}

/**
 * Propose reproduction from a fit survivor. The helper is intentionally generic:
 * callers decide what a "member", "skill", or "strategy" entity looks like, but
 * the reversible offspring receipt is governed and deterministic here.
 */
export function reproduceSurvivor<TEntity>(
  parent: TEntity,
  options: SurvivalReproductionOptions<TEntity>
): SurvivalOffspringProposal<TEntity> {
  const parentId = options.parentId.trim();
  const offspringId = options.offspringId.trim();
  if (parentId.length === 0) {
    throw new Error("reproduceSurvivor: parentId must be non-empty.");
  }
  if (offspringId.length === 0) {
    throw new Error("reproduceSurvivor: offspringId must be non-empty.");
  }

  const context: SurvivalReproductionContext = {
    parentId,
    offspringId,
    generation: Math.max(0, Math.floor(options.generation)),
  };
  const entity = options.inherit(parent, context);
  const inheritedTraits = [...options.inheritedTraits].sort();
  const fp = fingerprint({ context, inheritedTraits, entity });

  return {
    protocol: OMEGA_SURVIVAL_PRESSURE_PROTOCOL,
    parentId,
    offspringId,
    generation: context.generation,
    entity,
    inheritedTraits,
    rollbackRef: `remove-offspring://${fp}`,
    applied: false,
    fingerprint: fp,
  };
}
