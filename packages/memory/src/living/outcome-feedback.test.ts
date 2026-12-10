import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { recordActionEpisode, type LivingTenantBinding } from "./action-ledger.js";
import {
  applyPlaybookLifecycleTransitions,
  computeWilsonLowerBound,
  extractUtilityMetrics,
  rankPlaybooksByUtility,
  recordPlaybookOutcome,
  recordPlaybookRecall
} from "./outcome-feedback.js";
import { distillProceduralPlaybook, saveProceduralPlaybook } from "./skill-distiller.js";

const TENANT: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-ops",
  agentId: "agent-sre",
  ownerId: "dev-101"
};

describe("Closed-Loop Outcome Feedback & Wilson Utility Scoring", () => {
  it("computes exact Wilson lower bounds favoring consistently proven playbooks over 1/1 flukes", () => {
    expect(computeWilsonLowerBound(0, 0)).toBe(0);
    expect(computeWilsonLowerBound(0, 5)).toBe(0);
    const oneOfOne = computeWilsonLowerBound(1, 1);
    const twoOfTwo = computeWilsonLowerBound(2, 2);
    const tenOfTen = computeWilsonLowerBound(10, 10);
    expect(oneOfOne).toBeGreaterThan(0.15);
    expect(twoOfTwo).toBeGreaterThan(oneOfOne);
    expect(twoOfTwo).toBeGreaterThan(0.33);
    expect(tenOfTen).toBeGreaterThan(0.7);
  });

  it("auto-promotes proven playbooks, auto-demotes/archives failing ones, and ranks by utility", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });

    // Playbook A: reliable workflow
    const epA = await recordActionEpisode(store, TENANT, {
      episodeId: "ep-deploy-good",
      goal: "Blue-green deploy worker service safely",
      actions: [
        { tool: "shell", argsSummary: "kubectl apply -f worker-canary.yaml", status: "ok" },
        { tool: "shell", argsSummary: "curl -f http://localhost:8080/health", status: "ok" }
      ],
      resolution: "Deploy canary first and check /health before flipping traffic",
      outcome: "success"
    });
    const pbA = distillProceduralPlaybook([epA.episode], { slug: "deploy-worker-canary" })!;
    const savedA = await saveProceduralPlaybook(store, TENANT, pbA);

    // Playbook B: flawed workflow that fails after recall
    const epB = await recordActionEpisode(store, TENANT, {
      episodeId: "ep-deploy-bad",
      goal: "Fast restart worker service without drain",
      actions: [{ tool: "shell", argsSummary: "kill -9 worker", status: "ok" }],
      resolution: "Force kill worker immediately",
      outcome: "success"
    });
    const pbB = distillProceduralPlaybook([epB.episode], { slug: "deploy-worker-force-kill" })!;
    const savedB = await saveProceduralPlaybook(store, TENANT, pbB);

    // Recall & verify Playbook A twice -> should auto-promote!
    await recordPlaybookRecall(store, TENANT, savedA.record.id);
    const after1 = await recordPlaybookOutcome(store, TENANT, {
      recordId: savedA.record.id,
      outcome: "helped",
      episodeId: "ep-run-1"
    });
    expect(after1!.status).toBe("verified");
    expect(after1!.helpedCount).toBe(1);

    const after2 = await recordPlaybookOutcome(store, TENANT, {
      recordId: savedA.record.id,
      outcome: "helped",
      episodeId: "ep-run-2"
    });
    expect(after2!.status).toBe("promoted");
    expect(after2!.helpedCount).toBe(2);
    expect(after2!.utilityScore).toBeGreaterThanOrEqual(0.33);
    expect(after2!.lastVerifiedAt).toBeDefined();

    // Recall & fail Playbook B three times -> demoted after 2, archived after 3!
    const fail1 = await recordPlaybookOutcome(store, TENANT, {
      recordId: savedB.record.id,
      outcome: "failed",
      reason: "Dropped in-flight jobs"
    });
    expect(fail1!.failedAfterRecallCount).toBe(1);

    const fail2 = await recordPlaybookOutcome(store, TENANT, {
      recordId: savedB.record.id,
      outcome: "failed",
      reason: "Corrupted queue lock"
    });
    expect(fail2!.status).toBe("demoted");

    const fail3 = await recordPlaybookOutcome(store, TENANT, {
      recordId: savedB.record.id,
      outcome: "failed",
      reason: "Caused 502 outage"
    });
    expect(fail3!.status).toBe("archived");

    // Ranking excludes archived playbooks by default and puts promoted Playbook A #1
    const allRecords = await store.list(undefined, {
      identity: { orgId: TENANT.orgId!, workspaceId: TENANT.workspaceId! }
    });
    const ranked = rankPlaybooksByUtility(allRecords, { query: "deploy worker service" });
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.playbook.slug).toBe("deploy-worker-canary");
    expect(ranked[0]!.metrics.status).toBe("promoted");

    // Extract metrics directly from updated record confirms persistence
    const storedA = allRecords.find((r) => r.id === savedA.record.id)!;
    expect(extractUtilityMetrics(storedA).helpedCount).toBe(2);

    // Lifecycle sweep returns full evaluated metrics
    const sweep = await applyPlaybookLifecycleTransitions(store, TENANT, { dryRun: true });
    expect(sweep.evaluatedCount).toBe(2);
  });
});
