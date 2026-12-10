import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  TERMINAL_BENCH_RELEASE_LIVE_OBSERVATIONS_KIND,
  TERMINAL_BENCH_RELEASE_PROVIDER_OPERATIONS_KIND,
  TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND,
  TERMINAL_BENCH_RELEASE_TOOL_OPERATIONS_KIND,
  terminalBenchReleaseTaskBindingSha256,
  terminalBenchReleaseTaskRuntimeBinding,
  validateTerminalBenchRuntimeLimitsWitness,
  validateTerminalBenchRuntimeRouteWitness,
} from "./batch-drive.mjs";
import { defaultModelSandboxImage } from "./model-isolation.mjs";
import { RELEASE_EFFORT, RELEASE_MODEL } from "./release-model-policy.mjs";
import {
  TERMINAL_BENCH_RELEASE_IMAGE_LOCK_KIND,
  TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256,
  loadTerminalBenchReleaseImageLock,
} from "./terminal-bench-release-image-lock.mjs";
import { REAL_TEN_TRIAL_CANDIDATE_IDS } from "./terminal-bench-source-integrity.mjs";
import {
  TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256,
  TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
  TERMINAL_BENCH_RELEASE_SOURCE_FILES,
  TERMINAL_BENCH_RELEASE_SOURCE_TREES,
  TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES,
  checkTerminalBenchReleaseReceiptSchema,
  initializeTerminalBenchReleaseAuthority,
  terminalBenchReleasePromotionDecision,
  verifyTrustedTerminalBenchReleaseReceipt,
} from "./terminal-bench-release-gate.mjs";
import {
  directProviderOperationReceiptSha256,
} from "../../../../packages/cli/src/chat/tui/release-runtime-evidence.js";
import {
  createNonPromotableRuntimeConfigFixture,
  createNonPromotableRuntimeEvidenceFixture,
} from "./terminal-bench-release-runtime-evidence-fixture.mjs";

const HASH = "a".repeat(64);
const DEPLOY_HASH = "f".repeat(64);
const GIT_SHA = "b".repeat(40);
const TREE_SHA = "c".repeat(40);
const IMAGE_ID = `sha256:${"d".repeat(64)}`;
const CONTAINER_ID = "e".repeat(64);

function executableIdentity(name) {
  return {
    name,
    basename: name,
    pathSha256: HASH,
    sha256: HASH,
    size: 1,
    mode: 0o755,
    nodeScript: name === "pnpm",
  };
}

const TREE_SUMMARY = Object.freeze({
  treeSha256: HASH,
  fileCount: 1,
  directoryCount: 1,
  symlinkCount: 0,
  totalBytes: 1,
});

function schemaFixture(keyId = HASH) {
  const runtimeLimits = validateTerminalBenchRuntimeLimitsWitness(
    createNonPromotableRuntimeConfigFixture(HASH),
    { accountBindingSha256: HASH },
  );
  const runtimeRouteForTask = (taskId) => {
    const taskBindingSha256 = terminalBenchReleaseTaskBindingSha256({
      id: taskId,
      terminalBench: { contentSha256: HASH },
      fingerprints: { materialTaskSha256: HASH },
    });
    return {
      taskBindingSha256,
      runtimeRoute: validateTerminalBenchRuntimeRouteWitness(
        createNonPromotableRuntimeEvidenceFixture({
          accountBindingSha256: HASH,
          includeTerminalTool: false,
          taskId,
          taskBindingSha256,
        }),
        { accountBindingSha256: HASH, testOnly: true, taskId, taskBindingSha256 },
      ),
    };
  };
  const sourceFiles = Object.fromEntries(TERMINAL_BENCH_RELEASE_SOURCE_FILES.map((name) => [name, HASH]));
  sourceFiles["bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-governance.json"] =
    TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256;
  sourceFiles["bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-images.lock.json"] =
    TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256;
  sourceFiles["bench/harnesses/tui-real-simulation/pty-harness/model-sandbox.Dockerfile"] =
    TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256;
  const sourceTrees = Object.fromEntries(TERMINAL_BENCH_RELEASE_SOURCE_TREES.map((name) => [name, TREE_SHA]));
  const toolchain = Object.fromEntries(TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES.map((name) => [name, executableIdentity(name)]));
  const imageLock = loadTerminalBenchReleaseImageLock().lock;
  const receipt = {
    kind: "omega-terminal-bench-2-1-pty-release-gate/v1",
    status: "completed",
    run: {
      label: "schema-fixture",
      cleanCommittedGitSha: GIT_SHA,
      committedTreeSha: TREE_SHA,
      trialCount: 10,
      freshOnly: true,
      resume: "forbidden",
      testFixture: true,
    },
    sourceIntegrity: {
      lock: {
        file: "terminal-bench-2-1.lock.json",
        sha256: "3b6a5a2571df50cb9933e929a961e01ab62aef995ec61e031c73b116b8374a91",
      },
      releaseImageLock: {
        kind: TERMINAL_BENCH_RELEASE_IMAGE_LOCK_KIND,
        file: "terminal-bench-release-images.lock.json",
        sha256: TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256,
        taskCount: 10,
      },
      governance: {
        kind: "omega-terminal-bench-release-governance/v1",
        file: "terminal-bench-release-governance.json",
        sha256: TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256,
        generation: 1,
        keyId,
      },
      selected: REAL_TEN_TRIAL_CANDIDATE_IDS.map((sourceTaskId) => ({
        sourceTaskId,
        taskId: `terminal-bench-2-1-${sourceTaskId}`,
        contentSha256: HASH,
      })),
    },
    model: {
      backend: "openai",
      model: RELEASE_MODEL,
      effort: RELEASE_EFFORT,
      auth: { kind: "openai-chatgpt-oauth", accountBindingSha256: HASH, credentialSource: "stored" },
      tokenCap: "none",
      costCap: "none",
      harnessWallClockCap: "none",
      providerOperationDeadline: "none",
      runtimeTurnCap: "none-release-unbounded-sentinel",
      toolOperationDeadline: "none",
      noProgressWatchdog: "disabled",
      harnessContinuationPolicy: "disabled",
      officialTrialPolicy: "one fresh official trial per selected task",
      transportRetryPolicy: "gate-forced fresh non-pooled HTTP/1; zero low-level fetch retries; controller retries only internally proven pre-dispatch failures with receipt-bound physical attempts",
    },
    execution: {
      path: "pty-tui-batch-drive",
      runner: "batch-drive.mjs",
      officialGrader: "terminal-bench-2-1-tests/v1",
      modelSandboxPolicy: {
        dockerfile: "model-sandbox.Dockerfile",
        dockerfileSha256: TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
        requiredProvenance: "fresh-release-build-from-committed-dockerfile",
        preflight: {
          kind: "omega-terminal-bench-release-model-isolation-preflight/v1",
          imageId: IMAGE_ID,
          provenance: {
            kind: "omega-terminal-bench-release-model-sandbox-provenance/v1",
            dockerfileSha256: TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
            expectedTag: defaultModelSandboxImage({}),
            imageId: IMAGE_ID,
            architecture: "amd64",
            build: "fresh-buildx-no-cache-from-committed-dockerfile",
            dockerExecutableSha256: HASH,
          },
          canary: {
            ok: true,
            checks: [
              "workspace-read",
              "parent-traversal",
              "absolute-host-path",
              "find-root",
              "proc-environ",
              "ps-environ",
              "subprocess-read",
            ],
          },
        },
      },
      source: {
        committedTreeSha: TREE_SHA,
        files: sourceFiles,
        trees: sourceTrees,
        coverage: "clean-committed-complete-harness-and-package-source-trees",
      },
      launcher: {
        path: "packages/cli/dist/index.js",
        sha256: HASH,
        privateRuntime: {
          entryPath: "dist/index.js",
          treeSha256: HASH,
          manifestSha256: HASH,
          fileCount: 1,
          symlinkCount: 0,
          childRuntimeCaps: {
            kind: "omega-terminal-bench-release-child-runtime-cap-scan/v1",
            knownBrowserGroundingCap: "absent",
            scannedFiles: 1,
          },
          pnpmWorkspaceState: {
            kind: "omega-terminal-bench-release-pnpm-deploy-state/v1",
            statePath: "builder/source/node_modules/.pnpm-workspace-state.json",
            observedArtifactPath: "builder/pnpm-workspace-state.after-deploy.json",
            handling: "capture-post-deploy-bytes-and-restore-pre-deploy-state",
            changedDuringDeploy: true,
            preDeploy: { sha256: HASH, size: 1, mode: 0o600 },
            deployObserved: { sha256: DEPLOY_HASH, size: 2, mode: 0o600 },
            observedArtifact: { sha256: DEPLOY_HASH, size: 2, mode: 0o400 },
            restored: { sha256: HASH, size: 1, mode: 0o600 },
          },
          pnpmWorkspaceMaterialization: {
            kind: "omega-terminal-bench-release-pnpm-workspace-materialization/v1",
            policy: "materialize-validated-omega-workspace-links-from-private-builder",
            materializedCount: 0,
            entries: [],
          },
        },
      },
      builder: {
        kind: "omega-terminal-bench-release-builder/v1",
        derivation: "test-fixture-private-source-copy",
        cleanCommittedGitSha: GIT_SHA,
        committedTreeSha: TREE_SHA,
        trackedSource: TREE_SUMMARY,
        lockfile: { path: "pnpm-lock.yaml", sha256: HASH, frozen: true },
        packageManager: {
          declared: "pnpm@test-fixture",
          pnpmVersion: "test-fixture",
          nodeVersion: "test-fixture",
          pnpmExecutableSha256: HASH,
          nodeExecutableSha256: HASH,
        },
        install: {
          store: "fresh-private-nonshared-content-addressed-store",
          frozenLockfile: true,
          verifyStoreIntegrity: true,
          packageImportMethod: "copy-no-shared-hardlinks",
          dependencyLifecycleScripts: "disabled",
          parentEnvironmentInheritance: "none",
        },
        dependencies: TREE_SUMMARY,
        store: TREE_SUMMARY,
        build: "pnpm --dir <private-clean-commit-snapshot> -r --sort run build",
        testFixture: true,
      },
      toolchain,
      processEnvironment: {
        kind: "omega-terminal-bench-release-process-environment/v1",
        parentInheritance: "none",
        pathSource: "directories-containing-pinned-toolchain-executables",
        pathSha256: HASH,
        home: "private-empty-owner-only-root",
        temporaryStorage: "private-owner-only-root",
        nodePreload: "forbidden",
        shellStartup: "forbidden",
        dynamicLoaderInjection: "forbidden",
        packageManagerUserConfig: "private-empty-root",
        gitConfig: "private-home-and-system-config-disabled",
        dockerExecutable: {
          execution: "private-owner-only-byte-copy",
          sourcePathSha256: toolchain.docker.pathSha256,
          sourceSha256: toolchain.docker.sha256,
        },
        dockerTransport: {
          kind: "omega-terminal-bench-release-docker-runtime/v1",
          context: "omega-terminal-bench-release",
          transport: "local-owner-only-unix-socket",
          sourceContextNameSha256: HASH,
          socketPathSha256: HASH,
          socket: {
            dev: "1",
            ino: "4",
            uid: 501,
            gid: 20,
            mode: 0o600,
            type: "test-file",
          },
          buildxExecutableSha256: toolchain.dockerBuildx.sha256,
          buildxExecutablePathSha256: toolchain.dockerBuildx.pathSha256,
        },
        proxy: "none",
        customCertificateAuthority: "none",
        promotionalEntrypoint: "pre-node-env-i-wrapper",
      },
      outputBoundary: {
        kind: "omega-terminal-bench-release-output-boundary/v1",
        releaseRoot: { pathSha256: HASH, dev: "1", ino: "1", uid: 501, gid: 20, mode: 0o700 },
        runDirectory: { pathSha256: HASH, dev: "1", ino: "2", uid: 501, gid: 20, mode: 0o700 },
        privateDirectory: { pathSha256: HASH, dev: "1", ino: "3", uid: 501, gid: 20, mode: 0o700 },
        ancestry: [{ pathSha256: HASH, dev: "1", ino: "1", uid: 501, gid: 20, mode: 0o700 }],
        ancestryPolicy: "canonical-directories; no group/world-writable component",
        creation: "exclusive mkdir under pre-existing owner-only release root",
      },
      batch: {
        privateResultSha256: HASH,
        postExecutionCommittedGitSha: GIT_SHA,
        postExecutionCommittedTreeSha: TREE_SHA,
        postExecutionLauncherSha256: HASH,
        postExecutionToolchain: toolchain,
        postExecutionBuilder: {
          dependencies: TREE_SUMMARY,
          store: TREE_SUMMARY,
          launcherSha256: HASH,
        },
      },
    },
    trials: REAL_TEN_TRIAL_CANDIDATE_IDS.map((sourceTaskId, index) => {
      const taskId = `terminal-bench-2-1-${sourceTaskId}`;
      const { taskBindingSha256, runtimeRoute } = runtimeRouteForTask(taskId);
      const imageDigest = imageLock.images[sourceTaskId].repositoryDigest;
      const leaseId = `omega-tb21-schema-${index + 1}`;
      const nonce = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
      const taskRuntime = terminalBenchReleaseTaskRuntimeBinding({
        taskId,
        releaseImageBinding: {
          repositoryDigest: imageDigest,
          imageId: IMAGE_ID,
        },
        paths: { containerAppDir: "/app" },
        lease: { containerId: CONTAINER_ID, leaseId, nonce },
        toml: { allowInternet: true },
      }, taskBindingSha256);
      return {
        trial: index + 1,
        sourceTaskId,
        taskId,
        taskBindingSha256,
        evidenceOrigin: "test-fixture",
        officialTrial: {
          ordinal: 1,
          fresh: true,
          resumed: false,
          providerOperations: runtimeRoute.providerOperations.operationCount,
          physicalProviderAttempts: runtimeRoute.providerOperations.attemptCount,
        },
        image: {
          digest: imageDigest,
          imageId: IMAGE_ID,
          containerId: CONTAINER_ID,
          workdir: "/app",
        },
        grader: { identity: "terminal-bench-2-1-tests/v1", evidenceSha256: HASH, passed: true },
        runtimeLimits: { ...runtimeLimits, artifact: { sha256: HASH, size: 1 } },
        runtimeRoute: { ...runtimeRoute, artifact: { sha256: HASH, size: 1 } },
        modelSandbox: {
          kind: "omega-terminal-bench-release-model-sandbox-provenance/v1",
          dockerfileSha256: TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
          expectedTag: defaultModelSandboxImage({}),
          imageId: IMAGE_ID,
          architecture: "amd64",
          build: "fresh-buildx-no-cache-from-committed-dockerfile",
          dockerExecutableSha256: HASH,
        },
        taskRuntime: {
          ...taskRuntime,
          runtimeReceipt: { kind: "omega-tui-sim-hard-isolation/v1", sha256: HASH, size: 1 },
        },
        pty: { sha256: HASH },
      };
    }),
    authority: {
      kind: "omega-terminal-bench-release-authority/ed25519-v1",
      algorithm: "Ed25519",
      keyId,
      governanceFileSha256: TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256,
      governanceGeneration: 1,
      privateEvidenceManifestSha256: HASH,
      signature: Buffer.alloc(64, 7).toString("base64"),
    },
  };
  receipt.promotion = terminalBenchReleasePromotionDecision(receipt.trials);
  return receipt;
}

test("schema checking is explicitly non-authenticating and non-promotable", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "omega-release-receipt-schema-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const receiptPath = resolve(root, "receipt.json");
  const value = schemaFixture();
  writeFileSync(receiptPath, `${JSON.stringify(value, null, 2)}\n`);

  assert.deepEqual(checkTerminalBenchReleaseReceiptSchema(value), {
    kind: "omega-terminal-bench-release-receipt-schema-check/v1",
    schemaValid: true,
    authenticity: "not-verified",
    promotionEligible: false,
    trialCount: 10,
  });
  const run = spawnSync(process.execPath, ["terminal-bench-release-gate.mjs", "--check-receipt-schema", receiptPath], {
    cwd: new URL(".", import.meta.url).pathname,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).authenticity, "not-verified");
  assert.equal(JSON.parse(run.stdout).promotionEligible, false);
});

test("a test-fixture receipt cannot bypass trusted verification", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "omega-release-receipt-forgery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const authorityDir = resolve(root, "authority");
  const authority = initializeTerminalBenchReleaseAuthority(authorityDir);
  const receiptPath = resolve(root, "forged-receipt.json");
  const privateEvidencePath = resolve(root, "private-evidence.json");
  const forged = schemaFixture(authority.keyId);
  forged.authority.publicKey = "receipt-embedded-keys-are-not-trust-roots";
  writeFileSync(receiptPath, `${JSON.stringify(forged, null, 2)}\n`);
  writeFileSync(privateEvidencePath, "{}\n", { mode: 0o600 });
  chmodSync(privateEvidencePath, 0o600);
  const governance = {
    kind: "omega-terminal-bench-release-governance/v1",
    status: "active",
    generation: 1,
    keyId: authority.keyId,
    publicKeyPem: readFileSync(resolve(authorityDir, "terminal-bench-release-public-key.pem"), "utf8"),
    fileSha256: TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256,
  };

  assert.throws(
    () => verifyTrustedTerminalBenchReleaseReceipt({
      receiptPath,
      authorityPublicKeyPath: resolve(authorityDir, "terminal-bench-release-public-key.pem"),
      expectedKeyId: authority.keyId,
      privateEvidencePath,
      loadGovernance: () => governance,
    }),
    /test-fixture receipts are never trusted promotion receipts/u,
  );
  assert.throws(
    () => verifyTrustedTerminalBenchReleaseReceipt({ receiptPath }),
    /authority-public-key is required/u,
  );
});

test("a test fixture cannot be relabeled as live runtime evidence", () => {
  const relabeled = createNonPromotableRuntimeEvidenceFixture({
    accountBindingSha256: HASH,
  });
  relabeled.origin = "live-runtime-produced";
  relabeled.runtime.observations.origin = "live-runtime-produced";
  assert.throws(
    () => validateTerminalBenchRuntimeRouteWitness(relabeled, { accountBindingSha256: HASH }),
    /test-only provider attempt/u,
  );
});

test("a provider operation cannot retry after model-visible output", () => {
  const replayed = createNonPromotableRuntimeEvidenceFixture({
    accountBindingSha256: HASH,
    failedFirstAttempt: true,
  });
  const firstAttempt = replayed.runtime.providerOperations.attempts[0];
  firstAttempt.outcome.modelVisibleOutput = true;
  const { directRuntimeReceiptSha256: _previousDigest, ...directReceipt } = firstAttempt;
  firstAttempt.directRuntimeReceiptSha256 = directProviderOperationReceiptSha256(directReceipt);

  assert.throws(
    () => validateTerminalBenchRuntimeRouteWitness(replayed, {
      accountBindingSha256: HASH,
      testOnly: true,
    }),
    /retry follows model-visible output/u,
  );
});

test("post-run observations must exactly summarize direct completed model turns", () => {
  const evidence = createNonPromotableRuntimeEvidenceFixture({
    accountBindingSha256: HASH,
    operationCount: 2,
    failedFirstAttempt: true,
  });
  evidence.runtime.observations.completedModelTurns = 0;
  evidence.runtime.observations.maxCompletedModelTurnIndex = null;

  assert.throws(
    () => validateTerminalBenchRuntimeRouteWitness(evidence, {
      accountBindingSha256: HASH,
      testOnly: true,
    }),
    /model turn summary does not derive from direct provider receipts/u,
  );
});

test("a runtime route artifact cannot be replayed for another benchmark task", () => {
  const swapped = schemaFixture();
  swapped.trials[1].runtimeRoute = structuredClone(swapped.trials[0].runtimeRoute);

  assert.throws(
    () => checkTerminalBenchReleaseReceiptSchema(swapped),
    /trial runtime limits or active-route witness is invalid/u,
  );
});

test("schema checking rejects post-run binding changes and unsafe labels", () => {
  const launcherSwap = schemaFixture();
  launcherSwap.execution.batch.postExecutionLauncherSha256 = "f".repeat(64);
  assert.throws(() => checkTerminalBenchReleaseReceiptSchema(launcherSwap), /execution binding/u);

  const deployStateSwap = schemaFixture();
  deployStateSwap.execution.launcher.privateRuntime.pnpmWorkspaceState.restored.sha256 = DEPLOY_HASH;
  assert.throws(() => checkTerminalBenchReleaseReceiptSchema(deployStateSwap), /pnpm deploy-state restoration/u);

  const materializationSwap = schemaFixture();
  materializationSwap.execution.launcher.privateRuntime.pnpmWorkspaceMaterialization.materializedCount = 1;
  assert.throws(
    () => checkTerminalBenchReleaseReceiptSchema(materializationSwap),
    /private workspace materialization/u,
  );

  const unsafeLabel = schemaFixture();
  unsafeLabel.run.label = "../../secret/path";
  assert.throws(() => checkTerminalBenchReleaseReceiptSchema(unsafeLabel), /canonical full source lock/u);

  const missingSourceTree = schemaFixture();
  delete missingSourceTree.execution.source.trees.packages;
  assert.throws(() => checkTerminalBenchReleaseReceiptSchema(missingSourceTree), /complete executable harness and package source trees/u);

  const inheritedEnvironment = schemaFixture();
  inheritedEnvironment.execution.processEnvironment.parentInheritance = "cloned-parent";
  assert.throws(() => checkTerminalBenchReleaseReceiptSchema(inheritedEnvironment), /minimal process environment policy/u);

  const imageSwap = schemaFixture();
  imageSwap.trials[0].image.digest = `alexgshaw/cobol-modernization@sha256:${"f".repeat(64)}`;
  assert.throws(() => checkTerminalBenchReleaseReceiptSchema(imageSwap), /trial evidence is incomplete/u);

  const promotionForgery = schemaFixture();
  promotionForgery.promotion.promotionEligible = true;
  assert.throws(() => checkTerminalBenchReleaseReceiptSchema(promotionForgery), /promotion decision does not match/u);
});
