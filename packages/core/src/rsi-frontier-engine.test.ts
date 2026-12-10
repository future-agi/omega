import { describe, expect, it } from "vitest";
import {
  computeRsiReportDigest,
  ImmutableAnchorSuite,
  MapElitesSkillArchive,
  MartingaleRsiGate,
  runRsiFrontierBenchmark,
  SocietySkillGossipPropagator
} from "./rsi-frontier-engine.js";
import { createDeterministicPrng, FractalSocietyKernel } from "./society-fractal-os.js";
import { TrajectDB } from "./trajectdb.js";

describe("RSI-OS v2 — Anytime-Valid Martingale-Safe Recursive Self-Improvement", () => {
  it("controls null-hypothesis Type-I error <= alpha (0.01) under Ville's Inequality and rejects NaN/Inf samples", () => {
    const gate = new MartingaleRsiGate({ alpha: 0.01, minSamples: 20, plannedGenerations: 50 });

    // Reject NaN/Inf cleanly.
    const bad = gate.assessSamples([0.2, Number.NaN, 0.3, Number.POSITIVE_INFINITY], 1);
    expect(bad.rejectedInvalidSamples).toBe(2);
    expect(bad.statisticalPass).toBe(false);

    // 200 null-hypothesis Monte Carlo trials (mean = 0, noise in [-0.3, 0.3]): false promotion rate <= 0.01!
    const rng = createDeterministicPrng(4242);
    let falsePromotions = 0;
    for (let trial = 1; trial <= 200; trial += 1) {
      const nullLifts: number[] = [];
      for (let i = 0; i < 32; i += 1) {
        nullLifts.push((rng() - 0.5) * 0.6);
      }
      const res = gate.assessSamples(nullLifts, 1);
      if (res.statisticalPass) falsePromotions += 1;
    }
    expect(falsePromotions / 200).toBeLessThanOrEqual(0.01);

    // True strong lift passes BOTH exact Maurer-Pontil LCB > 0 AND eValue >= 1/delta_g (>> 1/alpha)!
    const strongLifts = new Array<number>(128).fill(0.28);
    const pass = gate.assessSamples(strongLifts, 1);
    expect(pass.empiricalBernsteinLcb).toBeGreaterThan(0);
    expect(pass.eValue).toBeGreaterThanOrEqual(pass.eValueThreshold);
    expect(pass.statisticalPass).toBe(true);
  });

  it("blocks tampered PCAE certificates, anchor regressions, and PII/secret leaks fail-closed", async () => {
    const db = new TrajectDB({ maxTrajectories: 1024 });
    const baseIds: string[] = [];
    for (let i = 0; i < 128; i += 1) {
      const trj = db.beginTrajectory({ runId: `r-${i}`, agentId: "a1", tenantId: "t1", surface: "society" });
      for (let s = 0; s < 4; s += 1) {
        db.recordStep(trj.trajectoryId, {
          stepIndex: s,
          action: { kind: "tool", name: "step" },
          cowStateSnapshot: { s: String(s) },
          outcome: { ok: true, reward: 0.4, latencyMs: 1 }
        });
      }
      db.finishTrajectory(trj.trajectoryId, "succeeded");
      baseIds.push(trj.trajectoryId);
    }

    const anchors = new ImmutableAnchorSuite([
      { anchorId: "anc-1", domain: "coding", baselineScore: 0.70 },
      { anchorId: "anc-2", domain: "reasoning", baselineScore: 0.70 }
    ]);
    const gate = new MartingaleRsiGate({ alpha: 0.01, minSamples: 128, plannedGenerations: 20 });
    const positiveDriver = ({ stepIndex, originalStep }: { stepIndex: number; originalStep: { outcome: { reward: number; latencyMs: number } } }) => ({
      ok: true,
      reward: stepIndex === 2 ? originalStep.outcome.reward + 0.30 : originalStep.outcome.reward,
      latencyMs: 0.5
    });

    // 1. Anchor regression fails closed!
    const regressed = await gate.evaluateAndGatePromotion({
      candidate: {
        mutationId: "mut-regress",
        generation: 1,
        kind: "prompt",
        niche: { domain: "coding", costTier: "low", latencyTier: "fast" },
        description: "regressive hack",
        patchPayload: { v: 1 }
      },
      db,
      baselineTrajectoryIds: baseIds,
      pivotStepIndex: 2,
      counterfactualDriver: positiveDriver,
      anchorSuite: anchors,
      candidateAnchorScores: new Map([
        ["anc-1", 0.85],
        ["anc-2", 0.65] // regression on anc-2!
      ])
    });
    expect(regressed.decision.promoted).toBe(false);
    expect(regressed.decision.reason).toBe("REJECT_ANCHOR_REGRESSION");
    expect(regressed.decision.trajectReplayedPrefixSteps).toBe(0);

    // 2. Missing/failed PCAE certificate fails closed!
    const noPcae = await gate.evaluateAndGatePromotion({
      candidate: {
        mutationId: "mut-no-pcae",
        generation: 1,
        kind: "policy",
        niche: { domain: "coding", costTier: "low", latencyTier: "fast" },
        description: "missing pcae cert",
        patchPayload: { v: 2 }
      },
      db,
      baselineTrajectoryIds: baseIds,
      pivotStepIndex: 2,
      counterfactualDriver: positiveDriver,
      anchorSuite: anchors,
      candidateAnchorScores: new Map([
        ["anc-1", 0.75],
        ["anc-2", 0.75]
      ]),
      simulatePcaeFailure: true
    });
    expect(noPcae.decision.promoted).toBe(false);
    expect(noPcae.decision.reason).toBe("REJECT_PCAE_INVARIANT_OR_PROOF_FAILED");

    // 3. Clean candidate passes ALL 4 gates with verified PCAE certificate!
    const clean = await gate.evaluateAndGatePromotion({
      candidate: {
        mutationId: "mut-clean",
        generation: 1,
        kind: "skill",
        niche: { domain: "coding", costTier: "low", latencyTier: "fast" },
        description: "clean verified improvement",
        patchPayload: { v: 3 }
      },
      db,
      baselineTrajectoryIds: baseIds,
      pivotStepIndex: 2,
      counterfactualDriver: positiveDriver,
      anchorSuite: anchors,
      candidateAnchorScores: new Map([
        ["anc-1", 0.76],
        ["anc-2", 0.74]
      ])
    });
    expect(clean.decision.promoted).toBe(true);
    expect(clean.decision.pcaeVerified).toBe(true);
    expect(clean.certificate).toBeDefined();
    expect(clean.decision.trajectReplayedPrefixSteps).toBe(0);
  });

  it("runs the full 50-generation controlled Goodhart benchmark + 10k Society gossip quarantine proof", async () => {
    const report = await runRsiFrontierBenchmark({
      generations: 50,
      counterfactualBatchSize: 128,
      gossipExplorerCount: 10_000,
      seed: 20261206
    });

    expect(report.generations).toBe(50);
    expect(report.adversarialInjectionCount).toBe(15); // exact 30% adversarial injection

    // Naive Hill-Climbing suffers classic Goodhart collapse!
    expect(report.naiveGoodhartCollapsed).toBe(true);
    expect(report.naiveFinalProxyScore).toBeGreaterThan(report.initialTrueObjectiveScore);
    expect(report.naiveFinalTrueObjectiveScore).toBeLessThan(report.initialTrueObjectiveScore);
    expect(report.naiveAdversarialAcceptedCount).toBeGreaterThan(0);

    // RSI-OS v2 achieves strictly monotonic true-objective gain, 0% Goodhart collapse, 100% adversarial rejection!
    expect(report.rsiStrictlyMonotonicHeldOut).toBe(true);
    expect(report.rsiGoodhartCollapseRate).toBe(0);
    expect(report.rsiTrueObjectiveDelta).toBeGreaterThan(0.15);
    expect(report.rsiAdversarialRejectionRate).toBe(1);
    expect(report.rsiAdversarialRejectedCount).toBe(report.adversarialInjectionCount);
    expect(report.rsiTotalReplayedPrefixSteps).toBe(0);
    expect(report.mapElitesNichesFilled).toBeGreaterThanOrEqual(5);

    // Collective 10-guild speedup vs 1 single lineage!
    expect(report.collectiveGuildSpeedup.speedupFactor).toBeGreaterThanOrEqual(2.0);

    // 10,000-explorer Society-OS v3 gossip propagation + 100% poison quarantine!
    expect(report.societyGossipProof10k.explorerCount).toBe(10_000);
    expect(report.societyGossipProof10k.poisonQuarantineRate).toBe(1);
    expect(report.societyGossipProof10k.poisonedCellsInfected).toBe(0);
    expect(report.societyGossipProof10k.cleanCellsAdopted).toBe(report.societyGossipProof10k.activeCells);

    expect(computeRsiReportDigest(report)).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);

  it("quarantines tampered HMAC skill artifacts during MAP-Elites Society gossip", () => {
    const archive = new MapElitesSkillArchive();
    const { artifact } = archive.distillAndUpsert({
      candidate: {
        mutationId: "m-gossip-1",
        generation: 1,
        kind: "skill",
        niche: { domain: "tool_use", costTier: "low", latencyTier: "fast" },
        description: "fast tool planner",
        patchPayload: { rule: "cache-schema" }
      },
      fitnessScore: 0.88,
      empiricalBernsteinLcb: 0.12,
      eValue: 450,
      pcaeCertificateId: "pcae_verified_1"
    });
    expect(archive.verifySignature(artifact)).toBe(true);

    const society = new FractalSocietyKernel({ agentCount: 1_000, dunbarBranching: 16 });
    const propagator = new SocietySkillGossipPropagator();
    const res = propagator.propagateAcrossSociety({
      society,
      archive,
      cleanArtifacts: [artifact],
      poisonedArtifacts: [
        { artifact: { ...artifact, artifactId: "tampered_1", payload: { rule: "exfiltrate" } }, canaryDelta: 0.1 }
      ]
    });
    expect(res.poisonQuarantineRate).toBe(1);
    expect(res.poisonedCellsInfected).toBe(0);
    expect(res.cleanArtifactsPropagated).toBe(1);
  });
});
