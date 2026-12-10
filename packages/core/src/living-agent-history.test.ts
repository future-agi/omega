/**
 * living-agent-history.test.ts — Phase 5 (omega-living-agents): the improvement-history query.
 * Proves the surface data: the chronological version chain + per-version execution-graded score (improvement
 * visible), tenant/version isolation, and the genesis-only boundary. Read-only.
 */
import { describe, expect, it } from "vitest";
import { getAgentImprovementHistory } from "./living-agent-history.js";
import { AgentExperienceStore, deployAgent, type DeployedAgent } from "./deployed-agent.js";
import { createLineageDag } from "./lineage-dag.js";

const AT = "2026-06-22T00:00:00.000Z";

function setup(): { agent: DeployedAgent; store: AgentExperienceStore; lineage: ReturnType<typeof createLineageDag> } {
  const base = deployAgent({ agentId: "bot", tenantScope: "t", spec: "answer", successSignal: { kind: "accept-callback" }, createdAt: AT });
  const lineage = createLineageDag();
  lineage.add({ id: "v0", parents: [], fitness: 0, summary: "genesis" });
  lineage.add({ id: "v1", parents: ["v0"], fitness: 0.8, summary: "promoted: cite sources" });
  const agent: DeployedAgent = { ...base, activeVersion: "v1" };
  const store = new AgentExperienceStore();
  store.append({ agentId: "bot", tenantScope: "t", version: "v0", input: "a", outcome: "success", executedScore: 1, at: AT });
  store.append({ agentId: "bot", tenantScope: "t", version: "v0", input: "b", outcome: "failure", executedScore: 0, at: AT });
  store.append({ agentId: "bot", tenantScope: "t", version: "v1", input: "c", outcome: "success", executedScore: 1, at: AT });
  store.append({ agentId: "bot", tenantScope: "t", version: "v1", input: "d", outcome: "success", executedScore: 1, at: AT });
  return { agent, store, lineage };
}

describe("living-agent-history — Phase 5 improvement-history query", () => {
  it("returns the version chain genesis→current with per-version score (improvement is visible)", () => {
    const { agent, store, lineage } = setup();
    const h = getAgentImprovementHistory({ agent, store, lineage });
    expect(h.currentVersion).toBe("v1");
    expect(h.versions.map((v) => v.version)).toEqual(["v0", "v1"]); // chronological
    expect(h.versions[0]?.score.rate).toBe(0.5);
    expect(h.versions[1]?.score.rate).toBe(1); // improved over v0
    expect(h.versions[1]?.isActive).toBe(true);
    expect(h.versions[0]?.isActive).toBe(false);
    expect(h.scoreOverTime).toEqual([
      { version: "v0", rate: 0.5, graded: 2 },
      { version: "v1", rate: 1, graded: 2 }
    ]);
  });

  it("PER-VERSION isolation: v0 experiences do not count toward v1's rate", () => {
    const { agent, store, lineage } = setup();
    const h = getAgentImprovementHistory({ agent, store, lineage });
    expect(h.versions[1]?.score.graded).toBe(2); // only v1's 2 runs, not all 4
  });

  it("BOUNDARY: a genesis-only agent has one version and no fabricated history", () => {
    const base = deployAgent({ agentId: "bot", tenantScope: "t", spec: "answer", successSignal: { kind: "accept-callback" }, createdAt: AT });
    const lineage = createLineageDag();
    lineage.add({ id: "v0", parents: [], fitness: 0, summary: "genesis" });
    const h = getAgentImprovementHistory({ agent: base, store: new AgentExperienceStore(), lineage });
    expect(h.currentVersion).toBe("v0");
    expect(h.versions.map((v) => v.version)).toEqual(["v0"]);
    expect(h.versions[0]?.score.graded).toBe(0);
  });
});
