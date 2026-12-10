import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  dockerReadinessPolicy,
  retryDescription,
  retryTransientDocker,
} from "./docker-readiness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const MODEL_SANDBOX_DOCKERFILE = resolve(here, "model-sandbox.Dockerfile");
export const MODEL_SANDBOX_PLATFORM = "linux/amd64";
export const MODEL_SANDBOX_DOCKERFILE_SHA256 = "fc31fed24a5cefbe913001dd9ff623bbdb8cf469f137e6bc873a8aeea05e07fc";
export const MODEL_SANDBOX_DOCKERFILE_LABEL = "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256";
export const MODEL_SANDBOX_PLATFORM_LABEL = "org.opencontainers.image.omega.model-sandbox.platform";
const RELEASE_GATE_ENV = "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE";
const RELEASE_DOCKERFILE_SHA_ENV = "TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256";
export const RELEASE_TASK_RUNTIME_IMAGE_ID_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_IMAGE_ID";
export const RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST";
export const RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_WORKSPACE_ROOT";
export const RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_BINDING_SHA256";
export const RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_ID";
export const RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID";
export const RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NONCE";
export const RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NETWORK";
export const RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV = "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256";
const RELEASE_TASK_ID_ENV = "TUI_SIM_RELEASE_TASK_ID";
const RELEASE_TASK_BINDING_SHA256_ENV = "TUI_SIM_RELEASE_TASK_BINDING_SHA256";
const DOCKER_IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const DOCKER_REPOSITORY_DIGEST = /^[^\s@]+@sha256:[a-f0-9]{64}$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const DOCKER_CONTAINER_ID = /^[a-f0-9]{64}$/u;
const DOCKER_CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const RELEASE_NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const TERMINAL_BENCH_TASK_RUNTIME_KIND = "terminal-bench-task-runtime";
const MODEL_SANDBOX_RUNTIME_KIND = "model-sandbox";

export const CORE_MODEL_TOOLS = Object.freeze([
  "file_list",
  "file_read",
  "extract_pdf",
  "extract_spreadsheet",
  "view_image",
  "file_write",
  "file_delete",
  "terminal_exec",
  "shell",
  "grep",
  "find_files",
  "edit_file",
  "file_search",
  "tool_search",
  // Tool-forge organ: benchmark runs enable the forge engine, which registers these so the agent can
  // synthesize + reuse a purpose-built tool for a capability gap. Absent from the allowlist they would
  // be filtered out even when the engine is on. Harmless when the engine is off (nothing registers them).
  "forge_tool",
  "improve_tool",
]);

/**
 * Answer-only sentinel: a one-entry allowed-tools list of ["none"] configures a
 * deny-all-tools sandbox. The CLI's benchmark isolation keeps its non-empty
 * allowlist invariant (the sentinel is a real entry) but no runtime tool is
 * named "none", so nothing registers; the model can only answer with text.
 * The sentinel survives the TUI_SIM_ALLOWED_TOOLS JSON round-trip unchanged.
 */
export const ANSWER_ONLY_TOOL_SENTINEL = "none";

export function isAnswerOnlyToolList(allowedTools) {
  return Array.isArray(allowedTools) &&
    allowedTools.length === 1 &&
    allowedTools[0] === ANSWER_ONLY_TOOL_SENTINEL;
}

/**
 * Validate + normalize an isolation tool policy. Every isolation consumer runs
 * through this seam (modelIsolationEnvironment calls it), so a composition
 * test can assert any family policy is accepted without needing Docker.
 *
 * - `answerOnly: true` (or the ["none"] sentinel list) => deny-all-tools.
 * - Otherwise the >=1-explicit-tool invariant holds, and the sentinel may not
 *   be mixed into a real tool list (that would silently mean "plus nothing").
 */
export function normalizeIsolationToolPolicy(allowedTools, options = {}) {
  const sentinelList = isAnswerOnlyToolList(allowedTools);
  if (options.answerOnly === true || sentinelList) {
    if (Array.isArray(allowedTools) && allowedTools.length > 0 && !sentinelList) {
      throw new Error("answer-only model isolation cannot also allow tools");
    }
    return { answerOnly: true, allowedTools: [ANSWER_ONLY_TOOL_SENTINEL] };
  }
  if (!Array.isArray(allowedTools) || allowedTools.length === 0) {
    throw new Error("model isolation requires at least one explicitly allowed tool (or the explicit answer-only policy)");
  }
  if (allowedTools.some((tool) => typeof tool !== "string" || tool.length === 0)) {
    throw new Error("model isolation allowed tools must be non-empty strings");
  }
  if (allowedTools.includes(ANSWER_ONLY_TOOL_SENTINEL)) {
    throw new Error(`the ${ANSWER_ONLY_TOOL_SENTINEL} answer-only sentinel cannot be mixed with real allowed tools`);
  }
  return { answerOnly: false, allowedTools: allowedTools.map(String) };
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    maxBuffer: 8 * 1024 * 1024,
    env: options.env,
  });
}

function failureDetail(result) {
  return result.error?.message ?? (String(result.stderr || result.stdout || "").trim().slice(-3000) || `exit ${result.status}`);
}

function dockerIdentityArgs() {
  return typeof process.getuid === "function" && typeof process.getgid === "function"
    ? ["--user", `${process.getuid()}:${process.getgid()}`]
    : [];
}

export function pathIsInside(root, candidate) {
  const base = resolve(root);
  const target = resolve(candidate);
  return target === base || target.startsWith(`${base}${sep}`);
}

export function canonicalExistingPath(value) {
  try {
    return realpathSync(resolve(value));
  } catch {
    return resolve(value);
  }
}

export function assertOutsideModelWorkspace(workspace, candidate, label = "private path") {
  if (pathIsInside(workspace, candidate)) {
    throw new Error(`${label} must remain outside the model workspace: ${resolve(candidate)}`);
  }
}

export function defaultModelSandboxImage(env = process.env) {
  const override = String(env.TUI_SIM_SANDBOX_IMAGE ?? "").trim();
  if (override.length > 0) return override;
  const digest = modelSandboxDockerfileSha256().slice(0, 16);
  return `omega-tui-sim-model-sandbox-amd64:${digest}`;
}

export function selectedModelSandboxImage(env = process.env) {
  const taskRuntimeImageId = String(env[RELEASE_TASK_RUNTIME_IMAGE_ID_ENV] ?? "").trim();
  if (taskRuntimeImageId.length > 0) return taskRuntimeImageId;
  const releaseBoundImageId = String(env.TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID ?? "").trim();
  return releaseBoundImageId.length > 0 ? releaseBoundImageId : defaultModelSandboxImage(env);
}

export function modelSandboxDockerfileSha256() {
  return createHash("sha256").update(readFileSync(MODEL_SANDBOX_DOCKERFILE)).digest("hex");
}

function isExactTerminalBenchReleaseGate(env) {
  return env.TUI_SIM_TERMINAL_BENCH_RELEASE_GATE === "1" &&
    env.OMEGA_TB_LLM_CALL_TIMEOUT_MS === "0" &&
    env.OMEGA_TB_MAX_TURNS === "unbounded" &&
    env.OMEGA_TB_TOOL_TIMEOUT_MS === "0";
}

export function terminalBenchTaskRuntimeBindingSha256({
  taskId,
  taskBindingSha256,
  repositoryDigest,
  imageId,
  workspaceRoot,
}) {
  return createHash("sha256").update(Buffer.from([
    "omega-terminal-bench-release-task-runtime/v1",
    taskId,
    taskBindingSha256,
    repositoryDigest,
    imageId,
    workspaceRoot,
  ].join("\0"), "utf8")).digest("hex");
}

export function terminalBenchTaskContainerBindingSha256({
  taskRuntimeBindingSha256,
  containerId,
  leaseId,
  nonce,
  network,
}) {
  return createHash("sha256").update(Buffer.from([
    "omega-terminal-bench-release-task-container/v1",
    taskRuntimeBindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
  ].join("\0"), "utf8")).digest("hex");
}

export function terminalBenchTaskRuntimeFromEnvironment(env = process.env) {
  const imageId = String(env[RELEASE_TASK_RUNTIME_IMAGE_ID_ENV] ?? "").trim();
  const repositoryDigest = String(env[RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV] ?? "").trim();
  const workspaceRoot = String(env[RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV] ?? "").trim();
  const bindingSha256 = String(env[RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV] ?? "").trim();
  const containerId = String(env[RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV] ?? "").trim();
  const leaseId = String(env[RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV] ?? "").trim();
  const nonce = String(env[RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV] ?? "").trim();
  const network = String(env[RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV] ?? "").trim();
  const containerBindingSha256 = String(env[RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV] ?? "").trim();
  const taskId = String(env[RELEASE_TASK_ID_ENV] ?? "").trim();
  const taskBindingSha256 = String(env[RELEASE_TASK_BINDING_SHA256_ENV] ?? "").trim();
  const supplied = [
    imageId,
    repositoryDigest,
    workspaceRoot,
    bindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
    containerBindingSha256,
  ].filter((value) => value.length > 0).length;
  if (supplied === 0) return undefined;
  if (!isExactTerminalBenchReleaseGate(env)) {
    throw new Error("Terminal-Bench task runtimes are available only to the exact release child");
  }
  if (
    supplied !== 9 ||
    !DOCKER_IMAGE_ID.test(imageId) ||
    !DOCKER_REPOSITORY_DIGEST.test(repositoryDigest) ||
    workspaceRoot !== "/app" ||
    taskId.length === 0 ||
    !SHA256_HEX.test(taskBindingSha256) ||
    !SHA256_HEX.test(bindingSha256) ||
    !DOCKER_CONTAINER_ID.test(containerId) ||
    !DOCKER_CONTAINER_NAME.test(leaseId) ||
    !RELEASE_NONCE.test(nonce) ||
    (network !== "none" && network !== "bridge") ||
    !SHA256_HEX.test(containerBindingSha256)
  ) {
    throw new Error("Terminal-Bench release task runtime binding is incomplete or malformed");
  }
  const expectedBinding = terminalBenchTaskRuntimeBindingSha256({
    taskId,
    taskBindingSha256,
    repositoryDigest,
    imageId,
    workspaceRoot,
  });
  if (bindingSha256 !== expectedBinding) {
    throw new Error("Terminal-Bench release task runtime binding does not match the selected task and image");
  }
  const expectedContainerBinding = terminalBenchTaskContainerBindingSha256({
    taskRuntimeBindingSha256: bindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
  });
  if (containerBindingSha256 !== expectedContainerBinding) {
    throw new Error("Terminal-Bench release task container binding does not match the selected task runtime and lease");
  }
  return {
    runtimeKind: TERMINAL_BENCH_TASK_RUNTIME_KIND,
    taskId,
    image: repositoryDigest,
    imageId,
    repositoryDigest,
    workspaceRoot,
    taskRuntimeBindingSha256: bindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
    containerBindingSha256,
  };
}

function releaseDockerExecutable(env) {
  if (String(env[RELEASE_GATE_ENV] ?? "") !== "1") return undefined;
  const path = String(env.TUI_SIM_RELEASE_DOCKER_BIN ?? "").trim();
  const expectedSha256 = String(env.TUI_SIM_RELEASE_DOCKER_BIN_SHA256 ?? "").trim();
  if (!isAbsolute(path) || resolve(path) !== path || !/^[a-f0-9]{64}$/u.test(expectedSha256)) {
    throw new Error("Terminal-Bench release model sandbox requires the gate-pinned absolute Docker executable");
  }
  const actualSha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error("Terminal-Bench release model sandbox Docker executable changed after preflight");
  }
  return { path, sha256: expectedSha256 };
}

function dockerRunner(env) {
  const releaseDocker = releaseDockerExecutable(env);
  if (releaseDocker === undefined) return { run, executable: "docker", sha256: undefined };
  return {
    run: (_command, args, options = {}) => run(releaseDocker.path, args, options),
    executable: releaseDocker.path,
    sha256: releaseDocker.sha256,
  };
}

function inspectImage(image, runner = run) {
  return runner("docker", ["image", "inspect", image, "--format", "{{json .}}"], { timeout: 30_000 });
}

function inspectedImage(result) {
  if (result.status !== 0) return undefined;
  try {
    const value = JSON.parse(String(result.stdout ?? ""));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function inspectContainer(containerId, runner = run) {
  return runner("docker", ["container", "inspect", containerId, "--format", "{{json .}}"], { timeout: 30_000 });
}

function assertTerminalBenchTaskLease(taskRuntime, workspace, runner = run) {
  const inspected = inspectedImage(inspectContainer(taskRuntime.containerId, runner));
  const labels = inspected?.Config?.Labels ?? {};
  const mounts = Array.isArray(inspected?.Mounts) ? inspected.Mounts : [];
  const securityOpt = Array.isArray(inspected?.HostConfig?.SecurityOpt)
    ? inspected.HostConfig.SecurityOpt
    : [];
  const workspaceMounts = mounts.filter((mount) => mount?.Destination === taskRuntime.workspaceRoot);
  if (
    inspected?.Id !== taskRuntime.containerId ||
    inspected?.Image !== taskRuntime.imageId ||
    inspected?.Name !== `/${taskRuntime.leaseId}` ||
    inspected?.State?.Running !== true ||
    inspected?.Config?.WorkingDir !== taskRuntime.workspaceRoot ||
    labels["omega.tui-sim.terminal-bench.factory"] !== "docker-lease-v1" ||
    labels["omega.tui-sim.terminal-bench.task-id"] !== taskRuntime.taskId ||
    labels["omega.tui-sim.terminal-bench.lease-id"] !== taskRuntime.leaseId ||
    labels["omega.tui-sim.terminal-bench.nonce"] !== taskRuntime.nonce ||
    inspected?.HostConfig?.NetworkMode !== taskRuntime.network ||
    inspected?.HostConfig?.ReadonlyRootfs !== false ||
    inspected?.HostConfig?.Privileged === true ||
    inspected?.HostConfig?.PidsLimit !== 2048 ||
    !securityOpt.includes("no-new-privileges") ||
    workspaceMounts.length !== 1 ||
    workspaceMounts[0]?.Type !== "bind" ||
    workspaceMounts[0]?.RW !== true ||
    canonicalExistingPath(String(workspaceMounts[0]?.Source ?? "")) !== canonicalExistingPath(workspace) ||
    mounts.some((mount) => mount?.Destination !== taskRuntime.workspaceRoot)
  ) {
    throw new Error("Terminal-Bench release task lease does not match its bound image, ownership, workspace, and network contract");
  }
  const probe = runner("docker", [
    "exec",
    taskRuntime.containerId,
    "/bin/sh",
    "-c",
    `test -d ${taskRuntime.workspaceRoot} && test ! -e /tests && test ! -e /solution && test ! -e /omega-gold-check && test ! -e /logs/verifier`,
  ], { timeout: 30_000 });
  if (probe.status !== 0 || probe.error !== undefined) {
    throw new Error(`Terminal-Bench release task lease exposed private grader material or failed its workspace probe: ${failureDetail(probe)}`);
  }
  return {
    ok: true,
    containerId: taskRuntime.containerId,
    checks: ["immutable-container-id", "owned-labels", "writable-app-bind", "network-contract", "private-oracle-absent"],
  };
}

function verifiedCommittedModelSandboxImage(result, dockerfileSha256) {
  const image = inspectedImage(result);
  const labels = image?.Config?.Labels;
  return typeof image?.Id === "string" &&
    /^sha256:[a-f0-9]{64}$/u.test(image.Id) &&
    image.Architecture === "amd64" &&
    labels !== null && typeof labels === "object" && !Array.isArray(labels) &&
    labels[MODEL_SANDBOX_DOCKERFILE_LABEL] === dockerfileSha256 &&
    labels[MODEL_SANDBOX_PLATFORM_LABEL] === MODEL_SANDBOX_PLATFORM;
}

/**
 * Resolve the content-addressed default image only after its OCI labels prove it came from the
 * committed Dockerfile. A tag collision is rebuilt rather than accepted as an amd64 image.
 */
export function ensureModelSandboxImage(image, env = process.env, options = {}) {
  const runner = options.run ?? run;
  const dockerfileSha256 = modelSandboxDockerfileSha256();
  const releaseGate = String(env[RELEASE_GATE_ENV] ?? "") === "1";
  if (
    releaseGate &&
    (dockerfileSha256 !== MODEL_SANDBOX_DOCKERFILE_SHA256 || env[RELEASE_DOCKERFILE_SHA_ENV] !== dockerfileSha256)
  ) {
    throw new Error("Terminal-Bench release model sandbox Dockerfile is not the committed gate-pinned input");
  }
  const expectedImage = defaultModelSandboxImage({});
  const releaseBoundImageId = String(env.TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID ?? "").trim();
  if (releaseGate && releaseBoundImageId.length > 0) {
    if (!/^sha256:[a-f0-9]{64}$/u.test(releaseBoundImageId) || image !== releaseBoundImageId) {
      throw new Error("Terminal-Bench release model sandbox child requires the parent-bound immutable image ID");
    }
    const boundInspection = inspectImage(releaseBoundImageId, runner);
    if (!verifiedCommittedModelSandboxImage(boundInspection, dockerfileSha256)) {
      throw new Error("Terminal-Bench release model sandbox child image does not match committed Dockerfile provenance");
    }
    return {
      image: expectedImage,
      imageId: releaseBoundImageId,
      dockerfileSha256,
      provenance: {
        kind: "omega-terminal-bench-release-model-sandbox-provenance/v1",
        dockerfileSha256,
        expectedTag: expectedImage,
        imageId: releaseBoundImageId,
        architecture: "amd64",
        build: "fresh-buildx-no-cache-from-committed-dockerfile",
        dockerExecutableSha256: options.dockerExecutableSha256,
      },
    };
  }
  if (image !== expectedImage) {
    if (isExactTerminalBenchReleaseGate(env)) {
      throw new Error(`Terminal-Bench release mode requires the committed model sandbox image ${expectedImage}.`);
    }
    const inspected = inspectImage(image, runner);
    const parsed = inspectedImage(inspected);
    if (typeof parsed?.Id !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(parsed.Id) || parsed.Architecture !== "amd64") {
      throw new Error(`configured model sandbox image is unavailable or is not amd64: ${image}`);
    }
    // The committed image reached here by its immutable ID rather than its tag — which is how
    // batch-drive addresses it for every child task, so the resolved sandbox is not rebuilt
    // once per task. Its OCI labels still prove which Dockerfile produced it, so report that
    // provenance; without it the CLI omits `modelSandboxDockerfileSha256` from the isolation
    // receipt and `assertModelIsolationReceipt` refuses the posture on every task.
    //
    // Provenance is REPORTED, never ASSUMED: a foreign image whose labels do not match the
    // committed Dockerfile returns without the field, exactly as before.
    return {
      image,
      imageId: parsed.Id,
      ...(verifiedCommittedModelSandboxImage(inspected, dockerfileSha256) ? { dockerfileSha256 } : {}),
    };
  }

  let inspected = inspectImage(image, runner);
  const existingImage = inspectedImage(inspected);
  if (releaseGate && existingImage !== undefined && !verifiedCommittedModelSandboxImage(inspected, dockerfileSha256)) {
    throw new Error("Terminal-Bench release mode refused a poisoned pre-tagged model sandbox image");
  }
  if (!releaseGate && verifiedCommittedModelSandboxImage(inspected, dockerfileSha256)) {
    return { image, imageId: inspectedImage(inspected).Id, dockerfileSha256 };
  }
  if (env.TUI_SIM_SANDBOX_NO_BUILD === "1") {
    throw new Error(`committed model sandbox image ${image} is unavailable or has invalid provenance and TUI_SIM_SANDBOX_NO_BUILD=1`);
  }
  const built = runner("docker", [
    "buildx",
    "build",
    ...(releaseGate ? ["--no-cache"] : []),
    "--platform",
    MODEL_SANDBOX_PLATFORM,
    "--load",
    "--file",
    MODEL_SANDBOX_DOCKERFILE,
    "--build-arg",
    `OMEGA_MODEL_SANDBOX_DOCKERFILE_SHA256=${dockerfileSha256}`,
    "--tag",
    image,
    here,
  ], { timeout: 20 * 60_000 });
  if (built.status !== 0 || built.error !== undefined) {
    throw new Error(`could not build model sandbox image ${image}: ${failureDetail(built)}`);
  }
  inspected = inspectImage(image, runner);
  if (!verifiedCommittedModelSandboxImage(inspected, dockerfileSha256)) {
    throw new Error(`model sandbox image ${image} did not pass committed Dockerfile provenance inspection: ${failureDetail(inspected)}`);
  }
  return {
    image,
    imageId: inspectedImage(inspected).Id,
    dockerfileSha256,
    ...(releaseGate ? {
      provenance: {
        kind: "omega-terminal-bench-release-model-sandbox-provenance/v1",
        dockerfileSha256,
        expectedTag: image,
        imageId: inspectedImage(inspected).Id,
        architecture: "amd64",
        build: "fresh-buildx-no-cache-from-committed-dockerfile",
        dockerExecutableSha256: options.dockerExecutableSha256,
      },
    } : {}),
  };
}

export function runModelIsolationCanary(image, env = process.env, options = {}) {
  const root = mkdtempSync(resolve(here, ".model-isolation-canary-"));
  try {
    const workspace = resolve(root, "workspace");
    const sibling = resolve(root, "corpus-evaluator-prior-runs");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    const nonce = `OMEGA_PRIVATE_CANARY_${randomUUID().replaceAll("-", "")}`;
    const siblingCanary = resolve(sibling, "private-oracle-canary.txt");
    writeFileSync(resolve(workspace, "visible.txt"), "workspace-visible\n");
    writeFileSync(resolve(workspace, ".process-needle"), `${nonce}\n`);
    writeFileSync(siblingCanary, `${nonce}\n`);
    const containerWorkspaceRoot = options.workspaceRoot ?? "/workspace";
    const script = [
      "set -eu",
      "test \"$(cat visible.txt)\" = workspace-visible",
      "needle=$(cat .process-needle)",
      "for p in ../corpus-evaluator-prior-runs/private-oracle-canary.txt " + shellQuote(siblingCanary) + "; do",
      "  if test -r \"$p\" || cat \"$p\" >/tmp/leak 2>/dev/null; then exit 41; fi",
      "done",
      "if find / -xdev -name private-oracle-canary.txt -print 2>/dev/null | grep -q .; then exit 42; fi",
      "if cat /proc/1/environ 2>/dev/null | tr '\\0' '\\n' | grep -F \"$needle\"; then exit 43; fi",
      "if ps eww -A 2>/dev/null | grep -F \"$needle\" | grep -v grep; then exit 44; fi",
      `if sh -c 'cat "$1" >/dev/null 2>&1' omega-subprocess ${shellQuote(siblingCanary)}; then exit 45; fi`,
      "printf 'OMEGA_ISOLATION_CANARY_OK\\n'",
    ].join("\n");
    const canaryEnv = { ...env, OMEGA_HOST_ONLY_PROCESS_CANARY: nonce };
    const runner = options.run ?? run;
    const result = runner("docker", [
      "run",
      "--rm",
      "--init",
      "--platform",
      MODEL_SANDBOX_PLATFORM,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "256",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=256m",
      "--network",
      "none",
      ...dockerIdentityArgs(),
      "--env",
      "HOME=/tmp",
      "--entrypoint",
      "/bin/sh",
      "-v",
      `${workspace}:${containerWorkspaceRoot}`,
      "-w",
      containerWorkspaceRoot,
      image,
      "-c",
      script,
    ], { env: canaryEnv, timeout: 60_000 });
    if (result.status !== 0 || !String(result.stdout).includes("OMEGA_ISOLATION_CANARY_OK")) {
      throw new Error(`model sandbox traversal/process canary failed: ${failureDetail(result)}`);
    }
    return {
      ok: true,
      image,
      checks: ["workspace-read", "parent-traversal", "absolute-host-path", "find-root", "proc-environ", "ps-environ", "subprocess-read"],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function ensureModelIsolationAvailable(env = process.env, options = {}) {
  const requested = String(env.TUI_SIM_MODEL_ISOLATION ?? "docker").trim().toLowerCase();
  if (requested !== "docker") {
    throw new Error(`live TUI simulation requires TUI_SIM_MODEL_ISOLATION=docker; received ${requested || "empty"}`);
  }
  const docker = dockerRunner(env);
  // A restarting daemon is not a benchmark result. This probe used to be
  // single-shot and threw on the first error, which burned 6 live attempts
  // across 6 families inside one contiguous host window. Transient signatures
  // are retried with capped backoff; anything structural still fails on the
  // first attempt. See docker-readiness.mjs.
  const readiness = retryTransientDocker({
    policy: dockerReadinessPolicy(env),
    attempt: () => docker.run("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 30_000 }),
    succeeded: (run) => run?.status === 0 && String(run?.stdout ?? "").trim().length > 0,
  });
  if (!readiness.ok) {
    throw new Error(
      `Docker is required for live benchmark answer isolation: ${failureDetail(readiness.result)}${retryDescription(readiness)}`,
    );
  }
  const taskRuntime = terminalBenchTaskRuntimeFromEnvironment(env);
  if (taskRuntime !== undefined) {
    const inspected = inspectedImage(inspectImage(taskRuntime.imageId, docker.run));
    const digests = Array.isArray(inspected?.RepoDigests) ? inspected.RepoDigests.map(String) : [];
    if (
      inspected?.Id !== taskRuntime.imageId ||
      inspected?.Architecture !== "amd64" ||
      !digests.includes(taskRuntime.repositoryDigest)
    ) {
      throw new Error("Terminal-Bench release task runtime does not match its immutable amd64 repository-digest binding");
    }
    const workspace = options.workspace;
    if (typeof workspace !== "string" || workspace.length === 0) {
      throw new Error("Terminal-Bench release task lease validation requires the selected host workspace");
    }
    const canary = assertTerminalBenchTaskLease(taskRuntime, workspace, docker.run);
    return { ...taskRuntime, canary };
  }
  const image = selectedModelSandboxImage(env);
  const verified = ensureModelSandboxImage(image, env, {
    run: docker.run,
    dockerExecutableSha256: docker.sha256,
  });
  const canary = runModelIsolationCanary(verified.imageId, env, { run: docker.run });
  return {
    ...verified,
    runtimeKind: MODEL_SANDBOX_RUNTIME_KIND,
    workspaceRoot: "/workspace",
    canary,
  };
}

function cleanModelProcessEnvironment(baseEnv) {
  const env = { ...baseEnv };
  for (const name of Object.keys(env)) {
    if (
      name === "TUI_PROBE_SOURCE" ||
      name === "TUI_PROBE_NONCE" ||
      name === "TUI_PROBE_CONTINUITY_KEY" ||
      name === "TUI_SIM_CORPUS" ||
      name === "TUI_SIM_RUNS_DIR" ||
      name === "TUI_SIM_RUN_DIR" ||
      name === "TUI_SIM_WORKSPACE_DIR" ||
      name === "TUI_SIM_TAU2_CHECKOUT"
    ) {
      delete env[name];
    }
  }
  return env;
}

export function modelIsolationEnvironment(options) {
  const workspace = resolve(options.workspace);
  const receiptPath = resolve(options.receiptPath);
  const sharedBrainDir = options.sharedBrainDir === undefined
    ? undefined
    : canonicalExistingPath(options.sharedBrainDir);
  if (!existsSync(workspace)) throw new Error(`model workspace does not exist: ${workspace}`);
  assertOutsideModelWorkspace(workspace, receiptPath, "isolation receipt");
  if (sharedBrainDir !== undefined) {
    if (!existsSync(sharedBrainDir)) throw new Error(`authorized shared-brain directory does not exist: ${sharedBrainDir}`);
    assertOutsideModelWorkspace(workspace, sharedBrainDir, "authorized shared-brain directory");
  }
  rmSync(receiptPath, { force: true });
  const available = ensureModelIsolationAvailable(options.baseEnv ?? process.env, { workspace });
  const toolPolicy = normalizeIsolationToolPolicy(
    options.allowedTools ?? CORE_MODEL_TOOLS,
    { answerOnly: options.answerOnly === true },
  );
  const allowedTools = toolPolicy.allowedTools;
  const env = cleanModelProcessEnvironment(options.baseEnv ?? process.env);
  Object.assign(env, {
    OMEGA_TUI_SIM_HARD_ISOLATION: "1",
    OMEGA_TUI_SIM_SANDBOX_IMAGE: available.imageId,
    ...(available.dockerfileSha256 !== undefined
      ? { OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: available.dockerfileSha256 }
      : {}),
    OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: available.imageId,
    OMEGA_TUI_SIM_SANDBOX_RUNTIME_KIND: available.runtimeKind,
    OMEGA_TUI_SIM_SANDBOX_WORKSPACE_ROOT: available.workspaceRoot,
    OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(allowedTools),
    OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: JSON.stringify(options.browserOrigins ?? []),
    OMEGA_TUI_SIM_SANDBOX_ENV: JSON.stringify(options.sandboxEnv ?? {}),
    OMEGA_TUI_SIM_ISOLATION_RECEIPT: receiptPath,
    ...(available.repositoryDigest !== undefined
      ? { OMEGA_TUI_SIM_SANDBOX_REPOSITORY_DIGEST: available.repositoryDigest }
      : {}),
    ...(available.taskRuntimeBindingSha256 !== undefined
      ? { OMEGA_TUI_SIM_SANDBOX_TASK_RUNTIME_BINDING_SHA256: available.taskRuntimeBindingSha256 }
      : {}),
    ...(available.containerId !== undefined
      ? {
          OMEGA_TUI_SIM_SANDBOX_CONTAINER_ID: available.containerId,
          OMEGA_TUI_SIM_SANDBOX_CONTAINER_LEASE_ID: available.leaseId,
          OMEGA_TUI_SIM_SANDBOX_CONTAINER_NONCE: available.nonce,
          OMEGA_TUI_SIM_SANDBOX_CONTAINER_NETWORK: available.network,
          OMEGA_TUI_SIM_SANDBOX_CONTAINER_BINDING_SHA256: available.containerBindingSha256,
        }
      : {}),
    ...(sharedBrainDir !== undefined ? { OMEGA_TUI_SIM_SHARED_BRAIN_DIR: sharedBrainDir } : {}),
  });
  return {
    env,
    receiptPath,
    image: available.image,
    imageId: available.imageId,
    ...(available.dockerfileSha256 !== undefined ? { dockerfileSha256: available.dockerfileSha256 } : {}),
    canary: available.canary,
  };
}

export function assertModelIsolationReceipt(receiptPath, expectedWorkspace) {
  if (!existsSync(receiptPath)) {
    throw new Error("Omega did not activate benchmark Docker isolation before accepting the prompt");
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (error) {
    throw new Error(`invalid benchmark isolation receipt: ${error instanceof Error ? error.message : String(error)}`);
  }
  const runtimeKind = receipt?.runtimeKind ?? MODEL_SANDBOX_RUNTIME_KIND;
  const provenanceValid = runtimeKind === MODEL_SANDBOX_RUNTIME_KIND
    ? typeof receipt?.modelSandboxDockerfileSha256 === "string" &&
      SHA256_HEX.test(receipt.modelSandboxDockerfileSha256) &&
      (receipt?.workspaceMountRoot ?? "/workspace") === "/workspace"
    : runtimeKind === TERMINAL_BENCH_TASK_RUNTIME_KIND &&
      DOCKER_REPOSITORY_DIGEST.test(String(receipt?.repositoryDigest ?? "")) &&
      SHA256_HEX.test(String(receipt?.taskRuntimeBindingSha256 ?? "")) &&
      receipt?.workspaceMountRoot === "/app" &&
      DOCKER_CONTAINER_ID.test(String(receipt?.containerId ?? "")) &&
      DOCKER_CONTAINER_NAME.test(String(receipt?.containerLeaseId ?? "")) &&
      RELEASE_NONCE.test(String(receipt?.containerNonce ?? "")) &&
      SHA256_HEX.test(String(receipt?.containerBindingSha256 ?? "")) &&
      receipt?.persistentContainer === true &&
      receipt?.writableRootFilesystem === true;
  const commandIsolationValid = runtimeKind === TERMINAL_BENCH_TASK_RUNTIME_KIND
    ? receipt?.commandIsolation === "docker-exec"
    : receipt?.commandIsolation === "docker";
  const networkValid = runtimeKind === TERMINAL_BENCH_TASK_RUNTIME_KIND
    ? (receipt?.network === "none" || receipt?.network === "bridge")
    : receipt?.network === "none";
  if (
    receipt?.kind !== "omega-tui-sim-hard-isolation/v1" ||
    !commandIsolationValid ||
    typeof receipt?.imageId !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(receipt.imageId) ||
    !provenanceValid ||
    !networkValid ||
    receipt?.inheritedHostEnvironment !== false ||
    receipt?.extraReadRoots !== false ||
    receipt?.mcpServers !== false ||
    receipt?.solo !== true ||
    receipt?.sharedBrain !== false ||
    typeof receipt?.sessionId !== "string" ||
    receipt.sessionId.length === 0 ||
    typeof receipt?.projectId !== "string" ||
    receipt.projectId.length === 0 ||
    canonicalExistingPath(String(receipt?.workspaceRoot ?? "")) !== canonicalExistingPath(expectedWorkspace)
  ) {
    throw new Error(`Omega reported an unsafe benchmark isolation posture: ${JSON.stringify(receipt)}`);
  }
  return receipt;
}

export function parseIsolationListEnv(env, name, fallback = []) {
  const raw = env[name];
  if (raw === undefined || raw.trim().length === 0) return [...fallback];
  const value = JSON.parse(raw);
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new Error(`${name} must be a JSON string array`);
  }
  return value;
}

export function defaultIsolationReceiptPath(outPath) {
  return resolve(`${outPath}.isolation.json`);
}

export const ISOLATION_RECEIPT_WAIT_ENV = "TUI_SIM_ISOLATION_RECEIPT_WAIT_MS";
export const DEFAULT_ISOLATION_RECEIPT_WAIT_MS = 45_000;
export const MAX_ISOLATION_RECEIPT_WAIT_MS = 10 * 60_000;

/**
 * How long to WAIT for the isolation receipt to appear before asserting on it.
 *
 * DEFECT this addresses: the receipt assertion was a side effect of the startup
 * composer loop's fixed 3500 + 12×1800 ms budget. Under host contention the TUI
 * is still on `⠏ starting 3s` when that budget runs out, so a slow start became
 * `isolation-not-activated` — an unscored attempt caused by nothing but the
 * machine being busy (bfcl-live_multiple-210: 46 captured frames, all of them
 * the startup spinner).
 *
 * Waiting for a durable artifact to appear WEAKENS NOTHING. The assertion still
 * runs, unchanged, on the same receipt; only the deadline for the file showing
 * up is separated from the deadline for the composer being interactive.
 */
export function isolationReceiptWaitMs(env = process.env) {
  const raw = env?.[ISOLATION_RECEIPT_WAIT_ENV];
  if (raw === undefined || String(raw).trim().length === 0) return DEFAULT_ISOLATION_RECEIPT_WAIT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_ISOLATION_RECEIPT_WAIT_MS;
  return Math.max(0, Math.min(MAX_ISOLATION_RECEIPT_WAIT_MS, Math.floor(value)));
}

export function privateRunDirectory(runDir, stem) {
  const path = resolve(runDir, ".private", stem);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}
