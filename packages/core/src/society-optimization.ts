import { createHash } from "node:crypto";

/**
 * Society optimization (`omega-society-optimization/v0`) — the collective-scale analogue of the
 * brain-inspired learning loop: a SOCIETY of agents that optimizes each agent's task, the way human
 * societies and natural systems self-organize. One optimization MODE among many (it sits beside
 * prompt/policy/route/workflow optimization and the skill-adapter weight specialization).
 *
 * Grounded in nature + human society, translated to a testable proposal (per `CLAUDE.md`):
 *  - DIVISION OF LABOR / comparative advantage (ant & bee castes; economic specialization): assign each
 *    task type to the agent that performs it best (fitness = success, discounted by cost, weighted by
 *    how well it coordinates) — not uniformly.
 *  - SELECTION (variation→selection→retention): flag chronically under-performing agent/task pairs as
 *    candidates to RETRAIN (they become weak-task cohorts → the skill-adapter loop) or retire.
 *  - STIGMERGY (ant-colony pheromone trails): success leaves a trace that biases future allocation —
 *    encoded as the (recency-weighted) fitness the caller supplies from the interaction trace + evals.
 *
 * Governed + reversible: this produces a PROPOSAL only — never auto-applies a reassignment — carrying a
 * rollback ref to the prior allocation. Default-OFF; pure + deterministic.
 */

export const OMEGA_SOCIETY_OPTIMIZATION_PROTOCOL = "omega-society-optimization/v0" as const;

/** Measured performance of one agent on one task type (from run outcomes + communication evals). */
export interface AgentTaskFitness {
  readonly agentId: string;
  readonly taskType: string;
  readonly successRate: number; // 0..1
  /** Normalized cost (0 cheap … 1 expensive). Optional. */
  readonly cost?: number;
  /** Coordination/communication quality (0..1) from the interaction-trace evals. Optional. */
  readonly commQuality?: number;
  readonly sampleSize: number;
}

export interface SocietyAllocation {
  readonly assignments: readonly { readonly taskType: string; readonly agentId: string }[];
}

export interface SocietyOptimizationOptions {
  /** Ignore fitness with fewer samples than this (don't reassign on thin evidence). Default 3. */
  readonly minSampleSize?: number;
  /** Comparative-advantage = successRate - costWeight*cost + commWeight*commQuality. Defaults below. */
  readonly costWeight?: number;
  readonly commWeight?: number;
  /** Only propose a reassignment when the fitness gain exceeds this. Default 0.05. */
  readonly minGain?: number;
  /** Flag an agent/task as an underperformer (retrain/retire candidate) below this success rate. Default 0.4. */
  readonly underperformThreshold?: number;
}

export interface SocietyReassignment {
  readonly taskType: string;
  readonly fromAgentId?: string;
  readonly toAgentId: string;
  readonly reason: "comparative_advantage" | "division_of_labor";
  readonly fitnessGain: number;
}

/** A chronically weak agent/task pair — feeds the retrain loop (→ weak-task cohort → skill adapter). */
export interface SocietyUnderperformer {
  readonly agentId: string;
  readonly taskType: string;
  readonly successRate: number;
  readonly disposition: "retrain" | "retire";
}

export interface OmegaSocietyOptimizationProposal {
  readonly protocol: typeof OMEGA_SOCIETY_OPTIMIZATION_PROTOCOL;
  readonly reassignments: readonly SocietyReassignment[];
  readonly underperformers: readonly SocietyUnderperformer[];
  readonly fingerprint: string;
  /** Restore-to: the prior allocation. The moat's reversibility — a society change is never silent. */
  readonly rollbackRef: string;
  /** Always false — a PROPOSAL, applied only by a governed, gated step. */
  readonly applied: false;
}

function fitnessScore(f: AgentTaskFitness, costWeight: number, commWeight: number): number {
  return f.successRate - costWeight * (f.cost ?? 0) + commWeight * (f.commQuality ?? 0);
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

/**
 * Propose an optimized society: for each task type, assign the agent of comparative advantage (best
 * fitness with enough evidence); flag chronic underperformers for retrain/retire. Deterministic;
 * produces a reversible proposal, never an applied change.
 */
export function optimizeSociety(
  fitness: readonly AgentTaskFitness[],
  current: SocietyAllocation,
  options: SocietyOptimizationOptions = {}
): OmegaSocietyOptimizationProposal {
  const minSample = options.minSampleSize ?? 3;
  const costWeight = options.costWeight ?? 0.3;
  const commWeight = options.commWeight ?? 0.2;
  const minGain = options.minGain ?? 0.05;
  const underThreshold = options.underperformThreshold ?? 0.4;

  const currentByTask = new Map(current.assignments.map((a) => [a.taskType, a.agentId]));
  const taskTypes = [...new Set(fitness.map((f) => f.taskType))].sort();

  const reassignments: SocietyReassignment[] = [];
  for (const taskType of taskTypes) {
    const candidates = fitness
      .filter((f) => f.taskType === taskType && f.sampleSize >= minSample)
      .map((f) => ({ agentId: f.agentId, score: fitnessScore(f, costWeight, commWeight) }))
      .sort((a, b) => (b.score - a.score) || (a.agentId < b.agentId ? -1 : 1));
    if (candidates.length === 0) continue;
    const best = candidates[0]!;
    const incumbent = currentByTask.get(taskType);
    if (incumbent === best.agentId) continue;
    const incumbentScore = candidates.find((c) => c.agentId === incumbent)?.score ?? -Infinity;
    const gain = best.score - incumbentScore;
    if (gain > minGain) {
      reassignments.push({
        taskType,
        ...(incumbent !== undefined ? { fromAgentId: incumbent } : {}),
        toAgentId: best.agentId,
        reason: incumbent === undefined ? "division_of_labor" : "comparative_advantage",
        fitnessGain: Number(gain.toFixed(4))
      });
    }
  }

  const underperformers: SocietyUnderperformer[] = fitness
    .filter((f) => f.sampleSize >= minSample && f.successRate < underThreshold)
    .filter((f) => currentByTask.get(f.taskType) === f.agentId) // only their ASSIGNED task
    .map((f): SocietyUnderperformer => ({ agentId: f.agentId, taskType: f.taskType, successRate: f.successRate, disposition: f.successRate < underThreshold / 2 ? "retire" : "retrain" }))
    .sort((a, b) => (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : a.taskType < b.taskType ? -1 : 1));

  return {
    protocol: OMEGA_SOCIETY_OPTIMIZATION_PROTOCOL,
    reassignments,
    underperformers,
    fingerprint: fingerprint({ reassignments, underperformers }),
    rollbackRef: `restore-allocation://${fingerprint(current.assignments)}`,
    applied: false
  };
}
