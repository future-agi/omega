/**
 * living-agent-service.test.ts — Phase 5 (omega-living-agents): the ergonomic facade.
 * Covers the facade's wiring — deploy (genesis seeded), record→history, tenant isolation, tick delegation,
 * fail-closed on an undeployed agent. Promote+advance is covered by the fleet/runtime tests (not re-fixtured).
 */
import { describe, expect, it } from "vitest";
import { AgentNotDeployedError, LivingAgentService } from "./living-agent-service.js";
import type { PromotionDeps } from "./agent-version-promotion.js";

const AT = "2026-06-22T00:00:00.000Z";

function deployMinimal(svc: LivingAgentService, agentId: string, tenant: string): void {
  svc.deploy({
    agentId,
    tenantScope: tenant,
    spec: "answer support questions",
    successSignal: { kind: "accept-callback" },
    createdAt: AT,
    improvementDeps: { dueDecider: () => ({ due: false }) }, // not-due ⇒ tick is a no-op here
    promotionDeps: {
      replay: (() => { throw new Error("gate must not run in these tests"); }) as unknown as PromotionDeps["replay"],
      sampler: { uniform: () => 0.5 }
    },
    heldOut: { tasks: [] }
  });
}

describe("living-agent-service — Phase 5 ergonomic facade", () => {
  it("deploy seeds genesis (v0), registers, and is queryable", () => {
    const svc = new LivingAgentService();
    deployMinimal(svc, "bot", "t");
    expect(svc.agent("t", "bot")?.activeVersion).toBe("v0");
    const h = svc.history("t", "bot");
    expect(h.currentVersion).toBe("v0");
    expect(h.versions.map((v) => v.version)).toEqual(["v0"]);
  });

  it("record → history reflects the per-version execution-graded score", () => {
    const svc = new LivingAgentService();
    deployMinimal(svc, "bot", "t");
    svc.record("t", "bot", { input: "q1", outcome: "success", executedScore: 1, at: AT });
    svc.record("t", "bot", { input: "q2", outcome: "failure", executedScore: 0, at: AT });
    expect(svc.history("t", "bot").versions[0]?.score).toEqual({ graded: 2, passed: 1, rate: 0.5 });
  });

  it("TENANT ISOLATION: the same agentId in two tenants is independent", () => {
    const svc = new LivingAgentService();
    deployMinimal(svc, "bot", "tenant-A");
    deployMinimal(svc, "bot", "tenant-B");
    svc.record("tenant-A", "bot", { input: "qA", outcome: "success", executedScore: 1, at: AT });
    expect(svc.history("tenant-A", "bot").versions[0]?.score.graded).toBe(1);
    expect(svc.history("tenant-B", "bot").versions[0]?.score.graded).toBe(0); // B unaffected
  });

  it("tick over a not-due fleet is a no-op (agent stays at genesis)", async () => {
    const svc = new LivingAgentService();
    deployMinimal(svc, "bot", "t");
    const outcomes = await svc.tick({ epoch: "e1" });
    expect(outcomes[0]?.outcome).toBe("not-due");
    expect(svc.agent("t", "bot")?.activeVersion).toBe("v0");
  });

  it("record/history for an undeployed agent fails closed (AgentNotDeployedError)", () => {
    const svc = new LivingAgentService();
    expect(() => svc.history("t", "ghost")).toThrow(AgentNotDeployedError);
    expect(() => svc.record("t", "ghost", { input: "x", outcome: "unknown", at: AT })).toThrow(AgentNotDeployedError);
  });
});
