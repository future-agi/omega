import { describe, expect, it } from "vitest";
import {
  CrossRepoTransactionCoordinator,
  planCrossRepoWaves,
  verifyCrossRepoMerkleBundle,
  type CrossRepoParticipant,
} from "./inventions/cross-repo-saga.js";
import { createFederationSecret, LiveSwarmFederationNode } from "./inventions/federation.js";
import { runCrossRepoAndFederationProof } from "./inventions/phase2-proof.js";

describe("Phase 2 Invention #6: CrossRepoTransactionCoordinator", () => {
  it("orders multi-repo dependencies into topological waves and rejects cycles fail-closed", () => {
    const noop = async () => {
      throw new Error("not executed");
    };
    const mk = (repoId: string, dependsOn?: readonly string[]): CrossRepoParticipant => ({
      repoId,
      repoPath: `/tmp/${repoId}`,
      ...(dependsOn !== undefined ? { dependsOn } : {}),
      prepare: noop,
      commit: noop,
      rollback: async () => undefined,
    });

    const waves = planCrossRepoWaves([
      mk("sdk"),
      mk("svc-a", ["sdk"]),
      mk("svc-b", ["sdk"]),
      mk("web", ["svc-a", "svc-b"]),
    ]);
    expect(waves.map((w) => w.repoIds)).toEqual([["sdk"], ["svc-a", "svc-b"], ["web"]]);

    expect(() => planCrossRepoWaves([mk("a", ["b"]), mk("b", ["a"])])).toThrow(/cycle/u);
  });

  it("blocks self-verified participants and triggers reverse-order rollback", async () => {
    const rolledBack: string[] = [];
    const coordinator = new CrossRepoTransactionCoordinator();

    const res = await coordinator.execute([
      {
        repoId: "upstream",
        repoPath: "/tmp/upstream",
        async prepare() {
          return {
            branchName: "saga/up",
            commitSha: "aaa111",
            contractPayload: { v: 1 },
            testDigest: "t1",
            authorId: "dev-1",
            verifierId: "ver-1",
            passed: true,
            strongVerified: true,
            strongChecksExpected: true,
            costMicroUsd: 1_000n,
            summary: "ok",
          };
        },
        async commit() {
          return { mergedCommitSha: "aaa222", targetBranch: "main" };
        },
        async rollback() {
          rolledBack.push("upstream");
        },
      },
      {
        repoId: "downstream",
        repoPath: "/tmp/downstream",
        dependsOn: ["upstream"],
        async prepare() {
          return {
            branchName: "saga/down",
            commitSha: "bbb111",
            contractPayload: { v: 1 },
            testDigest: "t2",
            authorId: "same-agent",
            verifierId: "same-agent",
            passed: true,
            strongVerified: true,
            strongChecksExpected: true,
            costMicroUsd: 1_000n,
            summary: "self-verified violation",
          };
        },
        async commit() {
          return { mergedCommitSha: "bbb222", targetBranch: "main" };
        },
        async rollback() {
          rolledBack.push("downstream");
        },
      },
    ]);

    expect(res.outcome).toBe("rolled-back");
    expect(res.failedRepoId).toBe("downstream");
    expect(rolledBack).toEqual(["downstream", "upstream"]);
  });

  it("verifies tampered Cross-Repo Merkle Bundle is rejected", async () => {
    const coordinator = new CrossRepoTransactionCoordinator();
    const res = await coordinator.execute([
      {
        repoId: "repo-a",
        repoPath: "/tmp/repo-a",
        async prepare() {
          return {
            branchName: "saga/a",
            commitSha: "sha-a",
            contractPayload: { ok: true },
            testDigest: "td-a",
            authorId: "author-a",
            verifierId: "verifier-a",
            passed: true,
            strongVerified: true,
            strongChecksExpected: true,
            costMicroUsd: 500n,
            summary: "clean",
          };
        },
        async commit() {
          return { mergedCommitSha: "merged-a", targetBranch: "main" };
        },
        async rollback() {},
      },
    ]);

    expect(res.outcome).toBe("committed");
    expect(res.merkleBundle).toBeDefined();
    if (res.merkleBundle !== undefined) {
      expect(verifyCrossRepoMerkleBundle(res.merkleBundle)).toBe(true);
      const tampered = { ...res.merkleBundle, merkleRoot: "0".repeat(64) };
      expect(verifyCrossRepoMerkleBundle(tampered)).toBe(false);
    }
  });
});

describe("Phase 2 Invention #7: LiveSwarmFederationNode Auth Guard", () => {
  it("rejects tampered HMAC signatures with HTTP 401", async () => {
    const secret = createFederationSecret();
    const node = new LiveSwarmFederationNode({
      clusterId: "auth-guard-cluster",
      bearerToken: secret,
      getLocalMetrics: () => ({
        totalNodes: 10,
        activeNodes: 2,
        completedNodes: 8,
        budgetSpentMicroUsd: 100n,
        budgetCapMicroUsd: 1_000n,
        merkleRoots: [],
      }),
    });

    try {
      const url = await node.start();
      const badSigRes = await fetch(`${url}/v1/federation/health`, {
        headers: {
          authorization: `Bearer ${secret}`,
          "x-omega-fed-ts": String(Date.now()),
          "x-omega-fed-sig": "f".repeat(64),
        },
      });
      expect(badSigRes.status).toBe(401);
    } finally {
      await node.stop();
    }
  });
});

describe("Phase 2 Zero-Mock Real-Work Proofs (3-Repo Git SAGA + 3-Cluster HTTP Federation)", () => {
  it(
    "executes 3-repo Git atomic commit/rollback and 3-cluster HTTP federation with failover",
    async () => {
      const report = await runCrossRepoAndFederationProof();

      expect(report.crossRepoSaga.reposCount).toBe(3);
      expect(report.crossRepoSaga.greenSagaOutcome).toBe("committed");
      expect(report.crossRepoSaga.greenWaveCount).toBe(3);
      expect(report.crossRepoSaga.greenMerkleVerified).toBe(true);
      expect(Object.keys(report.crossRepoSaga.committedShas).sort()).toEqual([
        "api-sdk",
        "backend-svc",
        "web-app",
      ]);
      expect(report.crossRepoSaga.rollbackSagaOutcome).toBe("rolled-back");
      expect(report.crossRepoSaga.rolledBackRepoIds).toContain("api-sdk");
      expect(report.crossRepoSaga.rolledBackRepoIds).toContain("backend-svc");
      expect(report.crossRepoSaga.mainHeadsPreservedAfterRollback).toBe(true);
      expect(report.crossRepoSaga.stagingBranchesCleanedAfterRollback).toBe(true);

      expect(report.federation.clustersBooted).toBe(3);
      expect(report.federation.unauthorizedRejected401).toBe(true);
      expect(report.federation.forbiddenEscalationRejected403).toBe(true);
      expect(report.federation.aggregatedNodes).toBe(report.federation.expectedNodes);
      expect(report.federation.aggregatedNodes).toBeGreaterThanOrEqual(1_000);
      expect(report.federation.merkleRootsCollected).toBe(3);
      expect(report.federation.remoteDelegationAccepted).toBe(true);
      expect(report.federation.failoverAfterPeerCrashSucceeded).toBe(true);
      expect(report.federation.quarantinedPeerIds).toContain("cluster-eu-gvisor");
      expect(report.federation.failoverExecutedByCluster).toBe("cluster-local-apple");
      expect(report.federation.globalHaltPropagatedAllLive).toBe(true);
      expect(report.allPassed).toBe(true);
    },
    30_000,
  );
});
