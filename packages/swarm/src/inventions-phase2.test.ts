import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CrossRepoTransactionCoordinator,
  createGitRepoSagaParticipant,
  planCrossRepoWaves,
  runGitCommand,
  verifyCrossRepoMerkleBundle,
  type CrossRepoMerkleBundle,
  type CrossRepoParticipant,
} from "./inventions/cross-repo-saga.js";
import {
  createFederationSecret,
  LiveSwarmFederationNode,
  signFederationRequest,
} from "./inventions/federation.js";
import { CapabilityTokenBroker, MerkleProofEnvelope } from "./inventions/merkle-proof.js";
import { runCrossRepoAndFederationProof } from "./inventions/phase2-proof.js";

async function initTempRepo(dir: string, file: string, content: string): Promise<string> {
  await runGitCommand(dir, ["init", "-b", "main"]);
  await writeFile(join(dir, file), content, "utf8");
  await runGitCommand(dir, ["add", "-A"]);
  await runGitCommand(dir, ["commit", "-m", "chore: init"]);
  return runGitCommand(dir, ["rev-parse", "main"]);
}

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
    expect(() => planCrossRepoWaves([])).toThrow(/at least one/u);
    expect(() =>
      planCrossRepoWaves([
        { ...mk("dup-a"), repoPath: "/tmp/same-repo" },
        { ...mk("dup-b"), repoPath: "/tmp/same-repo" },
      ]),
    ).toThrow(/duplicate repository path/u);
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
            commitSha: "aaa1111",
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
          return { mergedCommitSha: "aaa2222", targetBranch: "main" };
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
            commitSha: "bbb1111",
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
          return { mergedCommitSha: "bbb2222", targetBranch: "main" };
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

  it("reports rollback-failed honestly when any participant rollback throws", async () => {
    const coordinator = new CrossRepoTransactionCoordinator();
    const res = await coordinator.execute([
      {
        repoId: "repo-1",
        repoPath: "/tmp/rb-fail-1",
        async prepare() {
          return {
            branchName: "saga/1",
            commitSha: "1111111",
            contractPayload: { v: 1 },
            testDigest: "t1",
            authorId: "a1",
            verifierId: "v1",
            passed: true,
            strongVerified: true,
            strongChecksExpected: true,
            costMicroUsd: 100n,
            summary: "ok",
          };
        },
        async commit() {
          return { mergedCommitSha: "2222222", targetBranch: "main" };
        },
        async rollback() {
          throw new Error("cas ref rollback conflicted");
        },
      },
      {
        repoId: "repo-2",
        repoPath: "/tmp/rb-fail-2",
        dependsOn: ["repo-1"],
        async prepare() {
          throw new Error("prepare blew up");
        },
        async commit() {
          return { mergedCommitSha: "3333333", targetBranch: "main" };
        },
        async rollback() {},
      },
    ]);

    expect(res.outcome).toBe("rollback-failed");
    expect(res.rollbackErrors.length).toBe(1);
    expect(res.rollbackErrors[0]?.repoId).toBe("repo-1");
  });

  it("preserves dirty files across SAGA commit/rollback and cleans thrown prepares", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-saga-dirty-"));
    try {
      const repoA = join(root, "repo-a");
      const repoB = join(root, "repo-b");
      const { mkdir } = await import("node:fs/promises");
      await Promise.all([mkdir(repoA, { recursive: true }), mkdir(repoB, { recursive: true })]);

      await initTempRepo(repoA, "app.mjs", "export const V = 1;\n");
      await writeFile(join(repoA, "user-work.txt"), "initial\n", "utf8");
      await runGitCommand(repoA, ["add", "user-work.txt"]);
      await runGitCommand(repoA, ["commit", "-m", "add user-work"]);

      await initTempRepo(repoB, "web.mjs", "export const W = 1;\n");

      // Create uncommitted tracked modification + untracked local secret in repoA.
      await writeFile(join(repoA, "user-work.txt"), "USER_UNSTAGED_EDIT\n", "utf8");
      await writeFile(join(repoA, "untracked-secret.env"), "SECRET=keep-me\n", "utf8");

      const coordinator = new CrossRepoTransactionCoordinator({
        signingKey: "dirty-repo-saga-signing-key-32bytes!",
      });

      // 1. SAGA commit preserves dirty tracked edits & untracked files untouched/uncommitted.
      const commitRes = await coordinator.execute([
        createGitRepoSagaParticipant({
          repoId: "repo-a",
          repoPath: repoA,
          authorId: "author-a",
          verifierId: "verifier-a",
          async applyAndVerify({ repoPath }) {
            await writeFile(join(repoPath, "app.mjs"), "export const V = 2;\n", "utf8");
            return {
              commitMessage: "feat: v2",
              contractPayload: { v: 2 },
              testDigest: "ok-a",
              passed: true,
              strongVerified: true,
              strongChecksExpected: true,
              costMicroUsd: 1_000n,
              summary: "v2 ok",
            };
          },
        }),
      ]);

      expect(commitRes.outcome).toBe("committed");
      expect(await readFile(join(repoA, "app.mjs"), "utf8")).toBe("export const V = 2;\n");
      expect(await readFile(join(repoA, "user-work.txt"), "utf8")).toBe("USER_UNSTAGED_EDIT\n");
      expect(await readFile(join(repoA, "untracked-secret.env"), "utf8")).toBe("SECRET=keep-me\n");
      const committedFiles = await runGitCommand(repoA, ["ls-tree", "-r", "--name-only", "main"]);
      expect(committedFiles).not.toContain("untracked-secret.env");

      // 2. Thrown prepare in repoB triggers rollback of BOTH repos without touching dirty files.
      const headABefore = await runGitCommand(repoA, ["rev-parse", "main"]);
      const headBBefore = await runGitCommand(repoB, ["rev-parse", "main"]);
      const failRes = await coordinator.execute([
        createGitRepoSagaParticipant({
          repoId: "repo-a",
          repoPath: repoA,
          authorId: "author-a",
          verifierId: "verifier-a",
          async applyAndVerify({ repoPath }) {
            await writeFile(join(repoPath, "app.mjs"), "export const V = 3;\n", "utf8");
            return {
              commitMessage: "feat: v3",
              contractPayload: { v: 3 },
              testDigest: "ok-a3",
              passed: true,
              strongVerified: true,
              strongChecksExpected: true,
              costMicroUsd: 1_000n,
              summary: "v3 prepared",
            };
          },
        }),
        createGitRepoSagaParticipant({
          repoId: "repo-b",
          repoPath: repoB,
          dependsOn: ["repo-a"],
          authorId: "author-b",
          verifierId: "verifier-b",
          async applyAndVerify({ repoPath }) {
            await writeFile(join(repoPath, "partial.mjs"), "broken\n", "utf8");
            throw new Error("mid-prepare crash");
          },
        }),
      ]);

      expect(failRes.outcome).toBe("rolled-back");
      expect(failRes.rolledBackRepoIds).toContain("repo-b");
      expect(failRes.rolledBackRepoIds).toContain("repo-a");
      expect(await runGitCommand(repoA, ["rev-parse", "main"])).toBe(headABefore);
      expect(await runGitCommand(repoB, ["rev-parse", "main"])).toBe(headBBefore);
      expect(await readFile(join(repoA, "user-work.txt"), "utf8")).toBe("USER_UNSTAGED_EDIT\n");
      expect(await readFile(join(repoA, "untracked-secret.env"), "utf8")).toBe("SECRET=keep-me\n");
      expect(await runGitCommand(repoA, ["branch", "--list", "saga/*"])).toBe("");
      expect(await runGitCommand(repoB, ["branch", "--list", "saga/*"])).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("verifies bundle signatures, rejects forgeries, and accepts JSON wire strings", async () => {
    const signingKey = "xrepo-bundle-signing-key-32bytes!";
    const coordinator = new CrossRepoTransactionCoordinator({ signingKey });
    const res = await coordinator.execute([
      {
        repoId: "repo-a",
        repoPath: "/tmp/bundle-repo-a",
        async prepare() {
          return {
            branchName: "saga/a",
            commitSha: "aaaaaaa",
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
          return { mergedCommitSha: "bbbbbbb", targetBranch: "main" };
        },
        async rollback() {},
      },
    ]);

    expect(res.outcome).toBe("committed");
    expect(res.merkleBundle).toBeDefined();
    if (res.merkleBundle !== undefined) {
      expect(verifyCrossRepoMerkleBundle(res.merkleBundle, signingKey)).toBe(true);
      expect(
        verifyCrossRepoMerkleBundle(res.merkleBundle, "wrong-signing-key-32bytes-minimum"),
      ).toBe(false);

      // JSON round-trip (bigint -> decimal string as sent over MCP) must still verify.
      const wireJson = JSON.stringify(res.merkleBundle, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v,
      );
      const wireBundle = JSON.parse(wireJson) as CrossRepoMerkleBundle;
      expect(verifyCrossRepoMerkleBundle(wireBundle, signingKey)).toBe(true);

      // Forged bundle with failed receipt + claimed acceptedForMerge=true MUST fail.
      const failedReceipt = {
        receiptId: "forged-1",
        nodeId: "repo-a",
        authorId: "author-a",
        verifierId: "verifier-a",
        passed: false,
        strongVerified: false,
        strongChecksExpected: true,
        diffDigest: "d1",
        testDigest: "t1",
        costMicroUsd: 0n,
        summary: "failed",
      };
      const forgedEnv = MerkleProofEnvelope.build("saga-forged", [failedReceipt]);
      const forgedCard = {
        ...forgedEnv.sealProofCard({ signingKey }),
        acceptedForMerge: true,
      };
      const forgedBundle: CrossRepoMerkleBundle = {
        sagaId: "saga-forged",
        merkleRoot: forgedEnv.merkleRoot,
        leafCount: 1,
        proofCard: forgedCard,
        proofsByRepo: { "repo-a": forgedEnv.generateInclusionProof(0) },
        receiptsByRepo: { "repo-a": failedReceipt },
      };
      expect(verifyCrossRepoMerkleBundle(forgedBundle)).toBe(false);
      expect(verifyCrossRepoMerkleBundle(forgedBundle, signingKey)).toBe(false);

      // Mismatched repoId !== receipt.nodeId MUST fail.
      const proofA = res.merkleBundle.proofsByRepo["repo-a"];
      const receiptA = res.merkleBundle.receiptsByRepo["repo-a"];
      if (proofA !== undefined && receiptA !== undefined) {
        const badBinding: CrossRepoMerkleBundle = {
          ...res.merkleBundle,
          proofsByRepo: { "other-repo": proofA },
          receiptsByRepo: { "other-repo": receiptA },
        };
        expect(verifyCrossRepoMerkleBundle(badBinding, signingKey)).toBe(false);
      }
    }
  });
});

describe("Phase 2 Invention #7: LiveSwarmFederationNode Security & Reliability", () => {
  it("rejects GET // with 400 without crashing and blocks nonce replays with 401", async () => {
    const bearer = createFederationSecret();
    const hmac = createFederationSecret();
    const node = new LiveSwarmFederationNode({
      clusterId: "auth-guard-cluster",
      bearerToken: bearer,
      hmacSecret: hmac,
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

      // Protocol-relative URL must return 400 and keep server alive.
      const malformedRes = await fetch(`${url}//evil`);
      expect(malformedRes.status).toBe(400);

      // Bad signature rejected with 401.
      const badSigRes = await fetch(`${url}/v1/federation/health`, {
        headers: {
          authorization: `Bearer ${bearer}`,
          "x-omega-fed-ts": String(Date.now()),
          "x-omega-fed-nonce": "0123456789abcdef0123456789abcdef",
          "x-omega-fed-sig": "f".repeat(64),
        },
      });
      expect(badSigRes.status).toBe(401);

      // Valid signed request succeeds once, then exact replay with same nonce returns 401.
      const ts = String(Date.now());
      const nonce = "abcdef0123456789abcdef0123456789";
      const sig = signFederationRequest(hmac, "GET", "/v1/federation/health", ts, "", nonce);
      const signedHeaders = {
        authorization: `Bearer ${bearer}`,
        "x-omega-fed-ts": ts,
        "x-omega-fed-nonce": nonce,
        "x-omega-fed-sig": sig,
      };
      const firstRes = await fetch(`${url}/v1/federation/health`, { headers: signedHeaders });
      expect(firstRes.status).toBe(200);
      const replayRes = await fetch(`${url}/v1/federation/health`, { headers: signedHeaders });
      expect(replayRes.status).toBe(401);
    } finally {
      await node.stop();
    }
  });

  it("delivers halt to quarantined peers on local throw and blocks SSRF redirects", async () => {
    const tokA = createFederationSecret();
    const hmacA = createFederationSecret();
    const tokB = createFederationSecret();
    const hmacB = createFederationSecret();
    const broker = new CapabilityTokenBroker({ signingKey: "fed-test-cap-key-32bytes-minimum!" });

    const metrics = () => ({
      totalNodes: 5,
      activeNodes: 1,
      completedNodes: 4,
      budgetSpentMicroUsd: 0n,
      budgetCapMicroUsd: 1_000n,
      merkleRoots: [],
    });

    const nodeA = new LiveSwarmFederationNode({
      clusterId: "cluster-a",
      bearerToken: tokA,
      hmacSecret: hmacA,
      capabilityBroker: broker,
      getLocalMetrics: metrics,
      onLocalHalt: () => {
        throw new Error("simulated disk full during local halt");
      },
    });
    const nodeB = new LiveSwarmFederationNode({
      clusterId: "cluster-b",
      bearerToken: tokB,
      hmacSecret: hmacB,
      capabilityBroker: broker,
      getLocalMetrics: metrics,
      onDelegateTask: async () => {
        throw new Error("transient failure to quarantine peer");
      },
    });

    // Redirecting server to verify SSRF 3xx blocking on joinPeer.
    const redirectServer = createServer((_req, res) => {
      res.writeHead(307, { location: "http://127.0.0.1:1/internal" });
      res.end();
    });

    try {
      const [urlA, urlB] = await Promise.all([nodeA.start(), nodeB.start()]);
      await new Promise<void>((r) => redirectServer.listen(0, "127.0.0.1", r));
      const redirectAddr = redirectServer.address();
      const redirectPort =
        redirectAddr !== null && typeof redirectAddr === "object" ? redirectAddr.port : 0;

      await expect(nodeA.joinPeer(`http://127.0.0.1:${redirectPort}`, tokB)).rejects.toThrow(
        /redirect blocked/u,
      );
      await expect(nodeA.joinPeer("http://remote.example.com:8080", tokB)).rejects.toThrow(
        /requires https/u,
      );

      await nodeA.joinPeer(urlB, tokB, { hmacSecret: hmacB });

      // Trigger a 500 on nodeB to put cluster-b into quarantine.
      const cap = broker.mintToken({
        swarmId: "sw-1",
        nodeId: "lead",
        leasedSymbols: [],
        drivePrefixes: ["/drive"],
        allowedTools: ["run"],
        maxBudgetMicroUsd: 500n,
        maxDepth: 1,
      });
      await expect(
        nodeA.delegateToHealthyPeer(
          {
            taskId: "t-quarantine",
            capabilityToken: cap.encoded,
            toolName: "run",
            estimatedCostMicroUsd: 10n,
            payload: {},
          },
          "cluster-b",
        ),
      ).rejects.toThrow();
      expect(nodeA.listPeers().find((p) => p.peerId === "cluster-b")?.quarantined).toBe(true);

      // Even though cluster-b is quarantined AND nodeA.onLocalHalt throws, halt MUST reach nodeB!
      const halt = await nodeA.broadcastGlobalHalt("emergency-stop");
      expect(halt.propagatedPeers).toContain("cluster-b");
      expect(nodeB.isHalted()).toBe(true);

      // Halted nodeA MUST block outbound delegation.
      await expect(
        nodeA.delegateToHealthyPeer({
          taskId: "t-after-halt",
          capabilityToken: cap.encoded,
          toolName: "run",
          estimatedCostMicroUsd: 10n,
          payload: {},
        }),
      ).rejects.toThrow(/halted/u);
    } finally {
      await Promise.all([
        nodeA.stop(),
        nodeB.stop(),
        new Promise<void>((r) => redirectServer.close(() => r())),
      ]);
    }
  });
});

describe("Phase 2 Zero-Mock Real-Work Proofs (3-Repo Git SAGA + 3-Cluster HTTP Federation)", () => {
  it("executes 3-repo Git atomic commit/rollback and 3-cluster HTTP federation with failover", async () => {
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
  }, 30_000);
});
