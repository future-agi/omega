import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FractalSwarmEngine } from "../fractal-engine.js";
import {
  CrossRepoTransactionCoordinator,
  createGitRepoSagaParticipant,
  runGitCommand,
  verifyCrossRepoMerkleBundle,
  type CrossRepoSagaOutcome,
} from "./cross-repo-saga.js";
import {
  createFederationSecret,
  LiveSwarmFederationNode,
  type LocalClusterMetrics,
} from "./federation.js";
import { CapabilityTokenBroker } from "./merkle-proof.js";
import { sha256Hex } from "./own-fields.js";

const execFileAsync = promisify(execFile);

/**
 * Zero-mock end-to-end proof harness for Phase 2 Inventions #6 (Cross-Repo Atomic SAGA)
 * and #7 (Live Multi-Cluster HTTP Swarm-of-Swarms Federation), exported for both Vitest
 * and `bench/run-benchmarks.mjs`.
 */

export interface CrossRepoSagaProofSummary {
  readonly reposCount: number;
  readonly greenSagaOutcome: CrossRepoSagaOutcome;
  readonly greenWaveCount: number;
  readonly greenMerkleRoot: string;
  readonly greenMerkleVerified: boolean;
  readonly committedShas: Readonly<Record<string, string>>;
  readonly rollbackSagaOutcome: CrossRepoSagaOutcome;
  readonly rolledBackRepoIds: readonly string[];
  readonly mainHeadsPreservedAfterRollback: boolean;
  readonly stagingBranchesCleanedAfterRollback: boolean;
  readonly durationMs: number;
}

export interface LiveFederationProofSummary {
  readonly clustersBooted: number;
  readonly unauthorizedRejected401: boolean;
  readonly forbiddenEscalationRejected403: boolean;
  readonly aggregatedNodes: number;
  readonly expectedNodes: number;
  readonly aggregatedBudgetCapMicroUsd: string;
  readonly merkleRootsCollected: number;
  readonly remoteDelegationAccepted: boolean;
  readonly failoverAfterPeerCrashSucceeded: boolean;
  readonly quarantinedPeerIds: readonly string[];
  readonly failoverExecutedByCluster: string;
  readonly globalHaltPropagatedAllLive: boolean;
  readonly durationMs: number;
}

export interface Phase2ProofReport {
  readonly allPassed: boolean;
  readonly crossRepoSaga: CrossRepoSagaProofSummary;
  readonly federation: LiveFederationProofSummary;
}

async function initTempGitRepo(
  repoPath: string,
  initialFile: string,
  content: string,
): Promise<string> {
  await runGitCommand(repoPath, ["init", "-b", "main"]);
  await writeFile(join(repoPath, initialFile), content, "utf8");
  await runGitCommand(repoPath, ["add", "-A"]);
  await runGitCommand(repoPath, ["commit", "-m", "chore: initial commit"]);
  return runGitCommand(repoPath, ["rev-parse", "main"]);
}

async function runNodeTestFile(
  filePath: string,
): Promise<{ readonly passed: boolean; readonly digest: string }> {
  try {
    const { stdout } = await execFileAsync(process.execPath, ["--test", filePath]);
    return { passed: true, digest: sha256Hex(stdout) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { passed: false, digest: sha256Hex(msg) };
  }
}

async function executeRealThreeRepoSagaProof(): Promise<CrossRepoSagaProofSummary> {
  const start = performance.now();
  const rootDir = await mkdtemp(join(tmpdir(), "omega-p2-saga-"));

  try {
    const sdkDir = join(rootDir, "api-sdk");
    const svcDir = join(rootDir, "backend-svc");
    const webDir = join(rootDir, "web-app");

    const { mkdir } = await import("node:fs/promises");
    await Promise.all([
      mkdir(sdkDir, { recursive: true }),
      mkdir(svcDir, { recursive: true }),
      mkdir(webDir, { recursive: true }),
    ]);

    await initTempGitRepo(sdkDir, "contract.mjs", "export const API_VERSION = 1;\n");
    await initTempGitRepo(svcDir, "service.mjs", "export const SERVICE_VERSION = 1;\n");
    await initTempGitRepo(webDir, "app.mjs", "export const WEB_VERSION = 1;\n");

    const sagaSigningKey = "phase2-cross-repo-saga-signing-key-32b";
    const coordinator = new CrossRepoTransactionCoordinator({
      signingKey: sagaSigningKey,
    });

    // 1. Full GREEN 3-repo atomic prepare + commit with cross-repo SHA-256 contract pins.
    const greenSaga = await coordinator.execute([
      createGitRepoSagaParticipant({
        repoId: "api-sdk",
        repoPath: sdkDir,
        contractVersion: "v2",
        authorId: "worker-sdk",
        verifierId: "verifier-sdk",
        async applyAndVerify({ repoPath }) {
          const schema = { endpoint: "/v2/orders", fields: ["orderId", "amountMicroUsd"] };
          const schemaJson = JSON.stringify(schema);
          await writeFile(
            join(repoPath, "contract.mjs"),
            `export const API_VERSION = 2;\nexport const ORDER_SCHEMA = ${schemaJson};\n`,
            "utf8",
          );
          const sdkTestSrc = [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { API_VERSION } from "./contract.mjs";',
            'test("v2 sdk", () => { assert.equal(API_VERSION, 2); });',
            "",
          ].join("\n");
          await writeFile(join(repoPath, "contract.test.mjs"), sdkTestSrc, "utf8");
          const check = await runNodeTestFile(join(repoPath, "contract.test.mjs"));
          return {
            commitMessage: "feat(sdk): publish v2 order contract",
            contractPayload: schema,
            testDigest: check.digest,
            passed: check.passed,
            strongVerified: check.passed,
            strongChecksExpected: true,
            costMicroUsd: 15_000n,
            summary: "sdk v2 contract verified",
          };
        },
      }),
      createGitRepoSagaParticipant({
        repoId: "backend-svc",
        repoPath: svcDir,
        dependsOn: ["api-sdk"],
        contractVersion: "v2",
        authorId: "worker-svc",
        verifierId: "verifier-svc",
        async applyAndVerify({ repoPath, upstreamContractPins }) {
          const sdkPin = upstreamContractPins.get("api-sdk");
          if (sdkPin === undefined) {
            throw new Error("missing upstream api-sdk contract pin");
          }
          const svcSrc = [
            `export const SDK_PIN = ${JSON.stringify(sdkPin)};`,
            "export function createOrder(id, amt) {",
            "  return { id, amt, sdkPin: SDK_PIN };",
            "}",
            "",
          ].join("\n");
          await writeFile(join(repoPath, "service.mjs"), svcSrc, "utf8");
          const svcTestSrc = [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { createOrder, SDK_PIN } from "./service.mjs";',
            'test("service pins sdk", () => {',
            '  assert.equal(createOrder("o1", 500).sdkPin, SDK_PIN);',
            "});",
            "",
          ].join("\n");
          await writeFile(join(repoPath, "service.test.mjs"), svcTestSrc, "utf8");
          const check = await runNodeTestFile(join(repoPath, "service.test.mjs"));
          return {
            commitMessage: "feat(svc): implement v2 order handler pinned to sdk",
            contractPayload: { serviceRoute: "POST /v2/orders", sdkPin },
            testDigest: check.digest,
            passed: check.passed,
            strongVerified: check.passed,
            strongChecksExpected: true,
            costMicroUsd: 22_000n,
            summary: "backend service pinned and verified",
          };
        },
      }),
      createGitRepoSagaParticipant({
        repoId: "web-app",
        repoPath: webDir,
        dependsOn: ["api-sdk", "backend-svc"],
        contractVersion: "v2",
        authorId: "worker-web",
        verifierId: "verifier-web",
        async applyAndVerify({ repoPath, upstreamContractPins }) {
          const sdkPin = upstreamContractPins.get("api-sdk");
          const svcPin = upstreamContractPins.get("backend-svc");
          if (sdkPin === undefined || svcPin === undefined) {
            throw new Error("missing upstream contract pins in web-app");
          }
          await writeFile(
            join(repoPath, "app.mjs"),
            `export const PINS = ${JSON.stringify({ sdkPin, svcPin })};\n`,
            "utf8",
          );
          const webTestSrc = [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { PINS } from "./app.mjs";',
            'test("web pins sdk+svc", () => {',
            "  assert.ok(PINS.sdkPin.length === 64 && PINS.svcPin.length === 64);",
            "});",
            "",
          ].join("\n");
          await writeFile(join(repoPath, "app.test.mjs"), webTestSrc, "utf8");
          const check = await runNodeTestFile(join(repoPath, "app.test.mjs"));
          return {
            commitMessage: "feat(web): adopt v2 order endpoint",
            contractPayload: { uiRoute: "/orders", sdkPin, svcPin },
            testDigest: check.digest,
            passed: check.passed,
            strongVerified: check.passed,
            strongChecksExpected: true,
            costMicroUsd: 18_000n,
            summary: "web-app verified against sdk and backend pins",
          };
        },
      }),
    ]);

    const committedShas = Object.create(null) as Record<string, string>;
    for (const part of greenSaga.participants) {
      if (part.mergedCommitSha !== undefined) {
        committedShas[part.repoId] = part.mergedCommitSha;
      }
    }

    const preRollbackSdkHead = await runGitCommand(sdkDir, ["rev-parse", "main"]);
    const preRollbackSvcHead = await runGitCommand(svcDir, ["rev-parse", "main"]);
    const preRollbackWebHead = await runGitCommand(webDir, ["rev-parse", "main"]);

    // 2. Intentional downstream web-app failure triggers automatic rollback of upstream repos.
    const rollbackSaga = await coordinator.execute([
      createGitRepoSagaParticipant({
        repoId: "api-sdk",
        repoPath: sdkDir,
        contractVersion: "v3",
        authorId: "worker-sdk-v3",
        verifierId: "verifier-sdk-v3",
        async applyAndVerify({ repoPath }) {
          await writeFile(
            join(repoPath, "contract.mjs"),
            "export const API_VERSION = 3;\n",
            "utf8",
          );
          return {
            commitMessage: "feat(sdk): breaking v3 candidate",
            contractPayload: { version: 3 },
            testDigest: sha256Hex("sdk-v3-pass"),
            passed: true,
            strongVerified: true,
            strongChecksExpected: true,
            costMicroUsd: 10_000n,
            summary: "sdk v3 prepared",
          };
        },
      }),
      createGitRepoSagaParticipant({
        repoId: "backend-svc",
        repoPath: svcDir,
        dependsOn: ["api-sdk"],
        contractVersion: "v3",
        authorId: "worker-svc-v3",
        verifierId: "verifier-svc-v3",
        async applyAndVerify({ repoPath }) {
          await writeFile(
            join(repoPath, "service.mjs"),
            "export const SERVICE_VERSION = 3;\n",
            "utf8",
          );
          return {
            commitMessage: "feat(svc): breaking v3 candidate",
            contractPayload: { version: 3 },
            testDigest: sha256Hex("svc-v3-pass"),
            passed: true,
            strongVerified: true,
            strongChecksExpected: true,
            costMicroUsd: 12_000n,
            summary: "svc v3 prepared",
          };
        },
      }),
      createGitRepoSagaParticipant({
        repoId: "web-app",
        repoPath: webDir,
        dependsOn: ["api-sdk", "backend-svc"],
        contractVersion: "v3",
        authorId: "worker-web-v3",
        verifierId: "verifier-web-v3",
        async applyAndVerify({ repoPath }) {
          const brokenTestSrc = [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'test("v3 breaking regression", () => { assert.equal(1, 2); });',
            "",
          ].join("\n");
          await writeFile(join(repoPath, "broken.test.mjs"), brokenTestSrc, "utf8");
          const check = await runNodeTestFile(join(repoPath, "broken.test.mjs"));
          return {
            commitMessage: "feat(web): v3 incompatible ui",
            contractPayload: { version: 3 },
            testDigest: check.digest,
            passed: check.passed,
            strongVerified: false,
            strongChecksExpected: true,
            costMicroUsd: 9_000n,
            summary: "web-app v3 failed real node:test",
          };
        },
      }),
    ]);

    const postRollbackSdkHead = await runGitCommand(sdkDir, ["rev-parse", "main"]);
    const postRollbackSvcHead = await runGitCommand(svcDir, ["rev-parse", "main"]);
    const postRollbackWebHead = await runGitCommand(webDir, ["rev-parse", "main"]);
    const mainHeadsPreservedAfterRollback =
      postRollbackSdkHead === preRollbackSdkHead &&
      postRollbackSvcHead === preRollbackSvcHead &&
      postRollbackWebHead === preRollbackWebHead;

    const branches = await Promise.all([
      runGitCommand(sdkDir, ["branch", "--list", "saga/*"]),
      runGitCommand(svcDir, ["branch", "--list", "saga/*"]),
      runGitCommand(webDir, ["branch", "--list", "saga/*"]),
    ]);
    const stagingBranchesCleanedAfterRollback = branches.every((out) => out === "");

    const greenMerkleVerified =
      greenSaga.merkleBundle !== undefined &&
      verifyCrossRepoMerkleBundle(greenSaga.merkleBundle, sagaSigningKey);

    return {
      reposCount: 3,
      greenSagaOutcome: greenSaga.outcome,
      greenWaveCount: greenSaga.waves.length,
      greenMerkleRoot: greenSaga.merkleBundle?.merkleRoot ?? "",
      greenMerkleVerified,
      committedShas,
      rollbackSagaOutcome: rollbackSaga.outcome,
      rolledBackRepoIds: rollbackSaga.rolledBackRepoIds,
      mainHeadsPreservedAfterRollback,
      stagingBranchesCleanedAfterRollback,
      durationMs: Number((performance.now() - start).toFixed(2)),
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

async function executeRealThreeClusterFederationProof(): Promise<LiveFederationProofSummary> {
  const start = performance.now();
  const sharedBroker = new CapabilityTokenBroker({
    signingKey: "federation-phase2-capability-key-32b!",
  });

  const buildClusterEngine = (
    label: string,
    targetNodes: number,
    budgetCapMicroUsd: bigint,
  ): {
    readonly engine: FractalSwarmEngine;
    readonly swarmId: string;
    readonly metrics: () => LocalClusterMetrics;
  } => {
    const engine = new FractalSwarmEngine();
    const swarm = engine.createSwarm({ label, objective: `run ${label}`, budgetCapMicroUsd });
    engine.scale(swarm.id, targetNodes);
    const rootHash = sha256Hex({ label, swarmId: swarm.id, targetNodes });
    return {
      engine,
      swarmId: swarm.id,
      metrics: () => {
        const root = engine.getRootRollup(swarm.id);
        const budgetSummary = engine.budget.getTreeSummary(swarm.rootNodeId);
        return {
          totalNodes: root.totalNodes,
          activeNodes: root.rollup.activeDescendants,
          completedNodes: root.rollup.completedDescendants,
          budgetSpentMicroUsd: budgetSummary.totalSpentMicroUsd,
          budgetCapMicroUsd,
          merkleRoots: [rootHash],
        };
      },
    };
  };

  const c1 = buildClusterEngine("cluster-us-arm64", 250, 2_000_000n);
  const c2 = buildClusterEngine("cluster-eu-gvisor", 400, 3_000_000n);
  const c3 = buildClusterEngine("cluster-local-apple", 350, 5_000_000n);

  const tok1 = createFederationSecret();
  const tok2 = createFederationSecret();
  const tok3 = createFederationSecret();
  const hmac1 = createFederationSecret();
  const hmac2 = createFederationSecret();
  const hmac3 = createFederationSecret();

  const node1 = new LiveSwarmFederationNode({
    clusterId: "cluster-us-arm64",
    region: "us-west-2",
    arch: "arm64",
    bearerToken: tok1,
    hmacSecret: hmac1,
    peerTimeoutMs: 1_500,
    capabilityBroker: sharedBroker,
    getLocalMetrics: c1.metrics,
    onDelegateTask: async (req) => ({
      executedBy: "cluster-us-arm64",
      taskId: req.taskId,
      toolName: req.toolName,
    }),
    onLocalHalt: (reason) => {
      c1.engine.halt(c1.swarmId, reason);
    },
  });
  const node2 = new LiveSwarmFederationNode({
    clusterId: "cluster-eu-gvisor",
    region: "eu-central-1",
    arch: "amd64",
    bearerToken: tok2,
    hmacSecret: hmac2,
    peerTimeoutMs: 1_500,
    capabilityBroker: sharedBroker,
    getLocalMetrics: c2.metrics,
    onDelegateTask: async (req) => ({
      executedBy: "cluster-eu-gvisor",
      taskId: req.taskId,
      toolName: req.toolName,
    }),
    onLocalHalt: (reason) => {
      c2.engine.halt(c2.swarmId, reason);
    },
  });
  const node3 = new LiveSwarmFederationNode({
    clusterId: "cluster-local-apple",
    region: "apple-silicon",
    arch: "arm64",
    bearerToken: tok3,
    hmacSecret: hmac3,
    peerTimeoutMs: 1_500,
    capabilityBroker: sharedBroker,
    getLocalMetrics: c3.metrics,
    onDelegateTask: async (req) => ({
      executedBy: "cluster-local-apple",
      taskId: req.taskId,
      toolName: req.toolName,
    }),
    onLocalHalt: (reason) => {
      c3.engine.halt(c3.swarmId, reason);
    },
  });

  try {
    const [url1, url2, url3] = await Promise.all([node1.start(), node2.start(), node3.start()]);

    // Verify unauthorized request returns HTTP 401.
    const unauthRes = await fetch(`${url1}/v1/federation/rollup`);
    const unauthorizedRejected401 = unauthRes.status === 401;

    await node1.joinPeer(url2, tok2, { hmacSecret: hmac2 });
    await node1.joinPeer(url3, tok3, { hmacSecret: hmac3 });
    await node2.joinPeer(url3, tok3, { hmacSecret: hmac3 });

    const rollup = await node1.getFederatedRollup();
    const expectedNodes =
      c1.metrics().totalNodes + c2.metrics().totalNodes + c3.metrics().totalNodes;

    // Mint valid capability token for remote cross-cluster delegation.
    const capToken = sharedBroker.mintToken({
      swarmId: c1.swarmId,
      nodeId: "lead-us",
      leasedSymbols: ["src/worker.ts#run"],
      drivePrefixes: ["/swarm-drive/federated"],
      allowedTools: ["run_verified_step"],
      maxBudgetMicroUsd: 500_000n,
      maxDepth: 2,
    });

    const delegated = await node1.delegateToHealthyPeer(
      {
        taskId: "fed-task-1",
        capabilityToken: capToken.encoded,
        toolName: "run_verified_step",
        estimatedCostMicroUsd: 50_000n,
        payload: { shard: 1 },
      },
      "cluster-eu-gvisor",
    );
    const remoteDelegationAccepted =
      delegated.result.accepted && delegated.result.clusterId === "cluster-eu-gvisor";

    // Verify unauthorized tool escalation returns 403 fail-closed.
    let forbiddenEscalationRejected403 = false;
    try {
      await node1.delegateToHealthyPeer(
        {
          taskId: "fed-task-evil",
          capabilityToken: capToken.encoded,
          toolName: "delete_production_cluster",
          estimatedCostMicroUsd: 10_000n,
          payload: {},
        },
        "cluster-eu-gvisor",
      );
    } catch (err) {
      forbiddenEscalationRejected403 =
        err instanceof Error && err.message.includes("rejected delegation (403)");
    }

    // Crash Peer #2 and prove automatic quarantine + failover delegation to live Peer #3.
    await node2.stop();
    const failover = await node1.delegateToHealthyPeer(
      {
        taskId: "fed-task-failover",
        capabilityToken: capToken.encoded,
        toolName: "run_verified_step",
        estimatedCostMicroUsd: 40_000n,
        payload: { retry: true },
      },
      "cluster-eu-gvisor",
    );
    const postCrashRollup = await node1.getFederatedRollup();

    // Global emergency halt broadcast across remaining live clusters.
    const haltRes = await node1.broadcastGlobalHalt("phase2-emergency-drill");
    const globalHaltPropagatedAllLive =
      haltRes.halted &&
      node1.isHalted() &&
      node3.isHalted() &&
      haltRes.propagatedPeers.includes("cluster-local-apple");

    return {
      clustersBooted: 3,
      unauthorizedRejected401,
      forbiddenEscalationRejected403,
      aggregatedNodes: rollup.totalNodes,
      expectedNodes,
      aggregatedBudgetCapMicroUsd: rollup.budgetCapMicroUsd,
      merkleRootsCollected: rollup.merkleRoots.length,
      remoteDelegationAccepted,
      failoverAfterPeerCrashSucceeded:
        failover.result.accepted &&
        failover.failedOverFrom.includes("cluster-eu-gvisor") &&
        failover.result.clusterId === "cluster-local-apple",
      quarantinedPeerIds: postCrashRollup.quarantinedPeers,
      failoverExecutedByCluster: failover.result.clusterId,
      globalHaltPropagatedAllLive,
      durationMs: Number((performance.now() - start).toFixed(2)),
    };
  } finally {
    await Promise.all([node1.stop(), node2.stop(), node3.stop()]);
  }
}

/**
 * Run both zero-mock Phase 2 real-work proofs (3-repo Git SAGA + 3-cluster HTTP Federation).
 */
export async function runCrossRepoAndFederationProof(): Promise<Phase2ProofReport> {
  const crossRepoSaga = await executeRealThreeRepoSagaProof();
  const federation = await executeRealThreeClusterFederationProof();

  const allPassed =
    crossRepoSaga.greenSagaOutcome === "committed" &&
    crossRepoSaga.greenMerkleVerified &&
    crossRepoSaga.rollbackSagaOutcome === "rolled-back" &&
    crossRepoSaga.mainHeadsPreservedAfterRollback &&
    crossRepoSaga.stagingBranchesCleanedAfterRollback &&
    federation.unauthorizedRejected401 &&
    federation.forbiddenEscalationRejected403 &&
    federation.aggregatedNodes === federation.expectedNodes &&
    federation.merkleRootsCollected === 3 &&
    federation.remoteDelegationAccepted &&
    federation.failoverAfterPeerCrashSucceeded &&
    federation.quarantinedPeerIds.includes("cluster-eu-gvisor") &&
    federation.globalHaltPropagatedAllLive;

  return {
    allPassed,
    crossRepoSaga,
    federation,
  };
}
