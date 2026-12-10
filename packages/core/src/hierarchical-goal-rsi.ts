/**
 * Hierarchical goal RSI (`omega-hierarchical-goal-rsi/v0`).
 *
 * You give the society ONE primary goal. When it stalls (or a decomposer otherwise decides), the system
 * AUTONOMOUSLY spawns sub-goals onto the SAME shared society — same brain (model pool), same memory (the
 * capability plane). A sub-goal forges a capability the primary couldn't produce itself; the shared plane
 * carries it to the primary, the primary adopts it and advances. Sub-goals that finish free their capacity
 * back to the primary (the marginal-progress allocator does this for free).
 *
 * This is recursive decomposition over the multi-goal substrate: the active goal set GROWS during the run.
 * The `decomposer` is the policy that proposes sub-goals from the primary's blockers — deterministic/
 * catalog-driven in tests, LLM-driven in production (analyse the stall, propose the unblocking sub-goal).
 * A `maxSubGoals` cap and the requirement that the primary's target is the ONLY stop condition keep it
 * from spawning forever. Composes `advanceGoalsOneEpoch` + `marginalProgressAllocator` with capacity admission.
 */

import {
  advanceGoalsOneEpoch,
  initGoalProgress,
  marginalProgressAllocator,
  type GoalAllocator,
  type GoalEpochOptions,
  type GoalProgress,
  type MultiGoalCapability,
  type MultiGoalRsiGoalResult,
  type MultiGoalSpec
} from "./multi-goal-rsi.js";
import type { BayesianSourceVersion } from "./bayesian-population-improvement.js";
import { assertGoalSlotCapacity } from "./goal-slot-cap.js";

export const OMEGA_HIERARCHICAL_GOAL_RSI_PROTOCOL = "omega-hierarchical-goal-rsi/v0" as const;

/** What the decomposer sees each epoch when deciding whether to spawn sub-goals. */
export interface GoalDecompositionContext {
  readonly primary: MultiGoalSpec;
  /** All currently-active goals (primary + sub-goals spawned so far). */
  readonly active: readonly MultiGoalSpec[];
  readonly progress: ReadonlyMap<string, GoalProgress>;
  /** Snapshot of the shared capability plane (what has been forged so far, across all goals). */
  readonly sharedCapabilities: readonly MultiGoalCapability[];
  readonly epoch: number;
  /** Consecutive epochs the PRIMARY has made ~no progress and is below target (the stall signal). */
  readonly stalledEpochs: number;
}

/** Proposes NEW sub-goals to add to the society. Return [] when none are needed. */
export interface GoalDecomposer {
  decompose(context: GoalDecompositionContext): MultiGoalSpec[] | Promise<MultiGoalSpec[]>;
}

export interface HierarchicalGoalRsiOptions extends GoalEpochOptions {
  readonly epochs: number;
  readonly decomposer: GoalDecomposer;
  /** Total island-runs to spread across active goals each epoch. Default = sum of active goals' islands. */
  readonly totalIslandSlots?: number;
  readonly allocator?: GoalAllocator;
  readonly explorationFloor?: number;
  /** Gain at or below this counts the primary as "stalled". Default 1e-9 (only a flat epoch). */
  readonly stallEpsilon?: number;
  /** Hard cap on dynamically-created sub-goals (runaway-decomposition backstop). Default 16. */
  readonly maxSubGoals?: number;
}

export interface SubGoalResult extends MultiGoalRsiGoalResult {
  readonly createdAtEpoch: number;
}

export interface HierarchicalGoalRsiResult {
  readonly protocol: typeof OMEGA_HIERARCHICAL_GOAL_RSI_PROTOCOL;
  readonly primary: MultiGoalRsiGoalResult;
  readonly subGoals: Record<string, SubGoalResult>;
  /** Sub-goal ids in the order the society created them. */
  readonly subGoalsCreated: readonly string[];
  readonly allocationByEpoch: ReadonlyArray<Record<string, number>>;
  readonly sharedCapabilities: readonly MultiGoalCapability[];
  readonly epochsRun: number;
  readonly stoppedReason: "primary_reached" | "epochs_exhausted";
}

/**
 * Pursue a single primary goal, letting the society spawn sub-goals to unblock it. Each epoch: allocate
 * across the active goal set, run one distributed-RSI epoch per funded goal, then ask the decomposer
 * whether to add sub-goals (e.g. when the primary has stalled). Stops when the primary reaches its target.
 * Rejects with `IslandSlotCapacityError` before dispatch if an epoch's allocation exceeds its slot budget.
 * Work completed in earlier epochs is not rolled back.
 */
export async function runHierarchicalGoalRsi(
  primary: MultiGoalSpec,
  opts: HierarchicalGoalRsiOptions
): Promise<HierarchicalGoalRsiResult> {
  const allocator = opts.allocator ?? ((g, p, t) => marginalProgressAllocator(g, p, t, opts.explorationFloor ?? 0.15));
  const stallEpsilon = opts.stallEpsilon ?? 1e-9;
  const maxSubGoals = Math.max(0, Math.floor(opts.maxSubGoals ?? 16));

  const active: MultiGoalSpec[] = [primary];
  const progress = new Map<string, GoalProgress>([[primary.id, initGoalProgress(primary.id)]]);
  const lastGlobalBest = new Map<string, BayesianSourceVersion | null>();
  const createdAtEpoch = new Map<string, number>();
  const subGoalsCreated: string[] = [];
  const allocationByEpoch: Array<Record<string, number>> = [];
  let stalledEpochs = 0;
  let epochsRun = 0;
  let stoppedReason: HierarchicalGoalRsiResult["stoppedReason"] = "epochs_exhausted";

  for (let epoch = 0; epoch < opts.epochs; epoch += 1) {
    epochsRun = epoch + 1;
    const totalSlots = Math.max(0, Math.floor(opts.totalIslandSlots ?? active.reduce((n, g) => n + g.islands.length, 0)));
    const alloc = allocator(active, progress, totalSlots);
    assertGoalSlotCapacity(active, alloc, totalSlots);
    const allocObj: Record<string, number> = {};
    for (const g of active) allocObj[g.id] = alloc.get(g.id) ?? 0;
    allocationByEpoch.push(allocObj);

    await advanceGoalsOneEpoch(active, alloc, progress, lastGlobalBest, opts);

    // Stall signal on the PRIMARY: it ran, made ~no gain, and is still below target.
    const pp = progress.get(primary.id)!;
    if (pp.started && !pp.reachedTarget && pp.lastGain <= stallEpsilon) stalledEpochs += 1;
    else stalledEpochs = 0;

    // Stop as soon as the primary is satisfied (sub-goals are means, not ends).
    if (pp.reachedTarget) {
      stoppedReason = "primary_reached";
      break;
    }

    // Decompose: let the society propose sub-goals (e.g. when stalled). New ones join the active set.
    if (subGoalsCreated.length < maxSubGoals) {
      const sharedCapabilities = opts.shared?.capabilityPlane ? await opts.shared.capabilityPlane.recall(256) : [];
      const proposed = await opts.decomposer.decompose({
        primary,
        active,
        progress,
        sharedCapabilities,
        epoch,
        stalledEpochs
      });
      for (const sub of proposed) {
        if (subGoalsCreated.length >= maxSubGoals) break;
        if (sub.id === primary.id || progress.has(sub.id)) continue; // de-dupe; never shadow the primary
        active.push(sub);
        progress.set(sub.id, initGoalProgress(sub.id));
        createdAtEpoch.set(sub.id, epoch + 1);
        subGoalsCreated.push(sub.id);
      }
    }
  }

  const pPrimary = progress.get(primary.id)!;
  const primaryFrontier = await primary.elitePool.recallFrontier(64);
  const primaryResult: MultiGoalRsiGoalResult = {
    bestFitness: pPrimary.bestFitness,
    globalBest: lastGlobalBest.get(primary.id) ?? null,
    fitnessByEpoch: pPrimary.fitnessByEpoch,
    reachedTarget: pPrimary.reachedTarget,
    frontierSize: primaryFrontier.length
  };

  const subGoals: Record<string, SubGoalResult> = {};
  for (const id of subGoalsCreated) {
    const spec = active.find((g) => g.id === id)!;
    const p = progress.get(id)!;
    const frontier = await spec.elitePool.recallFrontier(64);
    subGoals[id] = {
      bestFitness: p.bestFitness,
      globalBest: lastGlobalBest.get(id) ?? null,
      fitnessByEpoch: p.fitnessByEpoch,
      reachedTarget: p.reachedTarget,
      frontierSize: frontier.length,
      createdAtEpoch: createdAtEpoch.get(id) ?? 0
    };
  }
  const sharedCapabilities = opts.shared?.capabilityPlane ? await opts.shared.capabilityPlane.recall(256) : [];

  return {
    protocol: OMEGA_HIERARCHICAL_GOAL_RSI_PROTOCOL,
    primary: primaryResult,
    subGoals,
    subGoalsCreated,
    allocationByEpoch,
    sharedCapabilities,
    epochsRun,
    stoppedReason
  };
}

/**
 * A simple stall-triggered decomposer: when the primary has been stalled for `triggerAfterStalledEpochs`
 * epochs, it pulls the next not-yet-active sub-goal from `catalog` (a static plan of unblocking sub-goals).
 * Production swaps this for an LLM-driven decomposer that proposes sub-goals from the actual blocker.
 */
export function createStallTriggeredDecomposer(options: {
  readonly catalog: readonly MultiGoalSpec[];
  readonly triggerAfterStalledEpochs?: number;
}): GoalDecomposer {
  const trigger = Math.max(1, Math.floor(options.triggerAfterStalledEpochs ?? 1));
  return {
    decompose(context: GoalDecompositionContext): MultiGoalSpec[] {
      if (context.stalledEpochs < trigger) return [];
      const activeIds = new Set(context.active.map((g) => g.id));
      const next = options.catalog.find((c) => !activeIds.has(c.id));
      return next ? [next] : [];
    }
  };
}
