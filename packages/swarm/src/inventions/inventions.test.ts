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

    const card = envelope.sealProofCard({ signingKey: "card-signing-key-32-bytes-minimum" });
    expect(card.acceptedForMerge).toBe(true);
    expect(card.proofCoveragePct).toBe(100);
    expect(card.markdownSummary).toContain(envelope.merkleRoot);

    // Self-verified leaf fails the merge gate.
    const selfVerified: VerifierLeafReceipt = {
      ...firstReceipt,
      verifierId: firstReceipt.authorId,
    };
    const badEnvelope = MerkleProofEnvelope.build("sw-bad", [selfVerified]);
    const badCard = badEnvelope.sealProofCard();
    expect(badCard.acceptedForMerge).toBe(false);
    expect(badCard.blindViolationCount).toBe(1);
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
