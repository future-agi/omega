/**
 * Evolutionary model selection (`omega-model-evolution/v0`).
 *
 * A methodical, evolutionary way to use a POOL of frontier models (gpt / claude / gemini / qwen / grok /
 * deepseek …) instead of hardcoding one or picking at random. The pool is a population under selection:
 * each model accrues FITNESS from the outcomes it produces, and selection probability evolves toward the
 * better performers — while an EXPLORATION FLOOR keeps every model reachable so a temporarily-weak (or
 * newly-added) model can recover and overtake. Natural selection on the model population.
 *
 * Modeled on evolutionary dynamics + reinforcement learning (the framework's design language):
 *   - FITNESS-PROPORTIONATE SELECTION (roulette wheel, Holland): P(model) ∝ its fitness.
 *   - EXPLORATION vs EXPLOITATION (ε-floor, multi-armed bandit): never let selection collapse onto one
 *     model — the floor is the mutation pressure that preserves diversity and allows recovery.
 *   - RECENCY-WEIGHTED FITNESS (EWMA): a model is judged on how it's performing LATELY, so it can climb
 *     back after a bad streak rather than being permanently condemned by early losses.
 *
 * Pure / deterministic (inject `rng`) / fail-soft. `toJSON`/`fromJSON` persist the evolved fitness across
 * runs, so the population's learning compounds (the cultural ratchet, applied to model choice).
 */

export const OMEGA_MODEL_EVOLUTION_PROTOCOL = "omega-model-evolution/v0" as const;

export interface ModelFitness {
  readonly id: string;
  /** Recency-weighted success in [0,1]. */
  readonly fitness: number;
  readonly trials: number;
  readonly wins: number;
  /** Current evolved probability of being selected. */
  readonly selectionProbability: number;
}

export interface EvolutionaryModelPoolOptions {
  /** Injected RNG in [0,1). Default: a deterministic LCG so selection is reproducible. */
  readonly rng?: () => number;
  /** EWMA learning rate for fitness updates. Default 0.3. */
  readonly learningRate?: number;
  /** Minimum total probability mass spread uniformly across all models (exploration). Default 0.15. */
  readonly explorationFloor?: number;
  /** Starting fitness for every model. Default 0.5 (neutral prior). */
  readonly initialFitness?: number;
}

interface Gene {
  fitness: number;
  trials: number;
  wins: number;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

/** A deterministic LCG so the pool is reproducible without Math.random. */
function makeLcg(seed: number): () => number {
  let state = (Math.floor(seed) || 1) >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export class EvolutionaryModelPool {
  readonly protocol = OMEGA_MODEL_EVOLUTION_PROTOCOL;
  private readonly genes = new Map<string, Gene>();
  private readonly order: string[] = [];
  private readonly rng: () => number;
  private readonly lr: number;
  private readonly floor: number;

  constructor(modelIds: readonly string[], options: EvolutionaryModelPoolOptions = {}) {
    this.rng = options.rng ?? makeLcg(0xc0ffee);
    this.lr = Number.isFinite(options.learningRate) ? clamp01(options.learningRate as number) : 0.3;
    this.floor = Number.isFinite(options.explorationFloor) ? clamp01(options.explorationFloor as number) : 0.15;
    const init = Number.isFinite(options.initialFitness) ? clamp01(options.initialFitness as number) : 0.5;
    const ids = Array.isArray(modelIds) ? modelIds : [];
    for (const id of ids) {
      if (typeof id === "string" && id.length > 0 && !this.genes.has(id)) {
        this.genes.set(id, { fitness: init, trials: 0, wins: 0 });
        this.order.push(id);
      }
    }
  }

  /** Current evolved selection distribution: ε-floor spread uniformly + the rest ∝ fitness. */
  selectionProbabilities(): Record<string, number> {
    const n = this.order.length;
    const out: Record<string, number> = {};
    if (n === 0) return out;
    const total = this.order.reduce((acc, id) => acc + (this.genes.get(id)?.fitness ?? 0), 0);
    const base = this.floor / n;
    for (const id of this.order) {
      const f = this.genes.get(id)?.fitness ?? 0;
      const exploit = total > 0 ? (1 - this.floor) * (f / total) : (1 - this.floor) / n;
      out[id] = base + exploit;
    }
    return out;
  }

  /** Select a model by the evolved distribution (roulette wheel over `selectionProbabilities`). */
  select(): string | undefined {
    if (this.order.length === 0) return undefined;
    const probs = this.selectionProbabilities();
    let r = this.rng();
    for (const id of this.order) {
      r -= probs[id] ?? 0;
      if (r <= 0) return id;
    }
    return this.order[this.order.length - 1];
  }

  /** Record an outcome for a model. `score` in [0,1] (e.g. shipped=1, failed=0, or a quality fraction). */
  recordOutcome(id: string, score: number): void {
    const gene = this.genes.get(id);
    if (gene === undefined) return; // unknown model — fail-soft, ignore
    const s = clamp01(score);
    gene.trials += 1;
    if (s >= 0.5) gene.wins += 1;
    gene.fitness = (1 - this.lr) * gene.fitness + this.lr * s;
  }

  fitness(id: string): number {
    return this.genes.get(id)?.fitness ?? 0;
  }

  /** Models ranked by current fitness (best first), with live selection probabilities. */
  rankings(): ModelFitness[] {
    const probs = this.selectionProbabilities();
    return this.order
      .map((id) => {
        const g = this.genes.get(id)!;
        return { id, fitness: g.fitness, trials: g.trials, wins: g.wins, selectionProbability: probs[id] ?? 0 };
      })
      .sort((a, b) => b.fitness - a.fitness);
  }

  toJSON(): { protocol: string; floor: number; lr: number; genes: Array<{ id: string } & Gene> } {
    return {
      protocol: this.protocol,
      floor: this.floor,
      lr: this.lr,
      genes: this.order.map((id) => ({ id, ...this.genes.get(id)! }))
    };
  }

  /** Rehydrate evolved fitness from `toJSON` (the population keeps learning across runs). Fail-soft. */
  static fromJSON(data: unknown, options: EvolutionaryModelPoolOptions = {}): EvolutionaryModelPool {
    const obj = data as { genes?: unknown } | null;
    const genes = Array.isArray(obj?.genes) ? (obj!.genes as Array<{ id: string } & Gene>) : [];
    const pool = new EvolutionaryModelPool(
      genes.map((g) => g.id).filter((id) => typeof id === "string"),
      options
    );
    for (const g of genes) {
      const gene = pool.genes.get(g.id);
      if (gene && g && typeof g === "object") {
        gene.fitness = clamp01(Number(g.fitness));
        gene.trials = Number.isFinite(g.trials) ? g.trials : 0;
        gene.wins = Number.isFinite(g.wins) ? g.wins : 0;
      }
    }
    return pool;
  }
}

export function createEvolutionaryModelPool(
  modelIds: readonly string[],
  options: EvolutionaryModelPoolOptions = {}
): EvolutionaryModelPool {
  return new EvolutionaryModelPool(modelIds, options);
}
