import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DockerExecutableTrust } from "@omega/core";
import {
  OMEGA_HARBOR_VERIFIER_AUTHORITY_PROTOCOL,
  OMEGA_HARBOR_VERIFIER_IMPORT_PATH,
  OMEGA_HARBOR_VERIFIER_ISOLATION_PROTOCOL,
  OMEGA_HARBOR_VERIFIER_PREFLIGHT_PLUGIN_IMPORT_PATH,
  OMEGA_HARBOR_VERIFIER_REQUIRED_VERSION,
} from "./official-adapter.js";

export const OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_ENV =
  "OMEGA_TB_HARBOR_DOCKER_BIN" as const;
export const OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_SHA256_ENV =
  "OMEGA_TB_HARBOR_DOCKER_BIN_SHA256" as const;
export const OMEGA_TERMINAL_BENCH_HARBOR_RUNTIME_PROTOCOL =
  "omega-terminal-bench-official-harbor-runtime/v1" as const;

const RELEASE_GATE_ENV = "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE";
const RELEASE_TASK_ID_ENV = "TUI_SIM_RELEASE_TASK_ID";
const RELEASE_TASK_BINDING_ENV = "TUI_SIM_RELEASE_TASK_BINDING_SHA256";
const CAPABILITY_BRAND: unique symbol = Symbol("terminalBenchOfficialHarborRuntimeCapability");
const SHA256 = /^[a-f0-9]{64}$/u;
const CONTAINER_ID = /^[a-f0-9]{64}$/u;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const IMAGE_DIGEST = /^[^@\s]+@sha256:[a-f0-9]{64}$/u;
const LAYER_DIGEST = /^sha256:[a-f0-9]{64}$/u;
const DOCKER_CONNECTION_ENV_KEYS = [
  "DOCKER_CERT_PATH",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
] as const;

export interface TerminalBenchOfficialHarborRuntimeReference {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_HARBOR_RUNTIME_PROTOCOL;
  readonly trialName: string;
  readonly taskId: string;
  readonly taskBindingSha256: string;
  readonly containerId: string;
  readonly containerName: string;
  readonly imageId: string;
  readonly composeProject: string;
  readonly composeService: "main";
  readonly networkMode: string;
  readonly dockerExecutableSha256: string;
  readonly runtimeBindingSha256: string;
}

export interface TerminalBenchOfficialHarborRuntimeCapability {
  readonly [CAPABILITY_BRAND]: true;
}

export interface TerminalBenchOfficialHarborRuntimeLease {
  readonly reference: TerminalBenchOfficialHarborRuntimeReference;
  readonly dockerExecutable: DockerExecutableTrust & {
    readonly sha256: string;
    readonly fileIdentity: {
      readonly device: string;
      readonly inode: string;
    };
  };
  /**
   * Process-local evidence that is re-inspected at claim time. It intentionally stays outside the
   * serialized v1 Harbor handoff while that protocol remains backward compatible.
   */
  readonly runtimeAttestation: {
    readonly dockerConnectionSha256: string;
    readonly dockerContext: string;
    readonly dockerDaemonId: string;
    readonly dockerEndpointSha256: string;
    readonly imageIdentitySha256: string;
  };
}

interface CapabilityState extends TerminalBenchOfficialHarborRuntimeLease {
  claimed: boolean;
  handoffConsumed: boolean;
}

interface InspectedContainer {
  readonly reference: Omit<
    TerminalBenchOfficialHarborRuntimeReference,
    | "protocol"
    | "trialName"
    | "taskId"
    | "taskBindingSha256"
    | "dockerExecutableSha256"
    | "runtimeBindingSha256"
  >;
  readonly imageIdentitySha256: string;
}

const capabilityStates = new WeakMap<object, CapabilityState>();
const runtimeReferenceStates = new WeakMap<object, CapabilityState>();

/**
 * Mint a process-local capability only after the official Harbor child has proved the live Docker
 * container, immutable image, trial identity, task binding, and parent-pinned Docker executable.
 */
export function createTerminalBenchOfficialHarborRuntimeCapability():
  TerminalBenchOfficialHarborRuntimeCapability {
  const env = process.env;
  const trialName = requiredResourceId(env.OMEGA_TB_HARBOR_TRIAL_NAME, "Harbor trial name");
  const taskId = requiredTaskId(env[RELEASE_TASK_ID_ENV]);
  const taskBindingSha256 = requiredSha256(
    env[RELEASE_TASK_BINDING_ENV],
    "release task binding",
  );
  if (
    env.OMEGA_TB_OFFICIAL_RUN !== "1" ||
    env.OMEGA_TB_AGENT_PARITY !== "1" ||
    env[RELEASE_GATE_ENV] !== "1" ||
    env.OMEGA_TB_LLM_CALL_TIMEOUT_MS !== "0" ||
    env.OMEGA_TB_MAX_TURNS !== "unbounded" ||
    env.OMEGA_TB_TOOL_TIMEOUT_MS !== "0"
  ) {
    throw new Error(
      "Official Harbor runtime capability requires the exact parent-owned unbounded release gate.",
    );
  }

  const dockerExecutable = capturePinnedDockerExecutable(env);
  const dockerConnection = inspectDockerConnection(dockerExecutable, env);
  const inspected = inspectOfficialHarborContainer(
    dockerExecutable,
    requiredContainerId(env.OMEGA_TB_CONTAINER),
    { taskId, trialName },
  );
  const runtimeAttestation = Object.freeze({
    dockerConnectionSha256: dockerConnection.bindingSha256,
    dockerContext: dockerConnection.context,
    dockerDaemonId: dockerConnection.daemonId,
    dockerEndpointSha256: dockerConnection.endpointSha256,
    imageIdentitySha256: inspected.imageIdentitySha256,
  });
  const referenceWithoutBinding = {
    protocol: OMEGA_TERMINAL_BENCH_HARBOR_RUNTIME_PROTOCOL,
    trialName,
    taskId,
    taskBindingSha256,
    ...inspected.reference,
    dockerExecutableSha256: dockerExecutable.sha256,
  } as const;
  const reference = Object.freeze({
    ...referenceWithoutBinding,
    runtimeBindingSha256: harborRuntimeBindingSha256(referenceWithoutBinding),
  });
  const capability = Object.freeze({ [CAPABILITY_BRAND]: true as const });
  const state: CapabilityState = {
    reference,
    dockerExecutable,
    runtimeAttestation,
    claimed: false,
    handoffConsumed: false,
  };
  capabilityStates.set(capability, state);
  runtimeReferenceStates.set(reference, state);
  return capability;
}

/**
 * Claim and revalidate the exact live runtime once. The returned lease is consumed only by the
 * package-owned strict agent route; serialized lookalikes and copied objects have no authority.
 */
export function claimTerminalBenchOfficialHarborRuntimeCapability(
  capability: TerminalBenchOfficialHarborRuntimeCapability,
  expected: {
    readonly taskId: string;
    readonly taskBindingSha256: string;
  },
): TerminalBenchOfficialHarborRuntimeLease {
  const state = capabilityStates.get(capability as object);
  if (
    state === undefined ||
    (capability as { readonly [CAPABILITY_BRAND]?: unknown })[CAPABILITY_BRAND] !== true
  ) {
    throw new Error("Official Harbor runtime capability was not issued by this process.");
  }
  if (state.claimed) {
    throw new Error("Official Harbor runtime capability is single-use.");
  }
  if (
    state.reference.taskId !== expected.taskId ||
    state.reference.taskBindingSha256 !== expected.taskBindingSha256
  ) {
    throw new Error("Official Harbor runtime capability belongs to another release task.");
  }
  assertOfficialHarborRuntimeStillLive(state);
  state.claimed = true;
  return Object.freeze({
    reference: state.reference,
    dockerExecutable: state.dockerExecutable,
    runtimeAttestation: state.runtimeAttestation,
  });
}

/**
 * Consume the exact live reference returned by a claimed host capability before creating a
 * completion handoff. The serializable fields remain useful for archive inspection, but authority
 * is carried only by this object's process-local WeakMap identity. Copies, parsed archives, and
 * independently hash-consistent objects therefore fail closed.
 */
export function consumeTerminalBenchOfficialHarborRuntimeReference(
  reference: TerminalBenchOfficialHarborRuntimeReference,
  expected: {
    readonly taskId: string;
    readonly taskBindingSha256: string;
  },
): TerminalBenchOfficialHarborRuntimeReference {
  const state = reference !== null && typeof reference === "object"
    ? runtimeReferenceStates.get(reference)
    : undefined;
  if (state === undefined || state.reference !== reference) {
    throw new Error(
      "Official Harbor runtime reference was not issued by a live host capability in this process.",
    );
  }
  if (!state.claimed) {
    throw new Error(
      "Official Harbor runtime reference was not claimed by the strict host runtime route.",
    );
  }
  if (state.handoffConsumed) {
    throw new Error("Official Harbor runtime reference is single-use for completion handoff.");
  }
  if (
    state.reference.taskId !== expected.taskId ||
    state.reference.taskBindingSha256 !== expected.taskBindingSha256
  ) {
    throw new Error("Official Harbor runtime reference belongs to another release task.");
  }

  assertOfficialHarborRuntimeStillLive(state);
  state.handoffConsumed = true;
  return state.reference;
}

function assertOfficialHarborRuntimeStillLive(state: CapabilityState): void {
  assertPinnedDockerExecutable(state.dockerExecutable);
  const dockerConnection = inspectDockerConnection(state.dockerExecutable, process.env);
  const inspected = inspectOfficialHarborContainer(
    state.dockerExecutable,
    state.reference.containerId,
    {
      taskId: state.reference.taskId,
      trialName: state.reference.trialName,
    },
  );
  const liveBinding = harborRuntimeBindingSha256({
    protocol: state.reference.protocol,
    trialName: state.reference.trialName,
    taskId: state.reference.taskId,
    taskBindingSha256: state.reference.taskBindingSha256,
    ...inspected.reference,
    dockerExecutableSha256: state.reference.dockerExecutableSha256,
  });
  if (
    liveBinding !== state.reference.runtimeBindingSha256 ||
    inspected.reference.containerId !== state.reference.containerId ||
    inspected.reference.imageId !== state.reference.imageId ||
    dockerConnection.bindingSha256 !== state.runtimeAttestation.dockerConnectionSha256 ||
    inspected.imageIdentitySha256 !== state.runtimeAttestation.imageIdentitySha256
  ) {
    throw new Error("Official Harbor runtime changed after capability issuance.");
  }
}

export function terminalBenchOfficialHarborDockerEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<
  | typeof OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_ENV
  | typeof OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_SHA256_ENV,
  string
>> {
  const dockerExecutable = captureDockerExecutableFromPath(env);
  return Object.freeze({
    [OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_ENV]: dockerExecutable.path,
    [OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_SHA256_ENV]: dockerExecutable.sha256,
  });
}

function capturePinnedDockerExecutable(
  env: NodeJS.ProcessEnv,
): TerminalBenchOfficialHarborRuntimeLease["dockerExecutable"] {
  const executable = String(env[OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_ENV] ?? "").trim();
  const expectedSha256 = requiredSha256(
    env[OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_SHA256_ENV],
    "Harbor Docker executable",
  );
  if (!path.isAbsolute(executable) || path.resolve(executable) !== executable) {
    throw new Error("Official Harbor runtime requires a parent-pinned absolute Docker executable.");
  }
  const trust = dockerExecutableTrust(executable);
  if (trust.sha256 !== expectedSha256) {
    throw new Error("Official Harbor Docker executable does not match its parent-owned digest.");
  }
  return trust;
}

function captureDockerExecutableFromPath(
  env: NodeJS.ProcessEnv,
): TerminalBenchOfficialHarborRuntimeLease["dockerExecutable"] {
  for (const directory of String(env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, "docker");
    try {
      return dockerExecutableTrust(candidate);
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error("Official Harbor campaign could not resolve Docker from PATH.");
}

function dockerExecutableTrust(
  candidate: string,
): TerminalBenchOfficialHarborRuntimeLease["dockerExecutable"] {
  const executable = realpathSync(candidate);
  const metadata = lstatSync(executable, { bigint: true });
  const trustedOwner =
    typeof process.getuid !== "function" ||
    metadata.uid === 0n ||
    metadata.uid === BigInt(process.getuid());
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    (metadata.mode & 0o111n) === 0n ||
    (metadata.mode & 0o022n) !== 0n ||
    !trustedOwner
  ) {
    throw new Error("Official Harbor Docker executable has an unsafe filesystem identity.");
  }
  return Object.freeze({
    path: executable,
    sha256: createHash("sha256").update(readFileSync(executable)).digest("hex"),
    fileIdentity: Object.freeze({
      device: metadata.dev.toString(),
      inode: metadata.ino.toString(),
    }),
  });
}

function assertPinnedDockerExecutable(
  trust: TerminalBenchOfficialHarborRuntimeLease["dockerExecutable"],
): void {
  const current = dockerExecutableTrust(trust.path);
  if (
    current.sha256 !== trust.sha256 ||
    current.fileIdentity.device !== trust.fileIdentity.device ||
    current.fileIdentity.inode !== trust.fileIdentity.inode
  ) {
    throw new Error("Official Harbor Docker executable changed after parent pinning.");
  }
}

function inspectOfficialHarborContainer(
  dockerExecutable: TerminalBenchOfficialHarborRuntimeLease["dockerExecutable"],
  container: string,
  expected: {
    readonly taskId: string;
    readonly trialName: string;
  },
): InspectedContainer {
  assertPinnedDockerExecutable(dockerExecutable);
  const raw = dockerJson(dockerExecutable.path, ["container", "inspect", container]);
  const hostConfig = record(raw.HostConfig);
  const state = record(raw.State);
  const config = record(raw.Config);
  const labels = stringRecord(config?.Labels);
  const mounts = Array.isArray(raw.Mounts) ? raw.Mounts : [];
  const containerId = stringField(raw.Id);
  const imageId = stringField(raw.Image);
  const containerName = stringField(raw.Name)?.replace(/^\//u, "");
  const composeProject = labels["com.docker.compose.project"];
  const composeService = labels["com.docker.compose.service"];
  const networkMode = stringField(hostConfig?.NetworkMode);
  const expectedProject = sanitizeHarborComposeProject(expected.trialName);
  const expectedContainerName = `${expectedProject}-main-1`;
  const taskTopology = inspectHarborTaskTopology(labels, expected);
  const trialRoot = exactHarborMountTopology(mounts, expected.trialName);
  const expectedNetworkMode = taskTopology.allowInternet
    ? `${expectedProject}_default`
    : "none";
  if (
    containerId === undefined ||
    !CONTAINER_ID.test(containerId) ||
    container !== containerId ||
    imageId === undefined ||
    !IMAGE_ID.test(imageId) ||
    containerName !== expectedContainerName ||
    state?.Running !== true ||
    config?.WorkingDir !== "/app" ||
    stringField(config?.Image) !== taskTopology.dockerImage ||
    composeProject !== expectedProject ||
    composeService !== "main" ||
    labels["com.docker.compose.container-number"] !== "1" ||
    labels["com.docker.compose.oneoff"] !== "False" ||
    networkMode !== expectedNetworkMode ||
    !safeHarborHostConfig(hostConfig, raw) ||
    trialRoot === undefined
  ) {
    throw new Error(
      "Official Harbor container failed immutable identity, Compose ownership, workspace, or isolation inspection.",
    );
  }
  inspectHarborJobVerifierPolicy(trialRoot);
  const image = dockerJson(dockerExecutable.path, ["image", "inspect", imageId]);
  const imageIdentitySha256 = inspectImmutableImage(image, imageId);
  if (imageIdentitySha256 === undefined) {
    throw new Error("Official Harbor container image is not the inspected immutable amd64 image.");
  }
  execFileSync(
    dockerExecutable.path,
    [
      "exec",
      containerId,
      "/bin/sh",
      "-c",
      "test -d /app && test ! -e /tests && test ! -e /solution && test ! -e /omega-gold-check",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
  );
  return {
    reference: Object.freeze({
      containerId,
      containerName,
      imageId,
      composeProject,
      composeService: "main",
      networkMode,
    }),
    imageIdentitySha256,
  };
}

function inspectHarborTaskTopology(
  labels: Readonly<Record<string, string>>,
  expected: {
    readonly taskId: string;
    readonly trialName: string;
  },
): {
  readonly allowInternet: boolean;
  readonly dockerImage: string;
} {
  const workingDirectory = labels["com.docker.compose.project.working_dir"];
  if (workingDirectory === undefined || !path.isAbsolute(workingDirectory)) {
    throw new Error("Official Harbor container is missing its exact Compose working directory.");
  }
  const resolvedWorkingDirectory = realpathSync(workingDirectory);
  const workingMetadata = lstatSync(workingDirectory);
  if (
    workingMetadata.isSymbolicLink() ||
    !workingMetadata.isDirectory() ||
    resolvedWorkingDirectory !== path.resolve(workingDirectory) ||
    path.basename(resolvedWorkingDirectory) !== "environment"
  ) {
    throw new Error("Official Harbor Compose working directory has an unsafe identity.");
  }
  const taskRoot = path.dirname(resolvedWorkingDirectory);
  if (path.basename(taskRoot) !== expected.taskId) {
    throw new Error("Official Harbor Compose project belongs to another release task.");
  }
  const taskTomlPath = path.join(taskRoot, "task.toml");
  const taskTomlMetadata = lstatSync(taskTomlPath);
  if (!taskTomlMetadata.isFile() || taskTomlMetadata.isSymbolicLink()) {
    throw new Error("Official Harbor task.toml has an unsafe filesystem identity.");
  }
  const taskToml = readFileSync(taskTomlPath, "utf8");
  const verifierMode = optionalStrictTomlString(
    taskToml,
    "verifier",
    "environment_mode",
  );
  if (
    strictTomlString(taskToml, "task", "name") !== `terminal-bench/${expected.taskId}` ||
    (verifierMode !== undefined && verifierMode !== "shared")
  ) {
    throw new Error(
      "Official Harbor release grading requires an exact task identity and shared live-state verifier topology.",
    );
  }
  return Object.freeze({
    allowInternet: strictTomlBoolean(taskToml, "environment", "allow_internet"),
    dockerImage: strictTomlString(taskToml, "environment", "docker_image"),
  });
}

function inspectHarborJobVerifierPolicy(trialRoot: string): void {
  const jobRoot = path.dirname(trialRoot);
  const configPath = path.join(jobRoot, "config.json");
  const metadata = lstatSync(configPath);
  const trustedOwner =
    typeof process.getuid !== "function" ||
    metadata.uid === 0 ||
    metadata.uid === process.getuid();
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    (metadata.mode & 0o022) !== 0 ||
    !trustedOwner ||
    realpathSync(configPath) !== path.resolve(configPath)
  ) {
    throw new Error("Official Harbor job config has an unsafe filesystem identity.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new Error("Official Harbor job config is not valid JSON.");
  }
  const config = record(raw);
  const verifier = record(config?.verifier);
  const environment = record(config?.environment);
  const plugins = Array.isArray(config?.plugins) ? config.plugins : undefined;
  const verifierKwargs = strictStringRecord(verifier?.kwargs);
  const plugin = plugins?.length === 1 ? record(plugins[0]) : undefined;
  const pluginKwargs = strictStringRecord(plugin?.kwargs);
  if (
    verifier === undefined ||
    verifier.disable !== false ||
    verifier.import_path !== OMEGA_HARBOR_VERIFIER_IMPORT_PATH ||
    environment?.type !== "docker" ||
    (environment.import_path !== null && environment.import_path !== undefined) ||
    plugins === undefined ||
    plugins.length !== 1 ||
    plugin?.import_path !== OMEGA_HARBOR_VERIFIER_PREFLIGHT_PLUGIN_IMPORT_PATH ||
    verifierKwargs === undefined ||
    pluginKwargs === undefined ||
    !sameStringRecord(verifierKwargs, pluginKwargs)
  ) {
    throw new Error(
      "Official Harbor job does not bind the exact state-preserving verifier and preflight plugin.",
    );
  }
  assertHarborVerifierPolicy(verifierKwargs);
}

function assertHarborVerifierPolicy(policy: Readonly<Record<string, string>>): void {
  const expectedKeys = [
    "authority_protocol",
    "helper_image",
    "helper_image_digest",
    "helper_image_id",
    "isolation_policy_id",
    "isolation_protocol",
    "module_sha256",
    "required_harbor_version",
  ];
  if (
    Object.keys(policy).sort().join("\0") !== expectedKeys.join("\0") ||
    policy.isolation_protocol !== OMEGA_HARBOR_VERIFIER_ISOLATION_PROTOCOL ||
    policy.authority_protocol !== OMEGA_HARBOR_VERIFIER_AUTHORITY_PROTOCOL ||
    policy.required_harbor_version !== OMEGA_HARBOR_VERIFIER_REQUIRED_VERSION ||
    !SHA256.test(policy.module_sha256 ?? "") ||
    !SHA256.test(policy.isolation_policy_id ?? "") ||
    !IMAGE_ID.test(policy.helper_image_digest ?? "") ||
    !IMAGE_ID.test(policy.helper_image_id ?? "") ||
    policy.helper_image !==
      `${String(policy.helper_image ?? "").split("@", 1)[0]}@${policy.helper_image_digest}`
  ) {
    throw new Error("Official Harbor isolated-verifier policy is malformed.");
  }
  const expectedPolicyId = createHash("sha256").update(JSON.stringify({
    authorityProtocol: policy.authority_protocol,
    helperImage: policy.helper_image,
    helperImageDigest: policy.helper_image_digest,
    helperImageId: policy.helper_image_id,
    isolationProtocol: policy.isolation_protocol,
    moduleSha256: policy.module_sha256,
    requiredHarborVersion: policy.required_harbor_version,
  }), "utf8").digest("hex");
  if (policy.isolation_policy_id !== expectedPolicyId) {
    throw new Error("Official Harbor isolated-verifier policy id is invalid.");
  }
}

function safeHarborHostConfig(
  hostConfig: Record<string, unknown> | undefined,
  container: Readonly<Record<string, unknown>>,
): boolean {
  if (hostConfig === undefined) return false;
  const securityOptions = nullableStringArray(hostConfig.SecurityOpt);
  return hostConfig.Privileged === false &&
    hostConfig.ReadonlyRootfs === false &&
    safeNamespaceMode(hostConfig.PidMode, ["", "private"]) &&
    safeNamespaceMode(hostConfig.IpcMode, ["", "private"]) &&
    safeNamespaceMode(hostConfig.UTSMode, ["", "private"]) &&
    safeNamespaceMode(hostConfig.UsernsMode, ["", "private"]) &&
    safeNamespaceMode(hostConfig.CgroupnsMode, ["", "private"]) &&
    emptyArrayLike(hostConfig.CapAdd) &&
    emptyArrayLike(hostConfig.Devices) &&
    emptyArrayLike(hostConfig.DeviceRequests) &&
    emptyArrayLike(hostConfig.Links) &&
    emptyArrayLike(hostConfig.VolumesFrom) &&
    emptyRecordLike(hostConfig.Sysctls) &&
    securityOptions !== undefined &&
    securityOptions.every((option) =>
      option === "no-new-privileges" || option === "no-new-privileges:true"
    ) &&
    safeAppArmorProfile(container.AppArmorProfile);
}

function exactHarborMountTopology(
  values: readonly unknown[],
  trialName: string,
): string | undefined {
  if (values.length !== 3) return undefined;
  const mounts = new Map<string, Record<string, unknown>>();
  for (const value of values) {
    const mount = record(value);
    const destination = stringField(mount?.Destination);
    const source = stringField(mount?.Source);
    if (
      mount === undefined ||
      destination === undefined ||
      source === undefined ||
      mounts.has(destination) ||
      dockerSocketPath(destination) ||
      dockerSocketPath(source) ||
      mount.Type !== "bind" ||
      mount.RW !== true ||
      !safeMountPropagation(mount.Propagation)
    ) {
      return undefined;
    }
    mounts.set(destination, mount);
  }

  const agentSource = stringField(mounts.get("/logs/agent")?.Source);
  if (agentSource === undefined) return undefined;
  const trialRoot = path.dirname(agentSource);
  if (
    path.basename(trialRoot) !== trialName ||
    !safeRealDirectory(trialRoot)
  ) {
    return undefined;
  }
  const expectedSources = new Map([
    ["/logs/agent", path.join(trialRoot, "agent")],
    ["/logs/verifier", path.join(trialRoot, "verifier")],
    ["/logs/artifacts", path.join(trialRoot, "artifacts", "logs", "artifacts")],
  ]);
  const resolvedSources = new Set<string>();
  for (const [destination, expectedSource] of expectedSources) {
    const source = stringField(mounts.get(destination)?.Source);
    if (
      source === undefined ||
      path.resolve(source) !== expectedSource ||
      !safeRealDirectory(source)
    ) {
      return undefined;
    }
    resolvedSources.add(realpathSync(source));
  }
  return resolvedSources.size === expectedSources.size ? trialRoot : undefined;
}

function inspectImmutableImage(
  image: Readonly<Record<string, unknown>>,
  imageId: string,
): string | undefined {
  if (image.Id !== imageId || image.Architecture !== "amd64" || image.Os !== "linux") {
    return undefined;
  }
  const repoDigests = nullableStringArray(image.RepoDigests);
  const layers = nullableStringArray(record(image.RootFS)?.Layers);
  if (
    repoDigests === undefined ||
    layers === undefined ||
    layers.length === 0 ||
    !repoDigests.every((digest) => IMAGE_DIGEST.test(digest)) ||
    !layers.every((digest) => LAYER_DIGEST.test(digest))
  ) {
    return undefined;
  }
  return createHash("sha256").update([
    imageId,
    "linux",
    "amd64",
    ...[...repoDigests].sort(),
    "",
    ...layers,
  ].join("\0"), "utf8").digest("hex");
}

function inspectDockerConnection(
  dockerExecutable: TerminalBenchOfficialHarborRuntimeLease["dockerExecutable"],
  env: NodeJS.ProcessEnv,
): {
  readonly bindingSha256: string;
  readonly context: string;
  readonly daemonId: string;
  readonly endpointSha256: string;
} {
  assertPinnedDockerExecutable(dockerExecutable);
  const context = requiredResourceId(
    dockerText(dockerExecutable.path, ["context", "show"]).trim(),
    "Docker context",
  );
  const selectedContext = String(env.DOCKER_CONTEXT ?? "").trim();
  if (selectedContext.length > 0 && selectedContext !== context) {
    throw new Error("Official Harbor Docker context differs from the selected parent context.");
  }
  const contextInspection = dockerJson(
    dockerExecutable.path,
    ["context", "inspect", context],
  );
  const contextEndpoint = stringField(
    record(record(contextInspection.Endpoints)?.docker)?.Host,
  );
  if (contextInspection.Name !== context || contextEndpoint === undefined) {
    throw new Error("Official Harbor Docker context inspection is incomplete.");
  }
  const daemon = dockerJson(dockerExecutable.path, ["info"]);
  const daemonId = requiredResourceId(daemon.ID, "Docker daemon id");
  const daemonName = requiredResourceId(daemon.Name, "Docker daemon name");
  const serverVersion = requiredResourceId(daemon.ServerVersion, "Docker server version");
  const daemonArchitecture = requiredResourceId(
    daemon.Architecture,
    "Docker daemon architecture",
  );
  if (daemon.OSType !== "linux") {
    throw new Error("Official Harbor requires a Linux Docker daemon.");
  }
  const effectiveEndpoint = String(env.DOCKER_HOST ?? "").trim() || contextEndpoint;
  const endpointSha256 = createHash("sha256")
    .update(effectiveEndpoint, "utf8")
    .digest("hex");
  const connectionEnvironmentSha256 = createHash("sha256")
    .update(DOCKER_CONNECTION_ENV_KEYS.flatMap((key) => [
      key,
      String(env[key] ?? ""),
    ]).join("\0"), "utf8")
    .digest("hex");
  return Object.freeze({
    context,
    daemonId,
    endpointSha256,
    bindingSha256: createHash("sha256").update([
      OMEGA_TERMINAL_BENCH_HARBOR_RUNTIME_PROTOCOL,
      context,
      contextEndpoint,
      effectiveEndpoint,
      daemonId,
      daemonName,
      serverVersion,
      "linux",
      daemonArchitecture,
      connectionEnvironmentSha256,
    ].join("\0"), "utf8").digest("hex"),
  });
}

function dockerJson(executable: string, args: readonly string[]): Record<string, unknown> {
  const value = JSON.parse(execFileSync(
    executable,
    [...args, "--format", "{{json .}}"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
  )) as unknown;
  const parsed = record(value);
  if (parsed === undefined) {
    throw new Error("Official Harbor Docker inspection returned invalid JSON.");
  }
  return parsed;
}

function dockerText(executable: string, args: readonly string[]): string {
  return execFileSync(
    executable,
    [...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
  );
}

function harborRuntimeBindingSha256(
  value: Omit<TerminalBenchOfficialHarborRuntimeReference, "runtimeBindingSha256">,
): string {
  return createHash("sha256").update([
    OMEGA_TERMINAL_BENCH_HARBOR_RUNTIME_PROTOCOL,
    value.trialName,
    value.taskId,
    value.taskBindingSha256,
    value.containerId,
    value.containerName,
    value.imageId,
    value.composeProject,
    value.composeService,
    value.networkMode,
    value.dockerExecutableSha256,
  ].join("\0"), "utf8").digest("hex");
}

function sanitizeHarborComposeProject(value: string): string {
  const lowered = value.toLowerCase();
  const prefixed = /^[a-z0-9]/u.test(lowered) ? lowered : `0${lowered}`;
  return prefixed.replace(/[^a-z0-9_-]/gu, "-");
}

function strictTomlString(source: string, section: string, key: string): string {
  const values = strictTomlValues(source, section, key);
  if (values.length !== 1) {
    throw new Error(`Official Harbor task.toml requires exactly one ${section}.${key}.`);
  }
  const match = /^"((?:[^"\\]|\\.)*)"$/u.exec(values[0]!);
  if (match === null) {
    throw new Error(`Official Harbor task.toml requires a quoted ${section}.${key}.`);
  }
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    throw new Error(`Official Harbor task.toml contains an invalid ${section}.${key}.`);
  }
}

function optionalStrictTomlString(
  source: string,
  section: string,
  key: string,
): string | undefined {
  const values = strictTomlValues(source, section, key);
  if (values.length === 0) return undefined;
  if (values.length !== 1) {
    throw new Error(`Official Harbor task.toml allows at most one ${section}.${key}.`);
  }
  const match = /^"((?:[^"\\]|\\.)*)"$/u.exec(values[0]!);
  if (match === null) {
    throw new Error(`Official Harbor task.toml requires a quoted ${section}.${key}.`);
  }
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    throw new Error(`Official Harbor task.toml contains an invalid ${section}.${key}.`);
  }
}

function strictTomlBoolean(source: string, section: string, key: string): boolean {
  const values = strictTomlValues(source, section, key);
  if (values.length !== 1 || (values[0] !== "true" && values[0] !== "false")) {
    throw new Error(`Official Harbor task.toml requires one boolean ${section}.${key}.`);
  }
  return values[0] === "true";
}

function strictTomlValues(source: string, section: string, key: string): string[] {
  let currentSection = "";
  const values: string[] = [];
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (line.length === 0) continue;
    const sectionMatch =
      /^(?:\[([A-Za-z0-9_.-]+)\]|\[\[([A-Za-z0-9_.-]+)\]\])$/u.exec(line);
    if (sectionMatch !== null) {
      currentSection = sectionMatch[1] ?? sectionMatch[2]!;
      continue;
    }
    if (currentSection !== section) continue;
    const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/u.exec(line);
    if (assignment?.[1] === key) values.push(assignment[2]!.trim());
  }
  return values;
}

function stripTomlComment(value: string): string {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "\"") {
      quoted = !quoted;
      continue;
    }
    if (!quoted && character === "#") return value.slice(0, index);
  }
  return value;
}

function safeNamespaceMode(value: unknown, allowed: readonly string[]): boolean {
  return value === undefined ||
    (typeof value === "string" && allowed.includes(value.toLowerCase()));
}

function emptyArrayLike(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function emptyRecordLike(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  const parsed = record(value);
  return parsed !== undefined && Object.keys(parsed).length === 0;
}

function nullableStringArray(value: unknown): readonly string[] | undefined {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value
    : undefined;
}

function sameStringRecord(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) =>
      key === rightKeys[index] && left[key] === right[key]
    );
}

function safeAppArmorProfile(value: unknown): boolean {
  return value === undefined ||
    value === "" ||
    value === "docker-default";
}

function safeMountPropagation(value: unknown): boolean {
  return value === undefined || value === "" || value === "rprivate" || value === "private";
}

function safeRealDirectory(value: string): boolean {
  if (!path.isAbsolute(value)) return false;
  try {
    const metadata = lstatSync(value);
    return metadata.isDirectory() &&
      !metadata.isSymbolicLink() &&
      realpathSync(value) === path.resolve(value);
  } catch {
    return false;
  }
}

function dockerSocketPath(value: string): boolean {
  return /(?:^|[/\\])docker\.sock(?:$|[/\\])/iu.test(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringRecord(value: unknown): Record<string, string> {
  const source = record(value);
  if (source === undefined) return {};
  return Object.fromEntries(
    Object.entries(source).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function strictStringRecord(value: unknown): Record<string, string> | undefined {
  const source = record(value);
  if (
    source === undefined ||
    Object.values(source).some((entry) => typeof entry !== "string")
  ) {
    return undefined;
  }
  return source as Record<string, string>;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredResourceId(value: unknown, label: string): string {
  if (typeof value !== "string" || !RESOURCE_ID.test(value)) {
    throw new Error(`Official Harbor runtime requires a valid ${label}.`);
  }
  return value;
}

function requiredTaskId(value: unknown): string {
  if (typeof value !== "string" || !TASK_ID.test(value)) {
    throw new Error("Official Harbor runtime requires a valid release task id.");
  }
  return value;
}

function requiredContainerId(value: unknown): string {
  if (typeof value !== "string" || !CONTAINER_ID.test(value)) {
    throw new Error("Official Harbor runtime requires the exact full Harbor container id.");
  }
  return value;
}

function requiredSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new Error(`Official Harbor runtime requires a valid ${label} SHA-256.`);
  }
  return value;
}
