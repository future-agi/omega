/**
 * Multi-goal distributed RSI (`omega-multi-goal-rsi/v0`).
 *
 * The single-goal island model (`runDistributedRsi`) turns N nodes into ONE search for ONE objective.
 * This layer turns the SAME society into a portfolio that pursues SEVERAL specific goals at once — one
 * shared brain (model pool), one shared memory/consciousness (a capability plane that carries forged
 * tools ACROSS goals), and an allocator that re-balances effort toward the goals where it pays off, the
 * way an organization shifts headcount to the highest-leverage objective.
 *
 * What is shared vs per-goal (this is the whole design):
 *   - PER-GOAL: the candidate population (elite pool). A chat-agent candidate must not seed a benchmark
 *     island — different source types — so each goal keeps its own pool and its own islands/evaluator.
 *   - SHARED (the "global consciousness"): the model pool (fitness of each model accrues across every
 *     goal) and the capability plane (a tool forged while pursuing goal A is published once and is
 *     adoptable by goal B). Cross-goal transfer is the payoff — goals make each other faster.
 *
 * Allocation (the society "adjusts to move toward the goals"): each global epoch the allocator assigns a
 * slice of the compute budget (how many of a goal's islands run) per goal, by MARGINAL PROGRESS — a goal
 * climbing keeps/gains slots, a goal at/above its target frees its slots, a stuck goal decays to a floor
 * (never fully abandoned). Pluggable; the default is `marginalProgressAllocator`.
 *
 * Composes `runDistributedRsi` (unchanged) per goal per epoch. Pure / deterministic (inject sampler) /
 * fail-soft, except over-cap allocations fail closed before dispatch. A single-goal caller keeps using
 * `runDistributedRsi` directly.
 */

import {
  runDistributedRsi,
  type DistributedRsiResult,
  type ElitePoolPort,
  type IslandSpec,
  type ModelPoolLike
} from "./distributed-rsi.js";
import type { BayesianSampler, BayesianSourceVersion } from "./bayesian-population-improvement.js";
import { assertGoalSlotCapacity } from "./goal-slot-cap.js";

export { IslandSlotCapacityError } from "./goal-slot-cap.js";

export const OMEGA_MULTI_GOAL_RSI_PROTOCOL = "omega-multi-goal-rsi/v0" as const;

/** A capability forged while pursuing one goal, shared to ALL goals (the cross-goal "global consciousness"). */
export interface MultiGoalCapability {
  readonly id: string;
  readonly goalId: string;
  readonly name: string;
  /** Opaque payload (forged source/tool/fragment) another goal's codegen can adopt. */
  readonly payload: string;
  readonly fitness: number;
}

/** What a capability plane's `publish` may resolve: the id it keeps the capability under, its canonical id. */
export interface MultiGoalCapabilityPublished {
  readonly id: string;
}

/** The shared capability plane — backed by the remote memory/capability registry in production; injectable. */
export interface MultiGoalCapabilityPlane {
  /**
   * Share a capability with every goal. A plane may resolve `{ id }`, the id it keeps the capability under, which
   * can differ from `capability.id`: `OmegaRemoteCapabilityPlane` resolves the id its server stored (a server that
   * admits the client as a principal stores `<principal>/<id>`), or `undefined` when the publish fell back. A plane
   * that resolves nothing, such as the in-memory one, keeps it under `capability.id`. Ignoring the result is fine.
   */
  publish(capability: MultiGoalCapability): void | MultiGoalCapabilityPublished | Promise<void | MultiGoalCapabilityPublished>;
  /** The current set of shared capabilities (most relevant / highest-fitness first). */
  recall(limit: number): MultiGoalCapability[] | Promise<MultiGoalCapability[]>;
}

/** The shared substrate every goal draws on — one brain (model pool) + one memory (capability plane). */
export interface SharedConsciousness {
  readonly modelPool?: ModelPoolLike;
  readonly capabilityPlane?: MultiGoalCapabilityPlane;
}

/** One goal the society pursues. Its islands' evaluators measure THIS goal; its elite pool is its own. */
export interface MultiGoalSpec {
  readonly id: string;
  readonly description: string;
  readonly islands: readonly IslandSpec[];
  readonly elitePool: ElitePoolPort;
  /** Stop allocating to this goal once its best fitness reaches/exceeds this. Default 1 (pursue to the end). */
  readonly target?: number;
  /** Base allocation weight relative to other goals. Default 1. */
  readonly priority?: number;
  /** Island floor while the goal is active (so a stuck goal is never fully abandoned). Default 1. */
  readonly minSlots?: number;
}

export interface GoalProgress {
  readonly goalId: string;
  readonly bestFitness: number;
  /** Fitness gained in the most recent epoch the goal ran (drives marginal-progress allocation). */
  readonly lastGain: number;
  readonly fitnessByEpoch: readonly number[];
  readonly reachedTarget: boolean;
  /** Whether the goal has run at least once (an unrun goal gets exploration budget). */
  readonly started: boolean;
}

/** Allocate `totalSlots` island-runs across goals for one epoch. Returns goalId → #islands to run. */
export type GoalAllocator = (
  goals: readonly MultiGoalSpec[],
  progress: ReadonlyMap<string, GoalProgress>,
  totalSlots: number
) => Map<string, number>;

export interface MultiGoalRsiOptions {
  readonly sampler: BayesianSampler;
  /** Number of GLOBAL coordination epochs (each runs every funded goal for one distributed self-improvement epoch). */
  readonly epochs: number;
  readonly islandBudget?: number;
  readonly evaluationsPerElite?: number;
  readonly promotionThreshold?: number;
  readonly draws?: number;
  /** The shared brain + memory. The model pool is passed to every goal so its fitness accrues globally. */
  readonly shared?: SharedConsciousness;
  /** Total island-runs to spread across goals each epoch. Default = sum of every goal's island count. */
  readonly totalIslandSlots?: number;
  /** Allocation strategy. Default `marginalProgressAllocator`. */
  readonly allocator?: GoalAllocator;
  /** Exploration floor added to every active goal's weight so a stuck goal keeps a baseline. Default 0.15. */
  readonly explorationFloor?: number;
}

export interface MultiGoalRsiGoalResult {
  readonly bestFitness: number;
  readonly globalBest: BayesianSourceVersion | null;
  readonly fitnessByEpoch: readonly number[];
  readonly reachedTarget: boolean;
  readonly frontierSize: number;
}

export interface MultiGoalRsiResult {
  readonly protocol: typeof OMEGA_MULTI_GOAL_RSI_PROTOCOL;
  readonly goals: Record<string, MultiGoalRsiGoalResult>;
  /** Per-epoch allocation (goalId → islands run) — proof the society re-balanced toward the goals. */
  readonly allocationByEpoch: ReadonlyArray<Record<string, number>>;
  /** Snapshot of the shared capability plane at the end (forged tools that crossed goals). */
  readonly sharedCapabilities: readonly MultiGoalCapability[];
  readonly epochsRun: number;
  readonly stoppedReason: "epochs_exhausted" | "all_targets_reached";
}

/**
 * Marginal-progress allocator: a goal's share ∝ priority × (explorationFloor + max(0, lastGain)). A goal at
 * or above its target gets 0 (its capacity is freed); every other active goal is floored at `minSlots` and
 * capped at its island count. Deterministic. Throws `IslandSlotCapacityError` if the allocation still
 * exceeds `totalSlots` after trimming without reducing floors.
 */
export function marginalProgressAllocator(
  goals: readonly MultiGoalSpec[],
  progress: ReadonlyMap<string, GoalProgress>,
  totalSlots: number,
  explorationFloor = 0.15
): Map<string, number> {
  const out = new Map<string, number>();
  if (goals.length === 0 || totalSlots <= 0) {
    for (const g of goals) out.set(g.id, 0);
    return out;
  }
  const weights = new Map<string, number>();
  let sum = 0;
  for (const g of goals) {
    const p = progress.get(g.id);
    if (p?.reachedTarget === true) {
      weights.set(g.id, 0);
      continue;
    }
    // an unrun goal explores at full baseline; a run goal weights by its recent gain (floored).
    const gain = p === undefined || !p.started ? 1 : Math.max(0, p.lastGain);
    const w = Math.max(0, g.priority ?? 1) * (explorationFloor + gain);
    weights.set(g.id, w);
    sum += w;
  }
  if (sum <= 0) {
    for (const g of goals) out.set(g.id, 0);
    return out;
  }
  // Proportional split, then enforce per-goal floor (minSlots) and ceiling (island count), then trim to budget.
  let allocated = 0;
  for (const g of goals) {
    const w = weights.get(g.id) ?? 0;
    if (w <= 0) {
      out.set(g.id, 0);
      continue;
    }
    const raw = Math.round((w / sum) * totalSlots);
    const floor = Math.max(0, Math.min(g.minSlots ?? 1, g.islands.length));
    const slots = Math.max(floor, Math.min(raw, g.islands.length));
    out.set(g.id, slots);
    allocated += slots;
  }
  // Trim overshoot from the lowest-weight funded goals (never below their floor) to respect totalSlots.
  if (allocated > totalSlots) {
    const order = [...goals]
      .filter((g) => (out.get(g.id) ?? 0) > 0)
      .sort((a, b) => (weights.get(a.id) ?? 0) - (weights.get(b.id) ?? 0));
    let over = allocated - totalSlots;
    for (const g of order) {
      if (over <= 0) break;
      const cur = out.get(g.id) ?? 0;
      const floor = Math.max(0, Math.min(g.minSlots ?? 1, g.islands.length));
      const cut = Math.min(over, cur - floor);
      if (cut > 0) {
        out.set(g.id, cur - cut);
        over -= cut;
      }
    }
  }
  assertGoalSlotCapacity(goals, out, totalSlots);
  return out;
}

function bestScalarFromResult(prevBest: number, r: DistributedRsiResult): number {
  let best = prevBest;
  for (const e of r.frontier) {
    if (Number.isFinite(e.scalarFitness) && e.scalarFitness > best) best = e.scalarFitness;
  }
  return best;
}

/** The per-goal-epoch knobs shared by the flat and hierarchical runners. */
export interface GoalEpochOptions {
  readonly sampler: BayesianSampler;
  readonly islandBudget?: number;
  readonly evaluationsPerElite?: number;
  readonly promotionThreshold?: number;
  readonly draws?: number;
  readonly shared?: SharedConsciousness;
}

/** A fresh, unstarted progress record for a goal. */
export function initGoalProgress(goalId: string): GoalProgress {
  return { goalId, bestFitness: 0, lastGain: 0, fitnessByEpoch: [], reachedTarget: false, started: false };
}

/**
 * Run ONE global epoch over `goals` with the given per-goal slot allocation: each funded goal runs a
 * single distributed self-improvement epoch (sharing the model pool), unfunded goals carry their fitness flat. Mutates
 * `progress` and `lastGlobalBest` in place. Shared by the flat and hierarchical runners.
 */
export async function advanceGoalsOneEpoch(
  goals: readonly MultiGoalSpec[],
  alloc: ReadonlyMap<string, number>,
  progress: Map<string, GoalProgress>,
  lastGlobalBest: Map<string, BayesianSourceVersion | null>,
  opts: GoalEpochOptions
): Promise<void> {
  await Promise.all(
    goals.map(async (goal) => {
      const prev = progress.get(goal.id) ?? initGoalProgress(goal.id);
      const slots = alloc.get(goal.id) ?? 0;
      if (slots <= 0) {
        // not funded this epoch — carry the fitness flat so each goal's series stays epoch-aligned.
        progress.set(goal.id, { ...prev, lastGain: 0, fitnessByEpoch: [...prev.fitnessByEpoch, prev.bestFitness] });
        return;
      }
      const islandsToRun = goal.islands.slice(0, slots);
      const r = await runDistributedRsi(islandsToRun, {
        elitePool: goal.elitePool,
        sampler: opts.sampler,
        epochs: 1,
        ...(opts.islandBudget !== undefined ? { islandBudget: opts.islandBudget } : {}),
        ...(opts.evaluationsPerElite !== undefined ? { evaluationsPerElite: opts.evaluationsPerElite } : {}),
        ...(opts.promotionThreshold !== undefined ? { promotionThreshold: opts.promotionThreshold } : {}),
        ...(opts.draws !== undefined ? { draws: opts.draws } : {}),
        ...(opts.shared?.modelPool !== undefined ? { modelPool: opts.shared.modelPool } : {}),
        stableEpochsToStop: 1
      });
      if (r.globalBest !== null) lastGlobalBest.set(goal.id, r.globalBest);
      const newBest = bestScalarFromResult(prev.bestFitness, r);
      const target = goal.target ?? 1;
      progress.set(goal.id, {
        goalId: goal.id,
        bestFitness: newBest,
        lastGain: newBest - prev.bestFitness,
        fitnessByEpoch: [...prev.fitnessByEpoch, newBest],
        reachedTarget: newBest >= target,
        started: true
      });
    })
  );
}

/**
 * Run several goals as ONE society. Each global epoch: allocate island-runs across goals by marginal
 * progress, then run every funded goal for a single distributed self-improvement epoch (sharing the model pool), so
 * forged capabilities published to the shared plane are visible to other goals on later epochs. Stops when
 * every goal reaches its target or the epoch budget is exhausted.
 * Rejects with `IslandSlotCapacityError` before dispatch if an epoch's allocation exceeds its slot budget.
 */
export async function runMultiGoalRsi(
  goals: readonly MultiGoalSpec[],
  opts: MultiGoalRsiOptions
): Promise<MultiGoalRsiResult> {
  const allocator = opts.allocator ?? ((g, p, t) => marginalProgressAllocator(g, p, t, opts.explorationFloor ?? 0.15));
  const totalSlots = Math.max(0, Math.floor(opts.totalIslandSlots ?? goals.reduce((n, g) => n + g.islands.length, 0)));

  const progress = new Map<string, GoalProgress>();
  for (const g of goals) progress.set(g.id, initGoalProgress(g.id));
  const lastGlobalBest = new Map<string, BayesianSourceVersion | null>();
  const allocationByEpoch: Array<Record<string, number>> = [];
  let epochsRun = 0;
  let stoppedReason: MultiGoalRsiResult["stoppedReason"] = "epochs_exhausted";

  for (let epoch = 0; epoch < opts.epochs; epoch += 1) {
    epochsRun = epoch + 1;
    const alloc = allocator(goals, progress, totalSlots);
    assertGoalSlotCapacity(goals, alloc, totalSlots);
    const allocObj: Record<string, number> = {};
    for (const g of goals) allocObj[g.id] = alloc.get(g.id) ?? 0;
    allocationByEpoch.push(allocObj);

    await advanceGoalsOneEpoch(goals, alloc, progress, lastGlobalBest, opts);

    // Every goal at/above target ⇒ stop (vacuously true for an empty goal set ⇒ a no-op run stops at once).
    if (goals.every((g) => progress.get(g.id)?.reachedTarget === true)) {
      stoppedReason = "all_targets_reached";
      break;
    }
  }

  const goalResults: Record<string, MultiGoalRsiGoalResult> = {};
  for (const g of goals) {
    const p = progress.get(g.id)!;
    const frontier = await g.elitePool.recallFrontier(64);
    goalResults[g.id] = {
      bestFitness: p.bestFitness,
      globalBest: lastGlobalBest.get(g.id) ?? null,
      fitnessByEpoch: p.fitnessByEpoch,
      reachedTarget: p.reachedTarget,
      frontierSize: frontier.length
    };
  }
  const sharedCapabilities = opts.shared?.capabilityPlane
    ? await opts.shared.capabilityPlane.recall(256)
    : [];

  return {
    protocol: OMEGA_MULTI_GOAL_RSI_PROTOCOL,
    goals: goalResults,
    allocationByEpoch,
    sharedCapabilities,
    epochsRun,
    stoppedReason
  };
}

/** Default in-memory shared capability plane (tests + single-process runs). Production → remote memory plane. */
export function createInMemoryCapabilityPlane(): MultiGoalCapabilityPlane & { all(): MultiGoalCapability[] } {
  const caps: MultiGoalCapability[] = [];
  return {
    publish(capability: MultiGoalCapability): void {
      // de-dupe by id; keep the highest-fitness version
      const existing = caps.findIndex((c) => c.id === capability.id);
      if (existing >= 0) {
        if (capability.fitness > caps[existing]!.fitness) caps[existing] = capability;
      } else {
        caps.push(capability);
      }
    },
    recall(limit: number): MultiGoalCapability[] {
      return [...caps].sort((a, b) => b.fitness - a.fitness).slice(0, Math.max(0, limit));
    },
    all(): MultiGoalCapability[] {
      return [...caps];
    }
  };
}
