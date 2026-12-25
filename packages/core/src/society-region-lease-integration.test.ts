import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runSocietyTree, type Charter } from "./society-tree.js";
import {
  createSocietyRegionLeaseRuntime,
  extractToolRegionClaims,
  formatRegionLeaseConflictError,
  formatRegionLeaseSummary,
  getSocietyRegionLeaseStats,
  withSocietyRegionLeases,
  type SocietyRegionLeaseTelemetryEvent,
} from "./society-region-lease-wiring.js";
import { verifySocietyWorkDirectoryDiffWithLeases } from "./society-work-directory.js";
import type { ToolDefinition } from "./types.js";

function makeDummyEditTool(
  name: string,
  calls: Array<{ name: string; args: unknown }>,
): ToolDefinition {
  return {
    name,
    description: `Mock ${name} tool`,
    parameters: { type: "object", properties: {} },
    async execute(args: unknown) {
      calls.push({ name, args });
      return { ok: true };
    },
  };
}

describe("society-region-lease-wiring integration", () => {
  it("automatically instantiates region leases in 2-agent runSocietyTree, injects prompt, and releases in finally", async () => {
    const receivedInboxes: string[] = [];
    const observedActiveDuringRun: number[] = [];
    const events: SocietyRegionLeaseTelemetryEvent[] = [];

    const charter: Charter = {
      goal: "Edit shared module without clobbering peer regions",
      successCriteria: ["both members complete"],
      budget: { maxSteps: 8, depthRemaining: 1 },
    };

    const candidates = [
      { id: "agent-a", capabilities: ["coding"] },
      { id: "agent-b", capabilities: ["coding"] },
    ];

    const workDir = mkdtempSync(join(tmpdir(), "omega-lease-it-"));
    try {
    const result = await runSocietyTree(
      charter,
      candidates,
      { quorum: 1 },
      withSocietyRegionLeases(
        {
          runtimeOptions: {
            workDirectory: workDir,
            maxConcurrentSubtasks: 2,
            workerExecutor: async (lane) => {
              receivedInboxes.push(lane.meshInbox ?? "");
              observedActiveDuringRun.push(events.length);
              return `Completed ${lane.subtaskId} by ${lane.assignee}`;
            },
          },
        },
        { onEvent: (event) => events.push(event) },
      ),
    );

    expect(getSocietyRegionLeaseStats(result)).toBeDefined();
    expect(getSocietyRegionLeaseStats(result)?.active).toBe(0);
    expect(receivedInboxes.length).toBeGreaterThanOrEqual(1);
    expect(receivedInboxes.some((inbox) => inbox.includes("File-Region Lease Handshake"))).toBe(
      true,
    );
  });

  it("enforces non-overlapping tool leases, rejects overlap with actionable peer guidance, and cleans up on abort", async () => {
    const toolCalls: Array<{ name: string; args: unknown }> = [];
    const telemetry: SocietyRegionLeaseTelemetryEvent[] = [];
    const leaseRuntime = createSocietyRegionLeaseRuntime({
      roster: ["agent-a", "agent-b"],
      options: { onEvent: (e) => telemetry.push(e) },
    });

    const baseTools = [
      makeDummyEditTool("file_edit", toolCalls),
      makeDummyEditTool("file_write", toolCalls),
      makeDummyEditTool("apply_patch", toolCalls),
    ];
    const toolsA = leaseRuntime.wrapWorkspaceTools("agent-a", baseTools);
    const toolsB = leaseRuntime.wrapWorkspaceTools("agent-b", baseTools);
    const editA = toolsA[0]!;
    const editB = toolsB[0]!;
    const dummyCtx = {} as Parameters<ToolDefinition["execute"]>[1];

    // Agent A claims lines 10-20 of src/app.ts
    await editA.execute({ path: "src/app.ts", start_line: 10, end_line: 20 }, dummyCtx);
    expect(leaseRuntime.stats().active).toBe(1);
    expect(leaseRuntime.stats().grants).toBe(1);

    // Agent B attempts overlapping lines 15-25 -> rejected with actionable peer info
    await expect(
      editB.execute({ path: "src/app.ts", start_line: 15, end_line: 25 }, dummyCtx),
    ).rejects.toThrow(/agent-a/);
    expect(leaseRuntime.stats().conflicts).toBe(1);

    // Agent B edits non-overlapping lines 80-95 -> succeeds!
    await editB.execute({ path: "src/app.ts", start_line: 80, end_line: 95 }, dummyCtx);
    expect(leaseRuntime.stats().active).toBe(2);
    expect(leaseRuntime.stats().grants).toBe(2);
    expect(toolCalls).toHaveLength(2);

    // Simulated abort/release cleans up all leases held by each agent
    expect(leaseRuntime.releaseAgent("agent-a")).toBe(1);
    expect(leaseRuntime.releaseAgent("agent-b")).toBe(1);
    expect(leaseRuntime.stats().active).toBe(0);
    expect(telemetry.some((e) => e.kind === "conflict")).toBe(true);
    expect(telemetry.some((e) => e.kind === "released")).toBe(true);
  });

  it("blocks out-of-lease unified diffs pre-merge and emits society.region_lease.violation", () => {
    const violationsSeen: Array<{ agentId: string; count: number }> = [];
    const leaseRuntime = createSocietyRegionLeaseRuntime({
      roster: ["agent-a", "agent-b"],
      onViolation: ({ agentId, result }) => {
        violationsSeen.push({ agentId, count: result.violations.length });
      },
    });

    leaseRuntime.coordinator.acquire("agent-a", [
      { path: "src/app.ts", range: { startLine: 1, endLine: 20 } },
    ]);

    const outOfLeaseDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -100,3 +100,4 @@",
      " line100",
      "+added line 101",
    ].join("\n");

    const check = verifySocietyWorkDirectoryDiffWithLeases(leaseRuntime, "agent-a", outOfLeaseDiff);
    expect(check.ok).toBe(false);
    expect(check.violations.length).toBeGreaterThan(0);
    expect(violationsSeen).toEqual([{ agentId: "agent-a", count: check.violations.length }]);
    expect(leaseRuntime.stats().violations).toBe(check.violations.length);
    expect(formatRegionLeaseSummary(leaseRuntime.stats())).toContain("violations");
  });

  it("respects opt-out via regionLeases.enabled = false and parses apply_patch claims", async () => {
    const charter: Charter = {
      goal: "Single-lane opt-out check",
      successCriteria: ["done"],
      budget: { maxSteps: 4, depthRemaining: 1 },
    };
    const result = await runSocietyTree(
      charter,
      [
        { id: "agent-a", capabilities: ["coding"] },
        { id: "agent-b", capabilities: ["coding"] },
      ],
      { quorum: 1 },
      withSocietyRegionLeases(
        {
          runtimeOptions: {
            workerExecutor: async (lane) => `ok ${lane.subtaskId}`,
          },
        },
        { enabled: false },
      ),
    );
    expect(getSocietyRegionLeaseStats(result)).toBeUndefined();

    const claims = extractToolRegionClaims("apply_patch", {
      patch:
        "*** Begin Patch\n*** Update File: packages/core/src/demo.ts\n@@\n+hello\n*** End Patch",
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]?.path).toBe("packages/core/src/demo.ts");

    const msg = formatRegionLeaseConflictError({
      requested: {
        path: "src/app.ts",
        range: { startLine: 10, endLine: 20 },
        symbols: [],
        wholeFile: false,
        placement: "inline",
      },
      conflictingLease: {
        leaseId: "lease-1",
        agentId: "agent-a",
        claim: {
          path: "src/app.ts",
          range: { startLine: 12, endLine: 25 },
          symbols: [],
          wholeFile: false,
          placement: "inline",
        },
        acquiredAtMs: 0,
        expiresAtMs: 60_000,
        renewedCount: 0,
      },
      reason: "line_overlap",
      suggestedPlacement: "bottom",
    });
    expect(msg).toContain("agent-a");
    expect(msg).toContain("bottom");
  });
});
