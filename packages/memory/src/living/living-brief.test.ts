import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { recordActionEpisode, type LivingTenantBinding } from "./action-ledger.js";
import {
  buildLivingProfile,
  OMEGA_LIVING_BRIEF_PROTOCOL,
  renderLivingMemoryBrief,
  runLivingReconciliation
} from "./living-brief.js";
import { recordPlaybookOutcome } from "./outcome-feedback.js";

const TENANT: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-platform",
  agentId: "agent-architect",
  ownerId: "dev-101"
};

describe("Living Profile, OMEGA-MEMORY.md Brief, and Dreaming-Backed Living Reconciliation", () => {
  it("composes real reconcileMemory + runDreamCycle, distills skills, synthesizes Static+Dynamic profile, and enforces strict token cap", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const fixedNow = () => "2026-12-03T18:00:00.000Z";

    // Seed static preferences, active decision (superseding old one), and working state
    const oldDecision = await store.put({
      kind: "semantic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "Decision: use npm ci for monorepo builds.",
      tags: ["decision"],
      importance: 0.75
    });

    await store.put({
      kind: "semantic",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "Decision: switched to pnpm install --frozen-lockfile for all monorepo builds.",
      tags: ["decision"],
      importance: 0.9,
      metadata: { supersedes: oldDecision.id }
    });

    await store.put({
      kind: "preference",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "Standing rule: always run strict TypeScript with exactOptionalPropertyTypes enabled.",
      tags: ["standing-directive"],
      importance: 0.9
    });

    await store.put({
      kind: "working",
      scope: "workspace",
      orgId: TENANT.orgId!,
      workspaceId: TENANT.workspaceId!,
      agentId: TENANT.agentId!,
      ownerId: TENANT.ownerId!,
      content: "Currently implementing Wave-11 living memory benchmarks in packages/memory.",
      tags: ["working-state"],
      importance: 0.7
    });

    // Record an error->recovery ActionEpisode so runLivingReconciliation distills it automatically
    await recordActionEpisode(
      store,
      TENANT,
      {
        episodeId: "ep-sed-trap",
        goal: "Update version banner in release script on macOS",
        environmentContext: "macOS BSD sed",
        actions: [
          {
            tool: "shell",
            argsSummary: "sed -i 's/v1/v2/g' release.sh",
            status: "error",
            errorMessage: "sed: 1: invalid command code r (BSD sed requires empty backup suffix)"
          },
          {
            tool: "shell",
            argsSummary: "sed -i '' 's/v1/v2/g' release.sh",
            touchedFiles: ["release.sh"],
            status: "ok"
          }
        ],
        resolution: "Use BSD-compatible sed -i '' on macOS or node -e replacement",
        outcome: "success",
        startedAt: "2026-12-03T17:30:00.000Z",
        finishedAt: "2026-12-03T17:31:00.000Z"
      },
      { now: fixedNow }
    );

    // Run full Living Reconciliation (real reconcileMemory + real runDreamCycle + distill + profile + brief)
    const report = await runLivingReconciliation(store, TENANT, {
      now: fixedNow,
      briefMaxTokens: 900
    });

    expect(report.protocol).toBe(OMEGA_LIVING_BRIEF_PROTOCOL);
    expect(report.reconciliation.applied).toBe(false);
    expect(report.dreamReceipt.dreamId).toBeTruthy();
    expect(report.distilledPlaybooks.length).toBeGreaterThanOrEqual(1);

    // Verify promoted playbook via closed-loop outcome feedback then re-render brief
    const distilledRecordId = report.distilledPlaybooks[0]!.recordId!;
    await recordPlaybookOutcome(store, TENANT, { recordId: distilledRecordId, outcome: "helped" }, { now: fixedNow });
    await recordPlaybookOutcome(store, TENANT, { recordId: distilledRecordId, outcome: "helped" }, { now: fixedNow });

    const profile = await buildLivingProfile(store, TENANT, { now: fixedNow });
    // Superseded npm ci decision must NOT appear in active profile!
    expect(profile.activeDecisions.join("\n")).toContain("pnpm install --frozen-lockfile");
    expect(profile.activeDecisions.join("\n")).not.toContain("npm ci");
    expect(profile.static.join("\n")).toContain("exactOptionalPropertyTypes");
    expect(profile.dynamic.length).toBeGreaterThanOrEqual(1);
    expect(profile.avoidRules.some((r) => r.includes("AVOID") && r.includes("BSD sed"))).toBe(true);

    // Render OMEGA-MEMORY.md brief and verify all 6 pillars + strict token cap
    const brief = await renderLivingMemoryBrief(store, TENANT, { maxTokens: 500, now: fixedNow });
    expect(brief.estimatedTokens).toBeLessThanOrEqual(500);
    expect(brief.markdown).toContain("# OMEGA-MEMORY.md");
    expect(brief.markdown).toContain("## Static Profile");
    expect(brief.markdown).toContain("## Dynamic Working State");
    expect(brief.markdown).toContain("## Active Decisions");
    expect(brief.markdown).toContain("## Recent Action Timeline");
    expect(brief.markdown).toContain("## Top Verified Procedures");
    expect(brief.markdown).toContain("## Active AVOID Rules");

    // Tight token cap (120 tokens) is strictly honored without overflow
    const tinyBrief = await renderLivingMemoryBrief(store, TENANT, { maxTokens: 120, now: fixedNow });
    expect(tinyBrief.estimatedTokens).toBeLessThanOrEqual(120);
  });
});
