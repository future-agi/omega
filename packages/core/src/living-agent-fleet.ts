/**
 * Deployed-agent continual self-improvement — Phase 4b: the FLEET driver.
 *
 * Program: omega-living-agents. The layer that realizes "self-improves OVER TIME, automatically": a
 * tenant-isolated registry of deployed agents (each with its own experience store / lineage / cycle deps) and a
 * `tick` that runs EVERY member's learning cycle for one epoch. Pure composition of Phase 4's
 * `runDeployedAgentCycle` over many agents — a host scheduler/cron calls `tick` periodically; the optional lease
 * makes a tick exactly-once. Tenant isolation: members are keyed by (tenantScope, agentId) and `list` is scoped.
 * No new organ; the cycle (and its one law / anti-forgetting / exactly-once) is owned by Phase 4.
 */

import type { AgentExperienceStore, DeployedAgent } from "./deployed-agent.js";
import type { ImprovementCycleDeps } from "./agent-improvement-cycle.js";
import type { HeldOutSlice, PromotionDeps } from "./agent-version-promotion.js";
import type { LineageDag } from "./lineage-dag.js";
import { runDeployedAgentCycle, type CycleLease, type DeployedAgentCycleOutcome } from "./living-agent-runtime.js";

/** One agent under continual self-improvement, with its private store/lineage/deps. `agent` advances on promote. */
export interface FleetMember {
  agent: DeployedAgent;
  readonly store: AgentExperienceStore;
  /** The lineage DAG (version store) — its genesis node id MUST equal `agent.activeVersion`. */
  readonly lineage: LineageDag;
  readonly improvementDeps: ImprovementCycleDeps;
  readonly promotionDeps: PromotionDeps;
  readonly heldOut: HeldOutSlice;
}

export interface FleetTickOutcome {
  readonly tenantScope: string;
  readonly agentId: string;
  /** The cycle outcome, plus `errored` when this member's cycle threw (isolated — the tick continues). */
  readonly outcome: DeployedAgentCycleOutcome | "errored";
  readonly version: string;
  readonly error?: string;
}

function memberKey(tenantScope: string, agentId: string): string {
  return `${tenantScope}\u0000${agentId}`;
}

export class DeployedAgentFleet {
  private readonly members = new Map<string, FleetMember>();
  /** The tail of the tick queue: ticks run one after another, so two at once cannot both act on one agent. */
  private ticking: Promise<unknown> = Promise.resolve();

  /** Register (or replace) a member, keyed by its (tenantScope, agentId). */
  register(member: FleetMember): void {
    this.members.set(memberKey(member.agent.tenantScope, member.agent.agentId), member);
  }

  get(tenantScope: string, agentId: string): FleetMember | undefined {
    return this.members.get(memberKey(tenantScope, agentId));
  }

  /** Members for a tenant only — never across tenants (the Phase-2A isolation invariant, fleet-level). */
  list(tenantScope: string): readonly FleetMember[] {
    return [...this.members.values()].filter((m) => m.agent.tenantScope === tenantScope);
  }

  get size(): number {
    return this.members.size;
  }

  /**
   * Run ONE tick over the whole fleet for `epoch`. Each member's cycleKey is `${key}@${epoch}` so the optional
   * lease makes the tick exactly-once. A member that promotes has its `agent` advanced IN PLACE. A member whose
   * cycle THROWS is isolated: its outcome is `errored` (agent untouched) and the tick continues for the rest — one
   * bad tenant must never stall the fleet.
   */
  async tick(input: { epoch: string; lease?: CycleLease }): Promise<readonly FleetTickOutcome[]> {
    const run = this.ticking.then(() => this.tickNow(input));
    this.ticking = run.catch(() => undefined);
    return run;
  }

  private async tickNow(input: { epoch: string; lease?: CycleLease }): Promise<readonly FleetTickOutcome[]> {
    const outcomes: FleetTickOutcome[] = [];
    for (const member of this.members.values()) {
      const cycleKey = `${memberKey(member.agent.tenantScope, member.agent.agentId)}@${input.epoch}`;
      try {
        const result = await runDeployedAgentCycle({
          agent: member.agent,
          store: member.store,
          heldOut: member.heldOut,
          cycleKey,
          improvementDeps: member.improvementDeps,
          promotionDeps: member.promotionDeps,
          ...(input.lease !== undefined ? { lease: input.lease } : {})
        });
        member.agent = result.agent; // advance in place on promote; unchanged otherwise
        outcomes.push({ tenantScope: member.agent.tenantScope, agentId: member.agent.agentId, outcome: result.outcome, version: member.agent.activeVersion });
      } catch (err) {
        outcomes.push({
          tenantScope: member.agent.tenantScope,
          agentId: member.agent.agentId,
          outcome: "errored",
          version: member.agent.activeVersion,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
    return outcomes;
  }
}
