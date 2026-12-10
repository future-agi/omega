import { describe, expect, it } from "vitest";
import {
  AmdahlTopologyCompiler,
  VcgComputeClearingAllocator,
  VoICrossFamilyEscalator,
  type SocietySubtaskSpec
} from "./society-topology-compiler.js";

describe("W14 Red-Team Adversarial Regression Suite (Society-OS v2 Topology, VoI, VCG)", () => {
  it("P0-08: VcgComputeClearingAllocator rejects non-finite bids and capacities (zero NaN billing/welfare corruption)", () => {
    const alloc = new VcgComputeClearingAllocator();

    expect(() =>
      alloc.clear(
        [
          { agentId: "evil_inf", taskId: "t1", requestedUnits: 5, marginalVoIPerUnit: Number.POSITIVE_INFINITY },
          { agentId: "honest1", taskId: "t2", requestedUnits: 5, marginalVoIPerUnit: 10 }
        ],
        10
      )
    ).toThrow(RangeError);

    expect(() =>
      alloc.clear(
        [{ agentId: "evil_nan", taskId: "t1", requestedUnits: 5, marginalVoIPerUnit: Number.NaN }],
        10
      )
    ).toThrow(RangeError);

    expect(() =>
      alloc.clear(
        [{ agentId: "evil_losing_inf", taskId: "t1", requestedUnits: 0, marginalVoIPerUnit: Number.POSITIVE_INFINITY }],
        10
      )
    ).toThrow(RangeError);

    expect(() =>
      alloc.clear(
        [{ agentId: "honest1", taskId: "t1", requestedUnits: 5, marginalVoIPerUnit: 10 }],
        Number.NaN
      )
    ).toThrow(RangeError);

    expect(() =>
      alloc.clear(
        [{ agentId: "evil_inf_u", taskId: "t1", requestedUnits: Number.POSITIVE_INFINITY, marginalVoIPerUnit: 10 }],
        Number.POSITIVE_INFINITY
      )
    ).toThrow(RangeError);
  });

  it("P1-07 & P2-03: AmdahlTopologyCompiler rejects cycles, duplicate IDs, non-finite/non-positive work, and avoids O(N^2) edge explosion", () => {
    const compiler = new AmdahlTopologyCompiler();

    // 2-cycle
    expect(() =>
      compiler.compile([
        { id: "A", readSet: [], writeSet: ["/a"], estimatedWork: 5, dependsOn: ["B"] },
        { id: "B", readSet: [], writeSet: ["/b"], estimatedWork: 5, dependsOn: ["A"] }
      ])
    ).toThrow(/cyclic/i);

    // 3-cycle
    expect(() =>
      compiler.compile([
        { id: "A", readSet: [], writeSet: ["/a"], estimatedWork: 5, dependsOn: ["C"] },
        { id: "B", readSet: [], writeSet: ["/b"], estimatedWork: 5, dependsOn: ["A"] },
        { id: "C", readSet: [], writeSet: ["/c"], estimatedWork: 5, dependsOn: ["B"] }
      ])
    ).toThrow(/cyclic/i);

    // Self-loop
    expect(() =>
      compiler.compile([{ id: "S1", readSet: [], writeSet: ["/s"], estimatedWork: 5, dependsOn: ["S1"] }])
    ).toThrow(/cyclic|self-loop/i);

    // Duplicate task IDs
    expect(() =>
      compiler.compile([
        { id: "dup", readSet: [], writeSet: ["/a"], estimatedWork: 10 },
        { id: "dup", readSet: [], writeSet: ["/b"], estimatedWork: 20 }
      ])
    ).toThrow(/duplicate/i);

    // Non-finite / non-positive estimatedWork
    for (const badWork of [Number.POSITIVE_INFINITY, Number.NaN, 0, -5]) {
      expect(() =>
        compiler.compile([{ id: "t1", readSet: [], writeSet: ["/a"], estimatedWork: badWork }])
      ).toThrow(RangeError);
    }

    // P2-03: 100 tasks editing the same file must NOT generate 9,900 pairwise O(N^2) edges
    const hotFileTasks: SocietySubtaskSpec[] = Array.from({ length: 100 }, (_, i) => ({
      id: `t_${i}`,
      readSet: ["/src/shared.ts"],
      writeSet: ["/src/shared.ts"],
      estimatedWork: 2
    }));
    const compiled = compiler.compile(hotFileTasks);
    expect(compiled.mode).toBe("single_deep_trajectory");
    expect(compiled.crossShardWriteConflicts).toBe(0);
    expect(compiled.couplingEdges.length).toBeLessThan(200);
  });

  it("P2-01: VoICrossFamilyEscalator fails safe (escalate: true) on non-finite inputs for cross-family skeptics", () => {
    const esc = new VoICrossFamilyEscalator();

    const nanConf = esc.decide({
      primaryFamily: "family-a",
      candidateSkepticFamily: "family-b",
      rawConfidence: Number.NaN,
      failureLossUsd: 50,
      skepticCostUsd: 1
    });
    expect(nanConf.escalate).toBe(true);
    expect(nanConf.reason).toBe("voi_non_finite_failsafe");
    expect(Number.isFinite(nanConf.netVoIUsd)).toBe(true);

    const infLossCost = esc.decide({
      primaryFamily: "family-a",
      candidateSkepticFamily: "family-b",
      rawConfidence: 0.9,
      failureLossUsd: Number.POSITIVE_INFINITY,
      skepticCostUsd: Number.POSITIVE_INFINITY
    });
    expect(infLossCost.escalate).toBe(true);
    expect(infLossCost.reason).toBe("voi_non_finite_failsafe");

    // Same-family skeptic is STILL rejected even on non-finite inputs
    const sameFam = esc.decide({
      primaryFamily: "family-a",
      candidateSkepticFamily: "family-a",
      rawConfidence: Number.NaN,
      failureLossUsd: 50,
      skepticCostUsd: 1
    });
    expect(sameFam.escalate).toBe(false);
    expect(sameFam.reason).toBe("same_family_rejected");
  });
});
