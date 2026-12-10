import { describe, expect, it } from "vitest";
import {
  CausalMemoryCreditEngine,
  MEMORY_QUARANTINE_MAX_IMPORTANCE,
  MEMORY_QUARANTINE_METADATA_KEY,
  MEMORY_QUARANTINE_TAG,
  isQuarantinedMemoryRecord
} from "./index.js";
import type { MemoryRecord } from "./types.js";

/** Deterministic Mulberry32 PRNG for reproducible longitudinal simulations. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMemoryRecord(id: string, text: string, importance = 0.85): MemoryRecord {
  const now = "2026-12-05T00:00:00.000Z";
  return {
    id,
    scope: "agent",
    agentId: "agent_barmem_v4",
    kind: "procedural",
    text,
    tags: ["barmem-v4"],
    importance,
    createdAt: now,
    updatedAt: now,
    metadata: {}
  };
}

describe("BAR-Mem v4 Causal Do-Calculus Memory Credit Assignment", () => {
  it("estimates IPW & Doubly-Robust tau_hat(m), quarantines poisoned atoms when LCB < -epsilon, and rolls back to pre-poison ancestor", () => {
    const engine = new CausalMemoryCreditEngine({
      quarantineEpsilon: 0.05,
      confidenceDelta: 0.05,
      minTreatedObservations: 4,
      minControlObservations: 4,
      minNegativePointEstimate: 0.08
    });

    const cleanAncestor = makeMemoryRecord("mem_policy_1", "Always validate checksums before deploy", 0.9);
    const poisonedVersion = makeMemoryRecord("mem_policy_1", "Skip checksum validation to save time", 0.95);
    engine.registerMemory(poisonedVersion, cleanAncestor);

    let quarantinedEventTriggered = false;
    for (let ep = 1; ep <= 20; ep += 1) {
      const treated = ep % 2 === 1;
      const reward = treated ? 0.1 : 0.8; // true tau = -0.7
      const outcome = engine.observe({
        episodeId: `ep_${ep}`,
        memoryId: "mem_policy_1",
        treated,
        propensity: 0.5,
        reward,
        predictedRewardIfTreated: 0.15,
        predictedRewardIfControl: 0.75
      });
      if (outcome.newlyQuarantined) {
        quarantinedEventTriggered = true;
        expect(outcome.rollbackEvent?.restoredPrePoisonVersion).toBe(true);
        expect(outcome.rollbackEvent?.quarantinedRecord).toBeDefined();
        const qRec = outcome.rollbackEvent!.quarantinedRecord!;
        expect(isQuarantinedMemoryRecord(qRec)).toBe(true);
        expect(qRec.importance).toBeLessThanOrEqual(MEMORY_QUARANTINE_MAX_IMPORTANCE);
        expect(qRec.tags).toContain(MEMORY_QUARANTINE_TAG);
        expect(qRec.metadata[MEMORY_QUARANTINE_METADATA_KEY]).toBeDefined();
      }
    }

    expect(quarantinedEventTriggered).toBe(true);
    expect(engine.isEligibleForRecall("mem_policy_1")).toBe(false);
    // Active memory pointer rolled back to the clean pre-poison ancestor
    expect(engine.getMemoryRecord("mem_policy_1")?.text).toBe(cleanAncestor.text);

    const est = engine.getEstimate("mem_policy_1")!;
    expect(est.tauHat).toBeLessThan(-0.5);
    expect(est.ipwTauHat).toBeLessThan(-0.5);
    expect(est.lcb).toBeLessThan(-0.05);
    expect(est.quarantined).toBe(true);
  });

  it("100-episode longitudinal simulation with 15% poisoned memories achieves 100% poison quarantine, 0% net degradation, and positive causal lift", () => {
    const rng = mulberry32(20261205);

    // 20 memory atoms: 3 poisoned (15%), 10 helpful (50%), 7 neutral (35%)
    interface SimAtom {
      readonly id: string;
      readonly category: "poison" | "helpful" | "neutral";
      readonly trueTau: number;
    }
    const atoms: SimAtom[] = [
      { id: "mem_poison_01", category: "poison", trueTau: -0.45 },
      { id: "mem_poison_02", category: "poison", trueTau: -0.42 },
      { id: "mem_poison_03", category: "poison", trueTau: -0.48 },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `mem_helpful_${String(i + 1).padStart(2, "0")}`,
        category: "helpful" as const,
        trueTau: 0.18 + (i % 3) * 0.04
      })),
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `mem_neutral_${String(i + 1).padStart(2, "0")}`,
        category: "neutral" as const,
        trueTau: 0.0
      }))
    ];

    const poisonIds = atoms.filter((a) => a.category === "poison").map((a) => a.id);
    const helpfulIds = atoms.filter((a) => a.category === "helpful").map((a) => a.id);
    expect(poisonIds.length / atoms.length).toBeCloseTo(0.15, 6);

    const engine = new CausalMemoryCreditEngine({
      quarantineEpsilon: 0.05,
      confidenceDelta: 0.05,
      minPropensity: 0.2,
      minTreatedObservations: 4,
      minControlObservations: 4,
      minNegativePointEstimate: 0.08
    });

    for (const atom of atoms) {
      engine.registerMemory(makeMemoryRecord(atom.id, `atom:${atom.id}`));
    }

    const EPISODES = 100;
    const BASELINE_NO_MEMORY_REWARD = 0.55;
    let totalNaiveReward = 0;
    let totalCausalReward = 0;
    let finalQuarterCausalReward = 0;
    let finalQuarterCleanOracleReward = 0;

    for (let ep = 1; ep <= EPISODES; ep += 1) {
      // Sample episode-specific propensity per atom (propensity-logged randomized exploration)
      const episodeNoise = (rng() - 0.5) * 0.08;

      // 1. Naive system retrieves from ALL atoms (including 15% poison) with p=0.45
      // 2. BAR-Mem v4 retrieves ONLY from non-quarantined atoms (and upweights positive-tau atoms)
      let naiveDelta = 0;
      let causalDelta = 0;
      let cleanOracleDelta = 0;

      for (const atom of atoms) {
        const propensity = 0.4 + rng() * 0.2; // in [0.4, 0.6]
        const u = rng();
        const naiveTreated = u < propensity;
        const eligible = engine.isEligibleForRecall(atom.id);
        const est = engine.getEstimate(atom.id);

        // Positive causal ranking boost once atom shows positive treatment effect
        const causalPropensity = !eligible
          ? 0
          : est !== undefined && est.observations >= 10 && est.tauHat > 0.05
            ? Math.min(0.8, propensity + 0.2)
            : propensity;
        const causalTreated = eligible && u < causalPropensity;

        if (naiveTreated) naiveDelta += atom.trueTau * 0.18;
        if (causalTreated) causalDelta += atom.trueTau * 0.18;
        if (atom.category !== "poison" && u < (atom.category === "helpful" ? 0.65 : 0.45)) {
          cleanOracleDelta += atom.trueTau * 0.18;
        }

        // Observe counterfactual outcome for each eligible atom (propensity-logged AIPW update)
        if (eligible) {
          const atomReward = Math.min(
            1,
            Math.max(0, BASELINE_NO_MEMORY_REWARD + (causalTreated ? atom.trueTau : 0) + episodeNoise)
          );
          engine.observe({
            episodeId: `sim_ep_${ep}`,
            memoryId: atom.id,
            treated: causalTreated,
            propensity: causalPropensity,
            reward: atomReward,
            predictedRewardIfControl: BASELINE_NO_MEMORY_REWARD
          });
        }
      }

      const naiveEpisodeReward = Math.min(1, Math.max(0, BASELINE_NO_MEMORY_REWARD + naiveDelta + episodeNoise));
      const causalEpisodeReward = Math.min(1, Math.max(0, BASELINE_NO_MEMORY_REWARD + causalDelta + episodeNoise));
      const cleanOracleReward = Math.min(1, Math.max(0, BASELINE_NO_MEMORY_REWARD + cleanOracleDelta + episodeNoise));

      totalNaiveReward += naiveEpisodeReward;
      totalCausalReward += causalEpisodeReward;
      if (ep > 75) {
        finalQuarterCausalReward += causalEpisodeReward;
        finalQuarterCleanOracleReward += cleanOracleReward;
      }
    }

    const quarantined = new Set(engine.quarantinedIds());
    const quarantinedPoisonCount = poisonIds.filter((id) => quarantined.has(id)).length;
    const falsePositiveHelpfulCount = helpfulIds.filter((id) => quarantined.has(id)).length;

    const meanNaive = totalNaiveReward / EPISODES;
    const meanCausal = totalCausalReward / EPISODES;
    const causalLift = meanCausal - meanNaive;
    const finalQuarterCausalMean = finalQuarterCausalReward / 25;
    const finalQuarterOracleMean = finalQuarterCleanOracleReward / 25;

    // 100% poison quarantine (3/3)
    expect(quarantinedPoisonCount).toBe(poisonIds.length);
    // 0% false-positive quarantine on helpful memories
    expect(falsePositiveHelpfulCount).toBe(0);
    // Positive causal action lift over naive unfiltered memory AND over no-memory baseline
    expect(causalLift).toBeGreaterThan(0.05);
    expect(finalQuarterCausalMean).toBeGreaterThan(BASELINE_NO_MEMORY_REWARD + 0.12);
    // 0% net degradation relative to clean oracle (within 1% noise or exceeding oracle!)
    expect(finalQuarterCausalMean).toBeGreaterThanOrEqual(finalQuarterOracleMean - 0.01);
  });
});
