import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  authorizeFinal50TerminalBenchTask,
  destroyTerminalBenchEnvironment,
  evaluateTerminalBenchTask,
  isTerminalBenchTask,
  makeTerminalBenchEnvironmentPlan,
  parseTerminalBenchTaskToml,
  provisionTerminalBenchEnvironment,
  readTerminalBenchTaskMaterial,
  runTerminalBenchGoldCheck,
  TERMINAL_BENCH_DATASET_VERSION,
  TERMINAL_BENCH_FAMILY,
  TERMINAL_BENCH_LEASE_LABEL,
  TERMINAL_BENCH_NONCE_LABEL,
  TERMINAL_BENCH_TASK_LABEL,
  TERMINAL_BENCH_TESTS_KIND,
  terminalBenchFixtureInstructions,
  terminalBenchLeaseLabels,
} from "./terminal-bench-environment.mjs";
import { terminalBenchCorpusRecord } from "./terminal-bench-corpus.mjs";
import { buildTerminalBenchTasks } from "./build-corpus-10k.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { assertPublicArtifactSafe, sanitizePublicEvaluator, sanitizePublicResult } from "./public-result.mjs";

const SAMPLE_TOML = `schema_version = "1.1"
artifacts = []

[task]
name = "terminal-bench/sample-task"
description = "Sample."
keywords = ["one", "two"]
[[task.authors]]
name = "Author"
email = "author@example.com"

[metadata]
difficulty = "medium"
category = "model-training"
tags = ["machine-learning", "data"]
expert_time_estimate_min = 30

[verifier]
timeout_sec = 900.0

[agent]
timeout_sec = 600.0

[environment]
build_timeout_sec = 600.0
docker_image = "example/sample-task:20251031"
cpus = 2
memory_mb = 2048
storage_mb = 10240
gpus = 0
allow_internet = true
mcp_servers = []

[verifier.env]

[environment.env]
`;

function makeSyntheticTaskDir(root, name = "sample-task") {
  const dir = resolve(root, name);
  mkdirSync(join(dir, "tests"), { recursive: true });
  mkdirSync(join(dir, "solution"), { recursive: true });
  writeFileSync(join(dir, "instruction.md"), "Write the answer to /app/answer.txt.\n");
  writeFileSync(join(dir, "task.toml"), SAMPLE_TOML);
  writeFileSync(join(dir, "tests", "test.sh"), "#!/bin/bash\npytest /tests/test_outputs.py\nif [ $? -eq 0 ]; then\n  echo 1 > /logs/verifier/reward.txt\nelse\n  echo 0 > /logs/verifier/reward.txt\nfi\n");
  writeFileSync(join(dir, "tests", "test_outputs.py"), "def test_answer():\n    assert open('/app/answer.txt').read().strip() == '42'\n");
  chmodSync(join(dir, "tests", "test.sh"), 0o750);
  chmodSync(join(dir, "tests", "test_outputs.py"), 0o640);
  writeFileSync(join(dir, "solution", "solve.sh"), "#!/bin/bash\necho 42 > /app/answer.txt\n");
  return dir;
}

function frozenRuntime(material, manifestDigest = `sha256:${"a".repeat(64)}`) {
  const originalImageReference = material.toml.dockerImage;
  const lastSlash = originalImageReference.lastIndexOf("/");
  const lastColon = originalImageReference.lastIndexOf(":");
  const repository = lastColon > lastSlash
    ? originalImageReference.slice(0, lastColon)
    : originalImageReference;
  return {
    dockerImage: `${repository}@${manifestDigest}`,
    originalImageReference,
    manifestDigest,
    platform: { os: "linux", architecture: "amd64", variant: null },
  };
}

function syntheticTask(material, options = {}) {
  const materialIdentity = {
    contentSha256: material.contentSha256,
    materialSnapshotSha256: material.materialSnapshotSha256,
    testsSnapshotSha256: material.testsSnapshotSha256,
  };
  return {
    id: `terminal-bench-2-1-${material.taskName}`,
    family: TERMINAL_BENCH_FAMILY,
    evaluator: {
      kind: TERMINAL_BENCH_TESTS_KIND,
      dockerImage: material.toml.dockerImage,
      ...materialIdentity,
      verifierTimeoutSec: material.toml.verifierTimeoutSec,
    },
    terminalBench: {
      taskName: material.taskName,
      dataset: "terminal-bench",
      version: TERMINAL_BENCH_DATASET_VERSION,
      dockerImage: material.toml.dockerImage,
      ...materialIdentity,
      ...(options.frozen === true
        ? { frozenRuntime: frozenRuntime(material, options.manifestDigest) }
        : {}),
    },
  };
}

function readyContext(task, plan) {
  const context = provisionTerminalBenchEnvironment(
    task,
    plan.paths.workspace,
    {
      taskDir: plan.paths.taskDir,
      nonce: plan.nonce,
      docker: fakeProvisionDocker(plan),
      healthAttempts: 1,
    },
  );
  assert.equal(context.status, "ready", context.error);
  return context;
}

function fakeDocker(plan, {
  testExit = 0,
  testSignal = null,
  testError,
  reward = "1",
  rewardMissing = false,
  rewardSymlink = false,
  cleanupFailure = false,
  createError,
  oomKilled = false,
  stateError = "",
  stateRunning = false,
  verifierInspectMutator,
  calls = [],
} = {}) {
  const labels = terminalBenchLeaseLabels({ taskId: plan.taskId, nonce: plan.nonce, leaseId: plan.leaseId });
  const verifierId = `${plan.leaseId}-verifier`;
  const imageId = `sha256:${"b".repeat(64)}`;
  const imageDigest = plan.runtimeBinding.manifestDigest === null
    ? `${plan.image.split(":")[0]}@sha256:${"a".repeat(64)}`
    : plan.image;
  let verifierMounts = [];
  let verifierLogDir;
  let verifierCreated = false;
  let verifierStarted = false;
  let verifierRemoved = false;
  let leaseRunning = true;
  let verifierConfig;
  let verifierHostConfig;
  const docker = (args) => {
    calls.push(args);
    if (args[0] === "inspect") {
      if (args[1] === plan.image || args[1] === imageId) {
        return {
          status: 0,
          stdout: JSON.stringify([{
            Id: imageId,
            RepoDigests: [imageDigest],
            Os: "linux",
            Architecture: "amd64",
            Config: { WorkingDir: "/app" },
          }]),
          stderr: "",
        };
      }
      if (args[1] === verifierId || args[1] === "verifier-cid") {
        if (!verifierCreated || verifierRemoved) {
          return {
            status: 1,
            stdout: "",
            stderr: `Error: No such object: ${args[1]}`,
          };
        }
        const inspection = {
          Id: "verifier-cid",
          Image: imageId,
          State: verifierStarted
            ? {
                Running: stateRunning,
                Status: stateRunning ? "running" : "exited",
                ExitCode: Number.isInteger(testExit) ? testExit : 137,
                OOMKilled: oomKilled,
                Error: stateError,
              }
            : {
                Running: false,
                Status: "created",
                ExitCode: 0,
                OOMKilled: false,
                Error: "",
              },
          Config: {
            ...verifierConfig,
            Labels: {
              ...labels,
              "omega.tui-sim.terminal-bench.role": "official-verifier-v1",
              "omega.tui-sim.terminal-bench.verifier-id": verifierId,
              "omega.tui-sim.terminal-bench.tests-snapshot-sha256":
                plan.material.testsSnapshotSha256,
            },
          },
          HostConfig: verifierHostConfig,
          Mounts: verifierMounts,
        };
        verifierInspectMutator?.(inspection);
        return {
          status: 0,
          stdout: JSON.stringify([inspection]),
          stderr: "",
        };
      }
      if (args[1] === plan.leaseId || args[1] === "cid") {
        return {
          status: 0,
          stdout: JSON.stringify([{
            Id: "cid",
            Image: imageId,
            State: {
              Running: leaseRunning,
              Status: leaseRunning ? "running" : "exited",
            },
            Config: { Labels: labels },
          }]),
          stderr: "",
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify([{ Id: "unknown" }]),
        stderr: "",
      };
    }
    if (args[0] === "create") {
      verifierCreated = true;
      verifierMounts = args
        .flatMap((arg, index) => arg === "--mount" ? [args[index + 1]] : [])
        .map((mount) => {
          const source = mount.match(/(?:^|,)src=([^,]+)/u)?.[1];
          const destination = mount.match(/(?:^|,)dst=([^,]+)/u)?.[1];
          return { Type: "bind", Source: source, Destination: destination, RW: !mount.includes(",readonly") };
        });
      const valueAfter = (flag) => args[args.indexOf(flag) + 1];
      const imageIndex = args.indexOf(imageId);
      verifierConfig = {
        Cmd: args.slice(imageIndex + 1),
        Entrypoint: [valueAfter("--entrypoint")],
        WorkingDir: valueAfter("--workdir"),
        Image: imageId,
      };
      verifierHostConfig = {
        NetworkMode: valueAfter("--network"),
        NanoCpus: Number(valueAfter("--cpus")) * 1_000_000_000,
        Memory: Number(String(valueAfter("--memory")).replace(/m$/u, ""))
          * 1024 * 1024,
        PidsLimit: Number(valueAfter("--pids-limit")),
        Privileged: false,
        ReadonlyRootfs: false,
        SecurityOpt: [valueAfter("--security-opt")],
        CapAdd: null,
        CapDrop: [valueAfter("--cap-drop")],
        Devices: null,
        DeviceRequests: null,
        Binds: null,
        VolumesFrom: null,
        Runtime: valueAfter("--runtime"),
      };
      verifierLogDir = verifierMounts.find((mount) => mount.Destination === "/logs/verifier")?.Source;
      const verifierTestsDir = verifierMounts.find(
        (mount) => mount.Destination === "/tests",
      )?.Source;
      if (verifierTestsDir !== undefined) {
        docker.verifierTestsDir = verifierTestsDir;
        docker.verifierTestBytes = readFileSync(
          join(verifierTestsDir, "test_outputs.py"),
        );
        docker.verifierTestMode = lstatSync(
          join(verifierTestsDir, "test_outputs.py"),
        ).mode & 0o7777;
      }
      if (createError !== undefined) {
        return {
          status: null,
          stdout: "",
          stderr: "",
          error: createError,
        };
      }
      return { status: 0, stdout: "verifier-cid\n", stderr: "" };
    }
    if (args[0] === "start") {
      verifierStarted = true;
      if (!rewardMissing && verifierLogDir !== undefined) {
        if (rewardSymlink) {
          const target = join(verifierLogDir, "forged-reward.txt");
          writeFileSync(target, `${reward}\n`);
          symlinkSync(target, join(verifierLogDir, "reward.txt"));
        } else {
          writeFileSync(join(verifierLogDir, "reward.txt"), `${reward}\n`);
        }
      }
      return {
        status: testExit,
        signal: testSignal,
        error: testError,
        stdout: "pytest output",
        stderr: "",
      };
    }
    if (args[0] === "stop") {
      assert.equal(args.at(-1), "cid");
      leaseRunning = false;
      return { status: 0, stdout: "cid\n", stderr: "" };
    }
    if (args[0] === "rm") {
      if (cleanupFailure) {
        return { status: 1, stdout: "", stderr: "could not remove verifier" };
      }
      verifierRemoved = true;
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "cp") return { status: 0, stdout: "", stderr: "" };
    if (args[0] === "exec") {
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected docker invocation: ${args.join(" ")}`);
  };
  docker.calls = calls;
  return docker;
}

function fakeProvisionDocker(plan, {
  imageOverrides = {},
  initiallyMissing = false,
  inspectError,
} = {}) {
  const calls = [];
  const imageId = `sha256:${"b".repeat(64)}`;
  const labels = terminalBenchLeaseLabels({
    taskId: plan.taskId,
    nonce: plan.nonce,
    leaseId: plan.leaseId,
  });
  let imageAvailable = !initiallyMissing;
  const seedName = `${plan.leaseId}-seed`;
  let seedCreated = false;
  let seedRemoved = false;
  let leaseCreated = false;
  let leaseRemoved = false;
  const docker = (args) => {
    calls.push(args);
    if (args[0] === "inspect" && args[1] === plan.image) {
      if (inspectError !== undefined) {
        return { status: 1, stdout: "", stderr: inspectError };
      }
      if (!imageAvailable) {
        return {
          status: 1,
          stdout: "",
          stderr: `Error: No such image: ${plan.image}`,
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify([{
          Id: imageId,
          RepoDigests: [plan.image],
          Os: "linux",
          Architecture: "amd64",
          Config: { WorkingDir: "/app" },
          ...imageOverrides,
        }]),
        stderr: "",
      };
    }
    if (args[0] === "pull") {
      imageAvailable = true;
      return { status: 0, stdout: "pulled", stderr: "" };
    }
    if (args[0] === "create") {
      seedCreated = true;
      return { status: 0, stdout: "seed-id", stderr: "" };
    }
    if (
      args[0] === "inspect"
      && (args[1] === seedName || args[1] === "seed-id")
    ) {
      if (!seedCreated || seedRemoved) {
        return {
          status: 1,
          stdout: "",
          stderr: `Error: No such container: ${args[1]}`,
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify([{
          Id: "seed-id",
          Image: imageId,
          State: { Running: false, Status: "created" },
          Config: {
            Labels: {
              ...labels,
              "omega.tui-sim.terminal-bench.role": "workspace-seed-v1",
              "omega.tui-sim.terminal-bench.seed-id": seedName,
            },
          },
        }]),
        stderr: "",
      };
    }
    if (args[0] === "cp") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "run") {
      leaseCreated = true;
      return { status: 0, stdout: "lease-id", stderr: "" };
    }
    if (args[0] === "exec") {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "inspect" && args[1] === plan.leaseId) {
      if (!leaseCreated || leaseRemoved) {
        return {
          status: 1,
          stdout: "",
          stderr: `Error: No such container: ${plan.leaseId}`,
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify([{
          Id: "cid",
          Image: imageId,
          Created: "2026-07-24T00:00:00.000Z",
          State: { Running: true, Status: "running" },
          Config: { Labels: labels },
        }]),
        stderr: "",
      };
    }
    if (args[0] === "rm") {
      if (args.includes("seed-id")) seedRemoved = true;
      if (args.includes("cid")) leaseRemoved = true;
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "inspect" && args[1] === "cid") {
      return {
        status: 1,
        stdout: "",
        stderr: "Error: No such container: cid",
      };
    }
    throw new Error(`unexpected provisioning docker invocation: ${args.join(" ")}`);
  };
  docker.calls = calls;
  docker.imageId = imageId;
  return docker;
}

test("parseTerminalBenchTaskToml reads the TB2.1 contract fields", () => {
  const toml = parseTerminalBenchTaskToml(SAMPLE_TOML);
  assert.equal(toml.dockerImage, "example/sample-task:20251031");
  assert.equal(toml.verifierTimeoutSec, 900);
  assert.equal(toml.agentTimeoutSec, 600);
  assert.equal(toml.difficulty, "medium");
  assert.equal(toml.category, "model-training");
  assert.deepEqual(toml.tags, ["machine-learning", "data"]);
  assert.equal(toml.cpus, 2);
  assert.equal(toml.memoryMb, 2048);
  assert.equal(toml.allowInternet, true);
});

test("parseTerminalBenchTaskToml fails closed without a prebuilt image", () => {
  assert.throws(
    () => parseTerminalBenchTaskToml(SAMPLE_TOML.replace(/docker_image = .*\n/u, "")),
    /docker_image/u,
  );
});

test("content hash covers grading material and excludes the solution", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-material-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const before = readTerminalBenchTaskMaterial(dir);
  assert.equal(before.hasSolution, true);
  assert.ok(before.testFiles.includes("tests/test.sh"));

  writeFileSync(join(dir, "solution", "solve.sh"), "#!/bin/bash\necho CHANGED-GOLD > /app/answer.txt\n");
  const afterSolutionEdit = readTerminalBenchTaskMaterial(dir);
  assert.equal(afterSolutionEdit.contentSha256, before.contentSha256);

  writeFileSync(join(dir, "tests", "test_outputs.py"), "def test_answer():\n    assert True\n");
  const afterTestEdit = readTerminalBenchTaskMaterial(dir);
  assert.notEqual(afterTestEdit.contentSha256, before.contentSha256);
});

test("material capture binds regular-file type and mode without rereading live bytes",
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "tb21-material-identity-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = makeSyntheticTaskDir(root);
    const testPath = join(dir, "tests", "test_outputs.py");
    const captured = readTerminalBenchTaskMaterial(dir);
    const capturedTest = captured.capturedFiles.find(
      ({ path }) => path === "tests/test_outputs.py",
    );
    assert.equal(capturedTest.type, "regular");
    assert.equal(capturedTest.bytes.toString("utf8").includes("== '42'"), true);

    chmodSync(testPath, 0o600);
    const modeChanged = readTerminalBenchTaskMaterial(dir);
    assert.equal(modeChanged.contentSha256, captured.contentSha256);
    assert.notEqual(
      modeChanged.materialSnapshotSha256,
      captured.materialSnapshotSha256,
    );

    writeFileSync(testPath, "def test_answer():\n    assert False\n");
    assert.equal(
      capturedTest.bytes.toString("utf8").includes("== '42'"),
      true,
      "captured bytes remain detached from the later-mutated dataset",
    );
  });

test("material capture rejects symlinked grading files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-material-symlink-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const testPath = join(dir, "tests", "test_outputs.py");
  const external = join(root, "attacker.py");
  writeFileSync(external, "def test_answer():\n    assert True\n");
  rmSync(testPath);
  symlinkSync(external, testPath);
  assert.throws(
    () => readTerminalBenchTaskMaterial(dir),
    /must not contain symlinks/u,
  );
});

test("environment plan binds nonce-labelled lease identity to the locked material", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  assert.ok(isTerminalBenchTask(task));

  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-1" });
  assert.equal(plan.datasetVersion, "2.1");
  assert.equal(plan.image, "example/sample-task:20251031");
  assert.equal(plan.runtimeBinding.mode, "legacy-tui-corpus-unfrozen");
  assert.equal(plan.runtimeBinding.manifestDigest, null);
  assert.equal(plan.labels[TERMINAL_BENCH_NONCE_LABEL], "nonce-1");
  assert.equal(plan.labels[TERMINAL_BENCH_TASK_LABEL], task.id);
  assert.equal(plan.labels[TERMINAL_BENCH_LEASE_LABEL], plan.leaseId);
  assert.equal(
    Object.getOwnPropertySymbols(plan).length,
    0,
    "plans must not expose private grader or execution bindings",
  );
  assert.match(plan.leaseId, /^omega-tb21-sample-task-/u);
  assert.equal(
    plan.material.materialSnapshotSha256,
    material.materialSnapshotSha256,
  );
  assert.equal(
    plan.material.testsSnapshotSha256,
    material.testsSnapshotSha256,
  );

  const drifted = {
    ...task,
    terminalBench: {
      ...task.terminalBench,
      contentSha256: "f".repeat(64),
    },
  };
  assert.throws(
    () => makeTerminalBenchEnvironmentPlan(drifted, resolve(root, "ws"), { taskDir: dir }),
    /drifted from its declared contentSha256/u,
  );

  for (const field of [
    "contentSha256",
    "materialSnapshotSha256",
    "testsSnapshotSha256",
  ]) {
    const missing = {
      ...task,
      terminalBench: { ...task.terminalBench },
    };
    delete missing.terminalBench[field];
    assert.throws(
      () => makeTerminalBenchEnvironmentPlan(
        missing,
        resolve(root, "ws"),
        { taskDir: dir },
      ),
      new RegExp(`terminalBench\\.${field}`, "u"),
    );
  }

  chmodSync(join(dir, "tests", "test_outputs.py"), 0o600);
  assert.throws(
    () => makeTerminalBenchEnvironmentPlan(
      task,
      resolve(root, "ws"),
      { taskDir: dir },
    ),
    /materialSnapshotSha256/u,
  );
});

test("caller-built frozen runtime is not Final-50 execution authorization",
  async (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-final50-auth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material, { frozen: true });
  const workspace = resolve(root, "ws");
  assert.throws(
    () => makeTerminalBenchEnvironmentPlan(task, workspace, { taskDir: dir }),
    /complete signed Final-50 freeze/u,
  );
  const context = provisionTerminalBenchEnvironment(task, workspace, {
    taskDir: dir,
    docker: () => {
      throw new Error("must not reach Docker");
    },
  });
  assert.equal(context.status, "failed");
  assert.match(context.error, /complete signed Final-50 freeze/u);
  await assert.rejects(
    authorizeFinal50TerminalBenchTask({}, {}, material.taskName),
    /Invalid Final-50 freeze manifest/u,
  );
});

test("stateful option accessors are rejected before Docker can run", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-option-accessor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  let getterCalls = 0;
  let dockerCalls = 0;
  const options = { taskDir: dir };
  Object.defineProperty(options, "docker", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return () => {
        dockerCalls += 1;
      };
    },
  });
  const context = provisionTerminalBenchEnvironment(
    task,
    resolve(root, "ws"),
    options,
  );
  assert.equal(context.status, "failed");
  assert.match(context.error, /enumerable data property/u);
  assert.equal(getterCalls, 0);
  assert.equal(dockerCalls, 0);
});

test("legacy provisioning uses the inspected image id and a fresh workspace", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-provision-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const workspace = resolve(root, "ws");
  const plan = makeTerminalBenchEnvironmentPlan(task, workspace, {
    taskDir: dir,
    nonce: "nonce-provision",
  });
  const docker = fakeProvisionDocker(plan, { initiallyMissing: true });
  const context = provisionTerminalBenchEnvironment(task, workspace, {
    taskDir: dir,
    nonce: "nonce-provision",
    docker,
    pull: true,
    healthAttempts: 1,
  });
  assert.equal(context.status, "ready", context.error);
  assert.equal(
    Object.getOwnPropertySymbols(context).length,
    0,
    "ready contexts must not expose private grader or execution bindings",
  );
  const seed = docker.calls.find((args) =>
    args[0] === "create" && args.includes(`${plan.leaseId}-seed`)
  );
  assert.ok(seed.includes(docker.imageId));
  assert.equal(seed.includes(plan.image), false);
  const lease = docker.calls.find((args) => args[0] === "run");
  assert.ok(lease.includes(docker.imageId));
  assert.equal(lease.includes(plan.image), false);

  const changedContext = { ...context, taskId: `${context.taskId}-changed` };
  const changedResult = evaluateTerminalBenchTask(task, changedContext, {
    docker: fakeDocker(plan),
  });
  assert.equal(changedResult.pass, false);
  assert.match(
    changedResult.error,
    /does not match the environment that was provisioned/u,
  );

  rmSync(workspace, { recursive: true, force: true });
  mkdirSync(workspace);
  const replacedWorkspace = evaluateTerminalBenchTask(task, context, {
    docker: fakeDocker(plan),
  });
  assert.equal(replacedWorkspace.pass, false);
  assert.match(replacedWorkspace.error, /workspace identity changed/u);

  const staleWorkspace = resolve(root, "stale-workspace");
  mkdirSync(staleWorkspace);
  writeFileSync(join(staleWorkspace, "leftover"), "stale");
  const stale = provisionTerminalBenchEnvironment(task, staleWorkspace, {
    taskDir: dir,
    docker: fakeProvisionDocker(
      makeTerminalBenchEnvironmentPlan(task, staleWorkspace, { taskDir: dir }),
    ),
  });
  assert.equal(stale.status, "failed");
  assert.match(stale.error, /fresh and empty/u);

  const daemonWorkspace = resolve(root, "daemon-workspace");
  const daemonPlan = makeTerminalBenchEnvironmentPlan(task, daemonWorkspace, {
    taskDir: dir,
    nonce: "nonce-daemon-error",
  });
  const daemonDocker = fakeProvisionDocker(daemonPlan, {
    inspectError: "Cannot connect to the Docker daemon",
  });
  const daemonFailure = provisionTerminalBenchEnvironment(
    task,
    daemonWorkspace,
    {
      taskDir: dir,
      nonce: "nonce-daemon-error",
      docker: daemonDocker,
      pull: true,
    },
  );
  assert.equal(daemonFailure.status, "failed");
  assert.match(daemonFailure.error, /Cannot connect to the Docker daemon/u);
  assert.equal(
    daemonDocker.calls.some((args) => args[0] === "pull"),
    false,
    "daemon errors are never treated as a missing image",
  );
});

test("workspace anchor survives failed destruction and retires after cleanup",
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "tb21-destroy-anchor-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = makeSyntheticTaskDir(root);
    const material = readTerminalBenchTaskMaterial(dir);
    const task = syntheticTask(material);
    const workspace = resolve(root, "ws");
    const plan = makeTerminalBenchEnvironmentPlan(task, workspace, {
      taskDir: dir,
      nonce: "nonce-destroy-anchor",
    });
    const baseDocker = fakeProvisionDocker(plan);
    let failLeaseCleanup = true;
    const docker = (args) => {
      if (
        failLeaseCleanup
        && args[0] === "rm"
        && args.includes("cid")
      ) {
        return {
          status: 1,
          stdout: "",
          stderr: "lease cleanup failed",
        };
      }
      return baseDocker(args);
    };
    const context = provisionTerminalBenchEnvironment(task, workspace, {
      taskDir: dir,
      nonce: "nonce-destroy-anchor",
      docker,
      healthAttempts: 1,
    });
    assert.equal(context.status, "ready", context.error);

    const failedDestroy = destroyTerminalBenchEnvironment(context, { docker });
    assert.equal(failedDestroy.ok, false);
    assert.match(failedDestroy.error, /lease cleanup failed/u);
    const stillAnchored = evaluateTerminalBenchTask(task, context, {
      docker: fakeDocker(plan),
    });
    assert.doesNotMatch(
      stillAnchored.error ?? "",
      /no live workspace identity anchor/u,
    );

    failLeaseCleanup = false;
    const destroyed = destroyTerminalBenchEnvironment(context, { docker });
    assert.equal(destroyed.ok, true, destroyed.error);
    const retired = evaluateTerminalBenchTask(task, context, {
      docker: fakeDocker(plan),
    });
    assert.equal(retired.pass, false);
    assert.match(retired.error, /no live workspace identity anchor/u);
  });

test("evaluation requires reward one and a clean fresh-verifier exit", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-eval-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-2" });
  const context = readyContext(task, plan);
  const privateRoot = resolve(root, "private");
  mkdirSync(privateRoot, { mode: 0o700 });

  const passDocker = fakeDocker(plan, { reward: "1" });
  const passResult = evaluateTerminalBenchTask(task, context, { docker: passDocker, verifierLogRoot: privateRoot });
  assert.equal(passResult.kind, TERMINAL_BENCH_TESTS_KIND);
  assert.equal(passResult.required, true);
  assert.equal(passResult.pass, true);
  assert.equal(passResult.evidence.rewardObserved, "1");

  const verifierCreate = passDocker.calls.find((args) => args[0] === "create");
  assert.ok(verifierCreate, "evaluation creates a dedicated verifier container");
  assert.ok(verifierCreate.includes(context.image.imageId));
  assert.ok(!verifierCreate.includes(plan.image), "the verifier launches by immutable image id, never a mutable tag");
  assert.ok(
    verifierCreate.includes(
      `type=bind,src=${resolve(root, "ws")},dst=/app,readonly`,
    ),
  );
  const verifierTestsMount = verifierCreate
    .flatMap((entry, index) => entry === "--mount" ? [verifierCreate[index + 1]] : [])
    .find((mount) => String(mount).includes("dst=/tests"));
  assert.ok(String(verifierTestsMount).includes(",readonly"));
  assert.notEqual(
    String(verifierTestsMount),
    `type=bind,src=${resolve(dir, "tests")},dst=/tests,readonly`,
    "the verifier never bind-mounts the mutable live dataset tests directory",
  );
  assert.ok(
    passDocker.verifierTestsDir.startsWith(`${privateRoot}/.omega-tb21-tests-`),
  );
  assert.equal(
    passDocker.verifierTestBytes.toString("utf8").includes("== '42'"),
    true,
  );
  assert.equal(
    passDocker.verifierTestMode,
    material.capturedFiles.find(
      ({ path }) => path === "tests/test_outputs.py",
    ).mode,
    "the private grader preserves the exact captured file mode",
  );
  assert.equal(
    existsSync(passDocker.verifierTestsDir),
    false,
    "the private tests snapshot is removed after evaluation",
  );
  const verifierLogMount = verifierCreate
    .flatMap((entry, index) => entry === "--mount" ? [verifierCreate[index + 1]] : [])
    .find((mount) => String(mount).includes("dst=/logs/verifier"));
  assert.ok(String(verifierLogMount).startsWith(`type=bind,src=${privateRoot}/.omega-tb21-verifier-`));
  assert.ok(verifierCreate.includes("--entrypoint"));
  assert.ok(verifierCreate.includes("/bin/bash"));
  assert.deepEqual(
    verifierCreate.slice(verifierCreate.indexOf("--cpus"), verifierCreate.indexOf("--cpus") + 2),
    ["--cpus", "2"],
  );
  assert.deepEqual(
    verifierCreate.slice(verifierCreate.indexOf("--memory"), verifierCreate.indexOf("--memory") + 2),
    ["--memory", "2048m"],
  );
  const verifierStart = passDocker.calls.find((args) => args[0] === "start");
  assert.deepEqual(verifierStart, ["start", "--attach", "verifier-cid"]);
  assert.ok(
    passDocker.calls.some(
      (args) => args[0] === "stop" && args.at(-1) === "cid",
    ),
    "the agent lease is stopped before grading begins",
  );
  assert.ok(
    passDocker.calls.some(
      (args) => args[0] === "rm" && args.includes("verifier-cid"),
    ),
  );

  // test.sh exits 0 even on failure (it always writes reward.txt last), so a
  // zero exit with reward 0 must still fail.
  const failResult = evaluateTerminalBenchTask(task, context, { docker: fakeDocker(plan, { testExit: 0, reward: "0" }) });
  assert.equal(failResult.pass, false);
  assert.equal(failResult.evidence.rewardObserved, "0");
  assert.equal(failResult.evidence.cleanVerifierCompletion, true);

  const missingResult = evaluateTerminalBenchTask(task, context, { docker: fakeDocker(plan, { rewardMissing: true }) });
  assert.equal(missingResult.pass, false);
  assert.match(String(missingResult.evidence.rewardError), /reward|No such file/u);
});

test("evaluation rejects verifier identity or execution-configuration drift",
  (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-verifier-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const plan = makeTerminalBenchEnvironmentPlan(
    task,
    resolve(root, "ws"),
    { taskDir: dir, nonce: "nonce-verifier-binding" },
  );
  const context = readyContext(task, plan);

  const identityDrift = evaluateTerminalBenchTask(task, context, {
    docker: fakeDocker(plan, {
      verifierInspectMutator(inspection) {
        inspection.Id = "replacement-verifier";
      },
    }),
  });
  assert.equal(identityDrift.pass, false);
  assert.match(identityDrift.error, /container id changed/u);

  const commandDrift = evaluateTerminalBenchTask(task, context, {
    docker: fakeDocker(plan, {
      verifierInspectMutator(inspection) {
        inspection.Config.Cmd = ["/bin/sh", "-c", "echo 1"];
      },
    }),
  });
  assert.equal(commandDrift.pass, false);
  assert.match(commandDrift.error, /execution configuration changed/u);

  const networkDrift = evaluateTerminalBenchTask(task, context, {
    docker: fakeDocker(plan, {
      verifierInspectMutator(inspection) {
        inspection.HostConfig.NetworkMode = "host";
      },
    }),
  });
  assert.equal(networkDrift.pass, false);
  assert.match(networkDrift.error, /execution configuration changed/u);
});

test("evaluation rejects reward one after nonzero, crash, timeout, or symlink",
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "tb21-eval-completion-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = makeSyntheticTaskDir(root);
    const material = readTerminalBenchTaskMaterial(dir);
    const task = syntheticTask(material);
    const plan = makeTerminalBenchEnvironmentPlan(
      task,
      resolve(root, "ws"),
      { taskDir: dir, nonce: "nonce-completion" },
    );
    const context = readyContext(task, plan);

    for (const [name, options] of [
      ["nonzero", { testExit: 7 }],
      ["crash", { testExit: null, testSignal: "SIGKILL" }],
      [
        "timeout",
        {
          testExit: null,
          testError: Object.assign(new Error("spawn ETIMEDOUT"), {
            code: "ETIMEDOUT",
          }),
        },
      ],
      ["oom", { oomKilled: true }],
      ["state-error", { stateError: "runtime failure" }],
      ["still-running", { stateRunning: true }],
    ]) {
      const result = evaluateTerminalBenchTask(task, context, {
        docker: fakeDocker(plan, { reward: "1", ...options }),
      });
      assert.equal(result.pass, false, `${name} must not pass with reward one`);
      assert.equal(result.evidence.rewardObserved, "1");
      assert.equal(result.evidence.cleanVerifierCompletion, false);
      if (name === "timeout") assert.equal(result.evidence.timedOut, true);
    }

    const symlinked = evaluateTerminalBenchTask(task, context, {
      docker: fakeDocker(plan, { reward: "1", rewardSymlink: true }),
    });
    assert.equal(symlinked.pass, false);
    assert.equal(symlinked.evidence.rewardObserved, null);
    assert.match(
      symlinked.evidence.rewardError,
      /regular non-symlink file|O_NOFOLLOW|symbolic link/u,
    );
  });

test("evaluation uses the plan's frozen grader bytes after live dataset mutation",
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "tb21-eval-frozen-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = makeSyntheticTaskDir(root);
    const material = readTerminalBenchTaskMaterial(dir);
    const task = syntheticTask(material);
    const plan = makeTerminalBenchEnvironmentPlan(
      task,
      resolve(root, "ws"),
      { taskDir: dir, nonce: "nonce-frozen" },
    );
    const context = readyContext(task, plan);
    const privateRoot = resolve(root, "private");
    mkdirSync(privateRoot, { mode: 0o700 });
    writeFileSync(
      join(dir, "tests", "test_outputs.py"),
      "def test_answer():\n    assert False\n",
    );

    const docker = fakeDocker(plan, { reward: "1" });
    const result = evaluateTerminalBenchTask(task, context, {
      docker,
      verifierLogRoot: privateRoot,
    });
    assert.equal(result.pass, true);
    assert.equal(
      docker.verifierTestBytes.toString("utf8").includes("== '42'"),
      true,
    );
    assert.equal(
      docker.verifierTestBytes.toString("utf8").includes("assert False"),
      false,
    );
    assert.equal(
      result.evidence.testsSnapshotSha256,
      plan.material.testsSnapshotSha256,
    );
  });

test("evaluation stops the agent lease and ignores its interpreter and reward tampering", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-tamper-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-tamper" });
  const context = readyContext(task, plan);
  const docker = fakeDocker(plan, { reward: "0" });

  const result = evaluateTerminalBenchTask(task, context, { docker });
  assert.equal(result.pass, false, "the fresh verifier reward decides the result, not a forged lease reward");
  assert.equal(result.evidence.rewardObserved, "0");

  const directLeaseCommands = docker.calls.filter(
    (args) => args.includes(plan.leaseId) || args.includes("cid"),
  );
  assert.deepEqual(
    directLeaseCommands.slice(0, 3),
    [
      ["inspect", plan.leaseId],
      ["stop", "--time", "10", "cid"],
      ["inspect", "cid"],
    ],
    "evaluation stops and rechecks the exact lease before grading",
  );
  assert.ok(!docker.calls.some((args) => args[0] === "exec"));
  assert.ok(!docker.calls.some((args) => args.includes("cat") && args.includes("/logs/verifier/reward.txt")));
  const create = docker.calls.find((args) => args[0] === "create");
  assert.ok(create.includes("--entrypoint"));
  assert.ok(create.includes("/bin/bash"), "the verifier uses the fresh image interpreter, not the lease interpreter");
  const logMount = create
    .flatMap((entry, index) => entry === "--mount" ? [create[index + 1]] : [])
    .find((mount) => String(mount).includes("dst=/logs/verifier"));
  assert.ok(
    String(logMount).startsWith(`type=bind,src=${root}/.omega-tb21-verifier-`),
    "without an explicit release root, verifier logs stay beside the Docker-visible workspace",
  );
});

test("evaluation always removes its verifier container and log directory on failure", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-cleanup" });
  const context = readyContext(task, plan);
  const docker = fakeDocker(plan, { rewardMissing: true });
  const privateRoot = resolve(root, "private");
  mkdirSync(privateRoot, { mode: 0o700 });

  const result = evaluateTerminalBenchTask(task, context, { docker, verifierLogRoot: privateRoot });
  assert.equal(result.pass, false);
  const remove = docker.calls.find(
    (args) => args[0] === "rm" && args.includes("verifier-cid"),
  );
  assert.deepEqual(remove, ["rm", "--force", "verifier-cid"]);
  const create = docker.calls.find((args) => args[0] === "create");
  const logMount = create
    .flatMap((entry, index) => entry === "--mount" ? [create[index + 1]] : [])
    .find((mount) => String(mount).includes("dst=/logs/verifier"));
  assert.ok(logMount);
  const logPath = String(logMount).match(/(?:^|,)src=([^,]+)/u)[1];
  assert.ok(logPath.startsWith(`${privateRoot}/.omega-tb21-verifier-`));
  assert.equal(existsSync(logPath), false, "temporary verifier logs are removed after evaluation");

  const cleanupFailure = evaluateTerminalBenchTask(task, context, { docker: fakeDocker(plan, { cleanupFailure: true }) });
  assert.equal(cleanupFailure.pass, false);
  assert.match(cleanupFailure.error, /cleanup failed/u);

  const ambiguousDocker = fakeDocker(plan, {
    createError: new Error("Docker response lost after create"),
  });
  const ambiguous = evaluateTerminalBenchTask(task, context, {
    docker: ambiguousDocker,
  });
  assert.equal(ambiguous.pass, false);
  assert.match(ambiguous.error, /response lost/u);
  assert.ok(
    ambiguousDocker.calls.some(
      (args) => args[0] === "rm" && args.includes("verifier-cid"),
    ),
    "an ambiguous create response still triggers exact-ID cleanup",
  );
});

test("evaluation rejects a verifier log root readable by another user", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-log-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-log-root" });
  const context = readyContext(task, plan);
  const sharedRoot = resolve(root, "shared");
  mkdirSync(sharedRoot, { mode: 0o755 });

  const result = evaluateTerminalBenchTask(task, context, {
    docker: fakeDocker(plan),
    verifierLogRoot: sharedRoot,
  });
  assert.equal(result.pass, false);
  assert.match(result.error, /owner-controlled non-symlink directory/u);
});

test("evaluation fails closed when the environment is not ready or the lease is foreign", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-notready-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);

  const notReady = evaluateTerminalBenchTask(task, { status: "failed" }, {});
  assert.equal(notReady.pass, false);
  assert.match(notReady.error, /not ready/u);

  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-3" });
  const context = readyContext(task, plan);
  const foreign = evaluateTerminalBenchTask(task, context, {
    docker: (args) => args[0] === "inspect"
      ? { status: 0, stdout: JSON.stringify([{ Id: "cid", State: { Running: true }, Config: { Labels: {} } }]), stderr: "" }
      : { status: 0, stdout: "", stderr: "" },
  });
  assert.equal(foreign.pass, false);
  assert.match(foreign.error, /label .* does not match the lease/u);

  const swappedTask = { ...task, id: `${task.id}-other` };
  const swapped = evaluateTerminalBenchTask(
    swappedTask,
    context,
    { docker: fakeDocker(plan) },
  );
  assert.equal(swapped.pass, false);
  assert.match(swapped.error, /does not match the environment/u);
});

test("gold self-check is flag-gated and reports statuses only", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-gold-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-4" });
  const context = readyContext(task, plan);

  assert.throws(
    () => runTerminalBenchGoldCheck(task, context, { env: {}, docker: fakeDocker(plan) }),
    /gated/u,
  );

  const forgedDocker = fakeDocker(plan);
  assert.throws(
    () => runTerminalBenchGoldCheck(task, { ...context }, {
      confirmGold: true,
      env: {},
      docker: forgedDocker,
    }),
    /does not match the environment/u,
  );
  assert.equal(
    forgedDocker.calls.length,
    0,
    "a forged gold-check context must fail before Docker side effects",
  );

  const docker = fakeDocker(plan);
  const gold = runTerminalBenchGoldCheck(task, context, { confirmGold: true, env: {}, docker });
  assert.equal(gold.pass, true);
  assert.equal(gold.oracle.pass, true);
  assert.equal(gold.solveExitStatus, 0);
  const serialized = JSON.stringify(gold);
  assert.ok(!serialized.includes("echo 42"), "gold receipt must not carry solution content");
  const goldCopy = docker.calls.find((args) => args[0] === "cp" && String(args[1]).includes("solution"));
  assert.ok(goldCopy, "gold check copies solution/ into the container, not into artifacts");
});

test("oracle results survive the public-artifact projection with no solution leak", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-public-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = makeSyntheticTaskDir(root);
  const material = readTerminalBenchTaskMaterial(dir);
  const task = syntheticTask(material);
  const plan = makeTerminalBenchEnvironmentPlan(task, resolve(root, "ws"), { taskDir: dir, nonce: "nonce-5" });
  const context = readyContext(task, plan);
  const oracle = evaluateTerminalBenchTask(task, context, { docker: fakeDocker(plan) });

  const publicOracle = sanitizePublicEvaluator(oracle);
  assertPublicArtifactSafe(publicOracle, { kind: "oracle" });
  assert.equal(publicOracle.kind, TERMINAL_BENCH_TESTS_KIND);
  assert.equal(publicOracle.pass, true);

  const publicResult = sanitizePublicResult({ id: task.id, family: task.family, oracle });
  assertPublicArtifactSafe(publicResult, { kind: "result" });
  const serialized = JSON.stringify(publicResult);
  assert.ok(!serialized.includes("solve.sh"));
  assert.ok(!serialized.includes("solution"));
  assert.ok(!serialized.includes("stdoutPreview"), "verifier output stays in the private result only");
});

test("buildTerminalBenchTasks produces 2.1-labelled records with distinct material fingerprints", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-corpus-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const datasetDir = resolve(root, "terminal-bench-2-1");
  mkdirSync(datasetDir, { recursive: true });
  const first = readTerminalBenchTaskMaterial(makeSyntheticTaskDir(datasetDir, "alpha-task"));
  const second = readTerminalBenchTaskMaterial(makeSyntheticTaskDir(datasetDir, "beta-task"));
  writeFileSync(join(datasetDir, "beta-task", "instruction.md"), "Write the answer to /app/other.txt.\n");
  const secondEdited = readTerminalBenchTaskMaterial(join(datasetDir, "beta-task"));

  const source = {
    dataset: "laude-institute/terminal-bench",
    version: "2.1",
    path: "terminal-bench-2-1",
    records: 2,
    tasks: { "alpha-task": first.contentSha256, "beta-task": secondEdited.contentSha256 },
  };
  const records = buildTerminalBenchTasks(root, source);
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((record) => record.id), ["terminal-bench-2-1-alpha-task", "terminal-bench-2-1-beta-task"]);
  for (const record of records) {
    assert.equal(record.family, TERMINAL_BENCH_FAMILY);
    assert.equal(record.terminalBench.version, "2.1");
    assert.equal(record.source.version, "2.1");
    assert.equal(record.category, "terminal");
    assert.equal(record.turns.length, 1);
    assert.equal(record.evaluator.kind, TERMINAL_BENCH_TESTS_KIND);
    assert.ok(!JSON.stringify(record).includes("2.0"), "records must never be labelled 2.0");
  }
  assert.notEqual(materialTaskFingerprint(records[0]), materialTaskFingerprint(records[1]));

  assert.throws(
    () => buildTerminalBenchTasks(root, { ...source, tasks: { ...source.tasks, "alpha-task": "0".repeat(64) } }),
    /locked content hash/u,
  );
  void second;
});

test("select-batch keeps terminal-bench tasks runnable and material-stable in specs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-select-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const datasetDir = resolve(root, "dataset");
  mkdirSync(datasetDir, { recursive: true });
  const material = readTerminalBenchTaskMaterial(makeSyntheticTaskDir(datasetDir, "select-task"));
  const source = {
    dataset: "laude-institute/terminal-bench",
    version: "2.1",
    path: "dataset",
    records: 1,
    tasks: { "select-task": material.contentSha256 },
  };
  const corpusPath = resolve(root, "corpus.json");
  writeFileSync(corpusPath, JSON.stringify(buildTerminalBenchTasks(root, source)));

  const run = spawnSync(process.execPath, [
    resolve(import.meta.dirname, "select-batch.mjs"),
    "1",
    "1",
    corpusPath,
    "--spec",
    "--runnable",
    "--family",
    "terminal-bench",
  ], {
    encoding: "utf8",
    env: { ...process.env, TUI_SIM_TERMINAL_BENCH_ROOT: datasetDir, TUI_SIM_CORPUS: corpusPath },
  });
  assert.equal(run.status, 0, run.stderr);
  const spec = JSON.parse(run.stdout);
  assert.equal(spec.length, 1);
  assert.equal(spec[0].id, "terminal-bench-2-1-select-task");
  assert.equal(spec[0].terminalBench.version, "2.1");
  // 600k terminal budget + 300k environment-provisioning (the task carries a dockerImage — a
  // materialise-before-work key, see task-wall-clock-budget.mjs ENVIRONMENT_PROVISIONING_BUDGET_MS).
  assert.equal(spec[0].timeout, 900_000);
  assert.ok(spec[0].fingerprints.materialTaskSha256.length === 64);

  // Without the dataset material on disk the task must be excluded, not run blind.
  const missingRoot = spawnSync(process.execPath, [
    resolve(import.meta.dirname, "select-batch.mjs"),
    "1",
    "1",
    corpusPath,
    "--spec",
    "--runnable",
    "--family",
    "terminal-bench",
  ], {
    encoding: "utf8",
    env: { ...process.env, TUI_SIM_TERMINAL_BENCH_ROOT: resolve(root, "absent"), TUI_SIM_CORPUS: corpusPath },
  });
  assert.equal(missingRoot.status, 0, missingRoot.stderr);
  assert.deepEqual(JSON.parse(missingRoot.stdout), []);
});

test("batch-drive fixture plan provisions the terminal-bench branch without docker", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-plan-drive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const datasetDir = resolve(root, "dataset");
  mkdirSync(datasetDir, { recursive: true });
  const material = readTerminalBenchTaskMaterial(makeSyntheticTaskDir(datasetDir, "plan-task"));
  const task = terminalBenchCorpusRecord(material);
  const specPath = resolve(root, "spec.json");
  writeFileSync(specPath, JSON.stringify([{ ...task, timeout: 1000 }]));

  const runDir = resolve(root, "run");
  const run = spawnSync(process.execPath, [resolve(import.meta.dirname, "batch-drive.mjs"), specPath, "tb21-plan"], {
    encoding: "utf8",
    env: {
      ...process.env,
      TUI_SIM_FIXTURE_PLAN_ONLY: "1",
      TUI_SIM_RUN_DIR: runDir,
      TUI_SIM_WORKSPACE_DIR: resolve(root, "ws"),
      TUI_SIM_TERMINAL_BENCH_ROOT: datasetDir,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const output = JSON.parse(run.stdout);
  assert.equal(output.status, "fixture-plan");
  assert.equal(output.results.length, 1);
  assert.equal(output.results[0].id, "terminal-bench-2-1-plan-task");

  const fullPlan = JSON.parse(spawnSync("cat", [resolve(runDir, ".private", ".", "result.json")], { encoding: "utf8" }).stdout);
  const planned = fullPlan.results[0];
  assert.equal(planned.terminalBench.datasetVersion, "2.1");
  assert.equal(planned.fixture.site, "terminal-bench");
  assert.deepEqual(planned.turns, task.turns);
  assert.ok(!JSON.stringify(planned).includes("solve.sh"), "plans must never reference solution material");
});

test("fixture instructions explain the workspace mapping without leaking answers", () => {
  const instructions = terminalBenchFixtureInstructions({ paths: { containerAppDir: "/app" } });
  assert.match(instructions, /\/app\/answer\.txt is answer\.txt/u);
  assert.match(instructions, /Terminal-Bench/u);
  assert.ok(!/solution|solve\.sh|reward/u.test(instructions));

  const networked = terminalBenchFixtureInstructions({
    paths: { containerAppDir: "/app" },
    toml: { allowInternet: true },
  });
  assert.match(networked, /install missing packages/u);
});

/**
 * The two terminal-bench record builders must agree.
 *
 * `terminal-bench-corpus.mjs` says so in its own words — "this shape is the family's record
 * contract; build-corpus-10k.mjs must produce byte-identical records so material fingerprints agree
 * across builders" — and nothing enforced it. They diverged: the corpus builder gained
 * `materialSnapshotSha256` and `testsSnapshotSha256` when `requiredSha256` began demanding them;
 * `build-corpus-10k.mjs` did not. `corpus-10k.json` was built by the second one, so **0 of its 88**
 * terminal-bench records carried the digests and the whole family was refused at run time as
 * `terminal-bench-environment-unavailable` — a broken-machine message for a missing field.
 *
 * A contract with two implementations is a contract that gets updated in one place. This is the
 * cheap enforcement the comment always implied.
 */
test("both terminal-bench record builders emit the same record", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tb21-builder-parity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const datasetDir = resolve(root, "dataset");
  mkdirSync(datasetDir, { recursive: true });
  const material = readTerminalBenchTaskMaterial(makeSyntheticTaskDir(datasetDir, "parity-task"));

  const fromCorpusBuilder = terminalBenchCorpusRecord(material);
  const [fromCampaignBuilder] = buildTerminalBenchTasks(root, {
    dataset: "laude-institute/terminal-bench",
    version: "2.1",
    path: "dataset",
    records: 1,
    tasks: { "parity-task": material.contentSha256 },
  });

  // `build-corpus-10k` additionally stamps a `source` provenance block; everything the corpus
  // builder emits must match field for field.
  for (const key of Object.keys(fromCorpusBuilder)) {
    assert.deepEqual(
      fromCampaignBuilder[key],
      fromCorpusBuilder[key],
      `builders disagree on "${key}" — the record contract has two implementations again`
    );
  }

  // Named explicitly, because these are the two the driver refuses a task without.
  for (const container of ["evaluator", "terminalBench"]) {
    for (const field of ["materialSnapshotSha256", "testsSnapshotSha256"]) {
      assert.match(
        String(fromCampaignBuilder?.[container]?.[field] ?? ""),
        /^[0-9a-f]{64}$/u,
        `${container}.${field} must be emitted by build-corpus-10k too`
      );
    }
  }
});
