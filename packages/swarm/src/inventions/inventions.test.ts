import { describe, expect, it } from "vitest";
import { FractalSwarmEngine } from "../fractal-engine.js";
import {
  bridgeAgentMessageToBoardPost,
  bridgeNegotiationMoveToBoardPost,
  evaluateOmegaVerificationGate,
  exportSwarmToSocietyTreeSnapshot,
  importSocietyToSwarm,
} from "../omega-bridge.js";
import {
  CapabilityTokenBroker,
  MerkleProofEnvelope,
  OrgGenomeEngine,
  SemanticLeaseGraph,
  SpeculativeArena,
  SwarmTimeMachine,
  evaluateEvcGate,
  makeSymbolKey,
  runAllInventionsBenchmarks,
  sha256Hex,
  type MissionRoleTelemetry,
  type SpeculativeRunnerSpec,
  type VerifierLeafReceipt,
} from "./index.js";

describe("Invention #1: SpeculativeArena (EVC Shadow-Fork Racing & Patch Fusion)", () => {
  it("gates racing on positive Expected Value of Competition", () => {
    const easy = evaluateEvcGate({
      singleRunnerFailureProbability: 0.02,
      failurePenaltyMicroUsd: 100_000n,
      marginalBranchCostMicroUsd: 50_000n,
      maxBranches: 3,
    });
    expect(easy.shouldRace).toBe(false);
    expect(easy.recommendedBranches).toBe(1);

    const hard = evaluateEvcGate({
      singleRunnerFailureProbability: 0.45,
      failurePenaltyMicroUsd: 600_000n,
      marginalBranchCostMicroUsd: 40_000n,
      maxBranches: 3,
    });
    expect(hard.shouldRace).toBe(true);
    expect(hard.recommendedBranches).toBeGreaterThanOrEqual(2);
    expect(hard.expectedValueMicroUsd).toBeGreaterThan(0n);
  });

  it("early-kills losing runners when a high-confidence verified winner lands", async () => {
    const arena = new SpeculativeArena({ earlyKillScoreThreshold: 90, enablePatchFusion: false });
    let slowSawAbort = false;

    const runners: SpeculativeRunnerSpec[] = [
      {
        runnerId: "fast-winner",
        model: "specialist",
        strategy: "direct",
        worktreeBranch: "wt/fast",
        async execute() {
          return {
            authorId: "author-fast",
            summary: "clean fix",
            files: [
              {
                path: "src/a.ts",
                content: "export const ok = 1;",
                diffLines: 8,
                kind: "production",
              },
            ],
            tokensUsed: 6_000,
            costMicroUsd: 12_000n,
            durationMs: 5,
          };
        },
      },
      {
        runnerId: "slow-loser",
        model: "frontier",
        strategy: "deep-search",
        worktreeBranch: "wt/slow",
        async execute({ signal }) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 60);
            signal.addEventListener(
              "abort",
              () => {
                slowSawAbort = true;
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          return {
            authorId: "author-slow",
            summary: "aborted partial",
            files: [],
            tokensUsed: 2_000,
            costMicroUsd: 6_000n,
            durationMs: 10,
            estimatedFullRunTokens: 25_000,
            estimatedFullRunCostMicroUsd: 75_000n,
          };
        },
      },
    ];

    const result = await arena.race(
      runners,
      async () => ({
        verifierId: "independent-verifier",
        passed: true,
        strongVerified: true,
        strongChecksExpected: true,
        score: 96,
        testCoverageDelta: 15,
        notes: "strong pass",
      }),
      {
        singleRunnerFailureProbability: 0.4,
        failurePenaltyMicroUsd: 500_000n,
        marginalBranchCostMicroUsd: 30_000n,
        maxBranches: 2,
      },
    );

    expect(result.mode).toBe("winner");
    expect(result.winnerRunnerId).toBe("fast-winner");
    expect(slowSawAbort).toBe(true);
    expect(result.earlyKilledRunnerIds).toContain("slow-loser");
    expect(result.tokensSavedByEarlyKill).toBe(23_000);
    expect(result.costSavedMicroUsd).toBe(69_000n);
  });

  it("fuses cleanest minimal production diff with higher-coverage non-overlapping tests and blocks self-verification", async () => {
    const arena = new SpeculativeArena({ earlyKillScoreThreshold: 99, enablePatchFusion: true });
    const runners: SpeculativeRunnerSpec[] = [
      {
        runnerId: "minimal-prod",
        model: "frontier",
        strategy: "surgical",
        worktreeBranch: "wt/prod",
        async execute() {
          return {
            authorId: "author-prod",
            summary: "5-line surgical patch",
            files: [
              {
                path: "src/billing.ts",
                content: "export const charge = () => 1;",
                diffLines: 5,
                kind: "production",
              },
            ],
            tokensUsed: 10_000,
            costMicroUsd: 30_000n,
            durationMs: 10,
          };
        },
      },
      {
        runnerId: "thorough-tests",
        model: "specialist",
        strategy: "tdd",
        worktreeBranch: "wt/tests",
        async execute() {
          return {
            authorId: "author-tests",
            summary: "verbose patch + exhaustive tests",
            files: [
              {
                path: "src/billing.ts",
                content: "export const charge = () => 1; // verbose",
                diffLines: 45,
                kind: "production",
              },
              {
                path: "src/billing.edge.test.ts",
                content: "it('handles edge cases', () => {});",
                diffLines: 30,
                kind: "test",
              },
            ],
            tokensUsed: 12_000,
            costMicroUsd: 24_000n,
            durationMs: 10,
          };
        },
      },
    ];

    const fused = await arena.race(
      runners,
      async (_out, spec) => ({
        verifierId: "blind-verifier-99",
        passed: true,
        strongVerified: true,
        strongChecksExpected: true,
        score: spec.runnerId === "minimal-prod" ? 91 : 88,
        testCoverageDelta: spec.runnerId === "minimal-prod" ? 5 : 42,
        notes: "verified",
      }),
      {
        singleRunnerFailureProbability: 0.4,
        failurePenaltyMicroUsd: 500_000n,
        marginalBranchCostMicroUsd: 30_000n,
        maxBranches: 2,
      },
    );

    expect(fused.mode).toBe("fused");
    expect(fused.fusedBundle?.productionSourceRunnerId).toBe("minimal-prod");
    expect(fused.fusedBundle?.testSourceRunnerId).toBe("thorough-tests");
    expect(fused.fusedBundle?.files.map((f) => f.path)).toEqual([
      "src/billing.ts",
      "src/billing.edge.test.ts",
    ]);

    // Self-verification must be rejected fail-closed.
    const selfVerified = await arena.race(
      runners.slice(0, 1),
      async (out) => ({
        verifierId: out.authorId,
        passed: true,
        strongVerified: true,
        strongChecksExpected: true,
        score: 100,
        testCoverageDelta: 50,
        notes: "self",
      }),
      {
        singleRunnerFailureProbability: 0.1,
        failurePenaltyMicroUsd: 10_000n,
        marginalBranchCostMicroUsd: 50_000n,
        maxBranches: 1,
      },
    );
    expect(selfVerified.mode).toBe("exhausted");
  });

  it("resolves within grace window on hung losers and re-verifies fused patches", async () => {
    const arena = new SpeculativeArena({
      earlyKillScoreThreshold: 90,
      earlyKillGraceMs: 30,
      enablePatchFusion: true,
    });

    const started = performance.now();
    const res = await arena.race(
      [
        {
          runnerId: "fast-1",
          model: "specialist",
          strategy: "direct",
          worktreeBranch: "wt/f1",
          async execute() {
            return {
              authorId: "author-f1",
              summary: "quick fix",
              files: [
                {
                  path: "src/a.ts",
                  content: "export const a = 1;",
                  diffLines: 4,
                  kind: "production",
                },
              ],
              tokensUsed: 1_000,
              costMicroUsd: 2_000n,
              durationMs: 2,
            };
          },
        },
        {
          runnerId: "hung-loser",
          model: "frontier",
          strategy: "hung",
          worktreeBranch: "wt/hung",
          async execute() {
            // Deliberately ignores AbortSignal; must not block race() past earlyKillGraceMs.
            await new Promise((r) => {
              const t = setTimeout(r, 5_000);
              if (typeof t.unref === "function") t.unref();
            });
            return {
              authorId: "author-hung",
              summary: "never arrives",
              files: [],
              tokensUsed: 0,
              costMicroUsd: 0n,
              durationMs: 5_000,
            };
          },
        },
      ],
      async () => ({
        verifierId: "indep-verifier",
        passed: true,
        strongVerified: true,
        strongChecksExpected: true,
        score: 95,
        testCoverageDelta: 10,
        notes: "ok",
      }),
      {
        singleRunnerFailureProbability: 0.4,
        failurePenaltyMicroUsd: 500_000n,
        marginalBranchCostMicroUsd: 20_000n,
        maxBranches: 2,
      },
    );
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(res.mode).toBe("winner");
    expect(res.winnerRunnerId).toBe("fast-1");
    expect(res.candidates.find((c) => c.runnerId === "hung-loser")?.orphaned).toBe(true);

    // If fused bundle fails re-verification, arena MUST fall back to mode="winner".
    const fusionArena = new SpeculativeArena({
      earlyKillScoreThreshold: 99,
      enablePatchFusion: true,
    });
    const fallbackRes = await fusionArena.race(
      [
        {
          runnerId: "r-prod",
          model: "frontier",
          strategy: "minimal",
          worktreeBranch: "wt/p",
          async execute() {
            return {
              authorId: "a-prod",
              summary: "minimal",
              files: [
                {
                  path: "src/x.ts",
                  content: "export const x = 1;",
                  diffLines: 3,
                  kind: "production",
                },
              ],
              tokensUsed: 1_000,
              costMicroUsd: 1_000n,
              durationMs: 1,
            };
          },
        },
        {
          runnerId: "r-test",
          model: "specialist",
          strategy: "tests",
          worktreeBranch: "wt/t",
          async execute() {
            return {
              authorId: "a-test",
              summary: "tests",
              files: [
                {
                  path: "src/x.ts",
                  content: "export const x = 2;",
                  diffLines: 20,
                  kind: "production",
                },
                {
                  path: "src/x.test.ts",
                  content: "expect(x).toBe(2)",
                  diffLines: 10,
                  kind: "test",
                },
              ],
              tokensUsed: 1_000,
              costMicroUsd: 1_000n,
              durationMs: 1,
            };
          },
        },
      ],
      async (candidate, spec) => {
        const isFused = candidate.authorId.startsWith("fused:");
        return {
          verifierId: "indep-v",
          passed: !isFused,
          strongVerified: !isFused,
          strongChecksExpected: true,
          score: spec.runnerId === "r-prod" ? 91 : 88,
          testCoverageDelta: spec.runnerId === "r-prod" ? 5 : 40,
          notes: isFused ? "fused tests incompatible with minimal prod" : "ok",
        };
      },
      {
        singleRunnerFailureProbability: 0.4,
        failurePenaltyMicroUsd: 500_000n,
        marginalBranchCostMicroUsd: 20_000n,
        maxBranches: 2,
      },
    );
    expect(fallbackRes.mode).toBe("winner");
    expect(fallbackRes.fusedBundle).toBeUndefined();
  });
});

describe("Invention #2: SemanticLeaseGraph (Symbol Leases, Contracts & Merge Waves)", () => {
  it("blocks cross-file signature changes pre-write and broadcasts InterfaceChangeContract", () => {
    const graph = new SemanticLeaseGraph();
    const broadcasts: string[] = [];
    graph.onContractBroadcast((contract) => {
      broadcasts.push(contract.boardMessage);
    });

    graph.registerDependency(
      { filePath: "src/checkout.ts", symbolName: "runCheckout" },
      { filePath: "src/billing.ts", symbolName: "chargeCustomer" },
      "calls",
    );

    // Seed v1 provider signature.
    const seed = graph.acquireSymbolLease({
      holderNodeId: "init",
      filePath: "src/billing.ts",
      symbolName: "chargeCustomer",
      kind: "function",
      mode: "read",
      signatureHash: sha256Hex("chargeCustomer(userId: string): void"),
    });
    expect(seed.granted).toBe(true);
    if (seed.lease !== undefined) graph.releaseSymbolLease(seed.lease.leaseId);

    // Worker B holds active write lease on downstream consumer file.
    const consumerLease = graph.acquireSymbolLease({
      holderNodeId: "worker-checkout",
      filePath: "src/checkout.ts",
      symbolName: "runCheckout",
      kind: "function",
      mode: "write",
      signatureHash: sha256Hex("runCheckout(): Promise<void>"),
    });
    expect(consumerLease.granted).toBe(true);

    // Worker A tries breaking signature change in billing.ts BEFORE writing code.
    const providerAttempt = graph.acquireSymbolLease({
      holderNodeId: "worker-billing",
      filePath: "src/billing.ts",
      symbolName: "chargeCustomer",
      kind: "function",
      mode: "write",
      signatureHash: sha256Hex("chargeCustomer(userId: string, amountMicroUsd: bigint): void"),
      signatureText: "chargeCustomer(userId: string, amountMicroUsd: bigint): void",
    });

    expect(providerAttempt.granted).toBe(false);
    expect(providerAttempt.conflicts[0]?.conflictType).toBe("breaking-signature-hazard");
    expect(providerAttempt.conflicts[0]?.dependencyPath).toEqual([
      makeSymbolKey("src/billing.ts", "chargeCustomer"),
      makeSymbolKey("src/checkout.ts", "runCheckout"),
    ]);
    expect(providerAttempt.broadcastContract?.impactedHolders).toEqual(["worker-checkout"]);
    expect(broadcasts.length).toBe(1);
    expect(broadcasts[0]).toContain("@worker-checkout");
  });

  it("plans conflict-free topological merge waves and isolates cycles", () => {
    const graph = new SemanticLeaseGraph();
    const plan = graph.planTopologicalMergeWaves([
      {
        branchId: "br-provider",
        authorNodeId: "w1",
        modifiedSymbols: [{ filePath: "src/types.ts", symbolName: "Order" }],
        consumedSymbols: [],
      },
      {
        branchId: "br-consumer-a",
        authorNodeId: "w2",
        modifiedSymbols: [{ filePath: "src/a.ts", symbolName: "handleA" }],
        consumedSymbols: [{ filePath: "src/types.ts", symbolName: "Order" }],
      },
      {
        branchId: "br-consumer-b",
        authorNodeId: "w3",
        modifiedSymbols: [{ filePath: "src/b.ts", symbolName: "handleB" }],
        consumedSymbols: [{ filePath: "src/types.ts", symbolName: "Order" }],
      },
      {
        branchId: "br-cycle-1",
        authorNodeId: "w4",
        modifiedSymbols: [{ filePath: "src/c1.ts", symbolName: "c1" }],
        consumedSymbols: [{ filePath: "src/c2.ts", symbolName: "c2" }],
      },
      {
        branchId: "br-cycle-2",
        authorNodeId: "w5",
        modifiedSymbols: [{ filePath: "src/c2.ts", symbolName: "c2" }],
        consumedSymbols: [{ filePath: "src/c1.ts", symbolName: "c1" }],
      },
    ]);

    expect(plan.waves[0]?.branchIds).toEqual(["br-provider"]);
    expect(plan.waves[1]?.branchIds).toEqual(["br-consumer-a", "br-consumer-b"]);
    expect(plan.waves[1]?.parallelizable).toBe(true);
    expect(plan.cyclicBranchIds).toEqual(["br-cycle-1", "br-cycle-2"]);
  });

  it("catches reverse-order hazards, reader conflicts, normalization, and renewal", () => {
    const graph = new SemanticLeaseGraph();
    graph.onContractBroadcast(() => {
      throw new Error("buggy listener must not abort acquire");
    });
    graph.registerDependency(
      { filePath: "./src/consumer.ts", symbolName: "callApi" },
      { filePath: "src/provider.ts", symbolName: "apiFn" },
      "calls",
    );
    graph.commitSignature("src/provider.ts", "apiFn", sha256Hex("v1"));

    // Provider takes breaking write lease FIRST (no consumer active yet).
    const prov = graph.acquireSymbolLease({
      holderNodeId: "w-provider",
      filePath: "./src/provider.ts",
      symbolName: "apiFn",
      kind: "function",
      mode: "write",
      signatureHash: sha256Hex("v2-breaking"),
    });
    expect(prov.granted).toBe(true);
    expect(prov.lease?.fencingToken).toBeGreaterThanOrEqual(1);

    // Downstream consumer acquiring AFTER provider must STILL be blocked!
    const cons = graph.acquireSymbolLease({
      holderNodeId: "w-consumer",
      filePath: "src/consumer.ts",
      symbolName: "callApi",
      kind: "function",
      mode: "write",
      signatureHash: sha256Hex("call-v1"),
    });
    expect(cons.granted).toBe(false);
    expect(cons.conflicts[0]?.conflictType).toBe("breaking-signature-hazard");

    // Renewal and release check holder identity fail-closed.
    if (prov.lease !== undefined) {
      expect(graph.renewSymbolLease(prov.lease.leaseId, "wrong-holder")).toBeUndefined();
      expect(graph.renewSymbolLease(prov.lease.leaseId, "w-provider", 30_000)).toBeDefined();
      expect(graph.releaseSymbolLease(prov.lease.leaseId, "wrong-holder")).toBe(false);
      expect(graph.releaseSymbolLease(prov.lease.leaseId, "w-provider")).toBe(true);
    }

    // Active read lease blocks destructive rename on same symbol.
    const reader = graph.acquireSymbolLease({
      holderNodeId: "w-reader",
      filePath: "src/provider.ts",
      symbolName: "apiFn",
      kind: "function",
      mode: "read",
      signatureHash: sha256Hex("v2-breaking"),
    });
    expect(reader.granted).toBe(true);
    const renameAttempt = graph.acquireSymbolLease({
      holderNodeId: "w-renamer",
      filePath: "./src/provider.ts",
      symbolName: "apiFn",
      kind: "function",
      mode: "rename",
      signatureHash: sha256Hex("v3-renamed"),
    });
    expect(renameAttempt.granted).toBe(false);
  });
});

describe("Invention #3: OrgGenomeEngine (Self-Evolving Swarm DNA)", () => {
  it("proposes governed mutations, rejects held-out regressions, promotes improvements, and rolls back in 1 click", () => {
    const engine = new OrgGenomeEngine("acme-swarm", [
      {
        role: "triage",
        modelTier: "frontier",
        computePool: "cloud-amd64",
        maxTurns: 6,
        speculativeBranches: 1,
        verifierRequired: true,
        budgetShareBps: 4_000,
        specializationTags: ["triage"],
      },
      {
        role: "rust-core",
        modelTier: "balanced",
        computePool: "cloud-amd64",
        maxTurns: 8,
        speculativeBranches: 1,
        verifierRequired: true,
        budgetShareBps: 6_000,
        specializationTags: ["rust"],
      },
    ]);

    const mk = (
      id: string,
      role: string,
      costMicroUsd: bigint,
      passed: boolean,
      split: "train" | "held-out",
      conflicts = 0,
    ): MissionRoleTelemetry => ({
      missionId: id,
      generation: 1,
      role,
      modelTier: role === "triage" ? "frontier" : "balanced",
      computePool: "cloud-amd64",
      language: role === "rust-core" ? "rust" : "ts",
      passed,
      costMicroUsd,
      turnsToGreen: 3,
      conflicts,
      reviewEdits: role === "rust-core" ? 1.5 : 0,
      durationMs: 2_500,
      split,
    });

    for (let i = 0; i < 5; i += 1) {
      engine.recordMissionTelemetry(mk(`t-${i}`, "triage", 400_000n, true, "train", 0));
      engine.recordMissionTelemetry(mk(`r-${i}`, "rust-core", 600_000n, true, "train", 1));
    }

    const proposals = engine.proposeMutations();
    const kinds = proposals.map((p) => p.kind);
    expect(kinds).toContain("downgrade-model-tier");
    expect(kinds).toContain("relocate-compute-pool");
    expect(kinds).toContain("add-specialized-verifier");

    const baseHeldOut = [
      mk("h1", "triage", 400_000n, true, "held-out"),
      mk("h2", "rust-core", 600_000n, true, "held-out"),
    ];
    // Regressed held-out pass rate MUST be rejected.
    const badCandidate = [
      mk("h1", "triage", 100_000n, false, "held-out"),
      mk("h2", "rust-core", 300_000n, true, "held-out"),
    ];
    const rejected = engine.evaluateAndPromote(proposals, baseHeldOut, badCandidate);
    expect(rejected.promoted).toBe(false);
    expect(engine.getActiveGenome().generation).toBe(1);

    // Non-regressing cheaper candidate MUST be promoted.
    const goodCandidate = [
      mk("h1", "triage", 180_000n, true, "held-out"),
      mk("h2", "rust-core", 350_000n, true, "held-out"),
    ];
    const promoted = engine.evaluateAndPromote(proposals, baseHeldOut, goodCandidate);
    expect(promoted.promoted).toBe(true);
    expect(engine.getActiveGenome().generation).toBe(2);
    expect(engine.getActiveGenome().roles.find((r) => r.role === "triage")?.modelTier).toBe(
      "balanced",
    );
    expect(engine.getActiveGenome().roles.find((r) => r.role === "rust-core")?.computePool).toBe(
      "cloud-arm64",
    );
    expect(
      engine.getActiveGenome().roles.some((r) => r.role === "specialized-blind-verifier"),
    ).toBe(true);

    // 1-click rollback restores gen 1 cleanly.
    const restored = engine.rollbackToGeneration(1, "incident-rollback");
    expect(restored.generation).toBe(1);
    expect(engine.getActiveGenome().generation).toBe(1);
    expect(engine.listRollbacks().length).toBe(1);

    // Non-finite (NaN) or train-split telemetry MUST fail closed in promotion gate.
    const firstCand = goodCandidate[0];
    const secondCand = goodCandidate[1];
    if (firstCand !== undefined && secondCand !== undefined) {
      const nanCandidate = [{ ...firstCand, turnsToGreen: Number.NaN }, secondCand];
      expect(engine.evaluateAndPromote(proposals, baseHeldOut, nanCandidate).promoted).toBe(false);
    }
    const trainLeak = goodCandidate.map((row) => ({ ...row, split: "train" as const }));
    expect(engine.evaluateAndPromote(proposals, baseHeldOut, trainLeak).promoted).toBe(false);

    // Budget share bps renormalizes cleanly to 10,000 when adding specialized verifier.
    const totalBps = promoted.activeGenome.roles.reduce((acc, r) => acc + r.budgetShareBps, 0);
    expect(totalBps).toBe(10_000);
  });
});

describe("Invention #4: SwarmTimeMachine (Deterministic Replay & Counterfactual Forking)", () => {
  it("scrubs deterministically and reuses 100% of verified receipts outside the causal dirty cone", () => {
    const tm = new SwarmTimeMachine({ checkpointInterval: 10 });
    tm.append({
      nodeId: "root",
      kind: "node.spawn",
      payload: { instruction: "build", model: "frontier" },
      receipt: {
        receiptId: "r-root",
        nodeId: "root",
        outputDigest: "d-root",
        costMicroUsd: 50_000n,
        verified: true,
      },
    });
    tm.append({
      nodeId: "squad-a",
      parentNodeId: "root",
      kind: "node.spawn",
      payload: { instruction: "api", model: "balanced" },
      receipt: {
        receiptId: "r-a",
        nodeId: "squad-a",
        outputDigest: "d-a",
        costMicroUsd: 30_000n,
        verified: true,
      },
    });
    tm.append({
      nodeId: "worker-a1",
      parentNodeId: "squad-a",
      kind: "node.spawn",
      payload: { instruction: "routes", model: "fast" },
      receipt: {
        receiptId: "r-a1",
        nodeId: "worker-a1",
        outputDigest: "d-a1",
        costMicroUsd: 15_000n,
        verified: true,
      },
    });
    tm.append({
      nodeId: "squad-b",
      parentNodeId: "root",
      kind: "node.spawn",
      payload: { instruction: "ui", model: "balanced" },
      receipt: {
        receiptId: "r-b",
        nodeId: "squad-b",
        outputDigest: "d-b",
        costMicroUsd: 40_000n,
        verified: true,
      },
    });

    const fork = tm.forkAt(4, {
      kind: "model",
      targetNodeId: "squad-a",
      model: "frontier",
    });

    expect(fork.invalidatedNodeIds).toEqual(["squad-a", "worker-a1"]);
    expect(fork.reusedReceiptIds).toEqual(["r-b", "r-root"]);
    expect(fork.savedCostMicroUsd).toBe(90_000n);
    expect(fork.forkedState.nodes.get("squad-a")?.model).toBe("frontier");
    expect(fork.forkedState.nodes.get("squad-a")?.receipt).toBeUndefined();
    expect(fork.forkedState.nodes.get("squad-b")?.receipt?.receiptId).toBe("r-b");

    const diff = tm.diffBranches(tm.mainBranchId, fork.branchId);
    expect(diff.sharedReceiptIds).toEqual(["r-b", "r-root"]);
    expect(diff.changedNodeIds).toEqual(["squad-a", "worker-a1"]);

    // Scrubbing a forked branch back to seq=1 returns exact seq-1 state (only root).
    const earlyForkState = tm.scrubTo(1, fork.branchId);
    expect(earlyForkState.seq).toBe(1);
    expect([...earlyForkState.nodes.keys()]).toEqual(["root"]);
    expect(earlyForkState.nodes.has("squad-a")).toBe(false);

    // String BigInt budgets parse cleanly and input mutations clear stale receipts.
    tm.append({
      nodeId: "budget-node",
      kind: "node.spawn",
      payload: { instruction: "v1", model: "fast", budgetCapMicroUsd: "10000000" },
      receipt: {
        receiptId: "r-bn",
        nodeId: "budget-node",
        outputDigest: "d-bn",
        costMicroUsd: 1_000n,
        verified: true,
      },
    });
    const afterSpawn = tm.scrubTo(tm.headSeq());
    expect(afterSpawn.nodes.get("budget-node")?.budgetCapMicroUsd).toBe(10_000_000n);
    tm.append({
      nodeId: "budget-node",
      kind: "model.select",
      payload: { model: "frontier" },
    });
    expect(tm.scrubTo(tm.headSeq()).nodes.get("budget-node")?.receipt).toBeUndefined();
    expect(tm.deleteBranch(fork.branchId)).toBe(true);
    expect(tm.deleteBranch(tm.mainBranchId)).toBe(false);
  });
});

describe("Invention #5: CapabilityTokenBroker & MerkleProofEnvelope", () => {
  it("mints least-privilege tokens, enforces monotonic attenuation, rejects raw secrets, and revokes", () => {
    const broker = new CapabilityTokenBroker({ signingKey: "unit-test-hmac-key-32-bytes-long!" });

    expect(() =>
      broker.mintToken({
        swarmId: "sw-1",
        nodeId: "lead",
        leasedSymbols: ["sk-liveSecretToken1234567890"],
        drivePrefixes: ["/swarm-drive/sw-1"],
        allowedTools: ["read_file"],
        maxBudgetMicroUsd: 100_000n,
        maxDepth: 2,
      }),
    ).toThrow(/org secrets/);

    const parent = broker.mintToken({
      swarmId: "sw-1",
      nodeId: "lead",
      leasedSymbols: ["src/a.ts#fnA", "src/b.ts#fnB"],
      drivePrefixes: ["/swarm-drive/sw-1"],
      allowedTools: ["read_file", "edit_file"],
      maxBudgetMicroUsd: 500_000n,
      maxDepth: 2,
    });

    const child = broker.attenuateToken(parent.encoded, {
      childNodeId: "worker-1",
      leasedSymbols: ["src/a.ts#fnA"],
      drivePrefixes: ["/swarm-drive/sw-1/sub"],
      allowedTools: ["read_file"],
      maxBudgetMicroUsd: 100_000n,
    });

    expect(
      broker.authorizeAction(child.encoded, { kind: "symbol", symbolKey: "src/a.ts#fnA" }).allowed,
    ).toBe(true);
    expect(
      broker.authorizeAction(child.encoded, { kind: "symbol", symbolKey: "src/b.ts#fnB" }).allowed,
    ).toBe(false);
    expect(
      broker.authorizeAction(child.encoded, {
        kind: "drive",
        path: "/swarm-drive/sw-1/sub/file.md",
      }).allowed,
    ).toBe(true);
    expect(
      broker.authorizeAction(child.encoded, { kind: "drive", path: "/swarm-drive/sw-1/other.md" })
        .allowed,
    ).toBe(false);
    expect(
      broker.authorizeAction(child.encoded, { kind: "tool", toolName: "edit_file" }).allowed,
    ).toBe(false);
    expect(
      broker.authorizeAction(child.encoded, { kind: "budget", amountMicroUsd: 200_000n }).allowed,
    ).toBe(false);

    // Attempted privilege widening must throw.
    expect(() =>
      broker.attenuateToken(parent.encoded, {
        childNodeId: "worker-bad",
        leasedSymbols: ["src/a.ts#fnA"],
        drivePrefixes: ["/swarm-drive"],
        allowedTools: ["read_file"],
        maxBudgetMicroUsd: 100_000n,
      }),
    ).toThrow(/privilege escalation/);

    broker.revokeToken(child.claims.jti);
    expect(broker.verifyToken(child.encoded).valid).toBe(false);

    // Parent revocation cascades to attenuated descendants.
    const child2 = broker.attenuateToken(parent.encoded, {
      childNodeId: "worker-2",
      leasedSymbols: ["src/a.ts#fnA"],
      drivePrefixes: ["/swarm-drive/sw-1/sub2"],
      allowedTools: ["read_file"],
      maxBudgetMicroUsd: 50_000n,
    });
    expect(broker.verifyToken(child2.encoded).valid).toBe(true);
    broker.revokeToken(parent.claims.jti);
    expect(broker.verifyToken(child2.encoded).valid).toBe(false);

    // Blank drive prefix rejected; deeply nested forged pre-HMAC payload fails without crashing.
    expect(() =>
      broker.mintToken({
        swarmId: "sw-1",
        nodeId: "lead",
        leasedSymbols: [],
        drivePrefixes: ["   "],
        allowedTools: [],
        maxBudgetMicroUsd: 10n,
        maxDepth: 1,
      }),
    ).toThrow(/empty/u);

    const deepJson = `${'{"a":'.repeat(2_000)}1${"}".repeat(2_000)}`;
    const deepB64 = Buffer.from(deepJson, "utf8").toString("base64url");
    const forgedDeep = `omega_cap_v1.${deepB64}.${"0".repeat(64)}`;
    expect(broker.verifyToken(forgedDeep).valid).toBe(false);
  });

  it("builds Merkle trees over verifier receipts, verifies O(log N) proofs, detects tampering and blind violations", () => {
    const receipts: VerifierLeafReceipt[] = [0, 1, 2, 3, 4].map((i) => ({
      receiptId: `rcpt-${i}`,
      nodeId: `node-${i}`,
      authorId: `author-${i}`,
      verifierId: `verifier-${i}`,
      passed: true,
      strongVerified: true,
      strongChecksExpected: true,
      diffDigest: `diff-${i}`,
      testDigest: `test-${i}`,
      costMicroUsd: 20_000n,
      summary: `ok ${i}`,
    }));

    const envelope = MerkleProofEnvelope.build("sw-proof", receipts);
    const proof = envelope.generateInclusionProof(3);
    const targetReceipt = receipts[3];
    const firstReceipt = receipts[0];
    expect(targetReceipt).toBeDefined();
    expect(firstReceipt).toBeDefined();
    if (targetReceipt === undefined || firstReceipt === undefined) {
      throw new Error("expected test receipts");
    }
    expect(
      MerkleProofEnvelope.verifyInclusionProof(targetReceipt, proof, envelope.merkleRoot),
    ).toBe(true);

    const tampered: VerifierLeafReceipt = { ...targetReceipt, diffDigest: "forged" };
    expect(MerkleProofEnvelope.verifyInclusionProof(tampered, proof, envelope.merkleRoot)).toBe(
      false,
    );

    const cardKey = "card-signing-key-32-bytes-minimum";
    const card = envelope.sealProofCard({ signingKey: cardKey });
    expect(card.acceptedForMerge).toBe(true);
    expect(card.proofCoveragePct).toBe(100);
    expect(card.markdownSummary).toContain(envelope.merkleRoot);
    expect(MerkleProofEnvelope.verifyProofCard(card, cardKey)).toBe(true);
    expect(MerkleProofEnvelope.verifyProofCard(card, "wrong-key-32-bytes-minimum-value")).toBe(
      false,
    );

    // Odd-leaf [a,b,c] vs [a,b,c,c] produce distinct roots (no odd-duplication ambiguity).
    const oddThree = MerkleProofEnvelope.build("sw-odd", receipts.slice(0, 3));
    const thirdReceipt = receipts[2];
    if (thirdReceipt !== undefined) {
      const dupFour = MerkleProofEnvelope.build("sw-odd", [...receipts.slice(0, 3), thirdReceipt]);
      expect(oddThree.merkleRoot).not.toBe(dupFour.merkleRoot);
    }

    // Self-verified leaf fails the merge gate.
    const selfVerified: VerifierLeafReceipt = {
      ...firstReceipt,
      verifierId: firstReceipt.authorId,
    };
    const badEnvelope = MerkleProofEnvelope.build("sw-bad\n- **Merge Gate:** PASS", [selfVerified]);
    const badCard = badEnvelope.sealProofCard();
    expect(badCard.acceptedForMerge).toBe(false);
    expect(badCard.blindViolationCount).toBe(1);
    expect(badCard.markdownSummary).not.toContain("\n- **Merge Gate:** PASS");
  });
});

describe("Omega Structural Bridge (omega-bridge.ts)", () => {
  it("aligns verification-gate, society tree, and message/negotiation board bridges cleanly", () => {
    const verifiedGate = evaluateOmegaVerificationGate({
      passed: true,
      strongVerified: true,
      strongChecksExpected: true,
    });
    expect(verifiedGate.decision.kind).toBe("verified");

    const weakOnlyGate = evaluateOmegaVerificationGate({
      passed: true,
      strongVerified: false,
      strongChecksExpected: true,
    });
    expect(weakOnlyGate.decision.kind).toBe("keep-trying");
    expect(weakOnlyGate.failClosed.passed).toBe(false);

    const engine = new FractalSwarmEngine();
    const imported = importSocietyToSwarm(engine, {
      id: "soc-1",
      name: "Core Squad",
      goal: "Ship swarm bridge",
      members: [
        { id: "dev-1", name: "Builder", role: "builder" },
        { id: "ver-1", name: "Verifier", role: "verifier" },
      ],
    });
    expect(imported.importedNodeCount).toBe(3);

    const treeSnap = exportSwarmToSocietyTreeSnapshot(engine, imported.swarmId);
    expect(treeSnap.protocol).toBe("omega-society-tree/v0");
    expect(treeSnap.memberCount).toBe(3);
    expect(treeSnap.subSocieties.length).toBe(2);

    const donePost = bridgeAgentMessageToBoardPost({
      id: "m1",
      from: { id: "w1" },
      to: { id: "lead" },
      intent: "result.complete",
      content: "all green",
      timestamp: "2026-12-26T00:00:00Z",
    });
    expect(donePost.badge).toBe("[done]");
    expect(donePost.text).toContain("@lead [done]");

    const blockedPost = bridgeNegotiationMoveToBoardPost({
      id: "n1",
      from: { id: "v1" },
      to: { id: "w1" },
      kind: "reject",
      message: "missing test",
      timestamp: "2026-12-26T00:00:00Z",
    });
    expect(blockedPost.badge).toBe("[blocked]");
    expect(blockedPost.text).toContain("[reject]");
  });
});

describe("Combined Suite #7 Inventions Benchmark Helper", () => {
  it("runs all 5 breakthrough benchmarks and verifies target advantages", async () => {
    const report = await runAllInventionsBenchmarks({
      timeMachineNodes: 1_000,
      merkleLeaves: 1_000,
    });
    expect(report.speculativeArena.arenaPassRatePct).toBeGreaterThan(
      report.speculativeArena.singleRunnerPassRatePct,
    );
    expect(report.speculativeArena.tokensSavedByEarlyKill).toBeGreaterThan(0);
    expect(report.semanticLeaseGraph.preWriteConflictsCaught).toBe(50);
    expect(report.semanticLeaseGraph.silentConflictRateWithGraphPct).toBe(0);
    expect(report.orgGenome.costReductionPct).toBeGreaterThan(50);
    expect(report.orgGenome.rollbackVerified).toBe(true);
    expect(report.timeMachine.upstreamReusePct).toBeGreaterThan(95);
    expect(report.merkleProof.tamperDetected).toBe(true);
    expect(report.merkleProof.tokenAttenuationEnforced).toBe(true);
  });
});
