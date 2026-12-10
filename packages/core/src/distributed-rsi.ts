/**
 * Distributed RSI (`omega-distributed-rsi/v0`) — the island-model coordinator that turns N self-improving
 * nodes into ONE search (a society/nation working on one thing), not N copies.
 *
 * Each ISLAND (= one fleet node) runs the existing `recursivelySelfImprove` UNCHANGED with its own model
 * (via `EvolutionaryModelPool`) → distinct inductive bias = a protected niche. Every island's best tip is
 * published to a SHARED ELITE POOL (over `OmegaRemoteMemoryBackend` in production) and islands are
 * re-seeded from migrated elites each epoch → recombination across basins = super-linear over isolated
 * climbers. A SINGLE COORDINATOR arbitrates the global best with the Bayesian dominance gate
 * (`selectRobustWinner`, P≥0.95) — NOT the local scalar `>`.
 *
 * Two soundness fixes from the adversarial design review are baked in:
 *   1. POSTERIOR ACCUMULATION (fatal): a one-epoch tip has a near-uniform posterior that can never clear
 *      0.95, so the coordinator RE-EVALUATES each tip `evaluationsPerElite`× via the island's evaluator,
 *      feeding `.passes` into `observePosterior` BEFORE publishing. Without this the global best never moves.
 *   2. GLOBAL BEST DERIVED-ON-READ (concurrency): there is NO canonical-tip record to overwrite (that is a
 *      cross-node lost-update — `casReplace` is per-process only). The global best is recomputed each epoch
 *      by running `selectRobustWinner` over the recalled frontier, and exactly one coordinator runs it.
 *
 * Composes `recursivelySelfImprove` + the Bayesian primitives + `EvolutionaryModelPool` + the elite pool.
 * Pure / deterministic (inject sampler + rng) / fail-soft.
 */

import {
  recursivelySelfImprove,
  type ImproveOwnSourceInput,
  type SourceEvaluationPort,
  hashSource
} from "./recursive-source-improvement.js";
import {
  betaPosteriorFromCounts,
  observePosterior,
  probBetter,
  type BayesianSampler,
  type BayesianSourceVersion,
  type BetaFitnessPosterior
} from "./bayesian-population-improvement.js";

export const OMEGA_DISTRIBUTED_RSI_PROTOCOL = "omega-distributed-rsi/v0" as const;

/** One island/node: builds its own RSI input (optionally seeded with a migrated elite) + its evaluator. */
export interface IslandSpec {
  readonly id: string;
  /** Build the island's RSI input. `seedSource` is a migrated elite to start from (undefined = own start). */
  makeInput(seedSource: string | undefined): ImproveOwnSourceInput | Promise<ImproveOwnSourceInput>;
  /** The SAME evaluator the input uses — the coordinator calls it to accumulate the elite's posterior. */
  readonly evaluator: SourceEvaluationPort;
  /** Optional model id for this island (recorded into the EvolutionaryModelPool). */
  readonly model?: string;
}

/** A published elite (one node's best tip for an epoch) carried over the shared memory plane. */
export interface EliteRecord {
  readonly id: string;
  readonly islandId: string;
  readonly source: string;
  readonly sourceHash: string;
  readonly passes: number;
  readonly fails: number;
  readonly scalarFitness: number;
  readonly generation: number;
}

/** The shared elite pool — backed by the remote memory plane in production; injectable for tests. */
export interface ElitePoolPort {
  publish(elite: EliteRecord): void | Promise<void>;
  /** Return the current frontier of published elites (most recent / most relevant first). */
  recallFrontier(limit: number): EliteRecord[] | Promise<EliteRecord[]>;
}

export interface ModelPoolLike {
  select(): string | undefined;
  recordOutcome(id: string, score: number): void;
}

export interface DistributedRsiOptions {
  readonly elitePool: ElitePoolPort;
  readonly sampler: BayesianSampler;
  /** Number of coordination epochs. */
  readonly epochs: number;
  /** Per-island RSI budget each epoch (maxGenerations = budget). Default 4. */
  readonly islandBudget?: number;
  /** Re-evaluations per tip to build a real posterior (the fatal-bug fix). Default 5. */
  readonly evaluationsPerElite?: number;
  /** Bayesian dominance threshold for global promotion. Default 0.95. */
  readonly promotionThreshold?: number;
  /** Monte-Carlo draws for probBetter. Default uses the Bayesian module default. */
  readonly draws?: number;
  /** Optional model pool for per-island model selection + fitness evolution. */
  readonly modelPool?: ModelPoolLike;
  /** Stop early after this many consecutive epochs with no new global winner. Default 2. */
  readonly stableEpochsToStop?: number;
}

export interface DistributedRsiResult {
  readonly protocol: typeof OMEGA_DISTRIBUTED_RSI_PROTOCOL;
  readonly globalBest: BayesianSourceVersion | null;
  readonly frontier: readonly EliteRecord[];
  readonly epochsRun: number;
  readonly stoppedReason: "epochs_exhausted" | "winner_stable";
  /** Per-epoch trace of the global best's scalar fitness — proof the search advances (or doesn't). */
  readonly fitnessByEpoch: readonly number[];
}

function eliteToVersion(e: EliteRecord): BayesianSourceVersion {
  return {
    id: e.id,
    source: e.source,
    sourceHash: e.sourceHash,
    posterior: betaPosteriorFromCounts(e.passes, e.fails),
    generation: e.generation
  };
}

/**
 * Run distributed RSI across `islands` for `opts.epochs` coordination epochs. The single coordinator is
 * THIS function (one global gate); islands run concurrently within an epoch. Returns the global best.
 */
export async function runDistributedRsi(
  islands: readonly IslandSpec[],
  opts: DistributedRsiOptions
): Promise<DistributedRsiResult> {
  const evalsPerElite = Math.max(1, Math.floor(opts.evaluationsPerElite ?? 5));
  const budget = Math.max(1, Math.floor(opts.islandBudget ?? 4));
  const threshold = opts.promotionThreshold ?? 0.95;
  const stableStop = Math.max(1, Math.floor(opts.stableEpochsToStop ?? 2));
  const fitnessByEpoch: number[] = [];

  let globalBest: BayesianSourceVersion | null = null;
  let globalBestScalar = -Infinity;
  let stableEpochs = 0;
  let epochsRun = 0;
  let stoppedReason: DistributedRsiResult["stoppedReason"] = "epochs_exhausted";

  for (let epoch = 0; epoch < opts.epochs; epoch += 1) {
    epochsRun = epoch + 1;

    // MIGRATION: the recalled frontier seeds this epoch's islands (cross-basin recombination).
    const frontier = await opts.elitePool.recallFrontier(Math.max(islands.length, 8));

    // Islands run concurrently; each produces + re-evaluates a tip, then publishes it.
    await Promise.all(
      islands.map(async (island, idx) => {
        if (opts.modelPool && island.model === undefined) {
          // model chosen by evolution when the island doesn't pin one
          opts.modelPool.select();
        }
        // seed from a migrated elite (round-robin over the frontier) — undefined on the first epoch
        const seed = frontier.length > 0 ? frontier[idx % frontier.length]?.source : undefined;
        const input = await island.makeInput(seed);
        const res = await recursivelySelfImprove(input, { maxGenerations: budget, budget });

        // FIX 1 — accumulate a REAL posterior whose mean reflects SCALAR FITNESS. A deterministic evaluator
        // returns the same fitness every call, so binary pass/fail would make all tips identical to the
        // Bernoulli gate. Bridge scalar→Bernoulli: each re-eval is a draw `uniform() < fitness` (gated by
        // `passes`), so a 0.9-fitness tip accumulates ~0.9 passes and dominates a 0.6 one at the 0.95 gate.
        let posterior: BetaFitnessPosterior = betaPosteriorFromCounts(0, 0);
        for (let i = 0; i < evalsPerElite; i += 1) {
          const ev = await island.evaluator.evaluate(res.finalSource);
          const f = Number.isFinite(ev.fitness) ? Math.max(0, Math.min(1, ev.fitness)) : 0;
          posterior = observePosterior(posterior, ev.passes && opts.sampler.uniform() < f);
        }
        if (opts.modelPool && island.model) opts.modelPool.recordOutcome(island.model, res.finalFitness);

        const elite: EliteRecord = {
          id: `${island.id}-e${epoch}`,
          islandId: island.id,
          source: res.finalSource,
          sourceHash: hashSource(res.finalSource),
          passes: posterior.passes,
          fails: posterior.fails,
          scalarFitness: res.finalFitness,
          generation: res.finalConsciousness.generation
        };
        await opts.elitePool.publish(elite);
      })
    );

    // SINGLE COORDINATOR — global best DERIVED ON READ from the recalled frontier (no canonical-tip write).
    // Advance the incumbent iff the frontier LEADER robustly beats the CURRENT global best (1-vs-1
    // probBetter >= threshold). NOT selectRobustWinner's all-pairs dominance — that freezes the global best
    // the moment migration makes islands converge (none dominates its near-equal siblings), the exact
    // premature-convergence failure the design review flagged.
    const full = await opts.elitePool.recallFrontier(Math.max(islands.length * (epoch + 2), 16));
    if (full.length > 0) {
      const versions = full.map(eliteToVersion);
      const leader = versions.reduce((a, b) => (b.posterior.mean > a.posterior.mean ? b : a));
      let promote = globalBest === null;
      if (globalBest !== null) {
        const p = opts.draws !== undefined
          ? probBetter(leader, globalBest, opts.sampler, opts.draws)
          : probBetter(leader, globalBest, opts.sampler);
        promote = p >= threshold;
      }
      const scalar = full.find((e) => e.sourceHash === leader.sourceHash)?.scalarFitness ?? leader.posterior.mean;
      if (promote && (globalBest === null || scalar > globalBestScalar)) {
        globalBest = leader;
        globalBestScalar = scalar;
        stableEpochs = 0;
      } else {
        stableEpochs += 1;
      }
    } else {
      stableEpochs += 1;
    }
    fitnessByEpoch.push(globalBestScalar === -Infinity ? 0 : globalBestScalar);

    if (stableEpochs >= stableStop) {
      stoppedReason = "winner_stable";
      break;
    }
  }

  const finalFrontier = await opts.elitePool.recallFrontier(64);
  return {
    protocol: OMEGA_DISTRIBUTED_RSI_PROTOCOL,
    globalBest,
    frontier: finalFrontier,
    epochsRun,
    stoppedReason,
    fitnessByEpoch
  };
}

/** Default in-memory elite pool (for tests + single-process runs). Production points at the remote plane. */
export function createInMemoryElitePool(): ElitePoolPort & { all(): EliteRecord[] } {
  const elites: EliteRecord[] = [];
  return {
    publish(elite: EliteRecord): void {
      elites.push(elite);
    },
    recallFrontier(limit: number): EliteRecord[] {
      // most-recent-first; keep the best per island to bound the frontier
      const bestByIsland = new Map<string, EliteRecord>();
      for (const e of elites) {
        const cur = bestByIsland.get(e.islandId);
        if (cur === undefined || e.scalarFitness > cur.scalarFitness) bestByIsland.set(e.islandId, e);
      }
      return [...bestByIsland.values()].sort((a, b) => b.scalarFitness - a.scalarFitness).slice(0, Math.max(0, limit));
    },
    all(): EliteRecord[] {
      return [...elites];
    }
  };
}
