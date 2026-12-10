// Terminal-Bench 2.1: provision the official prebuilt task container and grade
// with the official deterministic verifier (tests/test.sh -> /logs/verifier/reward.txt).
// One concern: TB2.1 task material + container lease + evaluation. The version is
// 2.1 (point release) and must never be labelled 2.0.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";

export const TERMINAL_BENCH_FAMILY = "terminal-bench";
export const TERMINAL_BENCH_DATASET_VERSION = "2.1";
export const TERMINAL_BENCH_RUNTIME = "terminal-bench-2-1-task-runtime/v1";
export const TERMINAL_BENCH_TESTS_KIND = "terminal-bench-2-1-tests/v1";
export const TERMINAL_BENCH_ENVIRONMENT_KIND = "terminal-bench-2-1-environment/v1";
export const TERMINAL_BENCH_GOLD_CHECK_KIND = "terminal-bench-2-1-gold-check/v1";
export const TERMINAL_BENCH_ROOT_ENV = "TUI_SIM_TERMINAL_BENCH_ROOT";
export const TERMINAL_BENCH_GOLD_ENV = "TUI_SIM_TERMINAL_BENCH_GOLD";
export const TERMINAL_BENCH_MANAGED_LABEL = "omega.tui-sim.terminal-bench.factory";
export const TERMINAL_BENCH_MANAGED_LABEL_VALUE = "docker-lease-v1";
export const TERMINAL_BENCH_NONCE_LABEL = "omega.tui-sim.terminal-bench.nonce";
export const TERMINAL_BENCH_TASK_LABEL = "omega.tui-sim.terminal-bench.task-id";
export const TERMINAL_BENCH_LEASE_LABEL = "omega.tui-sim.terminal-bench.lease-id";

const CONTAINER_TESTS_DIR = "/tests";
// The gold solution is staged outside /solution in case a task image bakes that path.
const CONTAINER_GOLD_DIR = "/omega-gold-check";
const CONTAINER_VERIFIER_LOG_DIR = "/logs/verifier";
const CONTAINER_REWARD_PATH = "/logs/verifier/reward.txt";
const TERMINAL_BENCH_VERIFIER_LABEL = "omega.tui-sim.terminal-bench.role";
const TERMINAL_BENCH_VERIFIER_LABEL_VALUE = "official-verifier-v1";
const TERMINAL_BENCH_VERIFIER_ID_LABEL = "omega.tui-sim.terminal-bench.verifier-id";
const TERMINAL_BENCH_SEED_LABEL_VALUE = "workspace-seed-v1";
const TERMINAL_BENCH_SEED_ID_LABEL = "omega.tui-sim.terminal-bench.seed-id";
const TERMINAL_BENCH_TESTS_SNAPSHOT_LABEL =
  "omega.tui-sim.terminal-bench.tests-snapshot-sha256";
const TASK_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{0,80}$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const OCI_MANIFEST_DIGEST = /^sha256:[a-f0-9]{64}$/u;
const FROZEN_RUNTIME_KEYS = [
  "dockerImage",
  "originalImageReference",
  "manifestDigest",
  "platform",
];
const PLATFORM_KEYS = ["os", "architecture", "variant"];
const FINAL50_FROZEN_RUNTIME_MODE = "final50-frozen";
const LEGACY_TUI_RUNTIME_MODE = "legacy-tui-corpus-unfrozen";
const VERIFIER_TIMEOUT_MARGIN_MS = 60_000;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "buffer",
)?.get;
const AUTHORIZED_FINAL50_TASKS = new WeakMap();
const PLANNED_CONTEXTS = new WeakMap();
const PROVISIONED_CONTEXTS = new WeakMap();
const PROVISIONED_WORKSPACE_ANCHORS = new WeakMap();
const WORKSPACE_ANCHOR_FINALIZER = new FinalizationRegistry((anchor) => {
  try {
    closeSync(anchor.descriptor);
  } catch {
    // Process teardown or explicit destruction may already have closed it.
  }
});

const here = resolve(fileURLToPath(import.meta.url), "..");
// pty-harness -> tui-real-simulation -> programs -> docs -> omega -> core checkout root.
const DEFAULT_DATASET_ROOT = resolve(here, "..", "..", "..", "..", "..", "terminal-bench-2-1");
const EXECUTING_ENVIRONMENT_BYTES = readFileSync(fileURLToPath(import.meta.url));

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactObjectKeys(value, expected, label) {
  if (!isRecord(value)) throw new Error(`Terminal-Bench ${label} must be an object`);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])
  ) {
    throw new Error(
      `Terminal-Bench ${label} must contain exactly: ${wanted.join(", ")}`,
    );
  }
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Terminal-Bench binding contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new Error("Terminal-Bench binding must contain JSON-compatible values");
}

function taskExecutionFingerprint(task) {
  return sha256Hex(canonicalJson({
    id: task?.id ?? null,
    family: task?.family ?? null,
    runtime: task?.runtime ?? null,
    timeout: task?.timeout ?? null,
    turns: task?.turns ?? null,
    sourcePrompt: task?.sourcePrompt ?? null,
    evaluator: task?.evaluator ?? null,
    terminalBench: task?.terminalBench ?? null,
    source: task?.source ?? null,
  }));
}

function snapshotByteInput(value, label) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array)) {
    throw new Error(`Terminal-Bench ${label} exact bytes are required`);
  }
  if (
    typeof SharedArrayBuffer !== "undefined"
    && TYPED_ARRAY_BUFFER_GETTER?.call(value) instanceof SharedArrayBuffer
  ) {
    throw new Error(`Terminal-Bench ${label} must not use shared memory`);
  }
  const bytes = Buffer.from(value);
  if (bytes.length === 0) {
    throw new Error(`Terminal-Bench ${label} must not be empty`);
  }
  return bytes;
}

function parseCanonicalJsonBytes(bytes, label, canonicalize) {
  let text;
  let value;
  try {
    text = STRICT_UTF8.decode(bytes);
    value = JSON.parse(text);
  } catch {
    throw new Error(`Terminal-Bench ${label} must contain valid UTF-8 JSON`);
  }
  if (canonicalize(value) !== text) {
    throw new Error(`Terminal-Bench ${label} must use canonical JSON encoding`);
  }
  return value;
}

function requiredSha256(value, label) {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    throw new Error(`Terminal-Bench ${label} must be a lowercase sha256`);
  }
  return value;
}

function requiredImageReference(value, label) {
  const reference = cleanText(value);
  if (reference === undefined || /[\s\0]/u.test(reference)) {
    throw new Error(`Terminal-Bench ${label} must be an exact OCI image reference`);
  }
  const digestPinned = /@sha256:[a-f0-9]{64}$/u.test(reference);
  if (reference.includes("@") && !digestPinned) {
    throw new Error(`Terminal-Bench ${label} must use a sha256 digest after @`);
  }
  const lastSlash = reference.lastIndexOf("/");
  const lastColon = reference.lastIndexOf(":");
  const tagPinned = lastColon > lastSlash
    && lastColon < reference.length - 1
    && !reference.endsWith(":latest");
  if (!digestPinned && !tagPinned) {
    throw new Error(
      `Terminal-Bench ${label} must use an exact non-latest tag or sha256 digest`,
    );
  }
  return reference;
}

function digestQualifiedImageReference(reference, manifestDigest, label) {
  const at = reference.lastIndexOf("@");
  if (at >= 0) {
    if (reference.slice(at + 1) !== manifestDigest) {
      throw new Error(
        `Terminal-Bench ${label} does not match its manifest digest`,
      );
    }
    return reference;
  }
  const lastSlash = reference.lastIndexOf("/");
  const lastColon = reference.lastIndexOf(":");
  const repository = lastColon > lastSlash
    ? reference.slice(0, lastColon)
    : reference;
  if (repository.length === 0) {
    throw new Error(`Terminal-Bench ${label} has no OCI repository`);
  }
  return `${repository}@${manifestDigest}`;
}

function exactLinuxAmd64Platform(value, label) {
  exactObjectKeys(value, PLATFORM_KEYS, label);
  if (value.os !== "linux"
    || value.architecture !== "amd64"
    || value.variant !== null) {
    throw new Error(
      `Terminal-Bench ${label} must equal linux/amd64 with null variant`,
    );
  }
  return { os: "linux", architecture: "amd64", variant: null };
}

function dockerPlatform(platform) {
  return `${platform.os}/${platform.architecture}`;
}

export function isTerminalBenchTask(task) {
  return /^terminal-bench/iu.test(String(task?.family ?? "")) && isRecord(task?.terminalBench);
}

function deepFreezeJson(value) {
  if (Array.isArray(value)) {
    value.forEach((entry) => deepFreezeJson(entry));
  } else if (isRecord(value)) {
    Object.values(value).forEach((entry) => deepFreezeJson(entry));
  }
  return Object.freeze(value);
}

/**
 * Decode the frozen Final-50 Terminal-Bench task candidate from one validated,
 * detached process-local snapshot. This is not release execution authority:
 * execution remains blocked until a native supervisor supplies an independently
 * signed receipt. A decoded payload alone is never an execution authorization.
 */
export async function authorizeFinal50TerminalBenchTask(
  manifest,
  artifacts,
  sourceTaskId,
) {
  const {
    assertAndSnapshotValidFinal50FreezeManifest,
    canonicalizeFinal50Json,
  } = await import("../../../../tools/final-50-release-gate/final50-validator.mjs");
  const sourceAdapter = await import(
    "../../../../tools/final-50-sources/terminal-bench-2-1.mjs"
  );
  const snapshot = await assertAndSnapshotValidFinal50FreezeManifest(
    manifest,
    artifacts,
  );
  const signedManifest = snapshot.manifest;
  const signedArtifacts = snapshot.artifacts;

  const matching = signedManifest.tasks.filter(
    (entry) =>
      entry?.source === sourceAdapter.FINAL50_TERMINAL_BENCH_21_SOURCE
      && entry?.sourceTaskId === sourceTaskId,
  );
  if (matching.length !== 1) {
    throw new Error(
      "Terminal-Bench signed freeze must contain exactly one requested source task",
    );
  }
  const frozenTask = matching[0];
  const artifactKey = `${frozenTask.source}\0${frozenTask.sourceTaskId}`;
  const taskMaterialBytes = snapshotByteInput(
    signedArtifacts.taskMaterialBytes?.[artifactKey],
    "task material artifact",
  );
  if (sha256Hex(taskMaterialBytes) !== frozenTask.taskMaterialSha256) {
    throw new Error(
      "Terminal-Bench task material does not match the signed task",
    );
  }
  const taskMaterial = parseCanonicalJsonBytes(
    taskMaterialBytes,
    "task material artifact",
    canonicalizeFinal50Json,
  );
  const payloadBytes = snapshotByteInput(
    signedArtifacts.taskPayloadBytes?.[artifactKey],
    "task payload artifact",
  );
  const payload = parseCanonicalJsonBytes(
    payloadBytes,
    "task payload artifact",
    canonicalizeFinal50Json,
  );
  if (sha256Hex(payloadBytes) !== taskMaterial.payloadSha256) {
    throw new Error(
      "Terminal-Bench task payload does not match the signed task material",
    );
  }
  const promptBytes = snapshotByteInput(
    signedArtifacts.promptBytes?.[artifactKey],
    "model-visible prompt artifact",
  );
  const implementation = frozenTask.evaluator?.implementation;
  const evaluatorImplementationBytes = snapshotByteInput(
    signedArtifacts.evaluatorImplementationBytes?.[implementation],
    "evaluator implementation artifact",
  );
  if (!evaluatorImplementationBytes.equals(EXECUTING_ENVIRONMENT_BYTES)) {
    throw new Error(
      "Terminal-Bench executing evaluator bytes do not equal the signed implementation",
    );
  }
  if (
    sha256Hex(evaluatorImplementationBytes)
    !== frozenTask.evaluator?.implementationSha256
  ) {
    throw new Error(
      "Terminal-Bench evaluator implementation digest does not match the signed task",
    );
  }

  const sourcePrompt = STRICT_UTF8.decode(promptBytes);
  if (
    sourcePrompt.length === 0
    || sourcePrompt !== sourcePrompt.trim()
    || sha256Hex(promptBytes) !== frozenTask.surfaceParity?.promptSha256
  ) {
    throw new Error(
      "Terminal-Bench model-visible prompt does not match the signed task",
    );
  }
  const task = sourceAdapter.terminalBench21DecodeFrozenPayloadTask(
    payloadBytes,
    {
      taskId: frozenTask.taskId,
      sourceTaskId: frozenTask.sourceTaskId,
      source: frozenTask.source,
      sourceRevision: frozenTask.sourceRevision,
    },
  );
  task.terminalBench.frozenRuntime = {
    dockerImage: payload.runtime.dockerImage,
    originalImageReference: payload.runtime.originalImageReference,
    manifestDigest: payload.runtime.manifestDigest,
    platform: structuredClone(payload.runtime.platform),
  };
  task.turns = [sourcePrompt];
  task.sourcePrompt = sourcePrompt;
  task.evaluator = {
    ...task.evaluator,
    implementation,
    implementationSha256: frozenTask.evaluator.implementationSha256,
    authority: frozenTask.evaluator.authority,
    privateMaterialIsolated: frozenTask.evaluator.privateMaterialIsolated,
  };
  const decodedResources = {
    allowInternet: task.terminalBench.allowInternet,
    cpus: task.terminalBench.cpus,
    memoryMb: task.terminalBench.memoryMb,
    storageMb: task.terminalBench.storageMb,
  };
  const expectedJobVariant =
    sourceAdapter.deriveTerminalBench21JobVariantSignature({
      category: task.terminalBench.category,
      difficulty: task.terminalBench.difficulty,
      tags: task.terminalBench.tags,
      runtime: task.runtime,
      resources: decodedResources,
      agentTimeoutSec: task.terminalBench.agentTimeoutSec,
    });
  const expectedCategoryTag =
    sourceAdapter.deriveTerminalBench21CategoryTagSignature({
      category: task.terminalBench.category,
      tags: task.terminalBench.tags,
    });
  if (
    frozenTask.diversityKeys?.jobVariantSignature !== expectedJobVariant
    || frozenTask.diversityKeys?.categoryTagSignature !== expectedCategoryTag
  ) {
    throw new Error(
      "Terminal-Bench signed diversity identity does not match the decoded payload",
    );
  }
  const authorization = Object.freeze({
    releaseEvidence: "unattested-process-local-snapshot",
    campaignId: signedManifest.selection.campaignId,
    freezeManifestSha256: sha256Hex(
      canonicalizeFinal50Json(signedManifest),
    ),
    ordinal: frozenTask.ordinal,
    surface: frozenTask.surface,
    taskMaterialSha256: frozenTask.taskMaterialSha256,
    payloadSha256: taskMaterial.payloadSha256,
    promptSha256: frozenTask.surfaceParity.promptSha256,
    evaluatorImplementationSha256:
      frozenTask.evaluator.implementationSha256,
    taskFingerprintSha256: taskExecutionFingerprint(task),
  });
  deepFreezeJson(task);
  AUTHORIZED_FINAL50_TASKS.set(task, authorization);
  return task;
}

function parseTomlScalar(raw) {
  const text = raw.trim();
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/u.test(text)) return Number(text);
  if (text.startsWith("\"") && text.endsWith("\"") && text.length >= 2) {
    return text.slice(1, -1).replaceAll("\\\"", "\"").replaceAll("\\\\", "\\");
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return inner.split(",").map((item) => parseTomlScalar(item)).filter((item) => item !== undefined);
  }
  return undefined;
}

/**
 * Minimal TOML subset reader for TB2.1 task.toml files: single-line
 * `key = value` scalars under [section] headers. Every shipped task.toml uses
 * exactly this shape (verified across all 89 tasks); anything else fails loud.
 */
export function parseTerminalBenchTaskToml(text) {
  const sections = {};
  let current = sections[""] = {};
  for (const rawLine of String(text).split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const arrayHeader = line.match(/^\[\[([^\]]+)\]\]$/u);
    if (arrayHeader !== null) {
      // Author entries are provenance-only; collapse repeats into one bucket.
      current = sections[arrayHeader[1].trim()] ??= {};
      continue;
    }
    const header = line.match(/^\[([^\]]+)\]$/u);
    if (header !== null) {
      current = sections[header[1].trim()] ??= {};
      continue;
    }
    const separator = line.indexOf("=");
    if (separator <= 0) throw new Error(`unsupported task.toml line: ${line}`);
    const key = line.slice(0, separator).trim();
    const value = parseTomlScalar(line.slice(separator + 1));
    if (value === undefined) throw new Error(`unsupported task.toml value for ${key}`);
    current[key] = value;
  }

  const environment = sections.environment ?? {};
  const verifier = sections.verifier ?? {};
  const agent = sections.agent ?? {};
  const metadata = sections.metadata ?? {};
  const dockerImage = cleanText(environment.docker_image);
  if (dockerImage === undefined) throw new Error("task.toml is missing [environment].docker_image");
  const verifierTimeoutSec = Number(verifier.timeout_sec);
  if (!(verifierTimeoutSec > 0)) throw new Error("task.toml is missing a positive [verifier].timeout_sec");
  return {
    schemaVersion: cleanText(sections[""].schema_version) ?? null,
    name: cleanText(sections.task?.name) ?? null,
    dockerImage,
    verifierTimeoutSec,
    agentTimeoutSec: Number(agent.timeout_sec) > 0 ? Number(agent.timeout_sec) : verifierTimeoutSec,
    difficulty: cleanText(metadata.difficulty) ?? null,
    category: cleanText(metadata.category) ?? null,
    tags: Array.isArray(metadata.tags) ? metadata.tags.map(String) : [],
    cpus: Number.isFinite(Number(environment.cpus)) ? Number(environment.cpus) : null,
    memoryMb: Number.isFinite(Number(environment.memory_mb)) ? Number(environment.memory_mb) : null,
    storageMb: Number.isFinite(Number(environment.storage_mb)) ? Number(environment.storage_mb) : null,
    gpus: Number.isFinite(Number(environment.gpus)) ? Number(environment.gpus) : 0,
    allowInternet: environment.allow_internet === true,
  };
}

function filesystemIdentity(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    mode: stat.mode,
    nlink: stat.nlink,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

function sameFilesystemIdentity(left, right) {
  return Object.keys(left).every((key) => left[key] === right[key]);
}

function regularFileMode(stat) {
  return Number(stat.mode & 0o7777n);
}

function assertStableDirectory(path, label) {
  let stat;
  try {
    stat = lstatSync(path, { bigint: true });
  } catch (error) {
    throw new Error(`Terminal-Bench ${label} is unavailable: ${error.message}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Terminal-Bench ${label} must be a real directory, not a symlink`);
  }
  return filesystemIdentity(stat);
}

function listRegularFilesRecursive(root, prefix = "") {
  const before = assertStableDirectory(root, `directory ${root}`);
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true })
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    )) {
    const name = entry.name;
    const path = resolve(root, name);
    const relative = prefix.length > 0 ? `${prefix}/${name}` : name;
    if (entry.isSymbolicLink()) {
      throw new Error(`Terminal-Bench task material must not contain symlinks: ${path}`);
    }
    const identity = lstatSync(path, { bigint: true });
    if (identity.isSymbolicLink()) {
      throw new Error(`Terminal-Bench task material must not contain symlinks: ${path}`);
    }
    if (identity.isDirectory()) {
      out.push(...listRegularFilesRecursive(path, relative));
    } else if (identity.isFile()) {
      out.push(relative);
    } else {
      throw new Error(`Terminal-Bench task material must contain only regular files: ${path}`);
    }
  }
  const after = assertStableDirectory(root, `directory ${root}`);
  if (!sameFilesystemIdentity(before, after)) {
    throw new Error(`Terminal-Bench task directory changed while it was captured: ${root}`);
  }
  return out;
}

function captureRegularFile(taskRoot, relativePath) {
  const absolutePath = resolve(taskRoot, relativePath);
  const beforePath = lstatSync(absolutePath, { bigint: true });
  if (beforePath.isSymbolicLink() || !beforePath.isFile()) {
    throw new Error(
      `Terminal-Bench task material must be a regular non-symlink file: ${absolutePath}`,
    );
  }
  if (fsConstants.O_NOFOLLOW === undefined) {
    throw new Error("Terminal-Bench task capture requires O_NOFOLLOW support");
  }
  let descriptor;
  try {
    descriptor = openSync(
      absolutePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    const beforeRead = fstatSync(descriptor, { bigint: true });
    if (!beforeRead.isFile()) {
      throw new Error(`Terminal-Bench task material is not a regular file: ${absolutePath}`);
    }
    const bytes = readFileSync(descriptor);
    const afterRead = fstatSync(descriptor, { bigint: true });
    const afterPath = lstatSync(absolutePath, { bigint: true });
    const pathIdentity = filesystemIdentity(beforePath);
    const beforeIdentity = filesystemIdentity(beforeRead);
    const afterIdentity = filesystemIdentity(afterRead);
    const afterPathIdentity = filesystemIdentity(afterPath);
    if (
      afterPath.isSymbolicLink()
      || !sameFilesystemIdentity(pathIdentity, beforeIdentity)
      || !sameFilesystemIdentity(beforeIdentity, afterIdentity)
      || !sameFilesystemIdentity(afterIdentity, afterPathIdentity)
      || BigInt(bytes.byteLength) !== beforeRead.size
    ) {
      throw new Error(
        `Terminal-Bench task material changed while it was read: ${absolutePath}`,
      );
    }
    return {
      path: relativePath,
      type: "regular",
      mode: regularFileMode(beforeRead),
      size: Number(beforeRead.size),
      sha256: sha256Hex(bytes),
      bytes,
    };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function decodeUtf8(file, label) {
  try {
    return STRICT_UTF8.decode(file.bytes);
  } catch {
    throw new Error(`Terminal-Bench ${label} must be valid UTF-8`);
  }
}

function readStableRewardArtifact(directory, expectedDirectoryIdentity) {
  const path = resolve(directory, "reward.txt");
  if (fsConstants.O_NOFOLLOW === undefined) {
    throw new Error("Terminal-Bench reward capture requires O_NOFOLLOW support");
  }
  let descriptor;
  try {
    sameOwnedDirectory(
      directory,
      expectedDirectoryIdentity,
      "verifier reward directory",
      { privateMode: true },
    );
    const beforePath = lstatSync(path, { bigint: true });
    if (beforePath.isSymbolicLink() || !beforePath.isFile()) {
      throw new Error(
        "Terminal-Bench reward artifact must be a regular non-symlink file",
      );
    }
    descriptor = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const beforeRead = fstatSync(descriptor, { bigint: true });
    if (!beforeRead.isFile() || beforeRead.nlink !== 1n) {
      throw new Error(
        "Terminal-Bench reward artifact must be a single-link regular file",
      );
    }
    const bytes = readFileSync(descriptor);
    const afterRead = fstatSync(descriptor, { bigint: true });
    const afterPath = lstatSync(path, { bigint: true });
    sameOwnedDirectory(
      directory,
      expectedDirectoryIdentity,
      "verifier reward directory",
      { privateMode: true },
    );
    const beforePathIdentity = filesystemIdentity(beforePath);
    const beforeReadIdentity = filesystemIdentity(beforeRead);
    const afterReadIdentity = filesystemIdentity(afterRead);
    const afterPathIdentity = filesystemIdentity(afterPath);
    if (
      afterPath.isSymbolicLink()
      || !afterPath.isFile()
      || afterPath.nlink !== 1n
      || !sameFilesystemIdentity(beforePathIdentity, beforeReadIdentity)
      || !sameFilesystemIdentity(beforeReadIdentity, afterReadIdentity)
      || !sameFilesystemIdentity(afterReadIdentity, afterPathIdentity)
      || BigInt(bytes.byteLength) !== beforeRead.size
    ) {
      throw new Error(
        "Terminal-Bench reward artifact changed while it was captured",
      );
    }
    if (bytes.byteLength > 64) {
      throw new Error("Terminal-Bench reward artifact is unexpectedly large");
    }
    try {
      return STRICT_UTF8.decode(bytes);
    } catch {
      throw new Error("Terminal-Bench reward artifact must be valid UTF-8");
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function materialIdentityDigest(domain, files) {
  const descriptors = files.map(({ path, type, mode, size, sha256 }) => ({
    path,
    type,
    mode,
    size,
    sha256,
  }));
  return sha256Hex(`${domain}\n${JSON.stringify(descriptors)}`);
}

/**
 * Content identity covers exactly the grading-material inputs: the prompt, the
 * task contract, and the official verifier. solution/ and environment/ are
 * excluded so the hash can be published without fingerprinting private oracle
 * material into public corpus records.
 */
export function readTerminalBenchTaskMaterial(taskDir) {
  const dir = resolve(taskDir);
  const taskName = basename(dir);
  if (!TASK_NAME_PATTERN.test(taskName)) throw new Error(`invalid Terminal-Bench task name: ${taskName}`);
  const testsDir = resolve(dir, "tests");
  const taskDirectoryBefore = assertStableDirectory(dir, `task directory ${dir}`);
  assertStableDirectory(testsDir, `tests directory ${testsDir}`);
  const testFiles = listRegularFilesRecursive(testsDir)
    .map((path) => `tests/${path}`);
  const relativePaths = ["instruction.md", "task.toml", ...testFiles];
  const capturedFiles = relativePaths.map((path) =>
    captureRegularFile(dir, path)
  );
  const byPath = new Map(capturedFiles.map((file) => [file.path, file]));
  const instruction = decodeUtf8(byPath.get("instruction.md"), "instruction.md");
  const tomlText = decodeUtf8(byPath.get("task.toml"), "task.toml");
  const toml = parseTerminalBenchTaskToml(tomlText);
  if (!testFiles.includes("tests/test.sh")) throw new Error(`Terminal-Bench task has no tests/test.sh: ${dir}`);
  const taskDirectoryAfter = assertStableDirectory(dir, `task directory ${dir}`);
  if (!sameFilesystemIdentity(taskDirectoryBefore, taskDirectoryAfter)) {
    throw new Error(`Terminal-Bench task directory changed while it was captured: ${dir}`);
  }
  const manifest = capturedFiles
    .map(({ path, sha256 }) => `${path}\n${sha256}\n`)
    .join("");
  const capturedTests = capturedFiles.filter(({ path }) =>
    path.startsWith("tests/")
  );
  return {
    taskName,
    taskDir: dir,
    instruction,
    toml,
    testFiles,
    hasSolution: existsSync(resolve(dir, "solution", "solve.sh")),
    contentSha256: sha256Hex(manifest),
    materialSnapshotSha256: materialIdentityDigest(
      "terminal-bench-2.1/material-snapshot/v1",
      capturedFiles,
    ),
    testsSnapshotSha256: materialIdentityDigest(
      "terminal-bench-2.1/tests-snapshot/v1",
      capturedTests,
    ),
    capturedFiles,
  };
}

export function resolveTerminalBenchDatasetRoot(env = process.env) {
  return resolve(cleanText(env[TERMINAL_BENCH_ROOT_ENV]) ?? DEFAULT_DATASET_ROOT);
}

export function resolveTerminalBenchTaskDir(task, env = process.env) {
  const taskName = cleanText(task?.terminalBench?.taskName);
  if (taskName === undefined || !TASK_NAME_PATTERN.test(taskName)) {
    throw new Error("Terminal-Bench task requires terminalBench.taskName");
  }
  const dir = resolve(resolveTerminalBenchDatasetRoot(env), taskName);
  if (!existsSync(dir)) throw new Error(`Terminal-Bench task directory does not exist: ${dir}`);
  return dir;
}

function normalizedRun(result) {
  return {
    status: Number.isInteger(result?.status) ? result.status : (result?.error === undefined ? 0 : null),
    signal: result?.signal ?? null,
    stdout: String(result?.stdout ?? ""),
    stderr: String(result?.stderr ?? ""),
    error: result?.error,
  };
}

export function runDocker(args, options = {}) {
  const spawn = options.spawn ?? spawnSync;
  return normalizedRun(spawn(options.dockerBin ?? "docker", args, {
    encoding: "utf8",
    env: options.env ?? process.env,
    timeout: options.timeout ?? 10 * 60_000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
  }));
}

function snapshotTerminalBenchOptions(options, label = "options") {
  if (!isRecord(options)) {
    throw new Error(`Terminal-Bench ${label} must be a plain object`);
  }
  const result = Object.create(null);
  let keys;
  try {
    const prototype = Object.getPrototypeOf(options);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`Terminal-Bench ${label} must be a plain object`);
    }
    keys = Reflect.ownKeys(options);
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? error.message
        : `Terminal-Bench ${label} could not be captured`,
    );
  }
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new Error(`Terminal-Bench ${label} must not contain symbol keys`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (
      descriptor === undefined
      || !descriptor.enumerable
      || descriptor.get !== undefined
      || descriptor.set !== undefined
    ) {
      throw new Error(
        `Terminal-Bench ${label}.${key} must be an enumerable data property`,
      );
    }
    result[key] = descriptor.value;
  }
  return Object.freeze(result);
}

function dockerRunner(options) {
  if (typeof options.docker === "function") return options.docker;
  return (args, runOptions = {}) => runDocker(args, { ...options, ...runOptions });
}

function hasInjectedDockerRunner(options) {
  return Object.hasOwn(options, "docker")
    || Object.hasOwn(options, "spawn")
    || Object.hasOwn(options, "dockerBin")
    || Object.hasOwn(options, "env");
}

function assertFinal50ExecutionPrerequisites(task, plan, options) {
  const authorization = AUTHORIZED_FINAL50_TASKS.get(task);
  if (authorization === undefined) return;
  if (hasInjectedDockerRunner(options)) {
    throw new Error(
      "Final-50 Terminal-Bench execution forbids caller-injected Docker runners",
    );
  }
  if (authorization.surface !== "tui") {
    throw new Error(
      "Final-50 Terminal-Bench TUI execution requires a task assigned to the tui surface",
    );
  }
  if (plan.toml.storageMb !== null && plan.toml.storageMb > 0) {
    throw new Error(
      "Final-50 Terminal-Bench execution is blocked until the native supervisor "
        + "attests an enforced workspace storage quota",
    );
  }
  throw new Error(
    "Final-50 Terminal-Bench execution is blocked until a native supervisor "
      + "verifies the release boundary and supplies a signed execution receipt",
  );
}

function ownedDirectoryIdentity(path, label, { privateMode = false } = {}) {
  const identity = lstatSync(path, { bigint: true });
  return checkedOwnedDirectoryIdentity(
    identity,
    label,
    { privateMode, rejectSymlink: true },
  );
}

function checkedOwnedDirectoryIdentity(
  identity,
  label,
  { privateMode = false, rejectSymlink = false } = {},
) {
  const uid = typeof process.getuid === "function"
    ? BigInt(process.getuid())
    : identity.uid;
  if (
    (rejectSymlink && identity.isSymbolicLink())
    || !identity.isDirectory()
    || identity.uid !== uid
    || (identity.mode & BigInt(privateMode ? 0o077 : 0o022)) !== 0n
  ) {
    throw new Error(
      `Terminal-Bench ${label} must be an owner-controlled non-symlink directory`,
    );
  }
  return {
    dev: String(identity.dev),
    ino: String(identity.ino),
    uid: String(identity.uid),
    mode: Number(identity.mode & 0o7777n),
  };
}

function sameOwnedDirectory(path, expected, label, options = {}) {
  const observed = ownedDirectoryIdentity(path, label, options);
  if (
    observed.dev !== expected.dev
    || observed.ino !== expected.ino
    || observed.uid !== expected.uid
  ) {
    throw new Error(`Terminal-Bench ${label} identity changed`);
  }
  return observed;
}

function openWorkspaceAnchor(workspace, expected) {
  if (
    !Number.isInteger(fsConstants.O_DIRECTORY)
    || !Number.isInteger(fsConstants.O_NOFOLLOW)
  ) {
    throw new Error(
      "Terminal-Bench secure workspace directory descriptors are unsupported",
    );
  }
  const descriptor = openSync(
    workspace,
    fsConstants.O_RDONLY
      | fsConstants.O_DIRECTORY
      | fsConstants.O_NOFOLLOW,
  );
  try {
    const observed = checkedOwnedDirectoryIdentity(
      fstatSync(descriptor, { bigint: true }),
      "workspace anchor",
    );
    if (
      observed.dev !== expected.dev
      || observed.ino !== expected.ino
      || observed.uid !== expected.uid
    ) {
      throw new Error("Terminal-Bench workspace anchor identity changed");
    }
    sameOwnedDirectory(workspace, expected, "workspace");
    return { descriptor };
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function prepareFreshWorkspace(path) {
  const workspace = resolve(path);
  if (!existsSync(workspace)) {
    mkdirSync(workspace, { mode: 0o700 });
  }
  const identity = ownedDirectoryIdentity(workspace, "workspace");
  if (readdirSync(workspace).length !== 0) {
    throw new Error(
      "Terminal-Bench workspace must be fresh and empty before image seeding",
    );
  }
  const anchor = openWorkspaceAnchor(workspace, identity);
  return { identity, anchor };
}

function releaseWorkspaceAnchor(context) {
  const anchor = PROVISIONED_WORKSPACE_ANCHORS.get(context);
  if (anchor === undefined) return;
  closeSync(anchor.descriptor);
  PROVISIONED_WORKSPACE_ANCHORS.delete(context);
  WORKSPACE_ANCHOR_FINALIZER.unregister(anchor);
}

function contextBindingSnapshot(context) {
  return {
    kind: context.kind,
    datasetVersion: context.datasetVersion,
    taskId: context.taskId,
    taskName: context.taskName,
    nonce: context.nonce,
    leaseId: context.leaseId,
    labels: context.labels,
    image: context.image,
    runtimeBinding: context.runtimeBinding,
    toml: context.toml,
    material: context.material,
    paths: context.paths,
    lease: context.lease,
  };
}

function sealProvisionedContext(
  task,
  context,
  workspaceHandle,
  inherited,
) {
  if (!isRecord(inherited)) {
    throw new Error("Terminal-Bench context lost its private task binding");
  }
  if (inherited.task !== task) {
    throw new Error("Terminal-Bench planned task identity changed");
  }
  const binding = Object.freeze({
    ...inherited,
    workspaceIdentity: Object.freeze({ ...workspaceHandle.identity }),
    contextFingerprintSha256:
      sha256Hex(canonicalJson(contextBindingSnapshot(context))),
  });
  if (
    AUTHORIZED_FINAL50_TASKS.get(task) !== undefined
    && binding.final50Authorization !== AUTHORIZED_FINAL50_TASKS.get(task)
  ) {
    throw new Error("Terminal-Bench Final-50 context authorization changed");
  }
  PROVISIONED_CONTEXTS.set(context, binding);
  PROVISIONED_WORKSPACE_ANCHORS.set(context, workspaceHandle.anchor);
  WORKSPACE_ANCHOR_FINALIZER.register(
    context,
    workspaceHandle.anchor,
    workspaceHandle.anchor,
  );
}

function assertTaskContextBinding(task, context, options) {
  const binding = PROVISIONED_CONTEXTS.get(context);
  if (
    !isRecord(binding)
    || binding.task !== task
    || binding.taskFingerprintSha256 !== taskExecutionFingerprint(task)
  ) {
    throw new Error(
      "Terminal-Bench task does not match the environment that was provisioned",
    );
  }
  const final50Authorization = AUTHORIZED_FINAL50_TASKS.get(task);
  if (final50Authorization !== undefined) {
    if (
      binding.task !== task
      || binding.final50Authorization !== final50Authorization
    ) {
      throw new Error(
        "Terminal-Bench Final-50 task/context authorization is not provisioned",
      );
    }
    if (final50Authorization.surface !== "tui") {
      throw new Error(
        "Terminal-Bench Final-50 task is not assigned to the tui surface",
      );
    }
    if (hasInjectedDockerRunner(options)) {
      throw new Error(
        "Final-50 Terminal-Bench evaluation forbids caller-injected Docker runners",
      );
    }
  } else if (PROVISIONED_CONTEXTS.get(context) !== binding) {
    throw new Error("Terminal-Bench context was not produced by provisioning");
  }
  if (typeof binding.contextFingerprintSha256 !== "string") {
    throw new Error("Terminal-Bench provisioned context has no sealed fingerprint");
  }
  const observed = sha256Hex(canonicalJson(contextBindingSnapshot(context)));
  if (observed !== binding.contextFingerprintSha256) {
    throw new Error("Terminal-Bench provisioned context changed before evaluation");
  }
  if (!isRecord(binding.workspaceIdentity)) {
    throw new Error("Terminal-Bench provisioned context has no workspace identity");
  }
  if (PROVISIONED_WORKSPACE_ANCHORS.get(context) === undefined) {
    throw new Error(
      "Terminal-Bench provisioned context has no live workspace identity anchor",
    );
  }
  sameOwnedDirectory(
    context.paths.workspace,
    binding.workspaceIdentity,
    "workspace",
  );
  return binding;
}

function dockerCommand(docker, log, args, options = {}) {
  const run = normalizedRun(docker(args, options));
  log.push({
    command: ["docker", ...args].join(" ").slice(0, 2000),
    status: run.status,
    signal: run.signal,
    error: run.error?.message,
    stderr: run.stderr.slice(-1000),
  });
  if (!options.allowFailure && (run.status !== 0 || run.error !== undefined)) {
    const detail = run.error?.message ?? cleanText(run.stderr) ?? cleanText(run.stdout) ?? `exit ${run.status}`;
    throw new Error(`Docker command failed: ${detail.slice(-2000)}`);
  }
  return run;
}

export function terminalBenchLeaseLabels({ taskId, nonce, leaseId }) {
  return {
    [TERMINAL_BENCH_MANAGED_LABEL]: TERMINAL_BENCH_MANAGED_LABEL_VALUE,
    [TERMINAL_BENCH_NONCE_LABEL]: nonce,
    [TERMINAL_BENCH_TASK_LABEL]: taskId,
    [TERMINAL_BENCH_LEASE_LABEL]: leaseId,
  };
}

export function terminalBenchContainerName(taskName, nonce) {
  const slug = taskName.toLowerCase().replace(/[^a-z0-9_.-]+/gu, "-").slice(0, 32) || "task";
  const taskHash = sha256Hex(taskName).slice(0, 8);
  const nonceHash = sha256Hex(nonce).slice(0, 12);
  return `omega-tb21-${slug}-${taskHash}-${nonceHash}`;
}

function assertOwnedTerminalBenchContainer(inspected, expected) {
  const labels = inspected?.Config?.Labels ?? {};
  for (const [key, value] of Object.entries(terminalBenchLeaseLabels(expected))) {
    if (labels[key] !== value) {
      throw new Error(`refusing to touch Terminal-Bench container: label ${key} does not match the lease`);
    }
  }
  const id = cleanText(inspected?.Id);
  if (id === undefined) throw new Error("Terminal-Bench container inspect result has no id");
  return id;
}

function inspectOne(docker, log, target, options = {}) {
  const run = dockerCommand(docker, log, ["inspect", target], { allowFailure: true, timeout: 30_000 });
  if (run.status !== 0 || run.error !== undefined) {
    const missing = run.error === undefined
      && /(?:^|\b)(?:no such (?:object|image|container)|not found)(?:\b|:)/iu
        .test(`${run.stderr}\n${run.stdout}`);
    if (options.allowMissing === true && missing) return undefined;
    const detail = run.error?.message ?? cleanText(run.stderr) ?? `exit ${run.status}`;
    throw new Error(`could not inspect ${target}: ${detail}`);
  }
  const values = JSON.parse(run.stdout);
  if (!Array.isArray(values) || values.length !== 1) throw new Error(`docker inspect did not return exactly one entry for ${target}`);
  return values[0];
}

function imagePinRecord(reference, inspected, runtimeBinding) {
  const digests = Array.isArray(inspected?.RepoDigests) ? inspected.RepoDigests.map(String) : [];
  const imageId = cleanText(inspected?.Id);
  if (imageId === undefined) {
    throw new Error("Terminal-Bench inspected image has no immutable image id");
  }
  if (runtimeBinding.mode === FINAL50_FROZEN_RUNTIME_MODE) {
    const observedRepoDigest = digests.find((digest) => digest === reference);
    if (observedRepoDigest === undefined) {
      throw new Error(
        "Terminal-Bench frozen image RepoDigests do not contain the signed reference",
      );
    }
    const observedManifestDigest = observedRepoDigest.slice(
      observedRepoDigest.lastIndexOf("@") + 1,
    );
    if (observedManifestDigest !== runtimeBinding.manifestDigest) {
      throw new Error(
        "Terminal-Bench frozen image manifest digest does not match the signed runtime",
      );
    }
    const os = cleanText(inspected?.Os ?? inspected?.OS);
    const architecture = cleanText(inspected?.Architecture);
    if (os !== runtimeBinding.platform.os
      || architecture !== runtimeBinding.platform.architecture) {
      throw new Error(
        "Terminal-Bench frozen image platform does not match signed linux/amd64",
      );
    }
    return {
      reference,
      originalReference: runtimeBinding.originalImageReference,
      pinnedBy: "final50-manifest-digest",
      digest: reference,
      manifestDigest: runtimeBinding.manifestDigest,
      imageId,
      os,
      architecture,
      workdir: cleanText(inspected?.Config?.WorkingDir) ?? "/app",
    };
  }
  const pinnedByDigest = /@sha256:[0-9a-f]{64}$/u.test(reference);
  return {
    reference,
    pinnedBy: pinnedByDigest ? "digest" : "exact-tag",
    digest: pinnedByDigest ? reference : (digests[0] ?? null),
    imageId,
    os: cleanText(inspected?.Os ?? inspected?.OS) ?? null,
    architecture: cleanText(inspected?.Architecture) ?? null,
    workdir: cleanText(inspected?.Config?.WorkingDir) ?? "/app",
  };
}

function verifierContainerName(leaseId) {
  return `${leaseId}-verifier`;
}

function seedLabels(plan, seedId) {
  return {
    ...plan.labels,
    [TERMINAL_BENCH_VERIFIER_LABEL]: TERMINAL_BENCH_SEED_LABEL_VALUE,
    [TERMINAL_BENCH_SEED_ID_LABEL]: seedId,
  };
}

function assertOwnedTerminalBenchSeed(inspected, plan, seedId, imageId) {
  const labels = inspected?.Config?.Labels ?? {};
  for (const [key, value] of Object.entries(seedLabels(plan, seedId))) {
    if (labels[key] !== value) {
      throw new Error(
        `refusing to use Terminal-Bench seed: label ${key} does not match`,
      );
    }
  }
  assertImageBinding(inspected, imageId, "seed");
  if (
    inspected?.State?.Running === true
    || inspected?.State?.Status !== "created"
  ) {
    throw new Error("Terminal-Bench workspace seed was not freshly created");
  }
  const id = cleanText(inspected?.Id);
  if (id === undefined) {
    throw new Error("Terminal-Bench seed inspect result has no id");
  }
  return id;
}

function verifierLabels(context, verifierId) {
  return {
    ...terminalBenchLeaseLabels({
      taskId: context.taskId,
      nonce: context.nonce,
      leaseId: context.lease.leaseId,
    }),
    [TERMINAL_BENCH_VERIFIER_LABEL]: TERMINAL_BENCH_VERIFIER_LABEL_VALUE,
    [TERMINAL_BENCH_VERIFIER_ID_LABEL]: verifierId,
    [TERMINAL_BENCH_TESTS_SNAPSHOT_LABEL]:
      context.material.testsSnapshotSha256,
  };
}

function verifiedImageBinding(context) {
  const reference = cleanText(context?.image?.reference);
  const imageId = cleanText(context?.image?.imageId);
  if (reference === undefined || imageId === undefined) {
    throw new Error("Terminal-Bench context is missing the immutable verifier image binding");
  }
  return { reference, imageId };
}

function createVerifierLogDirectory(context, options) {
  const configured = cleanText(options.verifierLogRoot);
  const root = configured === undefined
    ? dirname(resolve(context.paths.workspace))
    : resolve(configured);
  ownedDirectoryIdentity(
    root,
    "verifier log root",
    { privateMode: configured !== undefined },
  );
  const directory = mkdtempSync(resolve(root, ".omega-tb21-verifier-"));
  chmodSync(directory, 0o700);
  try {
    ownedDirectoryIdentity(
      directory,
      "verifier log directory",
      { privateMode: true },
    );
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return directory;
}

function boundPrivateTaskMaterial(context) {
  const captured = PROVISIONED_CONTEXTS.get(context)?.privateTaskMaterial;
  if (
    !isRecord(captured)
    || captured.testsSnapshotSha256 !== context.material?.testsSnapshotSha256
    || captured.materialSnapshotSha256 !==
      context.material?.materialSnapshotSha256
    || !Array.isArray(captured.tests)
  ) {
    throw new Error(
      "Terminal-Bench context is missing its exact private task-material snapshot",
    );
  }
  for (const file of captured.tests) {
    if (
      file.type !== "regular"
      || !Buffer.isBuffer(file.bytes)
      || file.bytes.byteLength !== file.size
      || sha256Hex(file.bytes) !== file.sha256
    ) {
      throw new Error(
        "Terminal-Bench private verifier bytes changed after provisioning",
      );
    }
  }
  const recomputed = materialIdentityDigest(
    "terminal-bench-2.1/tests-snapshot/v1",
    captured.tests,
  );
  if (recomputed !== captured.testsSnapshotSha256) {
    throw new Error(
      "Terminal-Bench private verifier material changed after provisioning",
    );
  }
  return captured;
}

function createVerifierTestsDirectory(context, options) {
  const captured = boundPrivateTaskMaterial(context);
  const configured = cleanText(options.verifierLogRoot);
  const root = configured === undefined
    ? dirname(resolve(context.paths.workspace))
    : resolve(configured);
  ownedDirectoryIdentity(
    root,
    "verifier snapshot root",
    { privateMode: configured !== undefined },
  );
  const directory = mkdtempSync(resolve(root, ".omega-tb21-tests-"));
  chmodSync(directory, 0o700);
  const createdDirectories = new Set([directory]);
  try {
    for (const file of captured.tests) {
      const relative = file.path.slice("tests/".length);
      if (
        relative.length === 0
        || relative.startsWith("/")
        || relative.split("/").includes("..")
      ) {
        throw new Error("Terminal-Bench captured verifier path escaped tests/");
      }
      const destination = resolve(directory, relative);
      if (!destination.startsWith(`${directory}/`)) {
        throw new Error("Terminal-Bench captured verifier path escaped its snapshot");
      }
      const parent = dirname(destination);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      for (
        let current = parent;
        current.startsWith(directory);
        current = dirname(current)
      ) {
        createdDirectories.add(current);
        if (current === directory) break;
      }
      if (!Number.isInteger(file.mode)
        || file.mode < 0
        || file.mode > 0o7777
        || (file.mode & 0o400) === 0) {
        throw new Error(
          `Terminal-Bench captured verifier mode is not owner-readable: ${file.path}`,
        );
      }
      writeFileSync(destination, file.bytes, {
        flag: "wx",
        mode: 0o600,
      });
      chmodSync(destination, file.mode);
      const identity = lstatSync(destination);
      if (
        identity.isSymbolicLink()
        || !identity.isFile()
        || identity.nlink !== 1
        || (identity.mode & 0o7777) !== file.mode
        || sha256Hex(readFileSync(destination)) !== file.sha256
      ) {
        throw new Error(
          `Terminal-Bench private verifier snapshot did not preserve ${file.path}`,
        );
      }
    }
    for (const path of [...createdDirectories]
      .sort((left, right) => right.length - left.length)) {
      chmodSync(path, 0o500);
    }
    return directory;
  } catch (error) {
    removePrivateDirectory(directory);
    throw error;
  }
}

function assertVerifierTestsSnapshot(context, directory) {
  const captured = boundPrivateTaskMaterial(context);
  const expectedPaths = captured.tests
    .map(({ path }) => path.slice("tests/".length))
    .sort();
  const actualPaths = listRegularFilesRecursive(directory).sort();
  if (
    actualPaths.length !== expectedPaths.length
    || actualPaths.some((path, index) => path !== expectedPaths[index])
  ) {
    throw new Error(
      "Terminal-Bench private verifier snapshot file set changed",
    );
  }
  for (const file of captured.tests) {
    const path = resolve(directory, file.path.slice("tests/".length));
    const identity = lstatSync(path);
    if (
      identity.isSymbolicLink()
      || !identity.isFile()
      || identity.nlink !== 1
      || (identity.mode & 0o7777) !== file.mode
      || sha256Hex(readFileSync(path)) !== file.sha256
    ) {
      throw new Error(
        `Terminal-Bench private verifier snapshot changed: ${file.path}`,
      );
    }
  }
}

function removePrivateDirectory(directory) {
  if (directory === undefined) return;
  try {
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        removePrivateDirectory(resolve(directory, entry.name));
      }
    }
  } catch {
    // rmSync below reports any actionable cleanup failure.
  }
  rmSync(directory, { recursive: true, force: true });
}

function assertImageBinding(inspected, expectedImageId, target) {
  const actualImageId = cleanText(inspected?.Image ?? inspected?.Id);
  if (actualImageId !== expectedImageId) {
    throw new Error(`Terminal-Bench ${target} image does not match the immutable task image binding`);
  }
}

function assertBoundTerminalBenchLease(inspected, context) {
  const leaseId = context.lease.leaseId;
  const id = assertOwnedTerminalBenchContainer(inspected, {
    taskId: context.taskId,
    nonce: context.nonce,
    leaseId,
  });
  const expectedLeaseContainerId = cleanText(context.lease.containerId);
  if (expectedLeaseContainerId !== undefined && id !== expectedLeaseContainerId) {
    throw new Error("Terminal-Bench lease container id does not match its provisioned identity");
  }
  assertImageBinding(inspected, verifiedImageBinding(context).imageId, "lease");
  return id;
}

function stopBoundTerminalBenchLease(docker, log, context, inspected) {
  const containerId = assertBoundTerminalBenchLease(inspected, context);
  if (
    inspected?.State?.Running !== true
    || inspected?.State?.Status !== "running"
  ) {
    throw new Error(
      "Terminal-Bench lease container must be running before final evaluation",
    );
  }
  dockerCommand(
    docker,
    log,
    ["stop", "--time", "10", containerId],
    { timeout: 30_000 },
  );
  const stopped = inspectOne(docker, log, containerId);
  assertBoundTerminalBenchLease(stopped, context);
  if (
    stopped?.State?.Running === true
    || stopped?.State?.Status !== "exited"
  ) {
    throw new Error(
      "Terminal-Bench lease did not stop before the workspace was graded",
    );
  }
  return containerId;
}

function verifierMounts(context, verifierLogDir, verifierTestsDir) {
  return [
    {
      source: resolve(context.paths.workspace),
      destination: context.paths.containerAppDir,
      readOnly: true,
    },
    {
      source: resolve(verifierTestsDir),
      destination: CONTAINER_TESTS_DIR,
      readOnly: true,
    },
    {
      source: resolve(verifierLogDir),
      destination: CONTAINER_VERIFIER_LOG_DIR,
      readOnly: false,
    },
  ];
}

function dockerBindMount({ source, destination, readOnly }) {
  return `type=bind,src=${source},dst=${destination}${readOnly ? ",readonly" : ""}`;
}

function assertVerifierMounts(inspected, expectedMounts) {
  const mounts = Array.isArray(inspected?.Mounts) ? inspected.Mounts : [];
  if (mounts.length !== expectedMounts.length) {
    throw new Error("Terminal-Bench verifier has an unexpected mount set");
  }
  for (const expected of expectedMounts) {
    const actual = mounts.find((mount) => mount?.Destination === expected.destination);
    if (
      actual === undefined
      || resolve(String(actual.Source ?? "")) !== expected.source
      || Boolean(actual.RW) === expected.readOnly
    ) {
      throw new Error(`Terminal-Bench verifier mount is not bound as required: ${expected.destination}`);
    }
  }
}

function verifierExecutionSpec(context, expectedMounts) {
  return {
    imageId: verifiedImageBinding(context).imageId,
    command: [`${CONTAINER_TESTS_DIR}/test.sh`],
    entrypoint: ["/bin/bash"],
    workingDir: context.paths.containerAppDir,
    networkMode: context.toml.allowInternet ? "bridge" : "none",
    nanoCpus: context.toml.cpus === null
      ? 0
      : Math.round(context.toml.cpus * 1_000_000_000),
    memoryBytes: context.toml.memoryMb === null
      ? 0
      : context.toml.memoryMb * 1024 * 1024,
    pidsLimit: 2048,
    expectedMounts,
  };
}

function exactStringArray(value, expected) {
  return Array.isArray(value)
    && value.length === expected.length
    && value.every((entry, index) => entry === expected[index]);
}

function emptyOptionalArray(value) {
  return value === null
    || value === undefined
    || (Array.isArray(value) && value.length === 0);
}

function assertTerminalBenchVerifierBinding(
  inspected,
  context,
  verifierId,
  expectedContainerId,
  executionSpec,
) {
  const observedContainerId = cleanText(inspected?.Id);
  if (observedContainerId === undefined) {
    throw new Error("Terminal-Bench verifier inspect result has no id");
  }
  if (
    expectedContainerId !== undefined
    && observedContainerId !== expectedContainerId
  ) {
    throw new Error(
      "Terminal-Bench verifier container id changed after creation",
    );
  }
  const labels = inspected?.Config?.Labels ?? {};
  for (const [key, value] of Object.entries(verifierLabels(context, verifierId))) {
    if (labels[key] !== value) {
      throw new Error(`refusing to use Terminal-Bench verifier: label ${key} does not match`);
    }
  }
  assertImageBinding(inspected, executionSpec.imageId, "verifier");
  assertVerifierMounts(inspected, executionSpec.expectedMounts);
  const config = inspected?.Config ?? {};
  const hostConfig = inspected?.HostConfig ?? {};
  if (
    !exactStringArray(config.Cmd, executionSpec.command)
    || !exactStringArray(config.Entrypoint, executionSpec.entrypoint)
    || config.WorkingDir !== executionSpec.workingDir
    || config.Image !== executionSpec.imageId
    || hostConfig.NetworkMode !== executionSpec.networkMode
    || Number(hostConfig.NanoCpus ?? 0) !== executionSpec.nanoCpus
    || Number(hostConfig.Memory ?? 0) !== executionSpec.memoryBytes
    || Number(hostConfig.PidsLimit) !== executionSpec.pidsLimit
    || hostConfig.Privileged !== false
    || hostConfig.ReadonlyRootfs !== false
    || !exactStringArray(
      hostConfig.SecurityOpt,
      ["no-new-privileges"],
    )
    || !emptyOptionalArray(hostConfig.CapAdd)
    || !exactStringArray(hostConfig.CapDrop, ["ALL"])
    || !emptyOptionalArray(hostConfig.Devices)
    || !emptyOptionalArray(hostConfig.DeviceRequests)
    || !emptyOptionalArray(hostConfig.Binds)
    || !emptyOptionalArray(hostConfig.VolumesFrom)
    || hostConfig.Runtime !== "runc"
  ) {
    throw new Error(
      "Terminal-Bench verifier execution configuration changed after creation",
    );
  }
  return observedContainerId;
}

function assertOwnedTerminalBenchVerifier(
  inspected,
  context,
  verifierId,
  expectedContainerId,
  executionSpec,
) {
  assertTerminalBenchVerifierBinding(
    inspected,
    context,
    verifierId,
    expectedContainerId,
    executionSpec,
  );
  if (inspected?.State?.Running === true || inspected?.State?.Status !== "created") {
    throw new Error("Terminal-Bench verifier was not freshly created for this evaluation");
  }
}

function completedTerminalBenchVerifierState(
  inspected,
  context,
  verifierId,
  expectedContainerId,
  executionSpec,
) {
  assertTerminalBenchVerifierBinding(
    inspected,
    context,
    verifierId,
    expectedContainerId,
    executionSpec,
  );
  const state = inspected?.State ?? {};
  const exitCode = Number(state.ExitCode);
  const stateError = cleanText(state.Error);
  return {
    clean:
      state.Running !== true
      && state.Status === "exited"
      && Number.isInteger(exitCode)
      && state.OOMKilled !== true
      && stateError === undefined,
    exitCode,
    running: state.Running === true,
    oomKilled: state.OOMKilled === true,
    stateError: stateError ?? null,
    status: state.Status,
  };
}

function taskMaterialBinding(task, material) {
  const terminalBench = task.terminalBench;
  const evaluator = isRecord(task.evaluator) ? task.evaluator : undefined;
  const binding = {};
  for (const field of [
    "contentSha256",
    "materialSnapshotSha256",
    "testsSnapshotSha256",
  ]) {
    const declared = requiredSha256(
      terminalBench[field],
      `task.terminalBench.${field}`,
    );
    if (declared !== material[field]) {
      throw new Error(
        `Terminal-Bench task material drifted from its declared ${field}: ${material.taskName}`,
      );
    }
    if (evaluator !== undefined && evaluator[field] !== undefined) {
      const evaluatorHash = requiredSha256(
        evaluator[field],
        `task.evaluator.${field}`,
      );
      if (evaluatorHash !== declared) {
        throw new Error(
          `Terminal-Bench task evaluator and terminalBench disagree on ${field}`,
        );
      }
    }
    binding[field] = declared;
  }
  return binding;
}

function frozenRuntimeBinding(task, material) {
  const terminalBench = task.terminalBench;
  const value = terminalBench.frozenRuntime;
  const authorization = AUTHORIZED_FINAL50_TASKS.get(task);
  const declaredImage = requiredImageReference(
    terminalBench.dockerImage,
    "task.terminalBench.dockerImage",
  );
  if (value === undefined) {
    if (authorization !== undefined) {
      throw new Error(
        "Terminal-Bench authorized Final-50 task lost its frozen runtime binding",
      );
    }
    if (declaredImage !== material.toml.dockerImage) {
      throw new Error(
        `Terminal-Bench legacy TUI task and task.toml disagree on docker_image: ${material.taskName}`,
      );
    }
    return {
      mode: LEGACY_TUI_RUNTIME_MODE,
      dockerImage: declaredImage,
      originalImageReference: declaredImage,
      manifestDigest: null,
      platform: { os: "linux", architecture: "amd64", variant: null },
    };
  }

  if (authorization === undefined) {
    throw new Error(
      "Terminal-Bench frozen runtime requires authorization from the complete signed Final-50 freeze",
    );
  }
  if (
    taskExecutionFingerprint(task)
    !== authorization.taskFingerprintSha256
  ) {
    throw new Error(
      "Terminal-Bench authorized Final-50 task changed after authorization",
    );
  }
  if (
    sha256Hex(EXECUTING_ENVIRONMENT_BYTES)
    !== authorization.evaluatorImplementationSha256
  ) {
    throw new Error(
      "Terminal-Bench executing evaluator changed after Final-50 authorization",
    );
  }
  exactObjectKeys(value, FROZEN_RUNTIME_KEYS, "task.terminalBench.frozenRuntime");
  const originalImageReference = requiredImageReference(
    value.originalImageReference,
    "task.terminalBench.frozenRuntime.originalImageReference",
  );
  if (originalImageReference !== material.toml.dockerImage
    || declaredImage !== originalImageReference) {
    throw new Error(
      `Terminal-Bench frozen original image does not match task.toml: ${material.taskName}`,
    );
  }
  const manifestDigest = cleanText(value.manifestDigest);
  if (manifestDigest === undefined || !OCI_MANIFEST_DIGEST.test(manifestDigest)) {
    throw new Error(
      "Terminal-Bench task.terminalBench.frozenRuntime.manifestDigest "
        + "must be sha256:<64hex>",
    );
  }
  const dockerImage = requiredImageReference(
    value.dockerImage,
    "task.terminalBench.frozenRuntime.dockerImage",
  );
  const expectedImage = digestQualifiedImageReference(
    originalImageReference,
    manifestDigest,
    "task.terminalBench.frozenRuntime.originalImageReference",
  );
  if (dockerImage !== expectedImage) {
    throw new Error(
      "Terminal-Bench frozen dockerImage must be the exact digest-qualified "
        + "original image reference",
    );
  }
  const platform = exactLinuxAmd64Platform(
    value.platform,
    "task.terminalBench.frozenRuntime.platform",
  );
  return {
    mode: FINAL50_FROZEN_RUNTIME_MODE,
    dockerImage,
    originalImageReference,
    manifestDigest,
    platform,
  };
}

function assertFinal50TaskMaterialContract(task, material) {
  if (AUTHORIZED_FINAL50_TASKS.get(task) === undefined) return;
  const terminalBench = task.terminalBench;
  const evaluator = task.evaluator;
  const exactBindings = [
    ["cpus", material.toml.cpus, terminalBench.cpus],
    ["memoryMb", material.toml.memoryMb, terminalBench.memoryMb],
    ["storageMb", material.toml.storageMb, terminalBench.storageMb],
    ["allowInternet", material.toml.allowInternet, terminalBench.allowInternet],
    ["agentTimeoutSec", material.toml.agentTimeoutSec,
      terminalBench.agentTimeoutSec],
    ["verifierTimeoutSec", material.toml.verifierTimeoutSec,
      terminalBench.verifierTimeoutSec],
    ["difficulty", material.toml.difficulty, terminalBench.difficulty],
    ["category", material.toml.category, terminalBench.category],
  ];
  for (const [field, observed, signed] of exactBindings) {
    if (!Object.is(observed, signed)) {
      throw new Error(
        `Terminal-Bench signed ${field} does not match captured task.toml`,
      );
    }
  }
  if (canonicalJson(material.toml.tags) !== canonicalJson(terminalBench.tags)) {
    throw new Error(
      "Terminal-Bench signed tags do not match captured task.toml",
    );
  }
  if (material.toml.gpus !== 0) {
    throw new Error(
      "Terminal-Bench Final-50 tasks must not request unsigned GPU resources",
    );
  }
  if (
    task.timeout !== Math.ceil(terminalBench.agentTimeoutSec * 1000)
    || evaluator?.verifierTimeoutSec !== terminalBench.verifierTimeoutSec
  ) {
    throw new Error(
      "Terminal-Bench signed timeout bindings disagree with the executing task",
    );
  }
  if (task.sourcePrompt !== material.instruction.trim()) {
    throw new Error(
      "Terminal-Bench signed prompt does not match captured instruction.md",
    );
  }
}

function privateTaskMaterialSnapshot(material) {
  const tests = material.capturedFiles
    .filter(({ path }) => path.startsWith("tests/"))
    .map((file) => Object.freeze({
      path: file.path,
      type: file.type,
      mode: file.mode,
      size: file.size,
      sha256: file.sha256,
      bytes: Buffer.from(file.bytes),
    }));
  const testsSnapshotSha256 = materialIdentityDigest(
    "terminal-bench-2.1/tests-snapshot/v1",
    tests,
  );
  if (testsSnapshotSha256 !== material.testsSnapshotSha256) {
    throw new Error(
      "Terminal-Bench private verifier bytes do not match their captured digest",
    );
  }
  return Object.freeze({
    materialSnapshotSha256: material.materialSnapshotSha256,
    testsSnapshotSha256,
    tests: Object.freeze(tests),
  });
}

function makeTerminalBenchEnvironmentPlanInternal(task, workspace, options) {
  if (!isTerminalBenchTask(task)) return null;
  const taskDir = options.taskDir ?? resolveTerminalBenchTaskDir(task, options.env ?? process.env);
  const material = readTerminalBenchTaskMaterial(taskDir);
  const materialBinding = taskMaterialBinding(task, material);
  const runtimeBinding = frozenRuntimeBinding(task, material);
  assertFinal50TaskMaterialContract(task, material);
  const nonce = cleanText(options.nonce) ?? randomUUID();
  const taskId = cleanText(task.id) ?? `terminal-bench-2-1-${material.taskName}`;
  const leaseId = terminalBenchContainerName(material.taskName, nonce);
  const plan = {
    kind: TERMINAL_BENCH_ENVIRONMENT_KIND,
    datasetVersion: TERMINAL_BENCH_DATASET_VERSION,
    taskId,
    taskName: material.taskName,
    nonce,
    leaseId,
    labels: terminalBenchLeaseLabels({ taskId, nonce, leaseId }),
    image: runtimeBinding.dockerImage,
    runtimeBinding,
    toml: material.toml,
    material: {
      ...materialBinding,
      testFileCount: material.testFiles.length,
      hasSolution: material.hasSolution,
    },
    paths: {
      workspace: resolve(workspace),
      taskDir: material.taskDir,
      containerAppDir: "/app",
      containerTestsDir: CONTAINER_TESTS_DIR,
      containerRewardPath: CONTAINER_REWARD_PATH,
    },
  };
  PLANNED_CONTEXTS.set(plan, Object.freeze({
    task,
    taskFingerprintSha256: taskExecutionFingerprint(task),
    final50Authorization: AUTHORIZED_FINAL50_TASKS.get(task),
    privateTaskMaterial: privateTaskMaterialSnapshot(material),
  }));
  return plan;
}

export function makeTerminalBenchEnvironmentPlan(task, workspace, options = {}) {
  return makeTerminalBenchEnvironmentPlanInternal(
    task,
    workspace,
    snapshotTerminalBenchOptions(options),
  );
}

function leaseRunArgs(plan, workdir, imageId) {
  const args = [
    "run",
    "--detach",
    "--name",
    plan.leaseId,
    "--platform",
    dockerPlatform(plan.runtimeBinding.platform),
    "--init",
  ];
  for (const [key, value] of Object.entries(plan.labels)) args.push("--label", `${key}=${value}`);
  if (plan.toml.cpus !== null) args.push("--cpus", String(plan.toml.cpus));
  if (plan.toml.memoryMb !== null) args.push("--memory", `${plan.toml.memoryMb}m`);
  args.push("--pids-limit", "2048");
  args.push("--security-opt", "no-new-privileges");
  args.push("--network", plan.toml.allowInternet ? "bridge" : "none");
  args.push("-v", `${plan.paths.workspace}:${workdir}`);
  args.push("-w", workdir);
  args.push("--entrypoint", "/bin/sh");
  args.push(imageId, "-c", "sleep infinity");
  return args;
}

/**
 * Provision the TB2.1 lease: verify the prebuilt image, seed the host
 * workspace from the image's working directory, then start a nonce-labelled
 * keepalive container with that workspace bind-mounted back at the same path.
 * The agent edits the workspace; the verifier sees those edits live in-container.
 * Mirrors provisionSWEbenchEnvironment's contract: always returns a context,
 * with status "ready" | "failed" | "dry-run".
 */
export function provisionTerminalBenchEnvironment(task, workspace, options = {}) {
  if (!isTerminalBenchTask(task)) return null;
  const commandLog = [];
  let runOptions;
  let plan;
  let plannedBinding;
  try {
    runOptions = snapshotTerminalBenchOptions(options);
    plan = makeTerminalBenchEnvironmentPlanInternal(
      task,
      workspace,
      runOptions,
    );
    plannedBinding = PLANNED_CONTEXTS.get(plan);
    if (!isRecord(plannedBinding)) {
      throw new Error("Terminal-Bench plan has no private execution binding");
    }
  } catch (error) {
    return {
      kind: TERMINAL_BENCH_ENVIRONMENT_KIND,
      datasetVersion: TERMINAL_BENCH_DATASET_VERSION,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      commandLog,
    };
  }
  const context = { ...plan, status: runOptions.dryRun === true ? "dry-run" : "provisioning", commandLog, createdAt: new Date().toISOString() };
  if (runOptions.dryRun === true) return context;

  try {
    assertFinal50ExecutionPrerequisites(task, plan, runOptions);
  } catch (error) {
    context.status = "failed";
    context.error = error instanceof Error ? error.message : String(error);
    return context;
  }
  const docker = dockerRunner(runOptions);
  let seedContainer;
  let seedCreateAttempted = false;
  let seedExpectedImageId;
  let workspaceHandle;
  try {
    workspaceHandle = prepareFreshWorkspace(plan.paths.workspace);
    let inspectedImage = inspectOne(docker, commandLog, plan.image, { allowMissing: true });
    if (inspectedImage === undefined) {
      if (runOptions.pull !== true) {
        throw new Error(`Terminal-Bench image is not available locally (set options.pull to fetch): ${plan.image}`);
      }
      dockerCommand(docker, commandLog, [
        "pull",
        "--platform",
        dockerPlatform(plan.runtimeBinding.platform),
        plan.image,
      ], { timeout: 30 * 60_000 });
      inspectedImage = inspectOne(docker, commandLog, plan.image);
    }
    const image = imagePinRecord(
      plan.image,
      inspectedImage,
      plan.runtimeBinding,
    );
    const workdir = image.workdir;

    // Seed the workspace with the image's task files so the bind mount does not
    // shadow them; docker cp preserves modes, which the tests may rely on.
    seedContainer = `${plan.leaseId}-seed`;
    seedExpectedImageId = image.imageId;
    const seedArgs = [
      "create",
      "--platform",
      dockerPlatform(plan.runtimeBinding.platform),
      "--name",
      seedContainer,
    ];
    for (const [key, value] of Object.entries(
      seedLabels(plan, seedContainer),
    )) {
      seedArgs.push("--label", `${key}=${value}`);
    }
    seedArgs.push(image.imageId);
    seedCreateAttempted = true;
    dockerCommand(docker, commandLog, seedArgs);
    const inspectedSeed = inspectOne(docker, commandLog, seedContainer);
    const seedContainerId = assertOwnedTerminalBenchSeed(
      inspectedSeed,
      plan,
      seedContainer,
      image.imageId,
    );
    dockerCommand(docker, commandLog, ["cp", `${seedContainerId}:${workdir}/.`, plan.paths.workspace]);
    dockerCommand(docker, commandLog, ["rm", "--force", seedContainerId]);
    if (
      inspectOne(docker, commandLog, seedContainerId, { allowMissing: true })
      !== undefined
    ) {
      throw new Error(
        "Docker reported seed removal but the exact container remains",
      );
    }
    seedContainer = undefined;

    dockerCommand(
      docker,
      commandLog,
      leaseRunArgs(plan, workdir, image.imageId),
      { timeout: 5 * 60_000 },
    );
    const expected = { taskId: plan.taskId, nonce: plan.nonce, leaseId: plan.leaseId };
    // Oracle material is copied only after the agent finishes. Remove any
    // image-baked leftovers before the model is allowed to attach to the lease.
    dockerCommand(docker, commandLog, [
      "exec",
      plan.leaseId,
      "/bin/sh",
      "-c",
      `rm -rf ${CONTAINER_TESTS_DIR} /solution ${CONTAINER_GOLD_DIR} ${CONTAINER_VERIFIER_LOG_DIR}`,
    ], { timeout: 30_000 });
    let healthy = false;
    let detail = "not started";
    for (let attempt = 0; attempt < (runOptions.healthAttempts ?? 10); attempt += 1) {
      const inspected = inspectOne(docker, commandLog, plan.leaseId, { allowMissing: true });
      if (inspected !== undefined && inspected?.State?.Running === true) {
        assertOwnedTerminalBenchContainer(inspected, expected);
        const probe = dockerCommand(docker, commandLog, [
          "exec", plan.leaseId, "/bin/sh", "-c", `test -d ${workdir}`,
        ], { allowFailure: true, timeout: 30_000 });
        if (probe.status === 0) {
          context.lease = {
            leaseId: plan.leaseId,
            nonce: plan.nonce,
            containerId: cleanText(inspected.Id),
            createdAt: cleanText(inspected.Created) ?? context.createdAt,
            network: plan.toml.allowInternet ? "bridge" : "none",
          };
          healthy = true;
          break;
        }
        detail = cleanText(probe.stderr) ?? "workdir probe failed";
      } else {
        detail = inspected === undefined ? "container missing" : `state ${inspected?.State?.Status}`;
      }
      spawnSync("sleep", ["1"]);
    }
    if (!healthy) throw new Error(`Terminal-Bench lease did not pass its health gate: ${detail}`);

    context.image = image;
    context.paths = { ...plan.paths, containerAppDir: workdir };
    context.status = "ready";
    sameOwnedDirectory(
      context.paths.workspace,
      workspaceHandle.identity,
      "workspace",
    );
    sealProvisionedContext(
      task,
      context,
      workspaceHandle,
      plannedBinding,
    );
    return context;
  } catch (error) {
    const cleanupErrors = [];
    if (
      workspaceHandle !== undefined
      && PROVISIONED_WORKSPACE_ANCHORS.get(context) === undefined
    ) {
      try {
        closeSync(workspaceHandle.anchor.descriptor);
      } catch (cleanupError) {
        cleanupErrors.push(
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError),
        );
      }
    }
    if (seedCreateAttempted && seedContainer !== undefined) {
      try {
        const inspectedSeed = inspectOne(
          docker,
          commandLog,
          seedContainer,
          { allowMissing: true },
        );
        if (inspectedSeed !== undefined) {
          const seedContainerId = assertOwnedTerminalBenchSeed(
            inspectedSeed,
            plan,
            seedContainer,
            seedExpectedImageId,
          );
          const cleanup = dockerCommand(
            docker,
            commandLog,
            ["rm", "--force", seedContainerId],
            { allowFailure: true },
          );
          if (cleanup.status !== 0 || cleanup.error !== undefined) {
            throw new Error(
              cleanup.error?.message
                ?? cleanText(cleanup.stderr)
                ?? `seed cleanup exit ${cleanup.status}`,
            );
          }
          if (
            inspectOne(
              docker,
              commandLog,
              seedContainerId,
              { allowMissing: true },
            ) !== undefined
          ) {
            throw new Error(
              "Docker reported seed cleanup but the exact container remains",
            );
          }
        }
      } catch (cleanupError) {
        cleanupErrors.push(
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError),
        );
      }
    }
    const destroyed = destroyTerminalBenchEnvironment(
      {
        ...context,
        lease: context.lease ?? { leaseId: plan.leaseId, nonce: plan.nonce },
      },
      runOptions,
    );
    if (destroyed.ok !== true) {
      cleanupErrors.push(
        destroyed.error ?? "lease cleanup did not confirm success",
      );
    }
    context.status = "failed";
    context.error = [
      error instanceof Error ? error.message : String(error),
      ...(cleanupErrors.length > 0
        ? [`cleanup failed: ${cleanupErrors.join("; ")}`]
        : []),
    ].join("; ");
    return context;
  }
}

export function terminalBenchFixtureInstructions(context) {
  const appDir = context?.paths?.containerAppDir ?? "/app";
  const networkInstruction = context?.toml?.allowInternet === true
    ? "This task allows internet access, so you may install missing packages or retrieve public dependencies when necessary."
    : "This task does not allow internet access; solve it with the files and tools already available in the task container.";
  return [
    "This is an isolated Terminal-Bench task environment.",
    `The task container's working directory ${appDir} is your workspace root: any path the task gives under ${appDir} maps to the same workspace-relative path (for example ${appDir}/answer.txt is answer.txt in your workspace).`,
    "Create every artifact the task requests at its exact requested path and verify file contents before answering.",
    networkInstruction,
    "There is no operator present; work autonomously and do not ask questions.",
  ].join(" ");
}

function verifierEvidence(run, reward, extra = {}) {
  return {
    rewardObserved: reward ?? null,
    rewardPath: CONTAINER_REWARD_PATH,
    verifierExitStatus: run?.status ?? null,
    verifierSignal: run?.signal ?? null,
    stdoutPreview: String(run?.stdout ?? "").slice(-4000),
    stderrPreview: String(run?.stderr ?? "").slice(-4000),
    ...extra,
  };
}

function failedEvaluation(error, extra = {}) {
  return {
    kind: TERMINAL_BENCH_TESTS_KIND,
    required: true,
    pass: false,
    error,
    ...extra,
  };
}

/**
 * Run the official TB2.1 verifier in a fresh container from the immutable task
 * image. The exact agent lease is stopped and re-inspected first, then the
 * candidate workspace and private tests are mounted read-only. A one-use host
 * log directory holds the reward. Pass requires the official reward artifact
 * (/logs/verifier/reward.txt == "1") and a clean verifier exit.
 */
export function evaluateTerminalBenchTask(task, context, options = {}) {
  if (!isTerminalBenchTask(task)) return undefined;
  if (context?.status !== "ready" || cleanText(context?.lease?.leaseId) === undefined) {
    return failedEvaluation("isolated Terminal-Bench environment was not ready for post-agent evaluation");
  }
  let runOptions;
  let docker;
  try {
    runOptions = snapshotTerminalBenchOptions(options);
    assertTaskContextBinding(task, context, runOptions);
    assertFinal50ExecutionPrerequisites(task, context, runOptions);
    docker = dockerRunner(runOptions);
  } catch (error) {
    return failedEvaluation(
      error instanceof Error ? error.message : String(error),
    );
  }
  const log = [];
  const lease = context.lease.leaseId;
  const verifierId = verifierContainerName(lease);
  let verifierContainerId;
  let verifierExecution;
  let verifierLogDir;
  let verifierLogIdentity;
  let verifierTestsDir;
  let verifierCreateAttempted = false;
  let result;
  let cleanupError;
  try {
    const inspected = inspectOne(docker, log, lease);
    const leaseContainerId = stopBoundTerminalBenchLease(
      docker,
      log,
      context,
      inspected,
    );

    const image = verifiedImageBinding(context);
    const inspectedImage = inspectOne(docker, log, image.imageId);
    assertImageBinding(inspectedImage, image.imageId, "verifier source");

    verifierLogDir = createVerifierLogDirectory(context, runOptions);
    verifierLogIdentity = ownedDirectoryIdentity(
      verifierLogDir,
      "verifier reward directory",
      { privateMode: true },
    );
    verifierTestsDir = createVerifierTestsDirectory(context, runOptions);
    assertVerifierTestsSnapshot(context, verifierTestsDir);
    const mounts = verifierMounts(
      context,
      verifierLogDir,
      verifierTestsDir,
    );
    verifierExecution = verifierExecutionSpec(context, mounts);
    const args = [
      "create",
      "--name", verifierId,
      "--platform", dockerPlatform(context.runtimeBinding.platform),
      "--pids-limit", "2048",
      "--security-opt", "no-new-privileges",
      "--cap-drop", "ALL",
      "--runtime", "runc",
      "--network", context.toml.allowInternet ? "bridge" : "none",
    ];
    if (context.toml.cpus !== null) args.push("--cpus", String(context.toml.cpus));
    if (context.toml.memoryMb !== null) {
      args.push("--memory", `${context.toml.memoryMb}m`);
    }
    for (const [key, value] of Object.entries(verifierLabels(context, verifierId))) args.push("--label", `${key}=${value}`);
    for (const mount of mounts) args.push("--mount", dockerBindMount(mount));
    args.push(
      "--workdir", context.paths.containerAppDir,
      "--entrypoint", "/bin/bash",
      image.imageId,
      `${CONTAINER_TESTS_DIR}/test.sh`,
    );
    verifierCreateAttempted = true;
    const createRun = dockerCommand(
      docker,
      log,
      args,
      { timeout: 60_000 },
    );
    verifierContainerId = cleanText(createRun.stdout);
    if (verifierContainerId === undefined) {
      throw new Error(
        "Terminal-Bench verifier creation returned no container id",
      );
    }

    const verifier = inspectOne(docker, log, verifierContainerId);
    assertOwnedTerminalBenchVerifier(
      verifier,
      context,
      verifierId,
      verifierContainerId,
      verifierExecution,
    );

    const timeoutMs = Math.ceil(context.toml.verifierTimeoutSec * 1000) + VERIFIER_TIMEOUT_MARGIN_MS;
    const startedAt = Date.now();
    const run = dockerCommand(
      docker,
      log,
      ["start", "--attach", verifierContainerId],
      { allowFailure: true, timeout: timeoutMs },
    );
    const durationMs = Date.now() - startedAt;
    const completedVerifier = completedTerminalBenchVerifierState(
      inspectOne(docker, log, verifierContainerId),
      context,
      verifierId,
      verifierContainerId,
      verifierExecution,
    );
    assertVerifierTestsSnapshot(context, verifierTestsDir);

    let reward;
    let rewardError;
    try {
      reward = cleanText(
        readStableRewardArtifact(verifierLogDir, verifierLogIdentity),
      );
    } catch (error) {
      rewardError = error instanceof Error ? error.message : String(error);
    }
    const timedOut = run.error !== undefined && /ETIMEDOUT|timed?.?out/iu.test(String(run.error.message ?? ""));
    const cleanVerifierCompletion = run.status === 0
      && run.signal === null
      && run.error === undefined
      && !timedOut
      && completedVerifier.clean
      && completedVerifier.exitCode === 0;
    result = {
      kind: TERMINAL_BENCH_TESTS_KIND,
      required: true,
      pass: reward === "1" && cleanVerifierCompletion,
      evidence: verifierEvidence(run, reward ?? null, {
        rewardBasedGrading: true,
        cleanVerifierCompletion,
        timedOut,
        durationMs,
        verifierState: completedVerifier.status,
        verifierStateClean: completedVerifier.clean,
        verifierStateRunning: completedVerifier.running,
        verifierStateExitCode: completedVerifier.exitCode,
        verifierOomKilled: completedVerifier.oomKilled,
        verifierStateError: completedVerifier.stateError,
        container: verifierContainerId,
        taskLeaseContainer: leaseContainerId,
        image: context.image?.digest ?? context.image?.reference ?? context.image ?? null,
        contentSha256: context.material?.contentSha256 ?? null,
        materialSnapshotSha256:
          context.material?.materialSnapshotSha256 ?? null,
        testsSnapshotSha256:
          context.material?.testsSnapshotSha256 ?? null,
        ...(reward === undefined ? { rewardError: rewardError ?? "reward artifact missing" } : {}),
      }),
      source: `terminal-bench 2.1 official tests/test.sh reward artifact in a fresh verifier container for ${context.taskName}`,
    };
  } catch (error) {
    result = failedEvaluation(error instanceof Error ? error.message : String(error));
  } finally {
    if (verifierCreateAttempted) {
      try {
        const inspected = inspectOne(
          docker,
          log,
          verifierContainerId ?? verifierId,
          { allowMissing: true },
        );
        if (inspected !== undefined) {
          const mounts = verifierLogDir !== undefined
            && verifierTestsDir !== undefined
            ? verifierMounts(context, verifierLogDir, verifierTestsDir)
            : [];
          const cleanupExecution = verifierExecution
            ?? verifierExecutionSpec(context, mounts);
          assertTerminalBenchVerifierBinding(
            inspected,
            context,
            verifierId,
            verifierContainerId,
            cleanupExecution,
          );
          const containerId = cleanText(inspected.Id);
          const cleanup = dockerCommand(
            docker,
            log,
            ["rm", "--force", containerId],
            { allowFailure: true, timeout: 60_000 },
          );
          if (cleanup.status !== 0 || cleanup.error !== undefined) {
            throw new Error(
              cleanup.error?.message
                ?? cleanText(cleanup.stderr)
                ?? `exit ${cleanup.status}`,
            );
          }
          if (
            inspectOne(docker, log, containerId, { allowMissing: true })
            !== undefined
          ) {
            throw new Error(
              "Docker reported verifier removal but the exact container remains",
            );
          }
        }
      } catch (error) {
        cleanupError =
          error instanceof Error ? error.message : String(error);
      }
    }
    if (verifierLogDir !== undefined) {
      try {
        rmSync(verifierLogDir, { recursive: true, force: true });
      } catch (error) {
        cleanupError ??= error instanceof Error ? error.message : String(error);
      }
    }
    if (verifierTestsDir !== undefined) {
      try {
        removePrivateDirectory(verifierTestsDir);
      } catch (error) {
        cleanupError ??= error instanceof Error ? error.message : String(error);
      }
    }
  }
  if (cleanupError !== undefined) {
    return failedEvaluation(`Terminal-Bench verifier cleanup failed: ${cleanupError}`, {
      evidence: result?.evidence,
    });
  }
  return result;
}

/**
 * Flag-gated gold self-check for corpus validation only: run the official
 * solution inside the lease, then grade with the official verifier. Never used
 * in agent runs; the returned receipt carries statuses only, never solution
 * content.
 */
export function runTerminalBenchGoldCheck(task, context, options = {}) {
  const runOptions = snapshotTerminalBenchOptions(options);
  if (AUTHORIZED_FINAL50_TASKS.get(task) !== undefined) {
    throw new Error(
      "Terminal-Bench gold solutions are forbidden in Final-50 execution",
    );
  }
  const env = runOptions.env ?? process.env;
  if (runOptions.confirmGold !== true && env[TERMINAL_BENCH_GOLD_ENV] !== "1") {
    throw new Error(`Terminal-Bench gold self-check is gated: pass confirmGold or set ${TERMINAL_BENCH_GOLD_ENV}=1`);
  }
  if (!isTerminalBenchTask(task) || context?.status !== "ready") {
    throw new Error("Terminal-Bench gold self-check requires a ready environment");
  }
  assertTaskContextBinding(task, context, runOptions);
  assertFinal50ExecutionPrerequisites(task, context, runOptions);
  const solutionDir = resolve(context.paths.taskDir, "solution");
  if (!existsSync(resolve(solutionDir, "solve.sh"))) {
    throw new Error(`Terminal-Bench task has no solution/solve.sh: ${context.taskName}`);
  }
  const docker = dockerRunner(runOptions);
  const log = [];
  const lease = context.lease.leaseId;
  const inspected = inspectOne(docker, log, lease);
  assertOwnedTerminalBenchContainer(inspected, { taskId: context.taskId, nonce: context.nonce, leaseId: lease });

  dockerCommand(docker, log, [
    "exec", lease, "/bin/sh", "-c", `rm -rf ${CONTAINER_GOLD_DIR} && mkdir -p ${CONTAINER_GOLD_DIR}`,
  ], { timeout: 60_000 });
  dockerCommand(docker, log, ["cp", `${solutionDir}/.`, `${lease}:${CONTAINER_GOLD_DIR}`]);
  const solveRun = dockerCommand(docker, log, [
    "exec", "--workdir", context.paths.containerAppDir, lease, "bash", `${CONTAINER_GOLD_DIR}/solve.sh`,
  ], { allowFailure: true, timeout: Math.ceil(context.toml.agentTimeoutSec * 1000) + VERIFIER_TIMEOUT_MARGIN_MS });
  dockerCommand(docker, log, [
    "exec", lease, "rm", "-rf", CONTAINER_GOLD_DIR,
  ], { allowFailure: true, timeout: 60_000 });

  const oracle = evaluateTerminalBenchTask(task, context, runOptions);
  return {
    kind: TERMINAL_BENCH_GOLD_CHECK_KIND,
    taskName: context.taskName,
    image: context.image?.digest ?? context.image?.reference ?? null,
    solveExitStatus: solveRun.status,
    solveSignal: solveRun.signal,
    solveError: solveRun.error?.message,
    oracle,
    pass: oracle?.pass === true,
  };
}

export function destroyTerminalBenchEnvironment(context, options = {}) {
  if (context === null || context === undefined) return { ok: true, skipped: true };
  const leaseId = cleanText(context.lease?.leaseId) ?? cleanText(context.leaseId);
  let runOptions;
  try {
    runOptions = snapshotTerminalBenchOptions(options);
    if (
      PROVISIONED_CONTEXTS.get(context)?.final50Authorization !== undefined
      && hasInjectedDockerRunner(runOptions)
    ) {
      throw new Error(
        "Final-50 Terminal-Bench cleanup forbids caller-injected Docker runners",
      );
    }
  } catch (error) {
    return {
      ok: false,
      leaseId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (leaseId === undefined) {
    try {
      releaseWorkspaceAnchor(context);
      return { ok: true, skipped: true };
    } catch (error) {
      return {
        ok: false,
        error: `workspace anchor cleanup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
  const docker = dockerRunner(runOptions);
  const log = [];
  let result;
  try {
    const inspected = inspectOne(docker, log, leaseId, { allowMissing: true });
    if (inspected === undefined) {
      result = { ok: true, missing: true, leaseId };
    } else {
      const id = assertOwnedTerminalBenchContainer(inspected, {
        taskId: context.taskId,
        nonce: context.nonce ?? context.lease?.nonce,
        leaseId,
      });
      dockerCommand(docker, log, ["rm", "--force", id]);
      const remaining = inspectOne(docker, log, id, { allowMissing: true });
      if (remaining !== undefined) {
        throw new Error(
          `Docker reported removal but lease container ${id} still exists`,
        );
      }
      result = {
        ok: true,
        leaseId,
        destroyedAt: new Date().toISOString(),
      };
    }
  } catch (error) {
    return {
      ok: false,
      leaseId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    releaseWorkspaceAnchor(context);
    return result;
  } catch (error) {
    return {
      ok: false,
      leaseId,
      runtimeCleanup: result,
      error: `workspace anchor cleanup failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

export function publicTerminalBenchLeaseReceipt(context) {
  if (context === null || context === undefined) return undefined;
  return {
    kind: "omega-tui-sim-terminal-bench-lease-attestation/v1",
    datasetVersion: TERMINAL_BENCH_DATASET_VERSION,
    taskId: context.taskId,
    taskName: context.taskName,
    leaseId: context.lease?.leaseId ?? context.leaseId ?? null,
    image: context.image?.digest ?? context.image?.reference ?? context.image ?? null,
    imagePinnedBy: context.image?.pinnedBy ?? null,
    runtimeBindingMode: context.runtimeBinding?.mode ?? null,
    manifestDigest: context.runtimeBinding?.manifestDigest ?? null,
    platform: context.runtimeBinding?.platform ?? null,
    contentSha256: context.material?.contentSha256 ?? null,
    materialSnapshotSha256:
      context.material?.materialSnapshotSha256 ?? null,
    testsSnapshotSha256: context.material?.testsSnapshotSha256 ?? null,
    createdAt: context.lease?.createdAt ?? context.createdAt ?? null,
    status: context.status,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const gold = args.includes("--gold");
  const keep = args.includes("--keep");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const [taskDir, workspace] = positional;
  if (taskDir === undefined || workspace === undefined) {
    console.error("usage: node terminal-bench-environment.mjs <taskDir> <workspace> [--gold] [--keep]");
    process.exit(2);
  }
  const material = readTerminalBenchTaskMaterial(taskDir);
  const materialIdentity = {
    contentSha256: material.contentSha256,
    materialSnapshotSha256: material.materialSnapshotSha256,
    testsSnapshotSha256: material.testsSnapshotSha256,
  };
  const task = {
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
    },
  };
  const context = provisionTerminalBenchEnvironment(task, workspace, { taskDir: resolve(taskDir) });
  const output = { environment: publicTerminalBenchLeaseReceipt(context), status: context.status, error: context.error };
  try {
    if (context.status === "ready" && gold) {
      output.goldCheck = runTerminalBenchGoldCheck(task, context, { confirmGold: true, taskDir: resolve(taskDir) });
    }
  } finally {
    if (!keep) output.cleanup = destroyTerminalBenchEnvironment(context);
  }
  console.log(JSON.stringify(output, null, 2));
  if (context.status !== "ready" || (gold && output.goldCheck?.pass !== true)) process.exitCode = 1;
}
