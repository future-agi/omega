import { describe, expect, it } from "vitest";
import {
  formatBenchmarkScorecardMarkdown,
  runHyperscaleBenchmarks,
} from "./benchmarks.js";

describe("7-Suite Hyperscale Swarm Benchmark Harness", () => {
  it("executes all 7 suites with verifiable SHA-256 receipts and satisfies every safety/perf bar", async () => {
    const report = await runHyperscaleBenchmarks({
      maxNodes: 50_000,
      schedulerTasks: 2_000,
      budgetReservations: 5_000,
      timeMachineNodes: 2_000,
      merkleLeaves: 2_000,
    });

    expect(report.schemaVersion).toBe("omega-swarm-benchmarks/v1");
    expect(report.receiptSha256).toMatch(/^[0-9a-f]{64}$/);

    // Suite 1: Fractal Tree Scaling + $0.000000 BigInt budget overshoot.
    expect(report.suite1FractalScale.peakNodes).toBe(50_000);
    expect(report.suite1FractalScale.elasticLifecyclePassed).toBe(true);
    expect(report.suite1FractalScale.budgetOvershootMicroUsd).toBe("0");
    expect(report.suite1FractalScale.ledgerInvariantHolds).toBe(true);

    // Suite 2: O(visible) Zoom 0/1/2 projection latency & bounded wire payload.
    expect(report.suite2ProjectionLatency.points.length).toBeGreaterThanOrEqual(2);
    for (const point of report.suite2ProjectionLatency.points) {
      expect(point.zoom0PayloadKb).toBeLessThan(10);
      expect(point.zoom1PayloadKb).toBeLessThan(40);
      expect(point.zoom2PayloadKb).toBeLessThan(40);
    }

    // Suite 3: Multi-arch / multi-sandbox scheduler + File-Lease 0% silent conflicts + 100% blind verify.
    expect(report.suite3ComputeAndLeases.providersExercised.length).toBe(6);
    expect(report.suite3ComputeAndLeases.placementAffinityAccuracyPct).toBe(100);
    expect(report.suite3ComputeAndLeases.sharedHostPackingPct).toBeGreaterThan(93);
    expect(report.suite3ComputeAndLeases.silentMergeConflictsPct).toBe(0);
    expect(report.suite3ComputeAndLeases.blindVerifierEnforcementPct).toBe(100);

    // Suite 4: Token & Turn efficiency (>70% turn reduction, >85% output filtering).
    expect(report.suite4TokenEfficiency.turnReductionPct).toBeGreaterThan(70);
    expect(report.suite4TokenEfficiency.outputFilterReductionPct).toBeGreaterThan(85);
    expect(report.suite4TokenEfficiency.digestContextReductionPct).toBeGreaterThan(95);

    // Suite 5: Living Swarm Memory PR #1 -> PR #50 learning curve.
    expect(report.suite5LivingMemory.pr50FailureRounds).toBeLessThan(
      report.suite5LivingMemory.pr1FailureRounds,
    );
    expect(report.suite5LivingMemory.costReductionPct).toBeGreaterThan(40);

    // Suite 6: End-to-End 31-tool Bidirectional MCP protocol control.
    expect(report.suite6McpControl.toolsExposed).toBe(31);
    expect(report.suite6McpControl.toolsExercised).toBe(31);
    expect(report.suite6McpControl.schemaPassRatePct).toBe(100);
    expect(report.suite6McpControl.resourcesRead).toBe(5);

    // Suite 7: All 5 category-defining inventions verified.
    expect(report.suite7Inventions.speculativeArena.winRateLiftPct).toBeGreaterThan(0);
    expect(report.suite7Inventions.semanticLeaseGraph.silentConflictRateWithGraphPct).toBe(0);
    expect(report.suite7Inventions.orgGenome.costReductionPct).toBeGreaterThan(0);
    expect(report.suite7Inventions.orgGenome.rollbackVerified).toBe(true);
    expect(report.suite7Inventions.timeMachine.upstreamReusePct).toBeGreaterThan(95);
    expect(report.suite7Inventions.merkleProof.tamperDetected).toBe(true);
    expect(report.suite7Inventions.merkleProof.tokenAttenuationEnforced).toBe(true);

    // Scorecard markdown renders cleanly with all 7 suites + receipt.
    const md = formatBenchmarkScorecardMarkdown(report);
    expect(md).toContain("Suite 1");
    expect(md).toContain("Suite 7");
    expect(md).toContain(report.receiptSha256);
  });
});
