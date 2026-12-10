/**
 * Deployed-agent continual self-improvement — Phase 5 (core): the improvement-history query.
 *
 * Program: omega-living-agents. The read-only data the improvement SURFACE renders so a user can SEE the agent
 * getting better over time: the version chain (genesis → current), the per-version execution-graded success rate
 * (score-over-time), and which version is active. COMPOSES the Phase-1 experience store + the Phase-3 lineage DAG
 * (the version store) — pure query, zero mutation, no new organ. The rollback ACTION is Phase 3's `rollback`;
 * pinning is a caller policy over this data.
 */

import type { AgentExperienceStore, DeployedAgent } from "./deployed-agent.js";
import type { LineageDag, LineageNode } from "./lineage-dag.js";

export interface AgentVersionScore {
  /** Execution-graded runs on this version (ungraded runs are excluded — the one law). */
  readonly graded: number;
  readonly passed: number;
  readonly rate: number;
}

export interface AgentVersionHistoryEntry {
  readonly version: string;
  readonly parent?: string;
  /** The promotion summary (what changed) recorded on the lineage node. */
  readonly summary?: string;
  readonly fitness: number;
  readonly isActive: boolean;
  readonly score: AgentVersionScore;
}

export interface AgentImprovementHistory {
  readonly agentId: string;
  readonly currentVersion: string;
  /** The version chain in chronological order (genesis → current). */
  readonly versions: readonly AgentVersionHistoryEntry[];
  /** Per-version pass rate, chronological — the "is it improving over time?" signal the surface plots. */
  readonly scoreOverTime: readonly { readonly version: string; readonly rate: number; readonly graded: number }[];
}

export interface AgentImprovementHistoryInput {
  readonly agent: DeployedAgent;
  readonly store: AgentExperienceStore;
  /** The lineage DAG threaded through promotion (Phase 3) — the version store. */
  readonly lineage: LineageDag;
}

/**
 * Assemble the improvement history for one deployed agent: walk the lineage from the active version back to
 * genesis (chronological after reverse), and attach each version's tenant-scoped, execution-graded success rate.
 * Read-only and deterministic.
 */
export function getAgentImprovementHistory(input: AgentImprovementHistoryInput): AgentImprovementHistory {
  const { agent, store, lineage } = input;

  // Walk parents from the active version to genesis (robust to any `ancestors()` ordering), then reverse.
  const chain: LineageNode[] = [];
  const seen = new Set<string>();
  let id: string | undefined = agent.activeVersion;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const node = lineage.get(id);
    if (node === undefined) break;
    chain.push(node);
    id = node.parents[0]; // linear promotion lineage (single parent); deeper DAGs walk the primary parent
  }
  chain.reverse();

  const versions = chain.map((node): AgentVersionHistoryEntry => {
    const graded = store
      .read(agent.tenantScope, { agentId: agent.agentId, version: node.id })
      .filter((e) => typeof e.executedScore === "number");
    const passed = graded.filter((e) => (e.executedScore ?? 0) >= 1).length;
    return {
      version: node.id,
      ...(node.parents[0] !== undefined ? { parent: node.parents[0] } : {}),
      ...(node.summary !== undefined ? { summary: node.summary } : {}),
      fitness: node.fitness,
      isActive: node.id === agent.activeVersion,
      score: { graded: graded.length, passed, rate: graded.length ? passed / graded.length : 0 }
    };
  });

  return {
    agentId: agent.agentId,
    currentVersion: agent.activeVersion,
    versions,
    scoreOverTime: versions.map((v) => ({ version: v.version, rate: v.score.rate, graded: v.score.graded }))
  };
}
