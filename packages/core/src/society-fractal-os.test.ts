import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  computeSocietyReportDigest,
  DistributedDualAscentVcgMarket,
  ElasticComputerMultiplexer,
  FractalSocietyKernel,
  runSocietyFractalScaleBenchmark,
  SecureAgentMesh,
  ShardedCapabilityLeaseRegistry,
  type MeshSigningKey,
  type SecureMeshEnvelope
} from "./society-fractal-os.js";

describe("Society-OS v3 — 100,000-Agent Dynamic Fractal Kernel & Pillar 3 Fleet Mesh", () => {
  it("enforces monotonic epoch fencing and strictly zero write-write conflicts in ShardedCapabilityLeaseRegistry", () => {
    const reg = new ShardedCapabilityLeaseRegistry(128);
    const g1 = reg.acquire(7, 10);
    expect(g1.granted).toBe(true);
    expect(g1.epoch).toBe(1);

    // Concurrent peer acquisition fails closed.
    const conflict = reg.acquire(7, 11);
    expect(conflict.granted).toBe(false);
    expect(conflict.reason).toBe("CONFLICT_HELD_BY_PEER");

    // Owner writes cleanly at epoch 1.
    expect(reg.commitFencedWrite(7, 10, 1).accepted).toBe(true);

    // Atomic lease transfer fences old owner and bumps epoch to 2.
    const xfer = reg.transfer(7, 10, 11);
    expect(xfer.granted).toBe(true);
    expect(xfer.epoch).toBe(2);

    // Zombie write from old owner or stale epoch fails closed!
    expect(reg.commitFencedWrite(7, 10, 1).accepted).toBe(false);
    expect(reg.commitFencedWrite(7, 11, 1).reason).toBe("STALE_EPOCH_REJECTED");
    expect(reg.commitFencedWrite(7, 11, 2).accepted).toBe(true);

    const audit = reg.auditZeroConflicts();
    expect(audit.unmergedWriteWriteConflicts).toBe(0);
    expect(audit.rejectedConflictAttempts).toBeGreaterThanOrEqual(3);
  });

  it("clears O(N log N) Distributed Dual-Ascent / Sharded-VCG market while strictly rejecting NaN/Inf/negative bids", () => {
    const bids = [
      { agentId: 1, currentCellId: 0, targetCellId: 1, valuation: 50, weight: 1 },
      { agentId: 2, currentCellId: 0, targetCellId: 1, valuation: 80, weight: 1 },
      { agentId: 3, currentCellId: 0, targetCellId: 1, valuation: 30, weight: 1 },
      // Malformed/adversarial bids that MUST be rejected cleanly without poisoning clearing:
      { agentId: 4, currentCellId: 0, targetCellId: 1, valuation: Number.NaN, weight: 1 },
      { agentId: 5, currentCellId: 0, targetCellId: 1, valuation: Number.POSITIVE_INFINITY, weight: 1 },
      { agentId: 6, currentCellId: 0, targetCellId: 1, valuation: -10, weight: 1 },
      { agentId: 7, currentCellId: 0, targetCellId: 1, valuation: 40, weight: Number.NEGATIVE_INFINITY }
    ];
    const capacities = new Map<number, number>([
      [1, 2],
      [2, Number.NaN]
    ]);

    const res = DistributedDualAscentVcgMarket.clear(bids, capacities);
    expect(res.rejectedInvalidBids).toBe(4);
    expect(res.acceptedMigrations).toHaveLength(2);
    // Top-2 winners (valuations 80 and 50) win; Clarke-pivot payment = first excluded valuation (30) <= valuation!
    const winnerIds = res.acceptedMigrations.map((m) => m.agentId).sort((a, b) => a - b);
    expect(winnerIds).toEqual([1, 2]);
    for (const m of res.acceptedMigrations) {
      expect(m.clarkePayment).toBe(30);
      expect(m.clarkePayment).toBeLessThanOrEqual(m.valuation);
    }
    expect(res.totalWelfareGain).toBe(130);
    expect(Number.isFinite(res.totalClarkePayments)).toBe(true);
  });

  it("executes live SPLIT (Min-Cut), MERGE, MIGRATE, and QUARANTINE & HEAL with Merkle root integrity", () => {
    const kernel = new FractalSocietyKernel({ agentCount: 128, dunbarBranching: 16, seed: 7 });
    const rootBefore = kernel.getExecutiveMerkleRootHex();
    expect(rootBefore).toMatch(/^[0-9a-f]{64}$/);
    expect(kernel.computeMaxRoutingHops()).toBeLessThanOrEqual(5);

    const splitEv = kernel.splitCell(0);
    expect(splitEv).toBeDefined();
    expect(splitEv!.leftSize + splitEv!.rightSize).toBe(16);
    expect(splitEv!.cutEdgesAfter).toBeLessThanOrEqual(splitEv!.cutEdgesBefore);

    const mergeEv = kernel.mergeCells(splitEv!.newCellId, splitEv!.sourceCellId);
    expect(mergeEv).toBeDefined();
    expect(mergeEv!.mergedSize).toBe(16);

    const shock = kernel.runLiveShockAndHeal({
      failureFraction: 0.10,
      scopeShockFraction: 0.20,
      seed: 99
    });
    expect(shock.failedAgentsInjected).toBeGreaterThan(0);
    expect(shock.leasesTransferred).toBe(shock.failedAgentsInjected);
    expect(shock.splitsExecuted).toBeGreaterThan(0);
    expect(shock.unmergedWriteWriteConflicts).toBe(0);
    expect(shock.completionRecoveryRate).toBe(1);
    expect(shock.executiveMerkleRootAfter).toMatch(/^[0-9a-f]{64}$/);
    expect(shock.executiveMerkleRootAfter).not.toBe(rootBefore);
  });

  it("multiplexes 100,000 agents in ElasticComputerMultiplexer with >= 3.5x PC reduction and 0 isolation violations", () => {
    const N = 100_000;
    const mux = new ElasticComputerMultiplexer({ agentCount: N, maxSlotsPerSharedPc: 16 });
    const heavyMask = new Uint8Array(N);
    for (let i = 0; i < N; i += 1) {
      heavyMask[i] = i % 5 === 0 ? 1 : 0; // 20% heavy burst, 80% light/LLM-waiting
    }
    mux.packInitialFleet(heavyMask);

    // Promote 500 light agents -> dedicated PCs & demote 500 heavy agents -> shared PCs!
    for (let i = 0; i < 500; i += 1) {
      expect(mux.promoteToDedicated(i * 5 + 1)).toBe(true);
      expect(mux.demoteToShared(i * 5)).toBe(true);
    }

    const stats = mux.stats();
    expect(stats.agentCount).toBe(N);
    expect(stats.isolationViolations).toBe(0);
    expect(stats.pcReductionFactor).toBeGreaterThanOrEqual(3.5);
    expect(stats.computeSavingsPercent).toBeGreaterThanOrEqual(70);
    expect(stats.totalPromotions).toBe(500);
    expect(stats.totalDemotions).toBe(500);
    expect(stats.avgScheduleLatencyUs).toBeLessThan(500);

    // Verify isolated logical Computer boundaries on two agents co-located on a shared PC.
    const d1 = mux.describeLogicalComputer(1);
    const d2 = mux.describeLogicalComputer(2);
    expect(d1.workspaceRoot).not.toBe(d2.workspaceRoot);
    expect(d1.envNamespaceHash).not.toBe(d2.envNamespaceHash);
    expect(d1.capabilityLeaseScope).not.toBe(d2.capabilityLeaseScope);
  });

  it("supports Ed25519 & HMAC-SHA256 SecureAgentMesh with 100% adversarial rejection, PII scrubbing, focus guard & backpressure", () => {
    const edPair = generateKeyPairSync("ed25519");
    const keys: MeshSigningKey[] = [
      { keyId: "hmac-k1", algorithm: "hmac-sha256", secret: Buffer.from("omega-mesh-test-secret-key-material-32b!", "utf8") },
      { keyId: "ed-k1", algorithm: "ed25519", privateKey: edPair.privateKey, publicKey: edPair.publicKey }
    ];
    const mesh = new SecureAgentMesh(keys, {
      backpressure: { maxInboxDepth: 4, initialWindow: 4, splitTriggerPressureThreshold: 3 }
    });
    mesh.authorizeCellBridge(0, 1);
    mesh.focusGuard.registerContract({
      agentId: 10,
      contractId: "contract-merkle-v3",
      allowedLeaseScopes: ["packages/core/src"],
      allowedTopicTokens: ["merkle", "lease", "shard"],
      maxHops: 3
    });

    // Valid Ed25519 cross-cell message via authorized bridge passes & scrubs PII!
    const validEd = mesh.createEnvelope({
      fromAgentId: 1,
      toAgentId: 10,
      fromCellId: 0,
      toCellId: 1,
      taskContractId: "contract-merkle-v3",
      leaseScope: "packages/core/src/society-fractal-os.ts",
      rawPayload: "merkle lease handoff notify ops@example.com",
      keyId: "ed-k1"
    });
    expect(validEd.piiRedactions).toBeGreaterThanOrEqual(1);
    expect(validEd.payload).not.toContain("ops@example.com");
    const okDec = mesh.deliver(validEd, { nowMs: 1_700_000_000_000 });
    expect(okDec.accepted).toBe(true);

    // Replay fails closed!
    expect(mesh.deliver(validEd, { nowMs: 1_700_000_000_100 }).code).toBe("DENY_REPLAY_MESSAGE_ID");

    // Forged Ed25519 signature fails closed!
    const forged: SecureMeshEnvelope = { ...validEd, messageId: "mesh_forged_1", nonce: 2, signature: "aa".repeat(64) };
    expect(mesh.deliver(forged).code).toBe("DENY_FORGED_SIGNATURE");

    // Unauthorized lateral cell (cell 9 -> cell 1) fails closed!
    const lateral = mesh.createEnvelope({
      fromAgentId: 90,
      toAgentId: 10,
      fromCellId: 9,
      toCellId: 1,
      taskContractId: "contract-merkle-v3",
      leaseScope: "packages/core/src/a.ts",
      rawPayload: "merkle shard probe",
      keyId: "hmac-k1"
    });
    expect(mesh.deliver(lateral).code).toBe("DENY_ACL_CROSS_CELL_UNAUTHORIZED");

    // Off-task chatter fails closed!
    const offTask = mesh.createEnvelope({
      fromAgentId: 2,
      toAgentId: 10,
      fromCellId: 1,
      toCellId: 1,
      taskContractId: "contract-merkle-v3",
      leaseScope: "packages/core/src/a.ts",
      rawPayload: "random off topic sports gossip",
      keyId: "hmac-k1"
    });
    expect(mesh.deliver(offTask).code).toBe("DENY_OFF_TASK_LOW_RELEVANCE");

    // Ping-pong hop limit exceeded fails closed!
    const pingPong = mesh.createEnvelope({
      fromAgentId: 2,
      toAgentId: 10,
      fromCellId: 1,
      toCellId: 1,
      taskContractId: "contract-merkle-v3",
      leaseScope: "packages/core/src/a.ts",
      rawPayload: "merkle lease bounce",
      keyId: "hmac-k1",
      hopCount: 5,
      hopLimit: 3
    });
    expect(mesh.deliver(pingPong).code).toBe("DENY_PING_PONG_LOOP");
  });

  it("runs real empirical scaling benchmark from N = 100 to N = 100,000 [1 Lakh] agents in Node.js", () => {
    const report = runSocietyFractalScaleBenchmark([100, 1_000, 2_000, 10_000, 100_000]);
    expect(report.scales).toHaveLength(5);

    // Prove O(N) scaling exponent beta ~ 1.0 vs beta ~ 2.0 for Flat All-to-All!
    expect(report.fittedFractalMessageExponentBeta).toBeGreaterThan(0.95);
    expect(report.fittedFractalMessageExponentBeta).toBeLessThan(1.08);
    expect(report.fittedFlatMessageExponentBeta).toBeGreaterThan(1.98);

    const scale100k = report.scales[4]!;
    expect(scale100k.agentCount).toBe(100_000);
    expect(scale100k.maxRoutingHops).toBeLessThanOrEqual(5);
    expect(scale100k.writeWriteConflictRate).toBe(0);
    expect(scale100k.completionRecoveryRate).toBe(1);
    expect(scale100k.splitsExecuted).toBeGreaterThan(0);
    expect(scale100k.mergesExecuted).toBeGreaterThan(0);
    expect(scale100k.migrationsExecuted).toBeGreaterThan(0);
    expect(scale100k.leasesTransferred).toBe(10_000);
    expect(scale100k.heapUsedMb).toBeLessThan(250);
    expect(scale100k.elasticPcStats).toBeDefined();
    expect(scale100k.elasticPcStats!.isolationViolations).toBe(0);
    expect(scale100k.elasticPcStats!.pcReductionFactor).toBeGreaterThanOrEqual(3.5);

    // Pillar 3 adversarial mesh guarantees: 100% rejection, 0 leaks, 0 OOM stalls, SPLIT triggered!
    expect(report.pillar3AdversarialMeshProof.forgedRejectedRate).toBe(1);
    expect(report.pillar3AdversarialMeshProof.replayedRejectedRate).toBe(1);
    expect(report.pillar3AdversarialMeshProof.crossCellUnauthorizedRejectedRate).toBe(1);
    expect(report.pillar3AdversarialMeshProof.offTaskRejectedRate).toBe(1);
    expect(report.pillar3AdversarialMeshProof.pingPongRejectedRate).toBe(1);
    expect(report.pillar3AdversarialMeshProof.piiSecretLeaksInTransit).toBe(0);
    expect(report.pillar3AdversarialMeshProof.spamStormOomStalls).toBe(0);
    expect(report.pillar3AdversarialMeshProof.spamStormSplitTriggered).toBe(true);

    expect(computeSocietyReportDigest(report)).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);
});
