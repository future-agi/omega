/**
 * Deployed-agent continual self-improvement — Phase 4 (core): the deployment RUNTIME.
 *
 * Program: omega-living-agents (docs/programs/omega-living-agents/). Ties Phases 1-3 into ONE runnable,
 * exactly-once cycle for one deployed agent: is-due → VARIATION (Phase 2 `runImprovementCycle`) → SELECTION
 * (Phase 3 `evaluatePromotion`). It COMPOSES the existing phases + an injected exactly-once lease port — the real
 * durable controller (runs.ts `DurableRunController`) wires BEHIND the port, so the runtime stays decoupled and
 * deterministically testable (ports-and-adapters). No new organs, no live twins.
 *
 * The one law holds by construction: every gate is owned by Phase 3 (held-out replay + anti-forgetting + robust,
 * fail-closed); the runtime only sequences and applies the verdict. The agent advances ONLY on `promoted`.
 */

import type { AgentExperienceStore, DeployedAgent } from "./deployed-agent.js";
import { runImprovementCycle, type ImprovementCycleDeps } from "./agent-improvement-cycle.js";
import {
  evaluatePromotion,
  rollback,
  type HeldOutSlice,
  type PromotionDeps,
  type PromotionResult
} from "./agent-version-promotion.js";

export type DeployedAgentCycleOutcome =
  | "promoted" // a candidate cleared every gate; activeVersion + spec advanced
  | "rejected" // a candidate was produced but failed a gate (regression / not-robust / threw) — agent unchanged
  | "no-candidate" // the cycle produced no candidate (no usable experience / nothing learned)
  | "not-due" // the agent was not due for a learning cycle
  | "lease-held"; // another holder owns this cycle key (exactly-once) — this invocation is a no-op

/**
 * Exactly-once guard. `acquire(cycleKey)` returns `false` when this cycle already ran (or is running elsewhere),
 * so a retry / concurrent driver / post-restart re-run does NOT double-promote. The real `DurableRunController`
 * claim/lease wires behind this minimal port; omit `lease` for single-process use (no exactly-once needed).
 */
export interface CycleLease {
  acquire(cycleKey: string): boolean | Promise<boolean>;
}

export interface RunDeployedAgentCycleInput {
  readonly agent: DeployedAgent;
  readonly store: AgentExperienceStore;
  readonly heldOut: HeldOutSlice;
  /** Identity of this cycle (e.g. `${agentId}@${epoch}`) — the exactly-once key the lease is claimed against. */
  readonly cycleKey: string;
  readonly improvementDeps: ImprovementCycleDeps;
  readonly promotionDeps: PromotionDeps;
  /** Injected exactly-once lease. Omitted ⇒ single-process (the cycle always runs). */
  readonly lease?: CycleLease;
}

export interface RunDeployedAgentCycleResult {
  /** The (possibly-advanced) agent. `activeVersion` + `spec` advance ONLY on `promoted`; unchanged otherwise. */
  readonly agent: DeployedAgent;
  readonly outcome: DeployedAgentCycleOutcome;
  /** The Phase-3 verdict + evidence, present whenever a candidate reached the gate (promoted / rejected). */
  readonly promotion?: PromotionResult;
}

/**
 * Run ONE durable, exactly-once learning cycle for ONE deployed agent: lease → due → variation → selection.
 * Pure orchestration over the injected deps; all non-determinism (clock, ids, replay, sampler, lease) is injected.
 */
export async function runDeployedAgentCycle(
  input: RunDeployedAgentCycleInput
): Promise<RunDeployedAgentCycleResult> {
  const { agent, store, heldOut, cycleKey, improvementDeps, promotionDeps, lease } = input;

  // 1. Exactly-once: a held lease ⇒ this cycle already ran/owns the key → no-op (no double-promote on retry/restart).
  if (lease !== undefined) {
    const acquired = await lease.acquire(cycleKey);
    if (!acquired) return { agent, outcome: "lease-held" };
  }

  // 2. Is-due (distinguishes "not-due" from "learned-nothing" for the operator; the decider is pure).
  if (!improvementDeps.dueDecider(agent).due) return { agent, outcome: "not-due" };

  // 3. VARIATION (Phase 2). `null` ⇒ no usable (execution-graded) experience or nothing learned — byte-identical.
  const candidate = runImprovementCycle({ agent, store, deps: improvementDeps });
  if (candidate === null) return { agent, outcome: "no-candidate" };

  // 4. SELECTION (Phase 3): execution-gated, anti-forgetting, robust, fail-closed. The runtime never judges.
  const promotion = await evaluatePromotion({ agent, candidate, heldOut, deps: promotionDeps });
  if (promotion.decision === "promote" && promotion.lineageNode !== undefined) {
    // Advance the agent TO the just-written version. Reuse Phase 3's version-restore (it reads the node's spec
    // snapshot) so there is ONE spec-materialisation path, not a twin: restoring to the new node = "now at it".
    const advanced = rollback(agent, promotion.lineageNode.id, promotionDeps.lineage).agent;
    return { agent: advanced, outcome: "promoted", promotion };
  }
  return { agent, outcome: "rejected", promotion };
}
