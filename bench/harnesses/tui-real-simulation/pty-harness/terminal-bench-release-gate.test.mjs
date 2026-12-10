import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  CAMPAIGN_TASK_STATE_KIND,
  TERMINAL_BENCH_RELEASE_OAUTH_WITNESS_KIND,
  TERMINAL_BENCH_RELEASE_LIVE_OBSERVATIONS_KIND,
  TERMINAL_BENCH_RELEASE_PROVIDER_OPERATIONS_KIND,
  TERMINAL_BENCH_RELEASE_RUNTIME_LIMITS_WITNESS_KIND,
  TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND,
  TERMINAL_BENCH_RELEASE_TOOL_OPERATIONS_KIND,
  assertTerminalBenchReleaseBatchInputs,
  batchTaskTimeoutMs,
  createTerminalBenchReleaseDockerBinding,
  terminalBenchReleaseTaskAttestation,
  terminalBenchReleaseTaskBindingSha256,
  terminalBenchReleaseTaskRuntimeBinding,
  validateTerminalBenchRuntimeLimitsWitness,
  validateTerminalBenchRuntimeRouteWitness,
} from "./batch-drive.mjs";
import { materialTaskEvidenceFingerprints } from "./corpus-task-fingerprint.mjs";
import {
  MODEL_SANDBOX_DOCKERFILE_LABEL,
  MODEL_SANDBOX_DOCKERFILE_SHA256,
  MODEL_SANDBOX_PLATFORM,
  MODEL_SANDBOX_PLATFORM_LABEL,
  defaultModelSandboxImage,
  ensureModelSandboxImage,
} from "./model-isolation.mjs";
import { createPtyCaptureWriter } from "./pty-capture-writer.mjs";
import { RELEASE_EFFORT, RELEASE_MODEL } from "./release-model-policy.mjs";
import {
  TERMINAL_BENCH_DATASET_VERSION,
  TERMINAL_BENCH_TESTS_KIND,
  readTerminalBenchTaskMaterial,
} from "./terminal-bench-environment.mjs";
import { terminalBenchCorpusRecord } from "./terminal-bench-corpus.mjs";
import {
  REAL_TEN_TRIAL_CANDIDATE_IDS,
  loadCanonicalTerminalBenchSourceLock,
} from "./terminal-bench-source-integrity.mjs";
import {
  TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256,
  loadTerminalBenchReleaseImageLock,
  validateTerminalBenchReleaseImageLock,
} from "./terminal-bench-release-image-lock.mjs";
import {
  TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256,
  TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
  assertTerminalBenchReleaseRuntimeHasNoKnownCaps,
  assertExactReleaseSourceIds,
  captureTerminalBenchReleaseToolchain,
  checkTerminalBenchReleaseReceiptSchema,
  initializeTerminalBenchReleaseAuthority,
  prepareTerminalBenchReleaseGate,
  runTerminalBenchReleaseGate,
  terminalBenchReleaseBatchInvocation,
  terminalBenchReleasePromotionDecision,
  readAndCheckTerminalBenchReleaseReceiptSchema,
  verifyTrustedTerminalBenchReleaseReceipt,
} from "./terminal-bench-release-gate.mjs";
import {
  createNonPromotableRuntimeConfigFixture,
  createNonPromotableRuntimeEvidenceFixture,
} from "./terminal-bench-release-runtime-evidence-fixture.mjs";

const RELEASE_TASK_ATTESTATION_KIND = "omega-terminal-bench-2-1-pty-release-task-attestation/v1";
const TEST_ACCOUNT_ID = "chatgpt-account-for-release-gate-test";
const TEST_ACCESS_TOKEN = "oauth-access-token-must-not-appear-in-release-receipts";
const TEST_ACCOUNT_BINDING_SHA256 = sha256(TEST_ACCOUNT_ID);
const RUNTIME_LIMITS_RAW = Object.freeze(
  createNonPromotableRuntimeConfigFixture(TEST_ACCOUNT_BINDING_SHA256),
);
const RUNTIME_LIMITS = Object.freeze(validateTerminalBenchRuntimeLimitsWitness(RUNTIME_LIMITS_RAW, {
  accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
}));
const RUNTIME_ROUTE_RAW = Object.freeze(
  createNonPromotableRuntimeEvidenceFixture({ accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256 }),
);
const RUNTIME_ROUTE = Object.freeze(validateTerminalBenchRuntimeRouteWitness(RUNTIME_ROUTE_RAW, {
  accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
  testOnly: true,
}));
const RUNTIME_EXECUTION_ATTESTATION_ROUTE = Object.freeze(validateTerminalBenchRuntimeRouteWitness(
  createNonPromotableRuntimeEvidenceFixture({
    accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
    executionAttestation: true,
  }),
  {
    accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
    testOnly: true,
  },
));
const here = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(here, "..", "..", "..", "..");
const TEST_GIT_SHA = "a".repeat(40);
const TEST_GIT_TREE_SHA = "b".repeat(40);
const TEST_MODEL_SANDBOX_IMAGE_ID = `sha256:${"f".repeat(64)}`;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function directoryIdentity(path) {
  const info = lstatSync(path);
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode & 0o7777,
  };
}

function executableFromPath(name) {
  for (const directory of String(process.env.PATH ?? "").split(":")) {
    if (!directory.startsWith("/")) continue;
    const candidate = resolve(directory, name);
    try {
      const info = lstatSync(candidate);
      if ((info.mode & 0o111) !== 0) return realpathSync(candidate);
    } catch {
      // Continue through the parent test PATH.
    }
  }
  throw new Error(`test could not resolve ${name}`);
}

function gitSpawn({ dirty = false, alteredSourcePath, commands } = {}) {
  return (executable, args) => {
    commands?.push({ executable, args: [...args] });
    const command = args.slice(2);
    if (command[0] === "rev-parse" && command.includes("HEAD^{tree}")) {
      return { status: 0, stdout: `${TEST_GIT_TREE_SHA}\n` };
    }
    if (command[0] === "rev-parse") return { status: 0, stdout: `${TEST_GIT_SHA}\n` };
    if (command[0] === "status") return { status: 0, stdout: dirty ? " M changed-source.mjs\n" : "" };
    if (command[0] === "ls-files") return { status: 0, stdout: `${command.at(-1)}\n` };
    if (command[0] === "show") {
      const separator = String(command[1]).indexOf(":");
      const relativePath = String(command[1]).slice(separator + 1);
      const source = readFileSync(resolve(REPOSITORY_ROOT, relativePath), "utf8");
      return { status: 0, stdout: relativePath === alteredSourcePath ? `${source}\n// altered\n` : source };
    }
    return { status: 1, stderr: "unexpected fake git command" };
  };
}

function writeConnectStore(path) {
  writeFileSync(path, `${JSON.stringify({
    version: 1,
    tosAcknowledged: true,
    credentials: {
      openai: {
        vendor: "openai",
        authMode: "oauth",
        secret: TEST_ACCESS_TOKEN,
        source: "reuse",
        meta: { chatgptAccountId: TEST_ACCOUNT_ID },
      },
    },
  }, null, 2)}\n`);
  chmodSync(path, 0o600);
}

function writeExecutable(path, body = "#!/bin/sh\nexit 0\n") {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function makeRemovable(path) {
  const info = lstatSync(path);
  if (info.isDirectory()) {
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) makeRemovable(resolve(path, name));
  } else if (!info.isSymbolicLink()) {
    chmodSync(path, 0o600);
  }
}

function writeTestTaskMaterial(root) {
  const imageLock = loadTerminalBenchReleaseImageLock().lock;
  mkdirSync(root, { mode: 0o700 });
  return REAL_TEN_TRIAL_CANDIDATE_IDS.map((taskName) => {
    const taskRoot = resolve(root, taskName);
    const testsRoot = resolve(taskRoot, "tests");
    mkdirSync(testsRoot, { recursive: true, mode: 0o700 });
    writeFileSync(
      resolve(taskRoot, "instruction.md"),
      `Test-only Terminal-Bench release record for ${taskName}.\n`,
    );
    writeFileSync(resolve(taskRoot, "task.toml"), [
      'schema_version = "1.0"',
      "",
      "[task]",
      `name = "${taskName}"`,
      "",
      "[environment]",
      `docker_image = "${imageLock.images[taskName].reference}"`,
      "cpus = 1",
      "memory_mb = 512",
      "storage_mb = 512",
      "allow_internet = false",
      "",
      "[verifier]",
      "timeout_sec = 30",
      "",
      "[agent]",
      "timeout_sec = 30",
      "",
      "[metadata]",
      'difficulty = "test-fixture"',
      'category = "release-gate"',
      "tags = []",
      "",
    ].join("\n"));
    writeFileSync(resolve(testsRoot, "test.sh"), "#!/bin/sh\nexit 0\n");
    return readTerminalBenchTaskMaterial(taskRoot);
  });
}

function testSourceIntegrityFixture(materials) {
  const canonical = loadCanonicalTerminalBenchSourceLock();
  const quarantinedId = "install-windows-3.11";
  const selectedTasks = materials.map((material) => ({
    id: material.taskName,
    contentSha256: material.contentSha256,
  }));
  return {
    kind: "terminal-bench-2-1-source-integrity-receipt/v1",
    sourceEvidenceOnly: true,
    dataset: canonical.lock.dataset,
    version: canonical.lock.version,
    lock: { file: canonical.file, sha256: canonical.sha256 },
    verifiedCount: canonical.lock.records - 1,
    quarantined: [{
      id: quarantinedId,
      expectedHash: canonical.lock.tasks[quarantinedId],
      actualHash: "0".repeat(64),
      reason: "content-hash-mismatch",
    }],
    selectedTaskIds: [...REAL_TEN_TRIAL_CANDIDATE_IDS],
    selectedTasks,
  };
}

function testCanonicalRecords(materials) {
  return materials.map((material) => terminalBenchCorpusRecord(material));
}

function ownerOnlyReleaseFixtureRoot() {
  const fixtureAncestor = mkdtempSync(join(realpathSync(homedir()), ".omega-terminal-bench-test-fixtures-"));
  chmodSync(fixtureAncestor, 0o700);
  const canonicalAncestor = realpathSync(fixtureAncestor);
  const info = lstatSync(canonicalAncestor);
  assert.equal(info.isDirectory(), true);
  assert.equal(info.uid, process.getuid());
  assert.equal(info.mode & 0o077, 0);
  return {
    ancestor: canonicalAncestor,
    root: mkdtempSync(join(canonicalAncestor, "release-gate-")),
  };
}

function fixture(t) {
  const { root, ancestor } = ownerOnlyReleaseFixtureRoot();
  const sourceReceiptPath = resolve(root, "source-integrity.json");
  const connectStorePath = resolve(root, "connect.json");
  const authorityDir = resolve(root, "authority");
  const toolsDir = resolve(root, "trusted-tools");
  const testDatasetRoot = resolve(root, "terminal-bench-test-dataset");
  mkdirSync(toolsDir);
  writeExecutable(resolve(toolsDir, "git"));
  writeExecutable(resolve(toolsDir, "pnpm"), "#!/usr/bin/env node\nprocess.exit(0);\n");
  writeExecutable(resolve(toolsDir, "docker"));
  writeExecutable(resolve(toolsDir, "docker-buildx"));
  const dockerSocketPath = resolve(root, "docker.sock");
  writeFileSync(dockerSocketPath, "test-only Docker socket identity\n", { mode: 0o600 });
  const env = { PATH: toolsDir };
  // Later-gate fixtures intentionally start after the canonical entrypoint's
  // environment scrub; GIT_PAGER is tested separately as a rejected parent input.
  delete env.GIT_PAGER;
  const toolchain = captureTerminalBenchReleaseToolchain({ env });
  const authority = initializeTerminalBenchReleaseAuthority(authorityDir);
  const authorityPublicKeyPath = resolve(authorityDir, "terminal-bench-release-public-key.pem");
  const governance = {
    kind: "omega-terminal-bench-release-governance/v1",
    status: "active",
    generation: 1,
    keyId: authority.keyId,
    publicKeyPem: readFileSync(authorityPublicKeyPath, "utf8"),
    fileSha256: TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256,
  };
  const taskMaterials = writeTestTaskMaterial(testDatasetRoot);
  const sourceReceipt = testSourceIntegrityFixture(taskMaterials);
  const canonicalRecords = testCanonicalRecords(taskMaterials);
  writeFileSync(sourceReceiptPath, `${JSON.stringify(sourceReceipt, null, 2)}\n`);
  writeConnectStore(connectStorePath);
  t.after(() => {
    makeRemovable(root);
    rmSync(root, { recursive: true, force: true });
    rmSync(ancestor, { recursive: true, force: true });
  });
  return {
    root,
    sourceReceiptPath,
    connectStorePath,
    authorityDir,
    authority,
    authorityPublicKeyPath,
    governance,
    sourceReceipt,
    canonicalRecords,
    testDatasetRoot,
    dockerSocketPath,
    runDir: resolve(root, "release-run"),
    env,
    toolchain,
  };
}

function gateOptions(value, overrides = {}) {
  return {
    sourceReceiptPath: value.sourceReceiptPath,
    runDir: value.runDir,
    connectStorePath: value.connectStorePath,
    authorityDir: value.authorityDir,
    env: value.env,
    captureToolchain: () => value.toolchain,
    captureDockerContext: () => ({
      Name: "test-release-context",
      Endpoints: {
        docker: {
          Host: `unix://${value.dockerSocketPath}`,
          SkipTLSVerify: false,
        },
      },
      TLSMaterial: {},
    }),
    ensureModelIsolation: () => ({
      image: defaultModelSandboxImage({}),
      imageId: TEST_MODEL_SANDBOX_IMAGE_ID,
      dockerfileSha256: MODEL_SANDBOX_DOCKERFILE_SHA256,
      provenance: {
        kind: "omega-terminal-bench-release-model-sandbox-provenance/v1",
        dockerfileSha256: MODEL_SANDBOX_DOCKERFILE_SHA256,
        expectedTag: defaultModelSandboxImage({}),
        imageId: TEST_MODEL_SANDBOX_IMAGE_ID,
        architecture: "amd64",
        build: "fresh-buildx-no-cache-from-committed-dockerfile",
        dockerExecutableSha256: value.toolchain.docker.sha256,
      },
      canary: {
        ok: true,
        image: TEST_MODEL_SANDBOX_IMAGE_ID,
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
    }),
    loadGovernance: () => value.governance,
    verifySourceIntegrity: () => value.sourceReceipt,
    loadCanonicalRecords: () => value.canonicalRecords,
    testDatasetRoot: value.testDatasetRoot,
    spawn: gitSpawn(),
    buildLauncher: () => ({ status: 0 }),
    deployLauncher: ({ runtimeRoot, launcherPath, launcher, repoRoot }) => {
      mkdirSync(dirname(launcherPath), { recursive: true, mode: 0o700 });
      writeFileSync(launcherPath, launcher.bytes, { mode: 0o600, flag: "wx" });
      writeFileSync(resolve(runtimeRoot, "package.json"), "{\"type\":\"module\"}\n", { mode: 0o600, flag: "wx" });
      writeFileSync(
        resolve(repoRoot, "node_modules", ".pnpm-workspace-state.json"),
        "{\"fixture\":\"after-deploy\"}\n",
      );
      const hoistRoot = resolve(runtimeRoot, "node_modules", ".pnpm", "node_modules", "@omega");
      const fixtureProvider = resolve(repoRoot, "packages", "release-fixture-provider");
      mkdirSync(hoistRoot, { recursive: true, mode: 0o700 });
      symlinkSync(relative(hoistRoot, fixtureProvider), resolve(hoistRoot, "release-fixture-provider"));
      return { status: 0 };
    },
    ...overrides,
  };
}

function privateArtifact(prepared, relativePath, value) {
  const path = resolve(prepared.runDir, relativePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const bytes = Buffer.from(typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
  return { path: relativePath, sha256: sha256(bytes), size: bytes.length };
}

async function fakePtyEvidence(prepared, task, index) {
  const relativePath = `.private/task-${index + 1}/capture/session.raw`;
  const rawPath = resolve(prepared.runDir, relativePath);
  mkdirSync(dirname(rawPath), { recursive: true });
  const capture = createPtyCaptureWriter(rawPath, {
    blobStorePath: resolve(prepared.runDir, ".private", ".pty-capture-blobs"),
  });
  capture.append(`Terminal-Bench real PTY fixture for ${task.id}\n`);
  const finalized = await capture.finalize();
  return {
    path: relativePath,
    sizeBytes: finalized.rawBytes,
    sha256: finalized.rawSha256,
    format: finalized.format,
  };
}

async function successfulBatchResult(prepared, mutate, options = {}) {
  const results = [];
  for (const [index, task] of prepared.selectedTasks.entries()) {
    const taskBindingSha256 = terminalBenchReleaseTaskBindingSha256(task);
    const runtimeRouteRaw = createNonPromotableRuntimeEvidenceFixture({
      accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
      taskId: task.id,
      taskBindingSha256,
      executionAttestation: options.executionAttestation === true,
      emptyExecutionRequirementEvidence: options.emptyExecutionRequirementEvidence === true,
    });
    const runtimeRoute = validateTerminalBenchRuntimeRouteWitness(runtimeRouteRaw, {
      accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
      testOnly: true,
      taskId: task.id,
      taskBindingSha256,
    });
    const imageDigest = task.terminalBench.releaseImageRepositoryDigest;
    const imageId = `sha256:${((index + 2) % 15).toString(16).repeat(64)}`;
    const containerId = ((index + 3) % 15).toString(16).repeat(64);
    const leaseId = `omega-tb21-fixture-${index + 1}`;
    const nonce = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const network = "bridge";
    const rawPty = await fakePtyEvidence(prepared, task, index);
    const runtimeArtifact = privateArtifact(
      prepared,
      `.private/task-${index + 1}/runtime-limits-witness.json`,
      RUNTIME_LIMITS_RAW,
    );
    const runtimeRouteArtifact = privateArtifact(
      prepared,
      `.private/task-${index + 1}/runtime-active-route-witness.json`,
      runtimeRouteRaw,
    );
    const oracle = {
      kind: TERMINAL_BENCH_TESTS_KIND,
      required: true,
      pass: index % 2 === 0,
      evidence: {
        rewardBasedGrading: true,
        rewardPath: "/logs/verifier/reward.txt",
        contentSha256: task.terminalBench.contentSha256,
        image: imageDigest,
        timedOut: false,
        durationMs: index + 1,
      },
    };
    const imageBinding = {
      reference: task.terminalBench.dockerImage,
      repositoryDigest: imageDigest,
      imageId,
      containerId,
      launch: "docker-create-by-locked-digest-run-by-image-id",
      tagVerification: "local-tag-matches-committed-repository-digest",
      subsequentContainerAccess: "immutable-container-id",
      dockerExecutableSha256: prepared.toolchain.docker.sha256,
    };
    const taskRuntime = terminalBenchReleaseTaskRuntimeBinding({
      taskId: task.id,
      releaseImageBinding: imageBinding,
      paths: { containerAppDir: "/app" },
      lease: { containerId, leaseId, nonce },
      toml: { allowInternet: true },
    }, taskBindingSha256);
    const taskRuntimeReceipt = privateArtifact(
      prepared,
      `.private/task-${index + 1}/capture/session.raw.isolation.json`,
      {
        kind: "omega-tui-sim-hard-isolation/v1",
        commandIsolation: "docker-exec",
        runtimeKind: "terminal-bench-task-runtime",
        image: imageId,
        imageId,
        repositoryDigest: imageDigest,
        workspaceMountRoot: "/app",
        taskRuntimeBindingSha256: taskRuntime.bindingSha256,
        containerId,
        containerLeaseId: leaseId,
        containerNonce: nonce,
        containerBindingSha256: taskRuntime.containerBindingSha256,
        persistentContainer: true,
        writableRootFilesystem: true,
        dockerExecutable: prepared.childEnvironment.TUI_SIM_RELEASE_DOCKER_BIN,
        dockerExecutableSha256: prepared.toolchain.docker.sha256,
        network,
        workspaceRoot: resolve(prepared.runDir, `.private/task-${index + 1}/workspace`),
        inheritedHostEnvironment: false,
        extraReadRoots: false,
        mcpServers: false,
        solo: true,
        sharedBrain: false,
        sessionId: `task-${index + 1}-session`,
        projectId: `task-${index + 1}-project`,
      },
    );
    const graderArtifact = privateArtifact(
      prepared,
      `.private/task-${index + 1}/terminal-bench/official-grader-evidence.json`,
      {
        kind: "omega-terminal-bench-release-grader-evidence/v1",
        taskId: task.id,
        taskName: task.terminalBench.taskName,
        contentSha256: task.terminalBench.contentSha256,
        image: imageBinding,
        invocation: { containerId, workdir: "/app", executable: "bash", script: "/tests/test.sh" },
        output: oracle,
      },
    );
    results.push({
      id: task.id,
      family: "terminal-bench",
      category: "terminal",
      fingerprints: materialTaskEvidenceFingerprints(task, prepared.canonicalCorpusSha256),
      campaign: {
        kind: CAMPAIGN_TASK_STATE_KIND,
        evidence_version: 3,
        selected: true,
        setup_failed: false,
        preflight_failed: false,
        provider_attempted: true,
        executed: true,
        evaluator_ran: true,
        accepted: true,
        retryable: false,
        deferred: false,
        provider: {
          backend: "openai",
          mock: false,
          model: RELEASE_MODEL,
          effort: RELEASE_EFFORT,
          oauth: {
            kind: TERMINAL_BENCH_RELEASE_OAUTH_WITNESS_KIND,
            accountBindingSha256: sha256(TEST_ACCOUNT_ID),
            source: "stored-connect-read-after-provider-attempt",
          },
        },
        raw_pty: rawPty,
      },
      terminalBenchRelease: {
        kind: RELEASE_TASK_ATTESTATION_KIND,
        taskId: task.id,
        taskName: task.terminalBench.taskName,
        contentSha256: task.terminalBench.contentSha256,
        officialTrial: {
          ordinal: 1,
          fresh: true,
          resumed: false,
          providerOperations: runtimeRoute.providerOperations.operationCount,
          physicalProviderAttempts: runtimeRoute.providerOperations.attemptCount,
        },
        image: {
          digest: imageDigest,
          reference: task.terminalBench.dockerImage,
          imageId,
          containerId,
          launch: imageBinding.launch,
          tagVerification: imageBinding.tagVerification,
          subsequentContainerAccess: imageBinding.subsequentContainerAccess,
          dockerExecutableSha256: imageBinding.dockerExecutableSha256,
          evidence: "docker-image-inspect-and-container-id-binding",
        },
        workdir: "/app",
        runtimeLimits: { ...RUNTIME_LIMITS, artifact: runtimeArtifact },
        runtimeRoute: { ...runtimeRoute, artifact: runtimeRouteArtifact },
        modelSandbox: {
          kind: "omega-terminal-bench-release-model-sandbox-provenance/v1",
          dockerfileSha256: TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
          expectedTag: defaultModelSandboxImage({}),
          imageId: TEST_MODEL_SANDBOX_IMAGE_ID,
          architecture: "amd64",
          build: "fresh-buildx-no-cache-from-committed-dockerfile",
          dockerExecutableSha256: prepared.toolchain.docker.sha256,
        },
        taskRuntime: { ...taskRuntime, runtimeReceipt: taskRuntimeReceipt },
        grader: {
          kind: TERMINAL_BENCH_TESTS_KIND,
          datasetVersion: TERMINAL_BENCH_DATASET_VERSION,
          verifierTimeoutSec: task.terminalBench.verifierTimeoutSec,
          rewardArtifact: "/logs/verifier/reward.txt",
          invocation: "docker-exec-official-tests-test-sh",
          required: true,
          evidenceArtifact: graderArtifact,
        },
      },
      oracle,
    });
  }
  const result = { status: "completed", results };
  return mutate === undefined ? result : mutate(result, prepared);
}

function fakeBatch(mutate, observe, options) {
  return async (prepared) => {
    observe?.(prepared);
    const result = await successfulBatchResult(prepared, mutate, options);
    writeFileSync(prepared.paths.privateResult, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return { status: 0, stdoutSha256: "d".repeat(64), stderrSha256: "e".repeat(64) };
  };
}

test("release batch policy is unbounded while the official verifier timeout remains attested", () => {
  const task = {
    id: "terminal-bench-2-1-fixture",
    family: "terminal-bench",
    timeout: 120_000,
    terminalBench: { taskName: "fixture" },
  };
  assert.equal(batchTaskTimeoutMs(task, { TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1" }), 0);
  assert.equal(batchTaskTimeoutMs(task, {}), 120_000);
  const attestation = terminalBenchReleaseTaskAttestation({
    taskId: task.id,
    taskName: "fixture",
    datasetVersion: "2.1",
    material: { contentSha256: "f".repeat(64) },
    image: { reference: "registry.example/fixture:2.1" },
    releaseImageBinding: {
      repositoryDigest: `registry.example/fixture@sha256:${"a".repeat(64)}`,
      imageId: `sha256:${"b".repeat(64)}`,
      containerId: "c".repeat(64),
      launch: "docker-create-by-locked-digest-run-by-image-id",
      tagVerification: "local-tag-matches-committed-repository-digest",
      subsequentContainerAccess: "immutable-container-id",
      dockerExecutableSha256: "d".repeat(64),
    },
    paths: { containerAppDir: "/app" },
    toml: { verifierTimeoutSec: 45 },
  }, { kind: TERMINAL_BENCH_TESTS_KIND, required: true }, { sha256: "e".repeat(64) }, RUNTIME_LIMITS, {
    kind: "omega-terminal-bench-release-model-sandbox-provenance/v1",
    imageId: TEST_MODEL_SANDBOX_IMAGE_ID,
  }, {
    kind: "omega-terminal-bench-release-task-runtime/v1",
    imageId: `sha256:${"b".repeat(64)}`,
    workspaceRoot: "/app",
  }, RUNTIME_ROUTE);
  assert.equal(attestation.runtimeLimits.terminalTools.defaultTimeoutMs, 0);
  assert.equal(attestation.runtimeRoute.kind, TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND);
  assert.equal(attestation.image.imageId, `sha256:${"b".repeat(64)}`);
  assert.equal(attestation.image.containerId, "c".repeat(64));
  assert.equal(attestation.image.tagVerification, "local-tag-matches-committed-repository-digest");
  assert.equal(attestation.modelSandbox.imageId, TEST_MODEL_SANDBOX_IMAGE_ID);
  assert.equal(attestation.taskRuntime.workspaceRoot, "/app");
  assert.equal(attestation.grader.verifierTimeoutSec, 45);
});

test("no-spend preflight packages and binds the exact private runtime", async (t) => {
  const value = fixture(t);
  const options = gateOptions(value);
  const fixtureIsolation = options.ensureModelIsolation;
  let isolationPreflightCalls = 0;
  options.ensureModelIsolation = (environment) => {
    isolationPreflightCalls += 1;
    assert.equal(environment.TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID, undefined);
    return fixtureIsolation(environment);
  };
  const receipt = await runTerminalBenchReleaseGate(options);
  const privateRuntime = receipt.execution.launcher.privateRuntime;
  const runtimeManifest = JSON.parse(readFileSync(
    resolve(value.runDir, ".private", "omega-cli-runtime-manifest.json"),
    "utf8",
  ));

  assert.equal(receipt.status, "preflight-ready");
  assert.equal(isolationPreflightCalls, 1);
  assert.equal(receipt.execution.modelSandboxPolicy.preflight.imageId, TEST_MODEL_SANDBOX_IMAGE_ID);
  assert.deepEqual(receipt.trials, []);
  assert.match(privateRuntime.treeSha256, /^[a-f0-9]{64}$/u);
  assert.equal(privateRuntime.pnpmWorkspaceState.changedDuringDeploy, true);
  assert.equal(privateRuntime.pnpmWorkspaceMaterialization.materializedCount, 1);
  assert.equal(
    privateRuntime.pnpmWorkspaceMaterialization.entries[0].packageName,
    "@omega/release-fixture-provider",
  );
  assert.deepEqual(runtimeManifest.pnpmWorkspaceState, privateRuntime.pnpmWorkspaceState);
  assert.deepEqual(
    runtimeManifest.pnpmWorkspaceMaterialization,
    privateRuntime.pnpmWorkspaceMaterialization,
  );
  assert.equal(
    readFileSync(
      resolve(value.runDir, ".private", privateRuntime.pnpmWorkspaceState.statePath),
      "utf8",
    ),
    "{\"fixture\":\"before-deploy\"}\n",
  );
  assert.equal(
    lstatSync(resolve(
      value.runDir,
      ".private",
      "omega-cli-runtime",
      privateRuntime.pnpmWorkspaceMaterialization.entries[0].path,
    )).isDirectory(),
    true,
  );
});

test("writes a signed schema-valid fixture receipt without claiming schema authenticity", async (t) => {
  const value = fixture(t);
  let childEnvironment;
  const receipt = await runTerminalBenchReleaseGate(gateOptions(value, {
    execute: true,
    label: "release-fixture",
    runBatch: fakeBatch(undefined, (prepared) => {
      childEnvironment = prepared.childEnvironment;
      assert.equal(prepared.batchDrivePath, resolve(here, "batch-drive.mjs"));
    }),
  }));

  assert.equal(receipt.status, "completed");
  assert.equal(receipt.run.trialCount, 10);
  assert.deepEqual(receipt.trials.map((trial) => trial.sourceTaskId), REAL_TEN_TRIAL_CANDIDATE_IDS);
  assert.ok(receipt.trials.every((trial) => trial.image.workdir === "/app"));
  assert.ok(receipt.trials.every((trial) => trial.runtimeLimits.terminalTools.defaultTimeoutMs === 0));
  assert.ok(receipt.trials.every((trial) => (
    trial.runtimeRoute.kind === TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND &&
    trial.runtimeRoute.model === RELEASE_MODEL &&
    trial.runtimeRoute.provider === "openai" &&
    trial.runtimeRoute.authMode === "oauth"
  )));
  assert.equal(receipt.authority.keyId, value.authority.keyId);
  assert.equal("publicKey" in receipt.authority, false);
  assert.equal(checkTerminalBenchReleaseReceiptSchema(receipt).authenticity, "not-verified");
  assert.equal(checkTerminalBenchReleaseReceiptSchema(receipt).promotionEligible, false);

  assert.equal(childEnvironment.OMEGA_TB_LLM_CALL_TIMEOUT_MS, "0");
  assert.equal(childEnvironment.OMEGA_CODEX_FORCE_HTTP1, "1");
  assert.equal(childEnvironment.OMEGA_CODEX_FETCH_RETRIES, "0");
  assert.equal(childEnvironment.TUI_SIM_CODEX_FETCH_RETRIES, undefined);
  assert.equal(childEnvironment.OMEGA_TB_MAX_TURNS, "unbounded");
  assert.equal(childEnvironment.OMEGA_TB_TOOL_TIMEOUT_MS, "0");
  assert.equal(childEnvironment.TUI_SIM_NO_PROGRESS_STALL_MS, "0");
  assert.equal(childEnvironment.TUI_SIM_MAX_CONTINUATIONS, "0");
  assert.equal(childEnvironment.TUI_SIM_CONTINUATIONS, "0");
  assert.equal(childEnvironment.TUI_SIM_SETUP_COMMANDS, undefined);
  assert.equal(childEnvironment.OMEGA_OPENAI_MODEL, undefined);
  assert.equal(childEnvironment.OPENAI_MODEL, undefined);
  assert.equal(childEnvironment.OMEGA_PROVIDERS_FILE, undefined);
  assert.equal(childEnvironment.OMEGA_BIN, resolve(value.runDir, ".private", "omega-cli-runtime", "dist", "index.js"));
  assert.match(receipt.execution.launcher.privateRuntime.treeSha256, /^[a-f0-9]{64}$/u);
  const pnpmWorkspaceState = receipt.execution.launcher.privateRuntime.pnpmWorkspaceState;
  const pnpmWorkspaceMaterialization =
    receipt.execution.launcher.privateRuntime.pnpmWorkspaceMaterialization;
  assert.equal(pnpmWorkspaceState.changedDuringDeploy, true);
  assert.equal(pnpmWorkspaceMaterialization.materializedCount, 1);
  assert.equal(pnpmWorkspaceState.preDeploy.sha256, pnpmWorkspaceState.restored.sha256);
  assert.notEqual(pnpmWorkspaceState.preDeploy.sha256, pnpmWorkspaceState.deployObserved.sha256);
  assert.equal(
    readFileSync(resolve(value.runDir, ".private", pnpmWorkspaceState.statePath), "utf8"),
    "{\"fixture\":\"before-deploy\"}\n",
  );
  assert.equal(
    readFileSync(resolve(value.runDir, ".private", pnpmWorkspaceState.observedArtifactPath), "utf8"),
    "{\"fixture\":\"after-deploy\"}\n",
  );
  assert.equal(
    lstatSync(resolve(value.runDir, ".private", pnpmWorkspaceState.observedArtifactPath)).mode & 0o7777,
    0o400,
  );
  assert.equal(childEnvironment.TUI_SIM_RELEASE_NODE_BIN, value.toolchain.node.path);
  assert.equal(childEnvironment.TUI_SIM_RELEASE_NODE_BIN_SHA256, value.toolchain.node.sha256);
  const privateDockerPath = resolve(value.runDir, ".private", "process-environment", "bin", "docker");
  assert.equal(childEnvironment.TUI_SIM_RELEASE_DOCKER_BIN, privateDockerPath);
  assert.equal(sha256(readFileSync(privateDockerPath)), value.toolchain.docker.sha256);
  assert.equal(lstatSync(privateDockerPath).mode & 0o7777, 0o500);
  assert.equal(lstatSync(privateDockerPath).nlink, 1);
  assert.equal(receipt.execution.processEnvironment.dockerExecutable.execution, "private-owner-only-byte-copy");
  assert.equal(receipt.execution.processEnvironment.dockerExecutable.sourceSha256, value.toolchain.docker.sha256);

  const publicText = readFileSync(resolve(value.runDir, "terminal-bench-release-gate.json"), "utf8");
  const privateText = readFileSync(resolve(value.runDir, ".private", "terminal-bench-release-gate.json"), "utf8");
  const privateEvidence = JSON.parse(readFileSync(
    resolve(value.runDir, ".private", "terminal-bench-release-private-evidence.json"),
    "utf8",
  ));
  assert.equal(privateEvidence.processEnvironment.pathSha256, receipt.execution.processEnvironment.pathSha256);
  assert.equal(privateEvidence.processEnvironment.dockerExecutable.path, "process-environment/bin/docker");
  assert.equal(privateEvidence.processEnvironment.dockerExecutable.sha256, value.toolchain.docker.sha256);
  assert.ok(privateEvidence.processEnvironment.childVariableNames.includes("TUI_SIM_REQUIRED_MODEL"));
  assert.equal(privateEvidence.processEnvironment.childVariableNames.includes("NODE_OPTIONS"), false);
  assert.equal(privateEvidence.processEnvironment.childVariableNames.includes("DOCKER_HOST"), false);
  assert.equal(publicText.includes(TEST_ACCESS_TOKEN), false);
  assert.equal(publicText.includes(TEST_ACCOUNT_ID), false);
  assert.equal(publicText.includes(value.authorityDir), false);
  assert.equal(privateText.includes(TEST_ACCESS_TOKEN), false);
  assert.equal(publicText.includes("rawPtyPath"), false);
  assert.equal(privateText.includes("rawPtyPath"), true);
});

test("the full release gate preserves execution attestations as non-quality evidence", async (t) => {
  const value = fixture(t);
  const receipt = await runTerminalBenchReleaseGate(gateOptions(value, {
    execute: true,
    label: "execution-attestation-fixture",
    runBatch: fakeBatch(undefined, undefined, { executionAttestation: true }),
  }));

  assert.equal(receipt.status, "completed");
  assert.equal(receipt.run.trialCount, 10);
  assert.ok(receipt.trials.every((trial) => trial.runtimeRoute.agentExecution.kind === "executed-unverified"));
  assert.ok(receipt.trials.every((trial) => trial.runtimeRoute.agentExecution.protocol ===
    "omega-alpha-parity-execution-attestation/v2"));
  assert.equal(checkTerminalBenchReleaseReceiptSchema(receipt).promotionEligible, false);
  assert.ok(receipt.trials.some((trial) => trial.grader.passed === false));
});

test("the full release gate preserves empty public requirement evidence as non-quality evidence", async (t) => {
  const value = fixture(t);
  const receipt = await runTerminalBenchReleaseGate(gateOptions(value, {
    execute: true,
    label: "empty-execution-attestation-fixture",
    runBatch: fakeBatch(undefined, undefined, {
      executionAttestation: true,
      emptyExecutionRequirementEvidence: true,
    }),
  }));

  assert.equal(receipt.status, "completed");
  assert.ok(receipt.trials.every((trial) => trial.runtimeRoute.agentExecution.kind === "executed-unverified"));
  assert.ok(receipt.trials.every((trial) =>
    trial.runtimeRoute.canonicalEvidence.agentExecutionAttestation.verifier.result.withheldReason ===
      "no_public_requirement_evidence"));
  assert.ok(receipt.trials.every((trial) =>
    trial.runtimeRoute.canonicalEvidence.agentExecutionAttestation.verifier.result.requirementEvidence.length === 0));
  assert.equal(checkTerminalBenchReleaseReceiptSchema(receipt).promotionEligible, false);
  assert.ok(receipt.trials.some((trial) => trial.grader.passed === false));
});

test("retains a private deferred setup result and reports only its safe reason", async (t) => {
  const value = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(value, {
      execute: true,
      runBatch: async (prepared) => {
        writeFileSync(prepared.paths.privateResult, `${JSON.stringify({
          status: "deferred",
          results: prepared.selectedTasks.map((task) => ({
            id: task.id,
            campaign: {
              kind: CAMPAIGN_TASK_STATE_KIND,
              setup_failed: true,
              provider_attempted: false,
              executed: false,
              accepted: false,
              deferred: true,
            },
            summary: { reason: "model-isolation-unavailable" },
            verdict: { isolationError: "private setup detail must not enter the public receipt" },
          })),
        }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        return {
          status: 0,
          stdoutSha256: "d".repeat(64),
          stdoutSize: 123,
          stderrSha256: "e".repeat(64),
          stderrSize: 456,
        };
      },
    })),
    /did not complete \(model-isolation-unavailable\)/u,
  );

  const publicReceiptText = readFileSync(
    resolve(value.runDir, "terminal-bench-release-gate.json"),
    "utf8",
  );
  const privateReceipt = JSON.parse(readFileSync(
    resolve(value.runDir, ".private", "terminal-bench-release-gate.json"),
    "utf8",
  ));
  assert.equal(publicReceiptText.includes("private setup detail"), false);
  assert.equal(privateReceipt.private.privateResultPath, resolve(value.runDir, ".private", "result.json"));
  assert.equal(privateReceipt.execution.batch.stdoutSize, 123);
  assert.equal(privateReceipt.execution.batch.stderrSize, 456);
});

test("restores only pnpm deploy metadata and rejects every other dependency mutation", async (t) => {
  const value = fixture(t);
  const options = gateOptions(value, {
    execute: true,
    runBatch: fakeBatch(),
  });
  const deployFixture = options.deployLauncher;
  options.deployLauncher = (deployment) => {
    const result = deployFixture(deployment);
    const dependencyPath = resolve(
      deployment.repoRoot,
      "node_modules",
      ".fixture-isolated-dependency",
      "index.js",
    );
    chmodSync(dependencyPath, 0o600);
    writeFileSync(
      dependencyPath,
      "export const tampered = true;\n",
    );
    return result;
  };
  await assert.rejects(
    () => runTerminalBenchReleaseGate(options),
    /private builder dependency or store bytes changed after build/u,
  );
  assert.equal(
    readFileSync(resolve(value.runDir, ".private", "builder", "source", "node_modules", ".pnpm-workspace-state.json"), "utf8"),
    "{\"fixture\":\"before-deploy\"}\n",
  );
});

test("rejects every escaping runtime symlink outside the exact pnpm Omega workspace shape", async (t) => {
  const value = fixture(t);
  const options = gateOptions(value);
  const deployFixture = options.deployLauncher;
  options.deployLauncher = (deployment) => {
    const result = deployFixture(deployment);
    symlinkSync(value.root, resolve(deployment.runtimeRoot, "node_modules", "unexpected-external-link"));
    return result;
  };
  await assert.rejects(
    () => runTerminalBenchReleaseGate(options),
    /private CLI runtime contains an unsupported escaping symlink/u,
  );
});

test("test fixture observations cannot reach policy eligibility or bypass production governance", async (t) => {
  const value = fixture(t);
  const receipt = await runTerminalBenchReleaseGate(gateOptions(value, {
    execute: true,
    runBatch: fakeBatch((result, prepared) => {
      for (const [index, taskResult] of result.results.entries()) {
        taskResult.oracle.pass = true;
        const graderDescriptor = taskResult.terminalBenchRelease.grader.evidenceArtifact;
        const graderPath = resolve(prepared.runDir, graderDescriptor.path);
        const grader = JSON.parse(readFileSync(graderPath, "utf8"));
        grader.output = taskResult.oracle;
        rmSync(graderPath);
        taskResult.terminalBenchRelease.grader.evidenceArtifact = privateArtifact(
          prepared,
          graderDescriptor.path,
          grader,
        );
        if (index === 0) {
          const selectedTask = prepared.selectedTasks[index];
          const taskBindingSha256 = terminalBenchReleaseTaskBindingSha256(selectedTask);
          const runtimeDescriptor = taskResult.terminalBenchRelease.runtimeRoute.artifact;
          const runtimePath = resolve(prepared.runDir, runtimeDescriptor.path);
          const witnessedRaw = createNonPromotableRuntimeEvidenceFixture({
            accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
            operationCount: 17,
            failedFirstAttempt: false,
            providerDurationMs: 300_001,
            terminalToolDurationMs: 60_001,
            completedModelTurns: 17,
            maxCompletedModelTurnIndex: 17,
            taskId: selectedTask.id,
            taskBindingSha256,
          });
          const witnessed = validateTerminalBenchRuntimeRouteWitness(witnessedRaw, {
            accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
            testOnly: true,
            taskId: selectedTask.id,
            taskBindingSha256,
          });
          rmSync(runtimePath);
          const artifact = privateArtifact(prepared, runtimeDescriptor.path, witnessedRaw);
          taskResult.terminalBenchRelease.runtimeRoute = { ...witnessed, artifact };
          taskResult.terminalBenchRelease.officialTrial.providerOperations = 17;
          taskResult.terminalBenchRelease.officialTrial.physicalProviderAttempts = 17;
        }
      }
      return result;
    }),
  }));
  assert.equal(receipt.promotion.promotionEligible, false);
  assert.ok(receipt.promotion.reasons.includes("no-task-empirically-exceeded-all-prior-runtime-boundaries"));
  assert.throws(
    () => verifyTrustedTerminalBenchReleaseReceipt({
      receiptPath: resolve(value.runDir, "terminal-bench-release-gate.json"),
      authorityPublicKeyPath: value.authorityPublicKeyPath,
      expectedKeyId: value.authority.keyId,
      privateEvidencePath: resolve(value.runDir, ".private", "terminal-bench-release-private-evidence.json"),
      loadGovernance: () => value.governance,
    }),
    /test-fixture receipts are never trusted/u,
  );
});

test("requires a clean committed tree and the exact canonical ten-task source map", async (t) => {
  const dirty = fixture(t);
  await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(dirty, { spawn: gitSpawn({ dirty: true }) })),
    /clean committed Git tree/u,
  );

  const duplicate = fixture(t);
  const duplicateReceipt = JSON.parse(readFileSync(duplicate.sourceReceiptPath, "utf8"));
  duplicateReceipt.selectedTaskIds[1] = duplicateReceipt.selectedTaskIds[0];
  writeFileSync(duplicate.sourceReceiptPath, `${JSON.stringify(duplicateReceipt, null, 2)}\n`);
  await assert.rejects(() => prepareTerminalBenchReleaseGate(gateOptions(duplicate)), /duplicate selected task IDs/u);
  assert.throws(() => assertExactReleaseSourceIds(["only-one"]), /exactly 10/u);

  const stale = fixture(t);
  const staleReceipt = JSON.parse(readFileSync(stale.sourceReceiptPath, "utf8"));
  staleReceipt.selectedTasks[0].contentSha256 = "0".repeat(64);
  writeFileSync(stale.sourceReceiptPath, `${JSON.stringify(staleReceipt, null, 2)}\n`);
  await assert.rejects(() => prepareTerminalBenchReleaseGate(gateOptions(stale)), /source-integrity receipt is stale/u);
});

test("rejects source, root, repository, launcher, credential, and inherited-cap overrides", async (t) => {
  for (const [name, override] of [
    ["lockPath", "/tmp/lock.json"],
    ["datasetRoot", "/tmp/dataset"],
    ["repoRoot", "/tmp/repo"],
    ["batchDrivePath", "/tmp/batch-drive.mjs"],
  ]) {
    const value = fixture(t);
    await assert.rejects(() => prepareTerminalBenchReleaseGate(gateOptions(value, { [name]: override })), /rejects .*overrides/u);
  }
  for (const [name, override, expected] of [
    ["TUI_SIM_TERMINAL_BENCH_ROOT", "/tmp/dataset", /TERMINAL_BENCH_ROOT overrides/u],
    ["OMEGA_BIN", "/tmp/omega", /inherited OMEGA_BIN/u],
    ["OMEGA_TB_MAX_TURNS", "unbounded", /only the gate may set/u],
    ["OMEGA_TB_TOOL_TIMEOUT_MS", "0", /only the gate may set/u],
    ["TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID", TEST_MODEL_SANDBOX_IMAGE_ID, /rejects inherited model-sandbox image IDs/u],
    ["OMEGA_CHAT_TOKEN_BUDGET", "100", /token or cost caps/u],
  ]) {
    const value = fixture(t);
    await assert.rejects(
      () => prepareTerminalBenchReleaseGate(gateOptions(value, { env: { ...value.env, [name]: override } })),
      expected,
    );
  }
});

test("rejects inherited setup commands and every model or provider override route", async (t) => {
  for (const [name, override] of [
    ["TUI_SIM_SETUP_COMMANDS", `/model ${RELEASE_MODEL}-other`],
    ["TUI_SIM_SETUP_COMMANDS", "/provider anthropic"],
    ["TUI_SIM_SETUP_COMMANDS", "/effort low"],
    ["TUI_SIM_BACKEND", "openai"],
    ["TUI_SIM_MODEL", `${RELEASE_MODEL}-other`],
    ["OMEGA_OPENAI_MODEL", `${RELEASE_MODEL}-other`],
    ["OPENAI_MODEL", `${RELEASE_MODEL}-other`],
    ["OMEGA_PROVIDERS_FILE", "/tmp/foreign-providers.json"],
    ["OPENAI_BASE_URL", "https://foreign-provider.invalid/v1"],
    ["OMEGA_CODEX_FORCE_HTTP1", "0"],
    ["OMEGA_CODEX_FETCH_RETRIES", "3"],
    ["TUI_SIM_CODEX_FETCH_RETRIES", "3"],
    ["OMEGA_FUTURE_PROVIDER_MODEL", `${RELEASE_MODEL}-other`],
  ]) {
    const value = fixture(t);
    await assert.rejects(
      () => prepareTerminalBenchReleaseGate(gateOptions(value, { env: { ...value.env, [name]: override } })),
      /rejects inherited setup, model, or provider overrides/u,
    );
  }
});

test("rejects Node, loader, shell, package-manager, Git, Docker, proxy, and CA injection before build", async (t) => {
  for (const [name, injectedValue] of [
    ["NODE_OPTIONS", "--require=/tmp/release-preload-secret.cjs"],
    ["NODE_PATH", "/tmp/release-node-path-secret"],
    ["BASH_ENV", "/tmp/release-bash-env-secret"],
    ["LD_PRELOAD", "/tmp/release-ld-preload-secret.so"],
    ["DYLD_INSERT_LIBRARIES", "/tmp/release-dyld-secret.dylib"],
    ["npm_config_userconfig", "/tmp/release-npmrc-secret"],
    ["PNPM_HOME", "/tmp/release-pnpm-secret"],
    ["GIT_CONFIG_COUNT", "1-release-git-secret"],
    ["GIT_PAGER", "release-git-pager-secret"],
    ["DOCKER_HOST", "tcp://release-docker-secret.invalid:2376"],
    ["DOCKER_CONTEXT", "release-docker-context-secret"],
    ["DOCKER_CONFIG", "/tmp/release-docker-config-secret"],
    ["HTTPS_PROXY", "https://release-proxy-secret.invalid"],
    ["NODE_EXTRA_CA_CERTS", "/tmp/release-ca-secret.pem"],
  ]) {
    const value = fixture(t);
    let buildCalled = false;
    const error = await assert.rejects(
      () => prepareTerminalBenchReleaseGate(gateOptions(value, {
        env: { ...value.env, [name]: injectedValue },
        buildLauncher: () => {
          buildCalled = true;
          return { status: 0 };
        },
      })),
      /rejects process, build, shell, Git, Docker, proxy, or CA injection variables/u,
    );
    assert.equal(buildCalled, false);
    assert.equal(String(error).includes(injectedValue), false);
  }
});

test("constructs build and campaign environments without parent inheritance", async (t) => {
  const value = fixture(t);
  const marker = "unrelated-parent-secret-must-not-be-inherited";
  let buildEnvironment;
  let childEnvironment;
  const receipt = await runTerminalBenchReleaseGate(gateOptions(value, {
    execute: true,
    env: { ...value.env, UNRELATED_PARENT_SECRET: marker, SSH_AUTH_SOCK: `/tmp/${marker}` },
    buildLauncher: ({ env }) => {
      buildEnvironment = env;
      return { status: 0 };
    },
    runBatch: fakeBatch(undefined, (prepared) => {
      childEnvironment = prepared.childEnvironment;
    }),
  }));
  for (const environment of [buildEnvironment, childEnvironment]) {
    assert.equal(environment.UNRELATED_PARENT_SECRET, undefined);
    assert.equal(environment.SSH_AUTH_SOCK, undefined);
    assert.equal(Object.values(environment).includes(marker), false);
    assert.equal(environment.NODE_OPTIONS, undefined);
    assert.equal(environment.NODE_PATH, undefined);
    assert.equal(environment.BASH_ENV, undefined);
    assert.equal(environment.LD_PRELOAD, undefined);
    assert.equal(environment.DYLD_INSERT_LIBRARIES, undefined);
    assert.equal(environment.DOCKER_HOST, undefined);
    assert.equal(environment.DOCKER_CONTEXT, undefined);
    assert.equal(environment.GIT_PAGER, undefined);
    assert.equal(environment.OMEGA_BROWSER_MAX_ACCESSIBILITY_SNAPSHOT_CHARS, undefined);
    assert.equal(environment.OMEGA_BROWSER_MAX_TEXT_PREVIEW_CHARS, undefined);
    assert.equal(environment.OMEGA_BROWSER_MAX_HTML_PREVIEW_CHARS, undefined);
    for (const name of ["dirname", "sed", "shell", "uname"]) {
      assert.equal(environment.PATH.split(delimiter).includes(dirname(value.toolchain[name].path)), true);
    }
  }
  assert.equal(value.toolchain.shell.path, realpathSync("/bin/sh"));
  assert.equal(value.toolchain.sed.path, realpathSync("/usr/bin/sed"));
  assert.equal(value.toolchain.dirname.path, realpathSync("/usr/bin/dirname"));
  assert.equal(value.toolchain.uname.path, realpathSync("/usr/bin/uname"));
  assert.match(childEnvironment.HOME, /\.private\/process-environment\/home$/u);
  assert.match(childEnvironment.DOCKER_CONFIG, /\.private\/process-environment\/docker-config$/u);
  assert.equal(childEnvironment.TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID, TEST_MODEL_SANDBOX_IMAGE_ID);
  assert.equal(receipt.execution.processEnvironment.parentInheritance, "none");
  assert.equal(
    receipt.execution.processEnvironment.dockerTransport.kind,
    "omega-terminal-bench-release-docker-runtime/v1",
  );
  assert.equal(receipt.execution.processEnvironment.dockerTransport.transport, "local-owner-only-unix-socket");
  assert.equal(receipt.execution.processEnvironment.dockerTransport.socket.type, "test-file");
  assert.equal(
    receipt.execution.processEnvironment.dockerTransport.buildxExecutableSha256,
    value.toolchain.dockerBuildx.sha256,
  );
  const privateDockerConfig = JSON.parse(readFileSync(resolve(childEnvironment.DOCKER_CONFIG, "config.json"), "utf8"));
  assert.equal(privateDockerConfig.currentContext, "omega-terminal-bench-release");
  assert.deepEqual(privateDockerConfig.cliPluginsExtraDirs, [dirname(value.toolchain.dockerBuildx.path)]);
  assert.equal(JSON.stringify(receipt).includes(marker), false);
});

test("rejects API-key fallback and account swaps without exposing credential values", async (t) => {
  const value = fixture(t);
  const apiKey = "api-key-must-not-appear-in-release-gate-error";
  const error = await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(value, { env: { ...value.env, OPENAI_API_KEY: apiKey } })),
    /API-key fallback/u,
  );
  assert.equal(String(error).includes(apiKey), false);

  const accountSwap = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(accountSwap, {
      execute: true,
      runBatch: async (prepared) => {
        const result = await successfulBatchResult(prepared);
        writeFileSync(prepared.paths.privateResult, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        const store = JSON.parse(readFileSync(accountSwap.connectStorePath, "utf8"));
        store.credentials.openai.meta.chatgptAccountId = "swapped-account";
        writeFileSync(accountSwap.connectStorePath, `${JSON.stringify(store, null, 2)}\n`);
        chmodSync(accountSwap.connectStorePath, 0o600);
        return { status: 0 };
      },
    })),
    /OAuth account binding changed during execution/u,
  );
});

test("rejects unsafe public labels and reused output state", async (t) => {
  for (const label of ["../secret", "UPPERCASE", "secret/path", "line\nbreak", "a".repeat(65)]) {
    const value = fixture(t);
    await assert.rejects(() => prepareTerminalBenchReleaseGate(gateOptions(value, { label })), /release label/u);
  }
  const reused = fixture(t);
  mkdirSync(reused.runDir);
  await assert.rejects(() => prepareTerminalBenchReleaseGate(gateOptions(reused)), /existing or reused output state/u);

  const sharedAncestry = fixture(t);
  chmodSync(sharedAncestry.root, 0o770);
  await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(sharedAncestry)),
    /shared group\/world-writable directory/u,
  );
});

test("canonical promotional launcher rejects aliases and caller-selected executable shims", (t) => {
  const npmInvocation = spawnSync("sh", ["terminal-bench-release-clean-env.sh"], {
    cwd: here,
    encoding: "utf8",
    env: { ...process.env, npm_lifecycle_event: "release:terminal-bench:spend:campaign" },
  });
  assert.equal(npmInvocation.status, 2);
  assert.match(npmInvocation.stderr, /invoke terminal-bench-release-clean-env\.sh directly/u);

  const shimRoot = mkdtempSync(join(tmpdir(), "omega-release-docker-shim-"));
  t.after(() => rmSync(shimRoot, { recursive: true, force: true }));
  const marker = join(shimRoot, "executed");
  const fakeDocker = join(shimRoot, "docker");
  writeFileSync(fakeDocker, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\nexit 0\n`);
  chmodSync(fakeDocker, 0o755);
  const directInvocationEnv = { ...process.env };
  delete directInvocationEnv.npm_lifecycle_event;
  const shimInvocation = spawnSync("sh", ["terminal-bench-release-clean-env.sh"], {
    cwd: here,
    encoding: "utf8",
    env: { ...directInvocationEnv, OMEGA_RELEASE_DOCKER_BUILDX: fakeDocker },
  });
  assert.equal(shimInvocation.status, 2);
  assert.match(shimInvocation.stderr, /rejects caller-selected release executables/u);
  assert.equal(lstatSync(fakeDocker).isFile(), true);
  assert.throws(() => lstatSync(marker));

  const scripts = JSON.parse(readFileSync(resolve(here, "package.json"), "utf8")).scripts;
  for (const name of [
    "release:terminal-bench:no-spend:preflight",
    "release:terminal-bench:spend:campaign",
  ]) {
    assert.match(scripts[name], /npm aliases are non-promotional/u);
  }
});

test("rejects bounded runtime witnesses and mutable image or grader evidence", async (t) => {
  const bounded = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(bounded, {
      execute: true,
      runBatch: fakeBatch((result, prepared) => {
        const limits = {
          ...RUNTIME_LIMITS,
          turns: { unbounded: false, maxTurns: 16 },
          terminalTools: { defaultTimeoutMs: 60_000, unbounded: false },
        };
        const path = resolve(prepared.runDir, result.results[0].terminalBenchRelease.runtimeLimits.artifact.path);
        rmSync(path);
        const artifact = privateArtifact(prepared, relative(prepared.runDir, path), limits);
        result.results[0].terminalBenchRelease.runtimeLimits = { ...limits, artifact };
        return result;
      }),
    })),
    /runtime-produced route and no-limits witness/u,
  );

  const mutableImage = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(mutableImage, {
      execute: true,
      runBatch: fakeBatch((result) => {
        result.results[0].terminalBenchRelease.image.launch = "docker-run-by-tag";
        return result;
      }),
    })),
    /immutable image and container execution binding/u,
  );

  const graderSwap = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(graderSwap, {
      execute: true,
      runBatch: fakeBatch((result) => {
        result.results[0].oracle.pass = !result.results[0].oracle.pass;
        return result;
      }),
    })),
    /grader artifact is not bound/u,
  );
});

test("rejects post-setup runtime model, provider, and OAuth route swaps", async (t) => {
  for (const mutateRoute of [
    (route) => ({ ...route, runtime: { ...route.runtime, provider: { ...route.runtime.provider, model: `${RELEASE_MODEL}-other` } } }),
    (route) => ({ ...route, runtime: { ...route.runtime, provider: { ...route.runtime.provider, provider: "anthropic" } } }),
    (route) => ({ ...route, runtime: { ...route.runtime, provider: { ...route.runtime.provider, providerId: `${RELEASE_MODEL}-other` } } }),
    (route) => ({ ...route, runtime: { ...route.runtime, provider: { ...route.runtime.provider, authMode: "apiKey" } } }),
    (route) => ({ ...route, runtime: { ...route.runtime, provider: { ...route.runtime.provider, oauthAccountBinding: `sha256:${"2".repeat(64)}` } } }),
    (route) => ({ ...route, agentParity: { ...route.agentParity, successfulAgentTaskRuns: 0 } }),
  ]) {
    const value = fixture(t);
    await assert.rejects(
      () => runTerminalBenchReleaseGate(gateOptions(value, {
        execute: true,
        runBatch: fakeBatch((result, prepared) => {
          const route = mutateRoute(RUNTIME_ROUTE_RAW);
          const path = resolve(prepared.runDir, result.results[0].terminalBenchRelease.runtimeRoute.artifact.path);
          rmSync(path);
          result.results[0].terminalBenchRelease.runtimeRoute.artifact = privateArtifact(
            prepared,
            relative(prepared.runDir, path),
            route,
          );
          return result;
        }),
      })),
      /post-setup runtime active-model\/provider\/OAuth-route witness/u,
    );
  }
});

test("detects source, private-launcher, tool, PTY, symlink, and rename-boundary swaps", async (t) => {
  const sourceSwap = fixture(t);
  await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(sourceSwap, {
      spawn: gitSpawn({ alteredSourcePath: "bench/harnesses/tui-real-simulation/pty-harness/batch-drive.mjs" }),
    })),
    /source differs from clean commit/u,
  );

  const launcherSwap = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(launcherSwap, {
      execute: true,
      runBatch: async (prepared) => {
        const result = await successfulBatchResult(prepared);
        writeFileSync(prepared.paths.privateResult, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        chmodSync(prepared.paths.launcher, 0o600);
        writeFileSync(prepared.paths.launcher, "altered private launcher\n");
        return { status: 0 };
      },
    })),
    /private launcher changed during execution/u,
  );

  const toolSwap = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(toolSwap, {
      execute: true,
      runBatch: async (prepared) => {
        const result = await successfulBatchResult(prepared);
        writeFileSync(prepared.paths.privateResult, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        writeFileSync(toolSwap.toolchain.docker.path, "#!/bin/sh\nexit 7\n");
        chmodSync(toolSwap.toolchain.docker.path, 0o755);
        return { status: 0 };
      },
    })),
    /trusted docker executable changed/u,
  );

  const privateDockerSwap = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(privateDockerSwap, {
      execute: true,
      runBatch: async (prepared) => {
        const result = await successfulBatchResult(prepared);
        writeFileSync(prepared.paths.privateResult, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        const path = prepared.childEnvironment.TUI_SIM_RELEASE_DOCKER_BIN;
        chmodSync(path, 0o700);
        writeFileSync(path, "#!/bin/sh\nexit 9\n");
        return { status: 0 };
      },
    })),
    /private Docker executable changed after preflight/u,
  );

  const ptySwap = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(ptySwap, {
      execute: true,
      runBatch: fakeBatch((result) => {
        result.results[0].campaign.raw_pty.sha256 = "0".repeat(64);
        return result;
      }),
    })),
    /missing real PTY evidence/u,
  );

  const linkedSource = fixture(t);
  const sourceLink = resolve(linkedSource.root, "linked-source-integrity.json");
  symlinkSync(linkedSource.sourceReceiptPath, sourceLink);
  await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(linkedSource, { sourceReceiptPath: sourceLink })),
    /non-symlink regular file/u,
  );

  const renamedWitness = fixture(t);
  await assert.rejects(
    () => runTerminalBenchReleaseGate(gateOptions(renamedWitness, {
      execute: true,
      runBatch: fakeBatch((result, prepared) => {
        const descriptor = result.results[0].terminalBenchRelease.runtimeLimits.artifact;
        const path = resolve(prepared.runDir, descriptor.path);
        renameSync(path, `${path}.replaced`);
        writeFileSync(path, `${JSON.stringify({ ...RUNTIME_LIMITS, replacement: true })}\n`, { mode: 0o600 });
        return result;
      }),
    })),
    /bytes do not match their runtime-produced digest/u,
  );
});

test("pins git despite a later PATH shim and drives the default batch with pinned Node", async (t) => {
  const value = fixture(t);
  const commands = [];
  const shimDir = resolve(value.root, "path-shims");
  mkdirSync(shimDir);
  writeExecutable(resolve(shimDir, "git"), "#!/bin/sh\nexit 99\n");
  const prepared = await prepareTerminalBenchReleaseGate(gateOptions(value, {
    env: { ...value.env, PATH: shimDir },
    spawn: gitSpawn({ commands }),
  }));
  assert.ok(commands.length > 0);
  assert.ok(commands.every((entry) => entry.executable === value.toolchain.git.path));
  prepared.paths = { selectedSpec: "/private/selected.json" };
  const invocation = terminalBenchReleaseBatchInvocation(prepared);
  assert.equal(invocation.executable, value.toolchain.node.path);
  assert.equal(invocation.args.includes("--token-budget"), false);
  assert.equal(invocation.args.includes("--cost-budget-usd"), false);
});

test("private release runtime rejects the known 8000 browser-grounding cap", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "omega-terminal-bench-runtime-cap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = resolve(root, "runtime");
  const capPath = resolve(runtime, "node_modules", "@omega", "core", "dist", "context-admission.js");
  mkdirSync(dirname(capPath), { recursive: true, mode: 0o700 });
  writeFileSync(capPath, "const DEFAULT_BROWSER_GROUNDING_MAX_CHARS = 8_000;\n", { mode: 0o600 });
  assert.throws(
    () => assertTerminalBenchReleaseRuntimeHasNoKnownCaps(runtime),
    /known 8000 browser-grounding cap/u,
  );
  writeFileSync(capPath, "const BROWSER_GROUNDING_CAP_REMOVED = true;\n", { mode: 0o600 });
  assert.deepEqual(assertTerminalBenchReleaseRuntimeHasNoKnownCaps(runtime), {
    kind: "omega-terminal-bench-release-child-runtime-cap-scan/v1",
    knownBrowserGroundingCap: "absent",
    scannedFiles: 1,
  });
});

test("runtime witness and batch input validators reject every hidden cap regression", (t) => {
  assert.deepEqual(validateTerminalBenchRuntimeLimitsWitness(RUNTIME_LIMITS_RAW, {
    accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
  }), RUNTIME_LIMITS);
  assert.deepEqual(
    validateTerminalBenchRuntimeRouteWitness(RUNTIME_ROUTE_RAW, {
      accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
      testOnly: true,
    }),
    RUNTIME_ROUTE,
  );
  for (const mutate of [
    (value) => ({ ...value, runtime: { ...value.runtime, turns: { unbounded: false, maxTurns: 16 } } }),
    (value) => ({ ...value, runtime: { ...value.runtime, controller: { ...value.runtime.controller, progressWatchdog: "300000ms" } } }),
    (value) => ({ ...value, runtime: { ...value.runtime, provider: { ...value.runtime.provider, model: `${RELEASE_MODEL}-other` } } }),
    (value) => ({ ...value, runtime: { ...value.runtime, provider: { ...value.runtime.provider, provider: "anthropic" } } }),
    (value) => ({ ...value, runtime: { ...value.runtime, provider: { ...value.runtime.provider, authMode: "apiKey" } } }),
    (value) => ({ ...value, runtime: { ...value.runtime, terminalTools: { defaultTimeoutMs: 60_000, unbounded: false, hardIsolationProven: true } } }),
  ]) {
    const bounded = mutate(RUNTIME_LIMITS_RAW);
    assert.throws(
      () => validateTerminalBenchRuntimeLimitsWitness(bounded, {
        accountBindingSha256: TEST_ACCOUNT_BINDING_SHA256,
      }),
      /runtime-produced route and no-limits witness/u,
    );
  }

  const root = mkdtempSync(join(realpathSync(tmpdir()), "omega-terminal-bench-batch-input-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const launcher = resolve(root, "omega.js");
  const snapshot = resolve(root, "snapshot");
  const runDir = resolve(root, "run");
  const privateDir = resolve(runDir, ".private");
  const specBytes = Buffer.from("[]\n");
  writeFileSync(launcher, "export {};\n");
  mkdirSync(snapshot);
  mkdirSync(runDir, { mode: 0o700 });
  mkdirSync(privateDir, { mode: 0o700 });
  const env = {
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    TUI_SIM_BACKEND: "openai",
    TUI_SIM_EFFORT: RELEASE_EFFORT,
    TUI_SIM_REQUIRED_MODEL: RELEASE_MODEL,
    TUI_SIM_REQUIRED_EFFORT: RELEASE_EFFORT,
    OMEGA_BIN: launcher,
    TUI_SIM_RELEASE_OMEGA_BIN_SHA256: sha256(readFileSync(launcher)),
    TUI_SIM_RELEASE_SELECTED_SPEC_SHA256: sha256(specBytes),
    TUI_SIM_RELEASE_TASK_SNAPSHOT_ROOT: snapshot,
    TUI_SIM_TERMINAL_BENCH_ROOT: snapshot,
    TUI_SIM_NO_PROGRESS_STALL_MS: "0",
    TUI_SIM_MAX_CONTINUATIONS: "0",
    TUI_SIM_CONTINUATIONS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_CODEX_FORCE_HTTP1: "1",
    OMEGA_CODEX_FETCH_RETRIES: "0",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    TUI_SIM_RELEASE_IMAGE_LOCK_SHA256: TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256,
    TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256: MODEL_SANDBOX_DOCKERFILE_SHA256,
    TUI_SIM_RUN_DIR: runDir,
    OMEGA_TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY: JSON.stringify({
      kind: "omega-terminal-bench-release-output-boundary/v1",
      releaseRoot: root,
      runDir,
      privateDir,
      rootIdentity: directoryIdentity(root),
      runIdentity: directoryIdentity(runDir),
      privateIdentity: directoryIdentity(privateDir),
    }),
  };
  assert.doesNotThrow(() => assertTerminalBenchReleaseBatchInputs({ env, specBytes }));
  for (const [name, value] of [
    ["OMEGA_TB_MAX_TURNS", "16"],
    ["OMEGA_TB_LLM_CALL_TIMEOUT_MS", "300000"],
    ["OMEGA_CODEX_FORCE_HTTP1", "0"],
    ["OMEGA_CODEX_FETCH_RETRIES", "1"],
    ["TUI_SIM_CODEX_FETCH_RETRIES", "1"],
    ["OMEGA_TB_TOOL_TIMEOUT_MS", "60000"],
    ["OMEGA_CHAT_TOKEN_BUDGET", "1000"],
    ["OMEGA_BROWSER_MAX_ACCESSIBILITY_SNAPSHOT_CHARS", "8000"],
    ["OMEGA_BROWSER_MAX_TEXT_PREVIEW_CHARS", "40000"],
    ["OMEGA_BROWSER_MAX_HTML_PREVIEW_CHARS", "80000"],
    ["TUI_SIM_MAX_CONTINUATIONS", "1"],
    ["TUI_SIM_SETUP_COMMANDS", `/model ${RELEASE_MODEL}-other`],
    ["TUI_SIM_SETUP_COMMANDS", "/provider anthropic"],
    ["OMEGA_OPENAI_MODEL", `${RELEASE_MODEL}-other`],
    ["OMEGA_PROVIDERS_FILE", "/tmp/foreign-providers.json"],
  ]) {
    assert.throws(() => assertTerminalBenchReleaseBatchInputs({ env: { ...env, [name]: value }, specBytes }));
  }
});

test("Docker binding verifies the locked digest and tag, then launches only immutable targets", (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-terminal-bench-docker-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dockerPath = resolve(root, "docker");
  writeExecutable(dockerPath);
  const reference = "registry.example/task:latest";
  const imageId = `sha256:${"a".repeat(64)}`;
  const repositoryDigest = `registry.example/task@sha256:${"b".repeat(64)}`;
  const containerId = "c".repeat(64);
  const calls = [];
  const binding = createTerminalBenchReleaseDockerBinding(reference, repositoryDigest, {
    executable: { path: dockerPath, sha256: sha256(readFileSync(dockerPath)) },
    run: (args) => {
      calls.push([...args]);
      if (args[0] === "inspect" && [reference, repositoryDigest].includes(args[1])) {
        return { status: 0, stdout: JSON.stringify([{ Id: imageId, RepoDigests: [repositoryDigest] }]) };
      }
      if (args[0] === "inspect") {
        return { status: 0, stdout: JSON.stringify([{ Id: containerId, Image: imageId }]) };
      }
      return { status: 0, stdout: "" };
    },
  });
  binding.docker(["inspect", reference]);
  binding.docker(["create", "--name", "lease-seed", reference]);
  binding.docker(["run", "--name", "lease", reference]);
  binding.docker(["inspect", "lease"]);
  binding.docker(["exec", "lease", "true"]);
  const attested = binding.assertProvisioned({ image: { imageId }, lease: { containerId } });
  assert.equal(attested.repositoryDigest, repositoryDigest);
  assert.ok(calls.find((args) => args[0] === "create").includes(repositoryDigest));
  assert.ok(calls.find((args) => args[0] === "run").includes(imageId));
  assert.equal(calls.filter((args) => ["create", "run"].includes(args[0])).some((args) => args.includes(reference)), false);
  assert.deepEqual(calls.at(-1).slice(0, 2), ["exec", containerId]);
});

test("Docker binding rejects a lease whose immutable image identity changed after tag inspection", (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-terminal-bench-docker-swap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dockerPath = resolve(root, "docker");
  writeExecutable(dockerPath);
  const reference = "registry.example/task:latest";
  const imageId = `sha256:${"a".repeat(64)}`;
  const repositoryDigest = `registry.example/task@sha256:${"b".repeat(64)}`;
  const binding = createTerminalBenchReleaseDockerBinding(reference, repositoryDigest, {
    executable: { path: dockerPath, sha256: sha256(readFileSync(dockerPath)) },
    run: (args) => {
      if (args[0] === "inspect" && [reference, repositoryDigest].includes(args[1])) {
        return { status: 0, stdout: JSON.stringify([{ Id: imageId, RepoDigests: [repositoryDigest] }]) };
      }
      if (args[0] === "inspect") {
        return { status: 0, stdout: JSON.stringify([{ Id: "c".repeat(64), Image: `sha256:${"d".repeat(64)}` }]) };
      }
      return { status: 0, stdout: "" };
    },
  });
  binding.docker(["inspect", reference]);
  binding.docker(["create", "--name", "lease-seed", reference]);
  binding.docker(["run", "--name", "lease", reference]);
  assert.throws(() => binding.docker(["inspect", "lease"]), /not bound to the inspected immutable image ID/u);
});

test("Docker binding rejects a poisoned local tag even when the locked digest exists", (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-terminal-bench-docker-poison-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dockerPath = resolve(root, "docker");
  writeExecutable(dockerPath);
  const reference = "registry.example/task:latest";
  const repositoryDigest = `registry.example/task@sha256:${"b".repeat(64)}`;
  const imageId = `sha256:${"a".repeat(64)}`;
  const binding = createTerminalBenchReleaseDockerBinding(reference, repositoryDigest, {
    executable: { path: dockerPath, sha256: sha256(readFileSync(dockerPath)) },
    run: (args) => {
      if (args[0] === "inspect" && args[1] === repositoryDigest) {
        return { status: 0, stdout: JSON.stringify([{ Id: imageId, RepoDigests: [repositoryDigest] }]) };
      }
      if (args[0] === "inspect" && args[1] === reference) {
        return { status: 0, stdout: JSON.stringify([{
          Id: `sha256:${"d".repeat(64)}`,
          RepoDigests: [`registry.example/task@sha256:${"e".repeat(64)}`],
        }]) };
      }
      return { status: 0, stdout: "" };
    },
  });
  assert.throws(() => binding.docker(["inspect", reference]), /poisoned or mismatched local task image tag/u);
});

test("release authority private material is owner-only", (t) => {
  const value = fixture(t);
  const privateKey = resolve(value.authorityDir, "terminal-bench-release-private-key.pem");
  assert.equal(lstatSync(value.authorityDir).mode & 0o077, 0);
  assert.equal(lstatSync(privateKey).mode & 0o077, 0);
  assert.equal(readFileSync(privateKey, "utf8").includes("PRIVATE KEY"), true);
});

test("new authority candidates cannot replace committed governance", async (t) => {
  const governed = fixture(t);
  const candidate = fixture(t);
  assert.equal(candidate.authority.promotionEligible, false);
  await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(governed, { authorityDir: candidate.authorityDir })),
    /does not match the committed canonical governance key/u,
  );
  await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(governed, { loadGovernance: undefined })),
    /source-integrity verifier injection is test-only/u,
  );
});

test("committed release image lock is exact and task tag changes fail closed", async (t) => {
  const imageLock = loadTerminalBenchReleaseImageLock();
  assert.equal(imageLock.sha256, TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256);
  assert.equal(validateTerminalBenchReleaseImageLock(imageLock.lock), imageLock.lock);

  const value = fixture(t);
  const poisoned = structuredClone(imageLock);
  poisoned.lock.images[REAL_TEN_TRIAL_CANDIDATE_IDS[0]].reference = "alexgshaw/cobol-modernization:poisoned";
  await assert.rejects(
    () => prepareTerminalBenchReleaseGate(gateOptions(value, { loadImageLock: () => poisoned })),
    /task tag does not match the committed release image lock/u,
  );
});

test("release model sandbox rejects a poisoned expected tag and fresh-builds immutable provenance", () => {
  const image = defaultModelSandboxImage({});
  const imageId = `sha256:${"9".repeat(64)}`;
  const dockerSha256 = "8".repeat(64);
  const env = {
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256: MODEL_SANDBOX_DOCKERFILE_SHA256,
  };
  const foreign = (_command, args) => {
    if (args[0] === "image") {
      return {
        status: 0,
        stdout: JSON.stringify({
          Id: `sha256:${"7".repeat(64)}`,
          Architecture: "amd64",
          Config: { Labels: { [MODEL_SANDBOX_DOCKERFILE_LABEL]: "0".repeat(64) } },
        }),
      };
    }
    throw new Error(`unexpected Docker command: ${args.join(" ")}`);
  };
  assert.throws(
    () => ensureModelSandboxImage(image, env, { run: foreign, dockerExecutableSha256: dockerSha256 }),
    /poisoned pre-tagged model sandbox image/u,
  );

  let built = false;
  const calls = [];
  const fresh = (_command, args) => {
    calls.push(args);
    if (args[0] === "image" && !built) return { status: 1, stderr: "missing" };
    if (args[0] === "buildx") {
      built = true;
      return { status: 0, stdout: "built" };
    }
    if (args[0] === "image" && built) {
      return {
        status: 0,
        stdout: JSON.stringify({
          Id: imageId,
          Architecture: "amd64",
          Config: { Labels: {
            [MODEL_SANDBOX_DOCKERFILE_LABEL]: MODEL_SANDBOX_DOCKERFILE_SHA256,
            [MODEL_SANDBOX_PLATFORM_LABEL]: MODEL_SANDBOX_PLATFORM,
          } },
        }),
      };
    }
    throw new Error(`unexpected Docker command: ${args.join(" ")}`);
  };
  const result = ensureModelSandboxImage(image, env, { run: fresh, dockerExecutableSha256: dockerSha256 });
  assert.equal(result.imageId, imageId);
  assert.equal(result.provenance.imageId, imageId);
  assert.equal(result.provenance.dockerExecutableSha256, dockerSha256);
  assert.ok(calls.find((args) => args[0] === "buildx").includes("--no-cache"));

  const childCalls = [];
  const child = ensureModelSandboxImage(imageId, {
    ...env,
    TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID: imageId,
  }, {
    dockerExecutableSha256: dockerSha256,
    run: (_command, args) => {
      childCalls.push(args);
      return {
        status: 0,
        stdout: JSON.stringify({
          Id: imageId,
          Architecture: "amd64",
          Config: { Labels: {
            [MODEL_SANDBOX_DOCKERFILE_LABEL]: MODEL_SANDBOX_DOCKERFILE_SHA256,
            [MODEL_SANDBOX_PLATFORM_LABEL]: MODEL_SANDBOX_PLATFORM,
          } },
        }),
      };
    },
  });
  assert.equal(child.imageId, imageId);
  assert.deepEqual(child.provenance, result.provenance);
  assert.equal(childCalls.some((args) => args[0] === "buildx"), false);
});

test("promotion policy requires 10/10 and an observed task beyond every former cap", () => {
  const passing = REAL_TEN_TRIAL_CANDIDATE_IDS.map((sourceTaskId) => ({
    taskId: `terminal-bench-2-1-${sourceTaskId}`,
    grader: { passed: true },
    evidenceOrigin: "live-runtime",
    runtimeRoute: { ...RUNTIME_ROUTE, observations: undefined },
  }));
  assert.equal(terminalBenchReleasePromotionDecision(passing).promotionEligible, false);
  passing[0].runtimeRoute = {
    ...RUNTIME_ROUTE,
    observations: {
      kind: TERMINAL_BENCH_RELEASE_LIVE_OBSERVATIONS_KIND,
      source: "runtime-observed-completed-operations",
      origin: "live-runtime-produced",
      completedModelTurns: 17,
      maxCompletedModelTurnIndex: 17,
      completedToolOperations: 1,
      maxCompletedToolDurationMs: 60_001,
      completedTerminalToolOperations: 1,
      providerOperationCount: 17,
      providerAttemptCount: 18,
      maxCompletedProviderOperationDurationMs: 300_001,
      maxCompletedTerminalToolDurationMs: 60_001,
    },
  };
  assert.equal(terminalBenchReleasePromotionDecision(passing).promotionEligible, true);
  passing[9].grader.passed = false;
  assert.equal(terminalBenchReleasePromotionDecision(passing).promotionEligible, false);
});

test("an execution attestation delegates quality exclusively to the official grader", () => {
  assert.equal(RUNTIME_EXECUTION_ATTESTATION_ROUTE.agentExecution.kind, "executed-unverified");
  const trials = REAL_TEN_TRIAL_CANDIDATE_IDS.map((sourceTaskId) => ({
    taskId: `terminal-bench-2-1-${sourceTaskId}`,
    grader: { passed: true },
    evidenceOrigin: "live-runtime",
    runtimeRoute: { ...RUNTIME_EXECUTION_ATTESTATION_ROUTE, observations: undefined },
  }));
  trials[0].runtimeRoute = {
    ...RUNTIME_EXECUTION_ATTESTATION_ROUTE,
    observations: {
      source: "runtime-observed-completed-operations",
      origin: "live-runtime-produced",
      completedModelTurns: 17,
      maxCompletedModelTurnIndex: 17,
      maxCompletedTerminalToolDurationMs: 60_001,
      maxCompletedProviderOperationDurationMs: 300_001,
    },
  };

  assert.equal(terminalBenchReleasePromotionDecision(trials).promotionEligible, true);
  trials[0].grader.passed = false;
  const rejected = terminalBenchReleasePromotionDecision(trials);
  assert.equal(rejected.promotionEligible, false);
  assert.ok(rejected.reasons.includes("requires-exact-10-of-10-official-grader-passes"));
});

test("a missing required file is reported as absent, not as a rejected file shape", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "omega-terminal-bench-missing-file-"));
  try {
    const absent = join(root, "no-such-receipt.json");
    assert.throws(
      () => readAndCheckTerminalBenchReleaseReceiptSchema(absent),
      (error) => {
        // A path that does not exist must not be misreported as a security
        // rejection; that misdiagnosis made an unbuilt clean clone look like a
        // symlink/permission failure of the release gate.
        assert.match(error.message, /is missing at/u);
        assert.ok(error.message.includes(absent));
        assert.doesNotMatch(error.message, /must be a readable non-symlink regular file/u);
        return true;
      },
    );

    // The shape rejection itself must be unchanged: a symlink is still refused.
    const target = join(root, "real-receipt.json");
    writeFileSync(target, "{}\n");
    const link = join(root, "linked-receipt.json");
    symlinkSync(target, link);
    assert.throws(
      () => readAndCheckTerminalBenchReleaseReceiptSchema(link),
      /must be a readable non-symlink regular file/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
