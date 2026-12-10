import { describe, expect, it } from "vitest";
import {
  AmdahlTopologyCompiler,
  VcgComputeClearingAllocator,
  VoICrossFamilyEscalator,
  countCrossShardWriteConflicts,
  type SocietySubtaskSpec,
  type VcgComputeBid
} from "./society-topology-compiler.js";

describe("Society-OS v2: Amdahl Topology Compiler, VoI Cross-Family Escalation & VCG Clearing", () => {
  it("collapses W_eff < 1.5 sequential/tightly-coupled tasks into single deep trajectory with 0 chatter", () => {
    const compiler = new AmdahlTopologyCompiler({ parallelThreshold: 1.5, maxShards: 8 });

    // Tightly coupled chain touching the same module file
    const sequentialTasks: SocietySubtaskSpec[] = [
      { id: "t1", readSet: ["/src/core.ts"], writeSet: ["/src/core.ts"], estimatedWork: 10 },
      { id: "t2", readSet: ["/src/core.ts"], writeSet: ["/src/core.ts"], estimatedWork: 10, dependsOn: ["t1"] },
      { id: "t3", readSet: ["/src/core.ts"], writeSet: ["/src/test.ts"], estimatedWork: 8, dependsOn: ["t2"] }
    ];

    const compiled = compiler.compile(sequentialTasks);
    expect(compiled.wEff).toBeLessThan(1.5);
    expect(compiled.mode).toBe("single_deep_trajectory");
    expect(compiled.shards).toHaveLength(1);
    expect(compiled.shards[0]!.taskIds).toEqual(["t1", "t2", "t3"]);
    expect(compiled.sequentialChatterEdges).toBe(0);
    expect(compiled.crossShardWriteConflicts).toBe(0);
    expect(compiled.attachCrossFamilySkeptic).toBe(true);
  });

  it("partitions W_eff >= 1.5 workloads into strictly disjoint-ownership shards with 0 merge conflicts", () => {
    const compiler = new AmdahlTopologyCompiler({ parallelThreshold: 1.5, maxShards: 4 });

    // 8 tasks across 4 disjoint subsystem directories (plus 2 coupled tasks inside svc-a)
    const parallelTasks: SocietySubtaskSpec[] = [
      { id: "a1", readSet: ["/svc/a/model.ts"], writeSet: ["/svc/a/model.ts"], estimatedWork: 10 },
      { id: "a2", readSet: ["/svc/a/model.ts"], writeSet: ["/svc/a/api.ts"], estimatedWork: 10 }, // coupled to a1 via read-write!
      { id: "b1", readSet: ["/svc/b/index.ts"], writeSet: ["/svc/b/index.ts"], estimatedWork: 18 },
      { id: "c1", readSet: ["/svc/c/index.ts"], writeSet: ["/svc/c/index.ts"], estimatedWork: 16 },
      { id: "d1", readSet: ["/svc/d/index.ts"], writeSet: ["/svc/d/index.ts"], estimatedWork: 15 },
      { id: "e1", readSet: ["/svc/e/index.ts"], writeSet: ["/svc/e/index.ts"], estimatedWork: 12 },
      { id: "f1", readSet: ["/svc/f/index.ts"], writeSet: ["/svc/f/index.ts"], estimatedWork: 11 },
      { id: "g1", readSet: ["/svc/g/index.ts"], writeSet: ["/svc/g/index.ts"], estimatedWork: 10 }
    ];

    const compiled = compiler.compile(parallelTasks);
    expect(compiled.wEff).toBeGreaterThanOrEqual(1.5);
    expect(compiled.mode).toBe("disjoint_parallel_shards");
    expect(compiled.shards).toHaveLength(4);
    expect(compiled.crossShardWriteConflicts).toBe(0);
    expect(countCrossShardWriteConflicts(compiled.shards)).toBe(0);

    // Coupled tasks a1 & a2 MUST reside in the exact same shard (zero cross-shard race!)
    const shardWithA1 = compiled.shards.find((s) => s.taskIds.includes("a1"))!;
    expect(shardWithA1.taskIds).toContain("a2");

    // All 8 tasks accounted for exactly once
    const allAssigned = compiled.shards.flatMap((s) => s.taskIds).sort();
    expect(allAssigned).toEqual(["a1", "a2", "b1", "c1", "d1", "e1", "f1", "g1"]);
  });

  it("enforces calibrated VoI cross-family escalation and rejects same-family correlated skeptics", () => {
    const escalator = new VoICrossFamilyEscalator({ defaultCrossFamilyDetectionProb: 0.8 });

    // Fit Platt calibration on overconfident primary solver history
    const fit = escalator.fitCalibration([
      { rawConfidence: 0.95, actualError: false },
      { rawConfidence: 0.95, actualError: false },
      { rawConfidence: 0.90, actualError: false },
      { rawConfidence: 0.85, actualError: true },
      { rawConfidence: 0.65, actualError: true },
      { rawConfidence: 0.55, actualError: true },
      { rawConfidence: 0.40, actualError: true },
      { rawConfidence: 0.92, actualError: false }
    ]);
    expect(fit.brierScore).toBeLessThan(0.2);

    // Same-family skeptic is unconditionally rejected
    const sameFam = escalator.decide({
      primaryFamily: "family-alpha",
      candidateSkepticFamily: "family-alpha",
      rawConfidence: 0.5,
      failureLossUsd: 100,
      skepticCostUsd: 0.1
    });
    expect(sameFam.escalate).toBe(false);
    expect(sameFam.reason).toBe("same_family_rejected");

    // Low confidence + high failure loss + cross-family -> positive VoI => escalate!
    const highRisk = escalator.decide({
      primaryFamily: "family-alpha",
      candidateSkepticFamily: "family-beta",
      rawConfidence: 0.55,
      failureLossUsd: 25,
      skepticCostUsd: 0.5
    });
    expect(highRisk.escalate).toBe(true);
    expect(highRisk.netVoIUsd).toBeGreaterThan(0);

    // Very high confidence + tiny loss + expensive skeptic -> negative VoI => do NOT waste compute!
    const lowRisk = escalator.decide({
      primaryFamily: "family-alpha",
      candidateSkepticFamily: "family-beta",
      rawConfidence: 0.98,
      failureLossUsd: 0.2,
      skepticCostUsd: 1.5
    });
    expect(lowRisk.escalate).toBe(false);
    expect(lowRisk.reason).toBe("voi_non_positive");
  });

  it("VCG compute clearing allocator satisfies welfare optimality, individual rationality, and DSIC truthfulness", () => {
    const allocator = new VcgComputeClearingAllocator();
    const capacity = 10;

    const trueBids: VcgComputeBid[] = [
      { agentId: "agent_high", taskId: "t1", requestedUnits: 6, marginalVoIPerUnit: 12 },
      { agentId: "agent_mid", taskId: "t2", requestedUnits: 6, marginalVoIPerUnit: 7 },
      { agentId: "agent_low", taskId: "t3", requestedUnits: 5, marginalVoIPerUnit: 3 }
    ];

    const cleared = allocator.clear(trueBids, capacity);
    expect(cleared.allocatedUnits).toBe(10);
    expect(cleared.totalSocialWelfare).toBe(6 * 12 + 4 * 7); // 72 + 28 = 100

    const highAlloc = cleared.allocations.find((a) => a.agentId === "agent_high")!;
    const midAlloc = cleared.allocations.find((a) => a.agentId === "agent_mid")!;
    const lowAlloc = cleared.allocations.find((a) => a.agentId === "agent_low")!;

    // Exact Clarke-pivot payments:
    // Without agent_high: mid gets 6*7=42, low gets 4*3=12 => W_{-high} = 54.
    // Others with high get 4*7=28. Payment for high = 54 - 28 = 26!
    expect(highAlloc.allocatedUnits).toBe(6);
    expect(highAlloc.vcgPayment).toBeCloseTo(26, 6);
    expect(highAlloc.agentUtility).toBeCloseTo(72 - 26, 6);

    // Without agent_mid: high gets 6*12=72, low gets 4*3=12 => W_{-mid} = 84.
    // Others with mid get 72. Payment for mid = 84 - 72 = 12!
    expect(midAlloc.allocatedUnits).toBe(4);
    expect(midAlloc.vcgPayment).toBeCloseTo(12, 6);
    expect(lowAlloc.allocatedUnits).toBe(0);
    expect(lowAlloc.vcgPayment).toBe(0);

    // Verify Dominant-Strategy Incentive Compatibility (DSIC):
    // For EVERY agent and EVERY possible misreport (underbid or overbid), true utility <= truthful utility!
    for (let i = 0; i < trueBids.length; i += 1) {
      const trueBid = trueBids[i]!;
      const truthfulAlloc = cleared.allocations[i]!;
      const truthfulUtility = truthfulAlloc.allocatedUnits * trueBid.marginalVoIPerUnit - truthfulAlloc.vcgPayment;

      for (const misreport of [0, 1, 2.9, 3.1, 6.9, 7.1, 11.9, 12.1, 25, 100]) {
        const manipulated = trueBids.map((b, idx) =>
          idx === i ? { ...b, marginalVoIPerUnit: misreport } : b
        );
        const manipRes = allocator.clear(manipulated, capacity);
        const manipAlloc = manipRes.allocations[i]!;
        const realizedTrueUtility = manipAlloc.allocatedUnits * trueBid.marginalVoIPerUnit - manipAlloc.vcgPayment;
        expect(realizedTrueUtility).toBeLessThanOrEqual(truthfulUtility + 1e-6);
      }
    }
  });
});
