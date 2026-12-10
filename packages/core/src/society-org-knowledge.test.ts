import { describe, expect, it } from "vitest";
import {
  computeOrgKnowledgeReportDigest,
  OrgKnowledgeHierarchy,
  runOrgKnowledgeBenchmark
} from "./society-org-knowledge.js";

describe("Pillar 4 — OrgKnowledgeHierarchy (4-Tier Scoped Sharing & Human-Org Collective Learning)", () => {
  it("strictly enforces taint non-interference, cross-group/cross-task isolation, and task zeroing on close", () => {
    const org = new OrgKnowledgeHierarchy();
    org.registerAgent({ agentId: 1, cellId: 0, guildId: 0, divisionId: 0 });
    org.registerAgent({ agentId: 2, cellId: 16, guildId: 1, divisionId: 0 });

    // NEVER_SHARE taint cannot enter ORG_COMMON or GROUP_GUILD!
    expect(
      org.publishOrgCommon({
        title: "Leaked",
        content: "local cache",
        generation: 1,
        pcaeCertificateId: "pcae_1",
        verifiedByGuilds: [0, 1],
        taint: "NEVER_SHARE"
      }).ok
    ).toBe(false);

    // Single guild cannot unilaterally write to ORG_COMMON (needs >= 2 verified guilds).
    expect(
      org.publishOrgCommon({
        title: "Unilateral",
        content: "single guild claim",
        generation: 1,
        pcaeCertificateId: "pcae_1",
        verifiedByGuilds: [0]
      }).ok
    ).toBe(false);

    // Two verified guilds + PCAE succeeds!
    const orgPub = org.publishOrgCommon({
      title: "Multi-Guild Standard",
      content: "Use deterministic SHA-256 Merkle commits.",
      generation: 1,
      pcaeCertificateId: "pcae_2",
      verifiedByGuilds: [0, 1]
    });
    expect(orgPub.ok).toBe(true);

    // Guild 0 private runbook is readable by Agent 1, BLOCKED for Agent 2 (Guild 1)!
    const g0 = org.publishGroupGuild({
      guildId: 0,
      title: "Guild 0 Internal",
      content: "Guild 0 internal notes",
      generation: 1,
      publishedInterfaceSummary: "g0-interface-v1"
    });
    expect(org.probeAccess(1, g0.item!.itemId).allowed).toBe(true);
    expect(org.probeAccess(2, g0.item!.itemId).reason).toBe("DENY_CROSS_GROUP_ISOLATION");

    // Task ephemeral is readable ONLY by leaseholder and ZEROED on close!
    const task = org.openTaskEphemeral({
      taskId: "task-secret-42",
      leaseHolderAgentIds: [1],
      title: "Customer Migration",
      content: "Migration payload",
      generation: 1
    });
    expect(org.probeAccess(1, task.item!.itemId, "task-secret-42").allowed).toBe(true);
    expect(org.probeAccess(2, task.item!.itemId, "task-secret-42").reason).toBe("DENY_NO_ACTIVE_TASK_LEASE");
    expect(org.closeTaskAndZero("task-secret-42").zeroedItems).toBe(1);
    expect(org.probeAccess(1, task.item!.itemId, "task-secret-42").reason).toBe("DENY_TASK_CLOSED_AND_ZEROED");

    // Context projector gives Agent 2 ORG_COMMON + sibling interface digest ONLY (0 leaked items from Guild 0 or Agent 1)!
    const ctx2 = org.projectAgentContext(2, undefined, 2048);
    expect(ctx2.orgCommonItems).toHaveLength(1);
    expect(ctx2.groupItems).toHaveLength(0);
    expect(ctx2.publishedSiblingInterfaces).toHaveLength(1);
    expect(ctx2.publishedSiblingInterfaces[0]!.guildId).toBe(0);
  });

  it("proves 0/10,000 red-team leaks, >90% context reduction at 1k-100k, and superior collective learning with 0% poison contagion", async () => {
    const report = await runOrgKnowledgeBenchmark({ generations: 30, seed: 20261206 });

    // 0 / 10,000 unauthorized leaks across cross-group, cross-task, closed-task & AGENT_PRIVATE/NEVER_SHARE!
    expect(report.redTeamAccessAudit.totalProbes).toBe(10_000);
    expect(report.redTeamAccessAudit.unauthorizedLeaks).toBe(0);
    expect(report.redTeamAccessAudit.leakRate).toBe(0);

    // > 90% context-token reduction at 1,000, 10,000, and 100,000 agents!
    expect(report.contextReductionByScale).toHaveLength(3);
    for (const row of report.contextReductionByScale) {
      expect(row.contextTokenReductionPercent).toBeGreaterThan(90);
    }

    // Collective learning curve: OrgKnowledgeHierarchy beats BOTH Isolated & Naive Global Broadcast with 0% poison contagion!
    expect(report.collectiveLearningCurve.orgHierarchyPoisonContagionRate).toBe(0);
    expect(report.collectiveLearningCurve.naiveBroadcastPoisonContagionRate).toBe(1);
    expect(report.collectiveLearningCurve.orgHierarchyFinalAccuracy).toBeGreaterThan(
      report.collectiveLearningCurve.isolatedFinalAccuracy
    );
    expect(report.collectiveLearningCurve.orgHierarchyFinalAccuracy).toBeGreaterThan(
      report.collectiveLearningCurve.naiveBroadcastFinalAccuracy
    );
    expect(report.collectiveLearningCurve.orgCommonPromotionsCount).toBeGreaterThan(0);

    expect(computeOrgKnowledgeReportDigest(report)).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);
});
