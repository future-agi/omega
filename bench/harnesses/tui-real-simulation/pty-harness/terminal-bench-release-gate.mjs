// Release-safe, no-spend-by-default Terminal-Bench 2.1 campaign gate.
//
// This intentionally drives batch-drive.mjs directly. That is the real PTY/TUI
// runner and it invokes the official Terminal-Bench verifier; no generic
// campaign, fixture, or resume path is accepted here.
import { spawnSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  closeSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  materialTaskEvidenceFingerprints,
} from "./corpus-task-fingerprint.mjs";
import {
  CAMPAIGN_TASK_STATE_KIND,
  TERMINAL_BENCH_RELEASE_OAUTH_WITNESS_KIND,
  TERMINAL_BENCH_RELEASE_RUNTIME_LIMITS_WITNESS_KIND,
  TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_ENV,
  TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND,
  TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV,
  TERMINAL_BENCH_RELEASE_TASK_ID_ENV,
  validateTerminalBenchRuntimeLimitsWitness,
  validateTerminalBenchRuntimeRouteWitness,
  validateTerminalBenchReleaseModelSandboxProvenance,
  terminalBenchReleaseTaskBindingSha256,
  terminalBenchReleaseTaskRuntimeBinding,
  verifiedRawPtyEvidence,
} from "./batch-drive.mjs";
import {
  RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV,
  RELEASE_TASK_RUNTIME_IMAGE_ID_ENV,
  RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV,
  RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV,
  ensureModelIsolationAvailable,
  terminalBenchTaskContainerBindingSha256,
  terminalBenchTaskRuntimeBindingSha256,
} from "./model-isolation.mjs";
import {
  RELEASE_EFFORT,
  RELEASE_MODEL,
  assertReleaseConfiguration,
} from "./release-model-policy.mjs";
import {
  TERMINAL_BENCH_DATASET_VERSION,
  TERMINAL_BENCH_FAMILY,
  TERMINAL_BENCH_ROOT_ENV,
  TERMINAL_BENCH_TESTS_KIND,
  readTerminalBenchTaskMaterial,
} from "./terminal-bench-environment.mjs";
import {
  terminalBenchCorpusRecord,
} from "./terminal-bench-corpus.mjs";
import {
  REAL_TEN_TRIAL_CANDIDATE_IDS,
  TERMINAL_BENCH_CANONICAL_LOCK_SHA256,
  TERMINAL_BENCH_CANONICAL_RECORD_COUNT,
  loadCanonicalTerminalBenchSourceLock,
  verifyTerminalBenchSourceIntegrity,
} from "./terminal-bench-source-integrity.mjs";
import {
  TERMINAL_BENCH_RELEASE_IMAGE_LOCK_KIND,
  TERMINAL_BENCH_RELEASE_IMAGE_LOCK_PATH,
  TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256,
  bindTerminalBenchReleaseImages,
  loadTerminalBenchReleaseImageLock,
} from "./terminal-bench-release-image-lock.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(here, "..", "..", "..", "..");
const DEFAULT_BATCH_DRIVE_PATH = resolve(here, "batch-drive.mjs");
const DEFAULT_CLI_LAUNCHER_PATH = resolve(DEFAULT_REPO_ROOT, "packages", "cli", "dist", "index.js");
const RELEASE_GATE_KIND = "omega-terminal-bench-2-1-pty-release-gate/v1";
const RELEASE_RECEIPT_AUTHORITY_KIND = "omega-terminal-bench-release-authority/ed25519-v1";
const RELEASE_GOVERNANCE_KIND = "omega-terminal-bench-release-governance/v1";
const RELEASE_PRIVATE_EVIDENCE_KIND = "omega-terminal-bench-release-private-evidence/v1";
const RELEASE_TRUSTED_VERIFICATION_KIND = "omega-terminal-bench-trusted-receipt-verification/v1";
const RELEASE_SCHEMA_CHECK_KIND = "omega-terminal-bench-release-receipt-schema-check/v1";
const RELEASE_TASK_ATTESTATION_KIND = "omega-terminal-bench-2-1-pty-release-task-attestation/v1";
const RELEASE_GATE_ENV = "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE";
const RELEASE_UNBOUNDED_TURNS_ENV = "OMEGA_TB_MAX_TURNS";
const RELEASE_UNBOUNDED_TOOL_TIMEOUT_ENV = "OMEGA_TB_TOOL_TIMEOUT_MS";
const RELEASE_CLEAN_ENTRYPOINT_ENV = "OMEGA_TERMINAL_BENCH_RELEASE_CLEAN_ENTRYPOINT";
const RELEASE_OUTPUT_BOUNDARY_ENV = "OMEGA_TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY";
const RELEASE_CODEX_FORCE_HTTP1_ENV = "OMEGA_CODEX_FORCE_HTTP1";
const RELEASE_CODEX_FETCH_RETRIES_ENV = "OMEGA_CODEX_FETCH_RETRIES";
const RELEASE_TRANSPORT_RETRY_POLICY = "gate-forced fresh non-pooled HTTP/1; zero low-level fetch retries; controller retries only internally proven pre-dispatch failures with receipt-bound physical attempts";
const RELEASE_BUILDER_KIND = "omega-terminal-bench-release-builder/v1";
const RELEASE_PNPM_DEPLOY_STATE_KIND = "omega-terminal-bench-release-pnpm-deploy-state/v1";
const RELEASE_PNPM_DEPLOY_STATE_HANDLING = "capture-post-deploy-bytes-and-restore-pre-deploy-state";
const RELEASE_PNPM_WORKSPACE_STATE_PATH = "builder/source/node_modules/.pnpm-workspace-state.json";
const RELEASE_PNPM_WORKSPACE_STATE_OBSERVED_PATH = "builder/pnpm-workspace-state.after-deploy.json";
const RELEASE_PNPM_WORKSPACE_MATERIALIZATION_KIND =
  "omega-terminal-bench-release-pnpm-workspace-materialization/v1";
const RELEASE_PNPM_WORKSPACE_MATERIALIZATION_POLICY =
  "materialize-validated-omega-workspace-links-from-private-builder";
const RELEASE_AUTHORITY_PRIVATE_KEY = "terminal-bench-release-private-key.pem";
const RELEASE_AUTHORITY_PUBLIC_KEY = "terminal-bench-release-public-key.pem";
const RELEASE_AUTHORITY_GOVERNANCE_CANDIDATE = "terminal-bench-release-governance.candidate.json";
const RELEASE_GOVERNANCE_PATH = resolve(here, "terminal-bench-release-governance.json");
export const TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256 = "828fc0d6dc01ba3139263c99a861cab4ee6623630f63976479cdbb939ce193f8";
export const TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 = "fc31fed24a5cefbe913001dd9ff623bbdb8cf469f137e6bc873a8aeea05e07fc";
export const TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES = Object.freeze([
  "dirname",
  "docker",
  "dockerBuildx",
  "git",
  "node",
  "pnpm",
  "sed",
  "shell",
  "uname",
]);
const RELEASE_GOVERNANCE_SHA256 = TERMINAL_BENCH_RELEASE_GOVERNANCE_SHA256;
const RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 = TERMINAL_BENCH_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256;
const RELEASE_MODEL_SANDBOX_TAG = "omega-tui-sim-model-sandbox-amd64:fc31fed24a5cefbe";
const RELEASE_DOCKER_RUNTIME_KIND = "omega-terminal-bench-release-docker-runtime/v1";
const RELEASE_DOCKER_CONTEXT_NAME = "omega-terminal-bench-release";
const RELEASE_PRIVATE_DOCKER_EXECUTABLE_KIND =
  "omega-terminal-bench-release-private-docker-executable/v1";
const RELEASE_PRIVATE_DOCKER_EXECUTION_POLICY = "private-owner-only-byte-copy";
const RELEASE_SIGNATURE_DOMAIN = Buffer.from("omega-terminal-bench-release-receipt/v1\0", "utf8");
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const IMAGE_DIGEST = /(?:^|@)sha256:[a-f0-9]{64}$/u;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const SAFE_RELEASE_LABEL = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u;
const SAFE_PRIVATE_EVIDENCE_PATH = /^(?!.*(?:^|\/)\.\.(?:\/|$))[a-zA-Z0-9._/-]+$/u;
const API_KEY_FALLBACK_ENV = [
  "OPENAI_API_KEY",
  "OMEGA_OPENAI_API_KEY",
  "OMEGA_MODEL_API_KEY",
  "OMEGA_TB_API_KEY",
  "OMEGA_TB_API_KEY_ENV",
  "TUI_SIM_OPENAI_API_KEY",
];
const CREDENTIAL_OVERRIDE_ENV = [
  "OMEGA_TB_AUTH_MODE",
  "OMEGA_TB_OAUTH_TOKEN",
  "OMEGA_TB_OAUTH_ACCOUNT_ID",
  "OMEGA_TB_OAUTH_REFRESH",
  "OMEGA_CODE_WORKER_OAUTH_TOKEN",
  "OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID",
  "OMEGA_CODE_WORKER_OAUTH_REFRESH",
];
const CAP_ENV = [
  "OMEGA_CHAT_COST_BUDGET_USD",
  "OMEGA_COST_BUDGET_USD",
  "OMEGA_CHAT_TOKEN_BUDGET",
  "OMEGA_TOKEN_BUDGET",
  "OMEGA_CODE_WORKER_MAX_TOKENS",
];
const CHILD_RUNTIME_CAP_ENV = [
  "OMEGA_BROWSER_MAX_ACCESSIBILITY_SNAPSHOT_CHARS",
  "OMEGA_BROWSER_MAX_TEXT_PREVIEW_CHARS",
  "OMEGA_BROWSER_MAX_HTML_PREVIEW_CHARS",
];
const TURN_CAP_ENV = [
  "TUI_SIM_DYNAMIC_PROMPT_MAX_TURNS",
  "OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS",
  "OMEGA_TB_VERIFICATION_RETRY_MAX_TURNS",
];
const PROVIDER_DEADLINE_ENV = [
  "OMEGA_TB_LLM_CALL_TIMEOUT_MS",
  "OMEGA_CODE_WORKER_LLM_TIMEOUT_MS",
  "TUI_SIM_LLM_CALL_TIMEOUT_MS",
];
const MODEL_PROVIDER_SETUP_OVERRIDE_ENV = [
  "TUI_SIM_SETUP_COMMANDS",
  "TUI_SIM_BACKEND",
  "TUI_SIM_PROVIDER",
  "TUI_SIM_MODEL",
  "TUI_SIM_MODEL_RETRIES",
  "TUI_SIM_EFFORT",
  "TUI_SIM_USER_MODEL",
  "TUI_SIM_USER_EFFORT",
  "TUI_SIM_REQUIRED_MODEL",
  "TUI_SIM_REQUIRED_EFFORT",
  "TUI_SIM_MODEL_ISOLATION",
  "OMEGA_CHAT_LIVE",
  "OMEGA_PROVIDERS_FILE",
  "OMEGA_MODEL",
  "OMEGA_MODEL_PROVIDER_ID",
  "OMEGA_MODEL_BASE_URL",
  "OMEGA_OPENAI_MODEL",
  "OMEGA_ANTHROPIC_MODEL",
  "OPENAI_MODEL",
  "OPENAI_BASE_URL",
  "OMEGA_CODE_WORKER_MODEL",
  "OMEGA_CODE_WORKER_BASE_URL",
  "OMEGA_CODE_WORKER_AUTH_MODE",
  "OMEGA_CODE_WORKER_REASONING_EFFORT",
  "OMEGA_CODE_WORKER_TOKEN_FILE",
  "OMEGA_CODE_WORKER_ANTHROPIC_BETA",
  RELEASE_CODEX_FORCE_HTTP1_ENV,
  RELEASE_CODEX_FETCH_RETRIES_ENV,
  "TUI_SIM_CODEX_FETCH_RETRIES",
  "OMEGA_TB_VERTEX_TOKEN_FILE",
  "OMEGA_TB_ANTHROPIC_PROMPT_CACHING",
];
const RELEASE_RUNTIME_EVIDENCE_OUTPUT_ENV = [
  "TUI_SIM_RELEASE_RUNTIME_LIMITS_WITNESS_PATH",
  TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_ENV,
];
const RELEASE_PROCESS_INJECTION_ENV = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_REPL_EXTERNAL_MODULE",
  "NODE_REDIRECT_WARNINGS",
  "OPENSSL_CONF",
  "SSLKEYLOGFILE",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "SHELLOPTS",
  "BASHOPTS",
  "CDPATH",
  "GLOBIGNORE",
  "PROMPT_COMMAND",
  "IFS",
  "PYTHONHOME",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
  "PERL5LIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "NODE_AUTH_TOKEN",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
]);

function isReleaseProcessInjectionName(name) {
  const normalized = name.toLowerCase();
  const packageManagerConfigInjection = normalized.startsWith("npm_config_") &&
    /(?:userconfig|globalconfig|prefix|cache|registry|proxy|cafile|cert|key|node_options|script_shell|hooks|pnpmfile|ignore_scripts|unsafe_perm)$/u.test(normalized);
  return RELEASE_PROCESS_INJECTION_ENV.has(name) ||
    name.startsWith("LD_") ||
    name.startsWith("DYLD_") ||
    name.startsWith("GIT_") ||
    name.startsWith("DOCKER_") ||
    name.startsWith("BUILDX_") ||
    name.startsWith("COMPOSE_") ||
    name.startsWith("CONTAINER_") ||
    name.startsWith("BASH_FUNC_") ||
    packageManagerConfigInjection ||
    name.startsWith("PNPM_") ||
    name.startsWith("COREPACK_");
}

export function assertNoTerminalBenchReleaseProcessInjection(env = process.env) {
  const configured = Object.keys(env)
    .filter((name) => isReleaseProcessInjectionName(name) && cleanText(env[name]) !== undefined)
    .sort();
  if (configured.length > 0) {
    throw new Error(
      `Terminal-Bench release gate rejects process, build, shell, Git, Docker, proxy, or CA injection variables (${configured.join(", ")})`,
    );
  }
}

function isModelProviderSetupOverrideName(name) {
  if (MODEL_PROVIDER_SETUP_OVERRIDE_ENV.includes(name)) return true;
  if (name.startsWith("TUI_SIM_RELEASE_MODEL_SANDBOX_")) return false;
  if (name.startsWith("TUI_SIM_")) {
    return /(?:^|_)(?:SETUP_COMMANDS|MODEL|PROVIDER|BACKEND|EFFORT)(?:_|$)/u.test(name);
  }
  if (name.startsWith("OMEGA_") || name.startsWith("OPENAI_") || name.startsWith("CODEX_")) {
    return /(?:^|_)(?:MODEL|PROVIDER|BACKEND)(?:_|$)|(?:^|_)BASE_URL$/u.test(name) || name === "OMEGA_PROVIDERS_FILE";
  }
  return false;
}

function configuredModelProviderSetupOverrides(env) {
  return Object.keys(env)
    .filter((name) => isModelProviderSetupOverrideName(name) && cleanText(env[name]) !== undefined)
    .sort();
}
export const TERMINAL_BENCH_RELEASE_SOURCE_FILES = Object.freeze([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-gate.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-clean-env.sh",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-source-integrity.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/source-locks/terminal-bench-2-1.lock.json",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-governance.json",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-image-lock.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-images.lock.json",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-corpus.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-environment.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/batch-drive.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/run-task.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/run-convo.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/omega-bin.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/model-isolation.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/model-sandbox.Dockerfile",
  "bench/harnesses/tui-real-simulation/pty-harness/release-model-policy.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/corpus-task-fingerprint.mjs",
  "bench/harnesses/tui-real-simulation/pty-harness/pty-capture-writer.mjs",
  "packages/cli/src/index.ts",
  "packages/cli/src/chat-command.ts",
  "packages/cli/src/chat/agent-runtime.ts",
  "packages/cli/src/chat/tui/entry.tsx",
  "packages/cli/src/chat/tui/types.ts",
  "packages/cli/src/chat/tui/live-controller.ts",
  "packages/cli/src/chat/tui/agent-parity-evidence.ts",
  "packages/cli/src/chat/tui/release-runtime-evidence.js",
  "packages/cli/src/chat/tui/release-runtime-observation.ts",
  "packages/cli/src/chat/slash-command-composition.ts",
  "packages/cli/src/chat/startup-runtime.ts",
  "packages/cli/src/chat/omega-runtime.ts",
  "packages/cli/src/chat/tool-runtime.ts",
  "packages/cli/src/connect/backend.ts",
  "packages/cli/src/connect/store.ts",
  "packages/cli/src/code-worker-provider-setup.ts",
  "packages/cli/src/code-worker-chat-runtime.ts",
  "packages/cli/src/code-worker-command.ts",
  "packages/cli/src/code-worker-chat-run-receipt.ts",
  "packages/cli/src/terminal-bench-release-policy.ts",
  "packages/agent-harness/src/agent/contract.ts",
  "packages/agent-harness/src/agent/create-harness-agent.ts",
  "packages/agent-harness/src/agent/alpha-parity-receipt.ts",
  "packages/agent-harness/src/agent/profiles.ts",
  "packages/agent-harness/src/agent/runtime-composition.ts",
  "packages/core/src/runtime.ts",
  "packages/core/src/sandbox.ts",
]);
const RELEASE_SOURCE_FILES = TERMINAL_BENCH_RELEASE_SOURCE_FILES;
export const TERMINAL_BENCH_RELEASE_SOURCE_TREES = Object.freeze([
  "bench/harnesses/tui-real-simulation/pty-harness",
  "packages",
]);
const RELEASE_SOURCE_TREES = TERMINAL_BENCH_RELEASE_SOURCE_TREES;

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameStringArray(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]);
}

function requirePath(value, label) {
  const text = cleanText(value);
  if (text === undefined) throw new Error(`${label} is required`);
  return resolve(text);
}

function checkedSha256(value, label) {
  const digest = String(value ?? "");
  if (!SHA256_HEX.test(digest)) throw new Error(`${label} must be a lowercase SHA-256 digest`);
  return digest;
}

function parseJsonBytes(bytes, label) {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    throw new Error(`${label} is not readable JSON`);
  }
}

function pathWithin(root, candidate) {
  const child = relative(root, candidate);
  return child.length > 0 && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function assertRegularDirectory(path, label) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    throw new Error(`${label} is missing`);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`${label} must be a non-symlink directory`);
  }
}

function directoryIdentity(info) {
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode & 0o7777,
  };
}

function sameDirectoryIdentity(left, right) {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.mode === right.mode;
}

function canonicalDirectoryIdentity(path, label, options = {}) {
  const resolved = resolve(path);
  assertRegularDirectory(resolved, label);
  if (realpathSync(resolved) !== resolved) {
    throw new Error(`${label} must have a canonical path with no symlink components`);
  }
  const info = lstatSync(resolved);
  const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  if (options.ownerOnly === true) {
    if (info.uid !== uid || (info.mode & 0o077) !== 0 || (info.mode & 0o700) !== 0o700) {
      throw new Error(`${label} must be an owner-only directory owned by the release-gate user`);
    }
  }
  return directoryIdentity(info);
}

function ancestorPaths(path) {
  const paths = [];
  let current = resolve(path);
  for (;;) {
    paths.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return paths.reverse();
}

function captureReleaseRootAncestry(releaseRoot) {
  const entries = ancestorPaths(releaseRoot).map((path) => {
    const identity = canonicalDirectoryIdentity(path, `release output ancestor ${path}`);
    if ((identity.mode & 0o022) !== 0) {
      throw new Error("Terminal-Bench release output ancestry contains a shared group/world-writable directory");
    }
    return { path, ...identity };
  });
  canonicalDirectoryIdentity(releaseRoot, "Terminal-Bench canonical release root", { ownerOnly: true });
  return entries;
}

function publicDirectoryIdentity(path, identity) {
  return {
    pathSha256: sha256Hex(path),
    ...identity,
  };
}

function captureReleaseOutputBoundary(runDir) {
  const releaseRoot = resolve(dirname(runDir));
  if (resolve(releaseRoot, basename(runDir)) !== runDir) {
    throw new Error("Terminal-Bench release run directory must be a direct child of its release root");
  }
  const ancestry = captureReleaseRootAncestry(releaseRoot);
  const rootIdentity = canonicalDirectoryIdentity(
    releaseRoot,
    "Terminal-Bench canonical release root",
    { ownerOnly: true },
  );
  return {
    kind: "omega-terminal-bench-release-output-boundary/v1",
    releaseRoot,
    runDir,
    privateDir: resolve(runDir, ".private"),
    ancestry,
    rootIdentity,
    runIdentity: undefined,
    privateIdentity: undefined,
  };
}

function revalidateReleaseOutputBoundary(boundary, options = {}) {
  const ancestry = captureReleaseRootAncestry(boundary.releaseRoot);
  if (
    ancestry.length !== boundary.ancestry.length ||
    ancestry.some((entry, index) => (
      entry.path !== boundary.ancestry[index].path ||
      !sameDirectoryIdentity(entry, boundary.ancestry[index])
    ))
  ) {
    throw new Error("Terminal-Bench release output ancestry changed after preflight");
  }
  const rootIdentity = canonicalDirectoryIdentity(
    boundary.releaseRoot,
    "Terminal-Bench canonical release root",
    { ownerOnly: true },
  );
  if (!sameDirectoryIdentity(rootIdentity, boundary.rootIdentity)) {
    throw new Error("Terminal-Bench canonical release root identity changed after preflight");
  }
  for (const [name, path, expected, required] of [
    ["run", boundary.runDir, boundary.runIdentity, options.requireRun === true],
    ["private", boundary.privateDir, boundary.privateIdentity, options.requirePrivate === true],
  ]) {
    if (expected === undefined) {
      if (required) throw new Error(`Terminal-Bench release ${name} directory identity was not captured`);
      continue;
    }
    const current = canonicalDirectoryIdentity(
      path,
      `Terminal-Bench release ${name} directory`,
      { ownerOnly: true },
    );
    if (!sameDirectoryIdentity(current, expected)) {
      throw new Error(`Terminal-Bench release ${name} directory identity changed after creation`);
    }
  }
  return boundary;
}

function initializeReleaseOutputBoundary(boundary) {
  revalidateReleaseOutputBoundary(boundary);
  mkdirSync(boundary.runDir, { mode: 0o700 });
  chmodSync(boundary.runDir, 0o700);
  boundary.runIdentity = canonicalDirectoryIdentity(
    boundary.runDir,
    "Terminal-Bench release run directory",
    { ownerOnly: true },
  );
  revalidateReleaseOutputBoundary(boundary, { requireRun: true });
  mkdirSync(boundary.privateDir, { mode: 0o700 });
  chmodSync(boundary.privateDir, 0o700);
  boundary.privateIdentity = canonicalDirectoryIdentity(
    boundary.privateDir,
    "Terminal-Bench release private directory",
    { ownerOnly: true },
  );
  return revalidateReleaseOutputBoundary(boundary, { requireRun: true, requirePrivate: true });
}

function publicReleaseOutputBoundary(boundary) {
  return {
    kind: boundary.kind,
    releaseRoot: publicDirectoryIdentity(boundary.releaseRoot, boundary.rootIdentity),
    runDirectory: publicDirectoryIdentity(boundary.runDir, boundary.runIdentity),
    privateDirectory: publicDirectoryIdentity(boundary.privateDir, boundary.privateIdentity),
    ancestry: boundary.ancestry.map(({ path, ...identity }) => publicDirectoryIdentity(path, identity)),
    ancestryPolicy: "canonical-directories; no group/world-writable component",
    creation: "exclusive mkdir under pre-existing owner-only release root",
  };
}

function privateReleaseOutputBoundaryEnvironment(boundary) {
  return JSON.stringify({
    kind: boundary.kind,
    releaseRoot: boundary.releaseRoot,
    runDir: boundary.runDir,
    privateDir: boundary.privateDir,
    rootIdentity: boundary.rootIdentity,
    runIdentity: boundary.runIdentity,
    privateIdentity: boundary.privateIdentity,
  });
}

function assertReleaseBoundaryDescendant(boundary, path, options = {}) {
  revalidateReleaseOutputBoundary(boundary, { requireRun: true, requirePrivate: true });
  const root = options.allowRunRoot === true ? boundary.runDir : boundary.privateDir;
  const resolved = resolve(path);
  if (!pathWithin(root, resolved)) {
    throw new Error("Terminal-Bench release artifact escaped its owner-only output boundary");
  }
  let current = root;
  for (const part of relative(root, dirname(resolved)).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    const info = lstatSync(current);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      realpathSync(current) !== current ||
      (typeof process.getuid === "function" && info.uid !== process.getuid()) ||
      (info.mode & 0o022) !== 0
    ) {
      throw new Error("Terminal-Bench release artifact ancestry contains a replaceable or symlinked directory");
    }
  }
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

function requireNoFollowFlag() {
  if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
    throw new Error("Terminal-Bench release gate requires OS O_NOFOLLOW support");
  }
  return constants.O_NOFOLLOW;
}

function assertDirectPrivateParent(path, label) {
  const parent = resolve(dirname(path));
  assertRegularDirectory(parent, label);
  let canonical;
  try {
    canonical = realpathSync(parent);
  } catch {
    throw new Error(`${label} must have a stable canonical path`);
  }
  if (canonical !== parent) {
    throw new Error(`${label} must not traverse a symlinked parent`);
  }
}

function writeExclusiveFile(path, value, mode = 0o600) {
  assertDirectPrivateParent(path, "release output parent");
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  let descriptor;
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | requireNoFollowFlag(),
      mode,
    );
    const opened = fstatSync(descriptor);
    if (!opened.isFile()) throw new Error("not a regular file");
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
    fchmodSync(descriptor, mode);
    fsyncSync(descriptor);
    const linked = lstatSync(path);
    const written = fstatSync(descriptor);
    if (linked.isSymbolicLink() || !sameFileIdentity(linked, written) || written.size !== bytes.length) {
      throw new Error("exclusive output identity changed while writing");
    }
  } catch {
    throw new Error(`Terminal-Bench release gate refuses to replace existing output ${basename(path)}`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  return { sha256: sha256Hex(bytes), size: bytes.length };
}

function readRegularFileRecord(path, label, missingHint) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | requireNoFollowFlag());
    const opened = fstatSync(descriptor);
    if (!opened.isFile()) throw new Error("not regular");
    const linked = lstatSync(path);
    if (linked.isSymbolicLink() || !sameFileIdentity(linked, opened)) throw new Error("identity mismatch");
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (!sameFileIdentity(opened, after) || bytes.length !== after.size) throw new Error("changed while reading");
    return {
      bytes,
      identity: {
        dev: after.dev,
        ino: after.ino,
        mode: after.mode & 0o7777,
        size: after.size,
        uid: after.uid,
        gid: after.gid,
        nlink: after.nlink,
      },
      sha256: sha256Hex(bytes),
    };
  } catch (error) {
    // A path that simply does not exist is a missing precondition, not a rejected
    // file shape. Reporting both as "must be a readable non-symlink regular file"
    // misdiagnoses an unbuilt checkout as a security rejection.
    if (error?.code === "ENOENT") {
      throw new Error(`${label} is missing at ${path}.${missingHint ? ` ${missingHint}` : ""}`);
    }
    throw new Error(`${label} must be a readable non-symlink regular file`);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function readRegularFile(path, label, missingHint) {
  return readRegularFileRecord(path, label, missingHint).bytes;
}

function assertPrivateMode(path, label, expectedDirectory = false) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || (expectedDirectory ? !info.isDirectory() : !info.isFile())) {
    throw new Error(`${label} must be a non-symlink ${expectedDirectory ? "directory" : "regular file"}`);
  }
  if ((info.mode & 0o077) !== 0) throw new Error(`${label} must not grant group or world access`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the release-gate user`);
  }
  return info;
}

function releaseAuthorityKeyId(publicKey) {
  return sha256Hex(publicKey.export({ type: "spki", format: "der" }));
}

export function initializeTerminalBenchReleaseAuthority(authorityDir) {
  const directory = requirePath(authorityDir, "--init-authority");
  if (existsSync(directory)) throw new Error("Terminal-Bench release authority initialization requires a new directory");
  assertDirectPrivateParent(resolve(dirname(directory), "authority-placeholder"), "release authority parent");
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateBytes = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicBytes = publicKey.export({ type: "spki", format: "pem" });
  writeExclusiveFile(resolve(directory, RELEASE_AUTHORITY_PRIVATE_KEY), privateBytes, 0o600);
  writeExclusiveFile(resolve(directory, RELEASE_AUTHORITY_PUBLIC_KEY), publicBytes, 0o600);
  const keyId = releaseAuthorityKeyId(publicKey);
  const governanceCandidate = {
    kind: RELEASE_GOVERNANCE_KIND,
    status: "candidate-uncommitted",
    generation: 1,
    keyId,
    publicKeyPem: publicBytes.toString("utf8"),
    rotation: {
      activation: "Copy this public key and keyId into the fixed governance file and commit the reviewed rotation before use.",
      privateKey: "Private key material remains in this owner-only authority directory and must never be committed.",
    },
  };
  writeExclusiveFile(
    resolve(directory, RELEASE_AUTHORITY_GOVERNANCE_CANDIDATE),
    `${JSON.stringify(governanceCandidate, null, 2)}\n`,
    0o600,
  );
  return {
    kind: RELEASE_RECEIPT_AUTHORITY_KIND,
    keyId,
    governanceStatus: "candidate-uncommitted",
    promotionEligible: false,
    governanceCandidate: RELEASE_AUTHORITY_GOVERNANCE_CANDIDATE,
    privateKeyPermissions: "owner-read-write",
    publicKeyPermissions: "owner-read-write",
  };
}

function validatedReleaseGovernance(value, fileSha256) {
  if (
    value?.kind !== RELEASE_GOVERNANCE_KIND ||
    value?.status !== "active" ||
    !Number.isInteger(value?.generation) ||
    value.generation <= 0 ||
    !SHA256_HEX.test(String(value?.keyId ?? "")) ||
    typeof value?.publicKeyPem !== "string" ||
    value.publicKeyPem.length === 0
  ) {
    throw new Error("Terminal-Bench canonical release governance is not active; bootstrap or rotation must be committed first");
  }
  let publicKey;
  try {
    publicKey = createPublicKey(value.publicKeyPem);
  } catch {
    throw new Error("Terminal-Bench canonical release governance public key is invalid");
  }
  if (publicKey.asymmetricKeyType !== "ed25519" || releaseAuthorityKeyId(publicKey) !== value.keyId) {
    throw new Error("Terminal-Bench canonical release governance key ID does not match its Ed25519 public key");
  }
  return {
    kind: RELEASE_GOVERNANCE_KIND,
    status: "active",
    generation: value.generation,
    keyId: value.keyId,
    publicKey,
    publicKeyPem: value.publicKeyPem,
    fileSha256: checkedSha256(fileSha256, "release governance file SHA-256"),
  };
}

function loadCanonicalReleaseGovernance(options = {}) {
  if (typeof options.loadGovernance === "function") {
    const supplied = options.loadGovernance();
    return { ...validatedReleaseGovernance(supplied, supplied.fileSha256), testOnly: true };
  }
  const record = readRegularFileRecord(RELEASE_GOVERNANCE_PATH, "canonical Terminal-Bench release governance");
  if (record.sha256 !== RELEASE_GOVERNANCE_SHA256) {
    throw new Error("Terminal-Bench release governance does not match its pinned committed file SHA-256");
  }
  const value = parseJsonBytes(record.bytes, "canonical Terminal-Bench release governance");
  return validatedReleaseGovernance(value, record.sha256);
}

function loadTerminalBenchReleaseAuthority(authorityDir) {
  const directory = requirePath(authorityDir, "--authority-dir");
  assertPrivateMode(directory, "Terminal-Bench release authority directory", true);
  if (realpathSync(directory) !== directory) {
    throw new Error("Terminal-Bench release authority directory must have a canonical non-symlink path");
  }
  const privatePath = resolve(directory, RELEASE_AUTHORITY_PRIVATE_KEY);
  const publicPath = resolve(directory, RELEASE_AUTHORITY_PUBLIC_KEY);
  assertPrivateMode(privatePath, "Terminal-Bench release authority private key");
  assertPrivateMode(publicPath, "Terminal-Bench release authority public key");
  const privateRecord = readRegularFileRecord(privatePath, "Terminal-Bench release authority private key");
  const publicRecord = readRegularFileRecord(publicPath, "Terminal-Bench release authority public key");
  let privateKey;
  let publicKey;
  try {
    privateKey = createPrivateKey(privateRecord.bytes);
    publicKey = createPublicKey(publicRecord.bytes);
  } catch {
    throw new Error("Terminal-Bench release authority contains an invalid Ed25519 key pair");
  }
  const derived = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const supplied = publicKey.export({ type: "spki", format: "der" });
  if (!Buffer.from(derived).equals(Buffer.from(supplied)) || privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Terminal-Bench release authority private and public keys do not match");
  }
  return {
    kind: RELEASE_RECEIPT_AUTHORITY_KIND,
    keyId: releaseAuthorityKeyId(publicKey),
    privateKey,
    publicKey,
    publicKeySha256: publicRecord.sha256,
    privatePath,
    publicPath,
  };
}

function executableIdentity(name, path) {
  const canonical = realpathSync(resolve(path));
  accessSync(canonical, constants.X_OK);
  const record = readRegularFileRecord(canonical, `trusted ${name} executable`);
  if ((record.identity.mode & 0o111) === 0) throw new Error(`trusted ${name} executable is not executable`);
  const firstLine = record.bytes.subarray(0, 256).toString("utf8").split(/\r?\n/u, 1)[0] ?? "";
  return {
    name,
    path: canonical,
    sha256: record.sha256,
    size: record.identity.size,
    dev: record.identity.dev,
    ino: record.identity.ino,
    mode: record.identity.mode,
    nodeScript: [".js", ".cjs", ".mjs"].includes(extname(canonical).toLowerCase()) ||
      /^#!.*(?:^|[\s/])node(?:[\s\r\n]|$)/u.test(firstLine),
  };
}

function resolveExecutableFromParentPath(name, env) {
  const parentPath = cleanText(env.PATH);
  if (parentPath === undefined) throw new Error(`Terminal-Bench release gate requires a trusted parent PATH to resolve ${name}`);
  for (const entry of parentPath.split(delimiter)) {
    if (entry.length === 0 || !isAbsolute(entry)) continue;
    const candidate = resolve(entry, name);
    try {
      return executableIdentity(name, candidate);
    } catch {
      // Continue to the next absolute parent PATH entry.
    }
  }
  throw new Error(`Terminal-Bench release gate could not resolve trusted executable ${name} from the parent preflight`);
}

export function captureTerminalBenchReleaseToolchain(options = {}) {
  if (typeof options.captureToolchain === "function") return options.captureToolchain();
  const env = options.env ?? process.env;
  return {
    node: executableIdentity("node", process.execPath),
    git: resolveExecutableFromParentPath("git", env),
    pnpm: resolveExecutableFromParentPath("pnpm", env),
    docker: resolveExecutableFromParentPath("docker", env),
    dockerBuildx: {
      ...resolveExecutableFromParentPath("docker-buildx", env),
      name: "dockerBuildx",
    },
    shell: executableIdentity("shell", "/bin/sh"),
    sed: executableIdentity("sed", "/usr/bin/sed"),
    dirname: executableIdentity("dirname", "/usr/bin/dirname"),
    uname: executableIdentity("uname", "/usr/bin/uname"),
  };
}

function dockerSocketIdentity(path, options = {}) {
  let canonical;
  try {
    canonical = realpathSync(resolve(path));
  } catch {
    throw new Error("Terminal-Bench release Docker context points to a missing local socket");
  }
  const info = lstatSync(canonical);
  if (!info.isSocket() && !(options.testOnly === true && info.isFile())) {
    throw new Error("Terminal-Bench release Docker context must use a local Unix socket");
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error("Terminal-Bench release Docker socket must be owner-only");
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error("Terminal-Bench release Docker socket must be owned by the release operator");
  }
  return {
    path: canonical,
    dev: String(info.dev),
    ino: String(info.ino),
    uid: info.uid,
    gid: info.gid,
    mode: info.mode & 0o7777,
    type: info.isSocket() ? "socket" : "test-file",
  };
}

function validateReleaseDockerContext(value, options = {}) {
  const host = cleanText(value?.Endpoints?.docker?.Host);
  if (
    cleanText(value?.Name) === undefined ||
    host === undefined ||
    !host.startsWith("unix:///") ||
    value?.Endpoints?.docker?.SkipTLSVerify !== false ||
    !isRecord(value?.TLSMaterial) ||
    Object.keys(value.TLSMaterial).length !== 0
  ) {
    throw new Error("Terminal-Bench release requires a TLS-free local Unix-socket Docker context");
  }
  const socketPath = host.slice("unix://".length);
  if (!isAbsolute(socketPath) || host !== `unix://${socketPath}`) {
    throw new Error("Terminal-Bench release Docker context has a non-canonical Unix socket endpoint");
  }
  return {
    kind: RELEASE_DOCKER_RUNTIME_KIND,
    sourceContextName: value.Name,
    sourceHost: host,
    socket: dockerSocketIdentity(socketPath, options),
  };
}

function captureTerminalBenchReleaseDockerRuntime(options, toolchain, testOnly) {
  if (typeof options.captureDockerContext === "function") {
    if (testOnly !== true) {
      throw new Error("Terminal-Bench production release gate forbids custom Docker-context capture");
    }
    return validateReleaseDockerContext(options.captureDockerContext(), { testOnly: true });
  }
  recheckExecutableIdentity(toolchain.docker);
  const run = spawnSync(
    toolchain.docker.path,
    ["context", "inspect", "--format", "{{json .}}"],
    {
      encoding: "utf8",
      env: options.env ?? process.env,
      maxBuffer: 1024 * 1024,
      timeout: 30_000,
    },
  );
  if (run.status !== 0 || run.error !== undefined) {
    throw new Error("Terminal-Bench release gate could not inspect the active Docker context");
  }
  let context;
  try {
    context = JSON.parse(String(run.stdout ?? ""));
  } catch {
    throw new Error("Terminal-Bench release gate received invalid active Docker context metadata");
  }
  return validateReleaseDockerContext(context);
}

function sameDockerSocketIdentity(left, right) {
  return left.path === right.path &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.mode === right.mode &&
    left.type === right.type;
}

function recheckReleaseDockerRuntime(runtime, testOnly) {
  const current = dockerSocketIdentity(runtime.socket.path, { testOnly });
  if (!sameDockerSocketIdentity(runtime.socket, current)) {
    throw new Error("Terminal-Bench release Docker socket changed after preflight");
  }
  return runtime;
}

function publicReleaseDockerRuntime(runtime, toolchain) {
  return {
    kind: runtime.kind,
    context: RELEASE_DOCKER_CONTEXT_NAME,
    transport: "local-owner-only-unix-socket",
    sourceContextNameSha256: sha256Hex(runtime.sourceContextName),
    socketPathSha256: sha256Hex(runtime.socket.path),
    socket: {
      dev: runtime.socket.dev,
      ino: runtime.socket.ino,
      uid: runtime.socket.uid,
      gid: runtime.socket.gid,
      mode: runtime.socket.mode,
      type: runtime.socket.type,
    },
    buildxExecutableSha256: toolchain.dockerBuildx.sha256,
    buildxExecutablePathSha256: sha256Hex(toolchain.dockerBuildx.path),
  };
}

function releaseToolPath(toolchain) {
  return [...new Set(Object.values(toolchain).map((identity) => dirname(identity.path)))].sort().join(delimiter);
}

function minimalReleaseProcessEnvironment(toolchain, root) {
  const home = resolve(root, "home");
  const temporary = resolve(root, "tmp");
  const config = resolve(root, "xdg-config");
  const cache = resolve(root, "xdg-cache");
  const data = resolve(root, "xdg-data");
  const state = resolve(root, "xdg-state");
  const dockerConfig = resolve(root, "docker-config");
  const corepackHome = resolve(root, "corepack");
  for (const path of [root, home, temporary, config, cache, data, state, dockerConfig, corepackHome]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }
  return {
    PATH: releaseToolPath(toolchain),
    HOME: home,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    DOCKER_CONFIG: dockerConfig,
    NPM_CONFIG_USERCONFIG: resolve(root, "absent-user-npmrc"),
    NPM_CONFIG_GLOBALCONFIG: resolve(root, "absent-global-npmrc"),
    COREPACK_HOME: corepackHome,
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    TERM: "xterm-256color",
  };
}

function configurePrivateReleaseDockerRuntime(prepared, paths) {
  recheckReleaseDockerRuntime(prepared.dockerRuntime, prepared.governance.testOnly === true);
  recheckExecutableIdentity(prepared.toolchain.dockerBuildx);
  const dockerConfig = paths.processEnvironment.DOCKER_CONFIG;
  const contextId = sha256Hex(RELEASE_DOCKER_CONTEXT_NAME);
  const metadataDir = resolve(dockerConfig, "contexts", "meta", contextId);
  const directories = [
    resolve(dockerConfig, "contexts"),
    resolve(dockerConfig, "contexts", "meta"),
    metadataDir,
  ];
  for (const path of directories) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }
  const config = {
    currentContext: RELEASE_DOCKER_CONTEXT_NAME,
    cliPluginsExtraDirs: [dirname(prepared.toolchain.dockerBuildx.path)],
  };
  const metadata = {
    Name: RELEASE_DOCKER_CONTEXT_NAME,
    Metadata: { Description: "Omega Terminal-Bench release context" },
    Endpoints: {
      docker: {
        Host: prepared.dockerRuntime.sourceHost,
        SkipTLSVerify: false,
      },
    },
  };
  const configPath = resolve(dockerConfig, "config.json");
  const metadataPath = resolve(metadataDir, "meta.json");
  const configBytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`, "utf8");
  const metadataBytes = Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  writeExclusiveFile(configPath, configBytes, 0o400);
  writeExclusiveFile(metadataPath, metadataBytes, 0o400);
  return {
    kind: RELEASE_DOCKER_RUNTIME_KIND,
    context: RELEASE_DOCKER_CONTEXT_NAME,
    config: {
      path: portableRelativePath(paths.privateDir, configPath),
      sha256: sha256Hex(configBytes),
      size: configBytes.length,
    },
    metadata: {
      path: portableRelativePath(paths.privateDir, metadataPath),
      sha256: sha256Hex(metadataBytes),
      size: metadataBytes.length,
    },
    runtime: publicReleaseDockerRuntime(prepared.dockerRuntime, prepared.toolchain),
  };
}

function stagePrivateReleaseDockerExecutable(prepared, paths) {
  const source = recheckExecutableIdentity(prepared.toolchain.docker);
  const binDir = resolve(paths.processEnvironmentRoot, "bin");
  mkdirSync(binDir, { mode: 0o700 });
  chmodSync(binDir, 0o700);
  const path = resolve(binDir, "docker");
  const sourceRecord = readRegularFileRecord(source.path, "trusted Docker executable");
  if (sourceRecord.sha256 !== source.sha256 || sourceRecord.identity.size !== source.size) {
    throw new Error("Terminal-Bench release gate trusted Docker executable changed before private staging");
  }
  writeExclusiveFile(path, sourceRecord.bytes, 0o500);
  const record = readRegularFileRecord(path, "private release Docker executable");
  if (
    record.sha256 !== source.sha256 ||
    record.identity.size !== source.size ||
    record.identity.nlink !== 1 ||
    record.identity.mode !== 0o500
  ) {
    throw new Error("Terminal-Bench release gate could not bind a private Docker executable copy");
  }
  return {
    kind: RELEASE_PRIVATE_DOCKER_EXECUTABLE_KIND,
    execution: RELEASE_PRIVATE_DOCKER_EXECUTION_POLICY,
    path: portableRelativePath(paths.privateDir, path),
    sourcePathSha256: sha256Hex(source.path),
    sourceSha256: source.sha256,
    sha256: record.sha256,
    size: record.identity.size,
    mode: record.identity.mode,
    nlink: record.identity.nlink,
  };
}

function recheckPrivateReleaseDockerExecutable(prepared, paths) {
  const binding = paths.dockerExecutableBinding;
  const path = resolve(paths.privateDir, String(binding?.path ?? ""));
  if (
    binding?.kind !== RELEASE_PRIVATE_DOCKER_EXECUTABLE_KIND ||
    binding?.execution !== RELEASE_PRIVATE_DOCKER_EXECUTION_POLICY ||
    binding?.path !== "process-environment/bin/docker" ||
    binding?.sourcePathSha256 !== sha256Hex(prepared.toolchain.docker.path) ||
    binding?.sourceSha256 !== prepared.toolchain.docker.sha256 ||
    binding?.sha256 !== prepared.toolchain.docker.sha256 ||
    binding?.size !== prepared.toolchain.docker.size ||
    binding?.mode !== 0o500 ||
    binding?.nlink !== 1 ||
    !pathWithin(paths.processEnvironmentRoot, path)
  ) {
    throw new Error("Terminal-Bench private Docker executable binding is incomplete");
  }
  const record = readRegularFileRecord(path, "private release Docker executable");
  if (
    record.sha256 !== binding.sha256 ||
    record.identity.size !== binding.size ||
    record.identity.mode !== binding.mode ||
    record.identity.nlink !== binding.nlink
  ) {
    throw new Error("Terminal-Bench private Docker executable changed after preflight");
  }
  return { ...binding, absolutePath: path };
}

function recheckPrivateReleaseDockerRuntime(prepared, paths) {
  recheckPrivateReleaseDockerExecutable(prepared, paths);
  recheckReleaseDockerRuntime(prepared.dockerRuntime, prepared.governance.testOnly === true);
  recheckExecutableIdentity(prepared.toolchain.dockerBuildx);
  const binding = paths.dockerRuntimeBinding;
  for (const [label, descriptor] of [
    ["config", binding?.config],
    ["context metadata", binding?.metadata],
  ]) {
    if (
      typeof descriptor?.path !== "string" ||
      !SHA256_HEX.test(String(descriptor?.sha256 ?? "")) ||
      !Number.isInteger(descriptor?.size) ||
      descriptor.size <= 0
    ) {
      throw new Error(`Terminal-Bench private Docker ${label} binding is incomplete`);
    }
    const path = resolve(paths.privateDir, descriptor.path);
    if (!pathWithin(paths.privateDir, path)) {
      throw new Error(`Terminal-Bench private Docker ${label} escaped the release output boundary`);
    }
    const record = readRegularFileRecord(path, `private Docker ${label}`);
    if (record.sha256 !== descriptor.sha256 || record.identity.size !== descriptor.size) {
      throw new Error(`Terminal-Bench private Docker ${label} changed after preflight`);
    }
  }
  return binding;
}

function withPrivateReleaseProcessEnvironment(toolchain, callback) {
  const root = mkdtempSync(resolve(realpathSync(tmpdir()), "omega-terminal-bench-release-env-"));
  chmodSync(root, 0o700);
  try {
    return callback(minimalReleaseProcessEnvironment(toolchain, root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function publicReleaseProcessEnvironmentPolicy(toolchain, dockerRuntime) {
  return {
    kind: "omega-terminal-bench-release-process-environment/v1",
    parentInheritance: "none",
    pathSource: "directories-containing-pinned-toolchain-executables",
    pathSha256: sha256Hex(releaseToolPath(toolchain)),
    home: "private-empty-owner-only-root",
    temporaryStorage: "private-owner-only-root",
    nodePreload: "forbidden",
    shellStartup: "forbidden",
    dynamicLoaderInjection: "forbidden",
    packageManagerUserConfig: "private-empty-root",
    gitConfig: "private-home-and-system-config-disabled",
    dockerExecutable: {
      execution: RELEASE_PRIVATE_DOCKER_EXECUTION_POLICY,
      sourcePathSha256: sha256Hex(toolchain.docker.path),
      sourceSha256: toolchain.docker.sha256,
    },
    dockerTransport: publicReleaseDockerRuntime(dockerRuntime, toolchain),
    proxy: "none",
    customCertificateAuthority: "none",
    promotionalEntrypoint: "pre-node-env-i-wrapper",
  };
}

function executableIdentityEqual(left, right) {
  return left.path === right.path &&
    left.sha256 === right.sha256 &&
    left.size === right.size &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nodeScript === right.nodeScript;
}

function recheckExecutableIdentity(identity) {
  let current;
  try {
    current = executableIdentity(identity.name, identity.path);
  } catch {
    throw new Error(`Terminal-Bench release gate trusted ${identity.name} executable changed after preflight`);
  }
  if (!executableIdentityEqual(identity, current)) {
    throw new Error(`Terminal-Bench release gate trusted ${identity.name} executable changed after preflight`);
  }
  return current;
}

function recheckReleaseToolchain(toolchain) {
  return Object.fromEntries(Object.entries(toolchain).map(([name, identity]) => [name, recheckExecutableIdentity(identity)]));
}

function publicExecutableIdentity(identity) {
  return {
    name: identity.name,
    basename: basename(identity.path),
    pathSha256: sha256Hex(identity.path),
    sha256: identity.sha256,
    size: identity.size,
    mode: identity.mode,
    nodeScript: identity.nodeScript,
  };
}

function toolInvocation(identity, args, toolchain) {
  if (identity.nodeScript) return { executable: toolchain.node.path, args: [identity.path, ...args] };
  return { executable: identity.path, args };
}

function runTrustedTool(identity, args, toolchain, options = {}) {
  recheckExecutableIdentity(identity);
  const invocation = toolInvocation(identity, args, toolchain);
  const spawn = options.spawn ?? spawnSync;
  return spawn(invocation.executable, invocation.args, options.spawnOptions ?? {});
}

function safeReleaseLabel(value, runDir) {
  const label = cleanText(value) ?? basename(runDir);
  if (!SAFE_RELEASE_LABEL.test(label) || label.includes("..")) {
    throw new Error("Terminal-Bench release label must be 1-64 lowercase ASCII letters, digits, dots, underscores, or hyphens without path syntax");
  }
  return label;
}

function publicTaskDescriptor(task) {
  return {
    sourceTaskId: task.terminalBench.taskName,
    taskId: task.id,
    contentSha256: task.terminalBench.contentSha256,
  };
}

export function assertExactReleaseSourceIds(ids) {
  if (!Array.isArray(ids)) throw new Error("source-integrity receipt selectedTaskIds must be an array");
  if (ids.length !== REAL_TEN_TRIAL_CANDIDATE_IDS.length) {
    throw new Error(`Terminal-Bench release gate requires exactly ${REAL_TEN_TRIAL_CANDIDATE_IDS.length} selected tasks`);
  }
  const normalized = ids.map((id) => String(id));
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("Terminal-Bench release gate rejects duplicate selected task IDs");
  }
  if (!sameStringArray(normalized, REAL_TEN_TRIAL_CANDIDATE_IDS)) {
    throw new Error("Terminal-Bench release gate selected task IDs are not the exact canonical ten-task set");
  }
  return normalized;
}

export function assertFreshReleaseRunDirectory(runDir) {
  const resolved = resolve(runDir);
  if (existsSync(resolved)) {
    throw new Error("Terminal-Bench release gate refuses existing or reused output state and does not support resume");
  }
  captureReleaseOutputBoundary(resolved);
  return resolved;
}

function assertReleaseInputsAreCanonical(options, env) {
  for (const [name, value] of [
    ["--lock", options.lockPath],
    ["--dataset-root", options.datasetRoot],
    ["--repo", options.repoRoot],
    ["batch-drive path", options.batchDrivePath],
  ]) {
    if (value !== undefined) throw new Error(`Terminal-Bench release mode rejects ${name} overrides`);
  }
  if (cleanText(env[TERMINAL_BENCH_ROOT_ENV]) !== undefined) {
    throw new Error(`Terminal-Bench release mode rejects ${TERMINAL_BENCH_ROOT_ENV} overrides`);
  }
  if (cleanText(env.OMEGA_BIN) !== undefined) {
    throw new Error("Terminal-Bench release mode rejects inherited OMEGA_BIN launchers");
  }
}

function gitCommand(repoRoot, args, options = {}) {
  const toolchain = options.toolchain ?? captureTerminalBenchReleaseToolchain(options);
  const result = withPrivateReleaseProcessEnvironment(toolchain, (toolEnvironment) => (
    runTrustedTool(toolchain.git, ["-C", repoRoot, ...args], toolchain, {
      spawn: options.spawn,
      spawnOptions: {
        env: toolEnvironment,
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
      },
    })
  ));
  if (result.status !== 0 || result.error !== undefined) {
    throw new Error("Terminal-Bench release gate could not establish the committed Git identity");
  }
  return String(result.stdout ?? "");
}

export function cleanCommittedGitSha(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const sha = gitCommand(root, ["rev-parse", "--verify", "HEAD"], options).trim();
  if (!/^[a-f0-9]{40}$/u.test(sha)) {
    throw new Error("Terminal-Bench release gate requires an exact committed Git SHA");
  }
  const status = gitCommand(root, ["status", "--porcelain=v1", "--untracked-files=all"], options);
  if (status.trim().length > 0) {
    throw new Error("Terminal-Bench release gate requires a clean committed Git tree");
  }
  return sha;
}

function committedTreeSha(repoRoot, options = {}) {
  const tree = gitCommand(repoRoot, ["rev-parse", "--verify", "HEAD^{tree}"], options).trim();
  if (!/^[a-f0-9]{40}$/u.test(tree)) {
    throw new Error("Terminal-Bench release gate requires an exact committed Git tree SHA");
  }
  return tree;
}

function committedPathTreeSha(repoRoot, relativePath, options = {}) {
  const tree = gitCommand(repoRoot, ["rev-parse", "--verify", `HEAD:${relativePath}`], options).trim();
  if (!/^[a-f0-9]{40}$/u.test(tree)) {
    throw new Error(`Terminal-Bench release gate requires a committed source tree for ${relativePath}`);
  }
  return tree;
}

function captureCommittedReleaseSource(options = {}) {
  const repoRoot = DEFAULT_REPO_ROOT;
  const gitSha = cleanCommittedGitSha(repoRoot, options);
  const treeSha = committedTreeSha(repoRoot, options);
  const files = {};
  for (const relativePath of RELEASE_SOURCE_FILES) {
    const localPath = resolve(repoRoot, relativePath);
    const local = readRegularFile(localPath, `release source ${relativePath}`);
    gitCommand(repoRoot, ["ls-files", "--error-unmatch", "--", relativePath], options);
    const committed = Buffer.from(gitCommand(repoRoot, ["show", `${gitSha}:${relativePath}`], options), "utf8");
    const localSha256 = sha256Hex(local);
    const committedSha256 = sha256Hex(committed);
    if (localSha256 !== committedSha256) {
      throw new Error(`Terminal-Bench release gate source differs from clean commit: ${relativePath}`);
    }
    files[relativePath] = localSha256;
  }
  const trees = Object.fromEntries(
    RELEASE_SOURCE_TREES.map((relativePath) => [
      relativePath,
      committedPathTreeSha(repoRoot, relativePath, options),
    ]),
  );
  return {
    repoRoot,
    gitSha,
    treeSha,
    files,
    trees,
    coverage: "clean-committed-complete-harness-and-package-source-trees",
  };
}

function sourceBindingsEqual(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function immutableTreeSummary(root, label, options = {}) {
  const canonicalRoot = realpathSync(resolve(root));
  if (canonicalRoot !== resolve(root)) throw new Error(`${label} must have a canonical non-symlink root`);
  const allowedRoot = realpathSync(resolve(options.allowedRoot ?? canonicalRoot));
  const digest = createHash("sha256");
  let fileCount = 0;
  let directoryCount = 0;
  let symlinkCount = 0;
  let totalBytes = 0;
  function add(value) {
    digest.update(Buffer.from(`${canonicalJson(value)}\n`, "utf8"));
  }
  function visit(current) {
    for (const name of readdirSync(current).sort()) {
      const path = resolve(current, name);
      const relativePath = portableRelativePath(canonicalRoot, path);
      const info = lstatSync(path);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        directoryCount += 1;
        add({ path: relativePath, type: "directory", mode: info.mode & 0o7777 });
        visit(path);
        continue;
      }
      if (info.isSymbolicLink()) {
        const target = readlinkSync(path);
        let resolved;
        try {
          resolved = realpathSync(path);
        } catch {
          throw new Error(`${label} contains a broken symlink`);
        }
        if (resolved !== allowedRoot && !pathWithin(allowedRoot, resolved)) {
          throw new Error(`${label} contains a symlink outside its private builder root`);
        }
        symlinkCount += 1;
        add({ path: relativePath, type: "symlink", target, resolved: portableRelativePath(allowedRoot, resolved) });
        continue;
      }
      if (!info.isFile()) throw new Error(`${label} contains an unsupported filesystem entry`);
      const record = readRegularFileRecord(path, `${label} file ${relativePath}`);
      if (options.rejectHardlinks === true && record.identity.nlink !== 1) {
        throw new Error(`${label} contains a shared hardlink`);
      }
      fileCount += 1;
      totalBytes += record.identity.size;
      add({
        path: relativePath,
        type: "file",
        sha256: record.sha256,
        size: record.identity.size,
        mode: record.identity.mode,
      });
    }
  }
  visit(canonicalRoot);
  return {
    treeSha256: digest.digest("hex"),
    fileCount,
    directoryCount,
    symlinkCount,
    totalBytes,
  };
}

function sameTreeSummary(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

function trackedSourceSummary(sourceRoot, trackedPaths) {
  const digest = createHash("sha256");
  let fileCount = 0;
  let symlinkCount = 0;
  let totalBytes = 0;
  for (const relativePath of [...trackedPaths].sort()) {
    if (!SAFE_PRIVATE_EVIDENCE_PATH.test(relativePath) || isAbsolute(relativePath)) {
      throw new Error("Terminal-Bench clean builder contains an unsafe committed path");
    }
    const path = resolve(sourceRoot, relativePath);
    if (!pathWithin(sourceRoot, path)) throw new Error("Terminal-Bench clean builder path escaped its source root");
    const info = lstatSync(path);
    let entry;
    if (info.isSymbolicLink()) {
      const target = readlinkSync(path);
      const resolved = realpathSync(path);
      if (!pathWithin(sourceRoot, resolved)) {
        throw new Error("Terminal-Bench clean builder contains an escaping committed symlink");
      }
      symlinkCount += 1;
      entry = { path: relativePath, type: "symlink", target };
    } else if (info.isFile()) {
      const record = readRegularFileRecord(path, `clean builder committed source ${relativePath}`);
      fileCount += 1;
      totalBytes += record.identity.size;
      entry = {
        path: relativePath,
        type: "file",
        sha256: record.sha256,
        size: record.identity.size,
        mode: record.identity.mode,
      };
    } else {
      throw new Error("Terminal-Bench clean builder contains a non-file committed path");
    }
    digest.update(Buffer.from(`${canonicalJson(entry)}\n`, "utf8"));
  }
  return { treeSha256: digest.digest("hex"), fileCount, symlinkCount, totalBytes };
}

function trustedToolVersion(identity, args, toolchain, env, options = {}) {
  const result = runTrustedTool(identity, args, toolchain, {
    spawn: options.spawn,
    spawnOptions: { env, encoding: "utf8", maxBuffer: 1024 * 1024 },
  });
  if (result?.status !== 0 || result?.error !== undefined) {
    throw new Error(`Terminal-Bench release builder could not establish trusted ${identity.name} version`);
  }
  const version = String(result.stdout ?? "").trim();
  if (version.length === 0 || version.length > 128 || /[\r\n\0]/u.test(version)) {
    throw new Error(`Terminal-Bench release builder received an invalid trusted ${identity.name} version`);
  }
  return version;
}

function releaseBuilderEnvironment(toolchain, root) {
  return {
    ...minimalReleaseProcessEnvironment(toolchain, root),
    CI: "true",
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
    npm_config_ignore_scripts: "true",
  };
}

function createTestFixtureBuilder(source, options, builderRoot, buildEnvironment) {
  const sourceRoot = resolve(builderRoot, "source");
  const storeRoot = resolve(builderRoot, "pnpm-store");
  const nodeModulesRoot = resolve(sourceRoot, "node_modules");
  mkdirSync(resolve(sourceRoot, "packages", "cli", "dist"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(nodeModulesRoot, ".fixture-isolated-dependency"), { recursive: true, mode: 0o700 });
  mkdirSync(resolve(storeRoot, "fixture-integrity-store"), { recursive: true, mode: 0o700 });
  writeExclusiveFile(
    resolve(sourceRoot, "packages", "cli", "dist", "index.js"),
    readRegularFile(
      DEFAULT_CLI_LAUNCHER_PATH,
      "test-fixture repository CLI launcher",
      "Build the workspace before running the gate: pnpm build (or pnpm --filter @omega/cli build).",
    ),
    0o600,
  );
  writeExclusiveFile(
    resolve(sourceRoot, "pnpm-lock.yaml"),
    readRegularFile(resolve(source.repoRoot, "pnpm-lock.yaml"), "test-fixture frozen lockfile"),
    0o400,
  );
  writeExclusiveFile(resolve(nodeModulesRoot, ".fixture-isolated-dependency", "index.js"), "export {};\n", 0o400);
  writeExclusiveFile(
    resolve(nodeModulesRoot, ".pnpm-workspace-state.json"),
    "{\"fixture\":\"before-deploy\"}\n",
    0o600,
  );
  writeExclusiveFile(resolve(storeRoot, "fixture-integrity-store", "integrity.json"), "{}\n", 0o400);
  const fixtureProviderRoot = resolve(sourceRoot, "packages", "release-fixture-provider");
  mkdirSync(resolve(fixtureProviderRoot, "dist"), { recursive: true, mode: 0o700 });
  writeExclusiveFile(
    resolve(fixtureProviderRoot, "package.json"),
    "{\"name\":\"@omega/release-fixture-provider\",\"type\":\"module\",\"exports\":\"./dist/index.js\"}\n",
    0o400,
  );
  writeExclusiveFile(resolve(fixtureProviderRoot, "dist", "index.js"), "export const fixture = true;\n", 0o400);
  const callback = options.buildLauncher;
  const result = callback({
    repoRoot: sourceRoot,
    launcherPath: resolve(sourceRoot, "packages", "cli", "dist", "index.js"),
    source,
    toolchain: options.toolchain,
    env: buildEnvironment,
    storeRoot,
    nodeModulesRoot,
  });
  if (result?.status !== 0 || result?.error !== undefined) {
    throw new Error("Terminal-Bench release gate could not freshly build the repository CLI launcher");
  }
  return {
    sourceRoot,
    storeRoot,
    nodeModulesRoot,
    trackedSource: {
      treeSha256: source.treeSha.padEnd(64, "0").slice(0, 64),
      fileCount: Object.keys(source.files).length,
      symlinkCount: 0,
      totalBytes: 0,
    },
    pnpmVersion: "test-fixture",
    nodeVersion: "test-fixture",
    packageManager: "pnpm@test-fixture",
    testOnly: true,
  };
}

function buildReleaseLauncher(source, options = {}) {
  const toolchain = options.toolchain ?? captureTerminalBenchReleaseToolchain(options);
  const builderRoot = resolve(options.builderRoot);
  canonicalDirectoryIdentity(builderRoot, "Terminal-Bench private release builder", { ownerOnly: true });
  const environmentRoot = resolve(builderRoot, "environment");
  const buildEnvironment = releaseBuilderEnvironment(toolchain, environmentRoot);
  let builder;
  if (typeof options.buildLauncher === "function") {
    if (options.testOnly !== true) {
      throw new Error("Terminal-Bench production release gate forbids custom builder seams");
    }
    builder = createTestFixtureBuilder(source, { ...options, toolchain }, builderRoot, buildEnvironment);
  } else {
    const sourceRoot = resolve(builderRoot, "source");
    const storeRoot = resolve(builderRoot, "pnpm-store");
    const clone = runTrustedTool(toolchain.git, [
      "-c", "core.hooksPath=/dev/null",
      "-c", "protocol.file.allow=always",
      "clone", "--no-local", "--no-checkout", "--no-hardlinks", source.repoRoot, sourceRoot,
    ], toolchain, {
      spawn: options.spawn,
      spawnOptions: {
        cwd: builderRoot,
        env: buildEnvironment,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      },
    });
    if (clone?.status !== 0 || clone?.error !== undefined) {
      throw new Error("Terminal-Bench release gate could not clone the clean committed source into its private builder");
    }
    const checkout = runTrustedTool(toolchain.git, [
      "-C", sourceRoot, "-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--force", source.gitSha,
    ], toolchain, {
      spawn: options.spawn,
      spawnOptions: { env: buildEnvironment, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    });
    if (checkout?.status !== 0 || checkout?.error !== undefined) {
      throw new Error("Terminal-Bench release gate could not check out the exact clean commit in its private builder");
    }
    const head = gitCommand(sourceRoot, ["rev-parse", "--verify", "HEAD"], { ...options, toolchain }).trim();
    const tree = gitCommand(sourceRoot, ["rev-parse", "--verify", "HEAD^{tree}"], { ...options, toolchain }).trim();
    const status = gitCommand(sourceRoot, ["status", "--porcelain=v1", "--untracked-files=all"], { ...options, toolchain });
    if (head !== source.gitSha || tree !== source.treeSha || status.trim().length !== 0) {
      throw new Error("Terminal-Bench private builder snapshot is not the exact clean committed source");
    }
    const list = runTrustedTool(toolchain.git, ["-C", sourceRoot, "ls-files", "-z"], toolchain, {
      spawn: options.spawn,
      spawnOptions: { env: buildEnvironment, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    });
    if (list?.status !== 0 || list?.error !== undefined) {
      throw new Error("Terminal-Bench release gate could not enumerate its clean committed builder source");
    }
    const trackedPaths = String(list.stdout ?? "").split("\0").filter(Boolean);
    if (trackedPaths.length === 0) throw new Error("Terminal-Bench private builder has no committed source files");
    const trackedSource = trackedSourceSummary(sourceRoot, trackedPaths);
    for (const [relativePath, expectedSha256] of Object.entries(source.files)) {
      const record = readRegularFileRecord(resolve(sourceRoot, relativePath), `private builder source ${relativePath}`);
      if (record.sha256 !== expectedSha256) {
        throw new Error(`Terminal-Bench private builder source differs from the committed binding: ${relativePath}`);
      }
    }
    rmSync(resolve(sourceRoot, ".git"), { recursive: true, force: true });
    if (existsSync(resolve(sourceRoot, "node_modules")) || existsSync(storeRoot)) {
      throw new Error("Terminal-Bench private builder must begin without dependencies or a package store");
    }
    const lock = readRegularFileRecord(resolve(sourceRoot, "pnpm-lock.yaml"), "private builder frozen lockfile");
    if (lock.sha256 !== source.files["pnpm-lock.yaml"]) {
      throw new Error("Terminal-Bench private builder lockfile differs from the clean committed source");
    }
    const packageJson = parseJsonBytes(
      readRegularFile(resolve(sourceRoot, "package.json"), "private builder root package.json"),
      "private builder root package.json",
    );
    const pnpmVersion = trustedToolVersion(toolchain.pnpm, ["--version"], toolchain, buildEnvironment, options);
    const nodeVersion = trustedToolVersion(toolchain.node, ["--version"], toolchain, buildEnvironment, options);
    if (packageJson.packageManager !== `pnpm@${pnpmVersion}`) {
      throw new Error("Terminal-Bench private builder pnpm version does not match the committed packageManager pin");
    }
    const installArgs = [
      "--dir", sourceRoot,
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--verify-store-integrity",
      "--package-import-method=copy",
      "--side-effects-cache=false",
      "--store-dir", storeRoot,
    ];
    const install = runTrustedTool(toolchain.pnpm, installArgs, toolchain, {
      spawn: options.spawn,
      spawnOptions: {
        cwd: sourceRoot,
        env: buildEnvironment,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      },
    });
    if (install?.status !== 0 || install?.error !== undefined) {
      throw new Error("Terminal-Bench private builder could not install frozen lock-integrity-verified dependencies");
    }
    const nodeModulesRoot = resolve(sourceRoot, "node_modules");
    const dependenciesBeforeBuild = immutableTreeSummary(
      nodeModulesRoot,
      "Terminal-Bench private installed dependency tree",
      { allowedRoot: sourceRoot, rejectHardlinks: true },
    );
    const storeBeforeBuild = immutableTreeSummary(
      storeRoot,
      "Terminal-Bench private pnpm content-addressed store",
      { allowedRoot: builderRoot, rejectHardlinks: true },
    );
    const build = runTrustedTool(toolchain.pnpm, ["--dir", sourceRoot, "-r", "--sort", "run", "build"], toolchain, {
      spawn: options.spawn,
      spawnOptions: {
        cwd: sourceRoot,
        env: buildEnvironment,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      },
    });
    if (build?.status !== 0 || build?.error !== undefined) {
      throw new Error("Terminal-Bench release gate could not build the clean private workspace");
    }
    const dependenciesAfterBuild = immutableTreeSummary(
      nodeModulesRoot,
      "Terminal-Bench private installed dependency tree",
      { allowedRoot: sourceRoot, rejectHardlinks: true },
    );
    const storeAfterBuild = immutableTreeSummary(
      storeRoot,
      "Terminal-Bench private pnpm content-addressed store",
      { allowedRoot: builderRoot, rejectHardlinks: true },
    );
    if (
      !sameTreeSummary(dependenciesBeforeBuild, dependenciesAfterBuild) ||
      !sameTreeSummary(storeBeforeBuild, storeAfterBuild) ||
      !sameTreeSummary(trackedSource, trackedSourceSummary(sourceRoot, trackedPaths))
    ) {
      throw new Error("Terminal-Bench private builder source or dependency bytes changed during build");
    }
    builder = {
      sourceRoot,
      storeRoot,
      nodeModulesRoot,
      trackedPaths,
      trackedSource,
      pnpmVersion,
      nodeVersion,
      packageManager: packageJson.packageManager,
      dependencies: dependenciesAfterBuild,
      store: storeAfterBuild,
      lockSha256: lock.sha256,
      testOnly: false,
    };
  }
  const launcherPath = resolve(builder.sourceRoot, "packages", "cli", "dist", "index.js");
  const launcherRecord = readRegularFileRecord(launcherPath, "repository CLI launcher");
  const sourceAfterBuild = captureCommittedReleaseSource(options);
  if (!sourceBindingsEqual(source, sourceAfterBuild)) {
    throw new Error("Terminal-Bench release gate source changed while building the CLI launcher");
  }
  const dependencies = builder.dependencies ?? immutableTreeSummary(
    builder.nodeModulesRoot,
    "Terminal-Bench test-fixture private installed dependency tree",
    { allowedRoot: builder.sourceRoot, rejectHardlinks: true },
  );
  const store = builder.store ?? immutableTreeSummary(
    builder.storeRoot,
    "Terminal-Bench test-fixture private pnpm store",
    { allowedRoot: builderRoot, rejectHardlinks: true },
  );
  const provenance = {
    kind: RELEASE_BUILDER_KIND,
    derivation: builder.testOnly === true
      ? "test-fixture-private-source-copy"
      : "private-no-local-clone-of-clean-commit",
    cleanCommittedGitSha: source.gitSha,
    committedTreeSha: source.treeSha,
    trackedSource: builder.trackedSource,
    lockfile: {
      path: "pnpm-lock.yaml",
      sha256: builder.lockSha256 ?? source.files["pnpm-lock.yaml"],
      frozen: true,
    },
    packageManager: {
      declared: builder.packageManager,
      pnpmVersion: builder.pnpmVersion,
      nodeVersion: builder.nodeVersion,
      pnpmExecutableSha256: toolchain.pnpm.sha256,
      nodeExecutableSha256: toolchain.node.sha256,
    },
    install: {
      store: "fresh-private-nonshared-content-addressed-store",
      frozenLockfile: true,
      verifyStoreIntegrity: true,
      packageImportMethod: "copy-no-shared-hardlinks",
      dependencyLifecycleScripts: "disabled",
      parentEnvironmentInheritance: "none",
    },
    dependencies,
    store,
    build: "pnpm --dir <private-clean-commit-snapshot> -r --sort run build",
    ...(builder.testOnly === true ? { testFixture: true } : {}),
  };
  return {
    path: launcherPath,
    bytes: launcherRecord.bytes,
    sha256: launcherRecord.sha256,
    size: launcherRecord.identity.size,
    build: provenance.build,
    builder: {
      ...builder,
      root: builderRoot,
      environment: buildEnvironment,
      provenance,
    },
  };
}

function recheckReleaseBuilder(prepared) {
  const builder = prepared.launcher.builder;
  const identity = canonicalDirectoryIdentity(
    builder.root,
    "Terminal-Bench private release builder",
    { ownerOnly: true },
  );
  if (!sameDirectoryIdentity(identity, prepared.builderIdentity)) {
    throw new Error("Terminal-Bench private release builder identity changed after build");
  }
  const launcher = readRegularFileRecord(prepared.launcher.path, "private builder CLI launcher");
  if (launcher.sha256 !== prepared.launcher.sha256 || launcher.identity.size !== prepared.launcher.size) {
    throw new Error("Terminal-Bench private builder launcher changed after build");
  }
  const dependencies = immutableTreeSummary(
    builder.nodeModulesRoot,
    "Terminal-Bench private installed dependency tree",
    { allowedRoot: builder.sourceRoot, rejectHardlinks: true },
  );
  const store = immutableTreeSummary(
    builder.storeRoot,
    "Terminal-Bench private pnpm content-addressed store",
    { allowedRoot: builder.root, rejectHardlinks: true },
  );
  if (
    !sameTreeSummary(dependencies, builder.provenance.dependencies) ||
    !sameTreeSummary(store, builder.provenance.store)
  ) {
    throw new Error("Terminal-Bench private builder dependency or store bytes changed after build");
  }
  if (
    Array.isArray(builder.trackedPaths) &&
    !sameTreeSummary(trackedSourceSummary(builder.sourceRoot, builder.trackedPaths), builder.trackedSource)
  ) {
    throw new Error("Terminal-Bench private builder committed source bytes changed after build");
  }
  const lock = readRegularFileRecord(resolve(builder.sourceRoot, "pnpm-lock.yaml"), "private builder frozen lockfile");
  if (lock.sha256 !== builder.provenance.lockfile.sha256) {
    throw new Error("Terminal-Bench private builder frozen lockfile changed after build");
  }
  return { dependencies, store, launcherSha256: launcher.sha256 };
}

function recheckReleaseBindings(prepared, options = {}) {
  const source = captureCommittedReleaseSource(options);
  if (!sourceBindingsEqual(source, prepared.sourceBinding)) {
    throw new Error("Terminal-Bench release gate source or committed Git identity changed during execution");
  }
  const launcher = readRegularFileRecord(prepared.launcher.path, "repository CLI launcher");
  if (launcher.sha256 !== prepared.launcher.sha256) {
    throw new Error("Terminal-Bench release gate launcher changed during execution");
  }
  if (prepared.paths?.launcher !== undefined) {
    recheckPrivateReleaseDockerExecutable(prepared, prepared.paths);
    const copiedLauncher = readRegularFileRecord(prepared.paths.launcher, "private release CLI launcher");
    if (copiedLauncher.sha256 !== prepared.launcher.sha256) {
      throw new Error("Terminal-Bench release gate private launcher changed during execution");
    }
    const runtimeBinding = releaseRuntimeArtifactBinding(prepared.paths.runtime);
    const childRuntimeCaps = assertTerminalBenchReleaseRuntimeHasNoKnownCaps(prepared.paths.runtime);
    const expectedRuntimeBinding = prepared.paths.runtimeBinding;
    if (
      runtimeBinding.treeSha256 !== expectedRuntimeBinding.treeSha256 ||
      runtimeBinding.entrySha256 !== expectedRuntimeBinding.entrySha256 ||
      runtimeBinding.fileCount !== expectedRuntimeBinding.fileCount ||
      runtimeBinding.symlinkCount !== expectedRuntimeBinding.symlinkCount ||
      canonicalJson(childRuntimeCaps) !== canonicalJson(expectedRuntimeBinding.childRuntimeCaps)
    ) {
      throw new Error("Terminal-Bench release gate private CLI runtime changed during execution");
    }
    const runtimeManifest = readRegularFileRecord(prepared.paths.runtimeManifest, "private CLI runtime manifest");
    if (
      runtimeManifest.sha256 !== expectedRuntimeBinding.manifestSha256 ||
      runtimeManifest.identity.size !== expectedRuntimeBinding.manifestSize
    ) {
      throw new Error("Terminal-Bench release gate private CLI runtime manifest changed during execution");
    }
    recheckPnpmDeployState(prepared.launcher.builder, expectedRuntimeBinding.pnpmWorkspaceState);
    recheckPnpmWorkspaceMaterialization(
      prepared.paths.runtime,
      expectedRuntimeBinding.pnpmWorkspaceMaterialization,
    );
  }
  const toolchain = recheckReleaseToolchain(prepared.toolchain);
  const builder = recheckReleaseBuilder(prepared);
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  return { source, toolchain, builder };
}

function defaultConnectStorePath(env) {
  const base = cleanText(env.OMEGA_HOME) ?? resolve(homedir(), ".omega");
  const profile = cleanText(env.OMEGA_PROFILE);
  if (profile === undefined || profile === "default") return resolve(base, "connect.json");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(profile)) {
    throw new Error("Terminal-Bench release gate cannot use an unsafe Omega profile name");
  }
  return resolve(base, "profiles", profile, "connect.json");
}

function configuredConnectStorePath(options = {}) {
  const env = options.env ?? process.env;
  const storePath = resolve(options.connectStorePath ?? defaultConnectStorePath(env));
  if (basename(storePath) !== "connect.json") {
    throw new Error("Terminal-Bench release gate requires the canonical Omega Connect connect.json store");
  }
  return storePath;
}

export function assertNoApiKeyFallback(env = process.env) {
  const configured = API_KEY_FALLBACK_ENV.filter((name) => cleanText(env[name]) !== undefined);
  if (configured.length > 0) {
    throw new Error(`Terminal-Bench release gate rejects API-key fallback (${configured.join(", ")})`);
  }
}

function assertNoCredentialEnvironmentOverride(env = process.env) {
  const configured = CREDENTIAL_OVERRIDE_ENV.filter((name) => cleanText(env[name]) !== undefined);
  if (configured.length > 0) {
    throw new Error(`Terminal-Bench release gate requires stored OAuth and rejects credential environment overrides (${configured.join(", ")})`);
  }
}

function safeCredentialSource(value) {
  return ["login", "reuse", "manual"].includes(value) ? value : "stored";
}

/**
 * Read only the non-secret state required to prove a stored ChatGPT OAuth
 * binding. The access token is never returned, logged, or included in a
 * receipt.
 */
export function storedOpenAiChatgptOauthBinding(options = {}) {
  const env = options.env ?? process.env;
  assertNoApiKeyFallback(env);
  assertNoCredentialEnvironmentOverride(env);
  const storePath = configuredConnectStorePath({ ...options, env });
  let storeRecord;
  try {
    storeRecord = readRegularFileRecord(storePath, "Omega Connect credential store");
  } catch {
    throw new Error("Terminal-Bench release gate requires a stored OpenAI ChatGPT OAuth credential");
  }
  if ((storeRecord.identity.mode & 0o077) !== 0) {
    throw new Error("Terminal-Bench release gate refuses an OpenAI credential store with group or world access");
  }
  const config = parseJsonBytes(storeRecord.bytes, "Omega Connect credential store");
  if (config?.tosAcknowledged !== true) {
    throw new Error("Terminal-Bench release gate requires the stored OpenAI OAuth acknowledgement");
  }
  const credential = config?.credentials?.openai;
  if (!isRecord(credential)) {
    throw new Error("Terminal-Bench release gate requires a stored OpenAI ChatGPT OAuth credential");
  }
  if (credential.vendor !== "openai") {
    throw new Error("Terminal-Bench release gate requires a stored OpenAI ChatGPT OAuth credential");
  }
  if (credential.authMode === "apiKey") {
    throw new Error("Terminal-Bench release gate rejects stored OpenAI API-key authentication");
  }
  const secret = typeof credential.secret === "string" ? cleanText(credential.secret) : undefined;
  if (credential.authMode !== "oauth" || secret === undefined) {
    throw new Error("Terminal-Bench release gate requires stored OpenAI ChatGPT OAuth authentication");
  }
  const accountId = typeof credential.meta?.chatgptAccountId === "string"
    ? cleanText(credential.meta.chatgptAccountId)
    : undefined;
  if (accountId === undefined) {
    throw new Error("Terminal-Bench release gate requires an account-bound OpenAI ChatGPT OAuth credential");
  }
  return {
    kind: "openai-chatgpt-oauth",
    accountBindingSha256: sha256Hex(accountId),
    credentialSource: safeCredentialSource(credential.source),
  };
}

export function assertReleaseRuntimePolicy(env = process.env) {
  const routeOverrides = configuredModelProviderSetupOverrides(env);
  if (routeOverrides.length > 0) {
    throw new Error(
      `Terminal-Bench release gate rejects inherited setup, model, or provider overrides (${routeOverrides.join(", ")})`,
    );
  }
  if (env.TUI_SIM_FIXTURE_PLAN_ONLY === "1") {
    throw new Error("Terminal-Bench release gate cannot run in fixture-plan mode");
  }
  const caps = CAP_ENV.filter((name) => cleanText(env[name]) !== undefined);
  if (caps.length > 0) {
    throw new Error(`Terminal-Bench release gate rejects token or cost caps (${caps.join(", ")})`);
  }
  const childRuntimeCaps = CHILD_RUNTIME_CAP_ENV.filter((name) => cleanText(env[name]) !== undefined);
  if (childRuntimeCaps.length > 0) {
    throw new Error(`Terminal-Bench release gate rejects child runtime caps (${childRuntimeCaps.join(", ")})`);
  }
  const turnCaps = TURN_CAP_ENV.filter((name) => cleanText(env[name]) !== undefined);
  if (turnCaps.length > 0) {
    throw new Error(`Terminal-Bench release gate rejects agent-turn caps (${turnCaps.join(", ")})`);
  }
  const providerDeadlines = PROVIDER_DEADLINE_ENV.filter((name) => cleanText(env[name]) !== undefined);
  if (providerDeadlines.length > 0) {
    throw new Error(`Terminal-Bench release gate rejects provider operation deadlines (${providerDeadlines.join(", ")})`);
  }
  for (const name of [RELEASE_UNBOUNDED_TURNS_ENV, RELEASE_UNBOUNDED_TOOL_TIMEOUT_ENV]) {
    if (cleanText(env[name]) !== undefined) {
      throw new Error(`Terminal-Bench release gate rejects inherited ${name}; only the gate may set the release sentinel`);
    }
  }
  if (cleanText(env.TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID) !== undefined) {
    throw new Error("Terminal-Bench release gate rejects inherited model-sandbox image IDs; only the batch may bind its fresh build");
  }
  for (const name of [
    TERMINAL_BENCH_RELEASE_TASK_ID_ENV,
    TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV,
    RELEASE_TASK_RUNTIME_IMAGE_ID_ENV,
    RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV,
    RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV,
    RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV,
    RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV,
    RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV,
    RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV,
    RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV,
    RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV,
  ]) {
    if (cleanText(env[name]) !== undefined) {
      throw new Error(`Terminal-Bench release gate rejects inherited ${name}; only the batch may bind a selected task`);
    }
  }
  const evidenceOutputs = RELEASE_RUNTIME_EVIDENCE_OUTPUT_ENV.filter((name) => cleanText(env[name]) !== undefined);
  if (evidenceOutputs.length > 0) {
    throw new Error(`Terminal-Bench release gate rejects inherited runtime evidence output paths (${evidenceOutputs.join(", ")})`);
  }
  assertReleaseConfiguration(RELEASE_MODEL, RELEASE_EFFORT, ["--model", RELEASE_MODEL]);
  return {
    backend: "openai",
    model: RELEASE_MODEL,
    effort: RELEASE_EFFORT,
    officialTrialPolicy: "one fresh official trial per selected task",
    harnessWallClockCap: "none",
    providerOperationDeadline: "none",
    runtimeTurnCap: "none-release-unbounded-sentinel",
    toolOperationDeadline: "none",
    tokenCap: "none",
    costCap: "none",
    noProgressWatchdog: "disabled",
    harnessContinuationPolicy: "disabled",
    transportRetryPolicy: RELEASE_TRANSPORT_RETRY_POLICY,
  };
}

function verifiedSourceReceipt(options) {
  const sourceReceiptPath = requirePath(options.sourceReceiptPath, "--source-receipt");
  const bytes = readRegularFile(sourceReceiptPath, "source-integrity receipt");
  const supplied = parseJsonBytes(bytes, "source-integrity receipt");
  assertExactReleaseSourceIds(supplied?.selectedTaskIds);
  const selectedTasks = supplied?.selectedTasks;
  if (!Array.isArray(selectedTasks) || selectedTasks.length !== REAL_TEN_TRIAL_CANDIDATE_IDS.length) {
    throw new Error("source-integrity receipt must bind exactly ten selected task content hashes");
  }

  let live;
  try {
    const verify = options.verifySourceIntegrity ?? verifyTerminalBenchSourceIntegrity;
    const receiptQuarantineIds = Array.isArray(supplied?.quarantined)
      ? supplied.quarantined.map((entry) => entry?.id)
      : [];
    live = verify({
      quarantineIds: options.quarantineIds ?? receiptQuarantineIds,
      env: options.env ?? process.env,
      release: true,
      selectedTaskIds: REAL_TEN_TRIAL_CANDIDATE_IDS,
    });
  } catch {
    throw new Error("Terminal-Bench source-integrity receipt is stale or cannot be reverified against the current source");
  }
  if (canonicalJson(supplied) !== canonicalJson(live)) {
    throw new Error("Terminal-Bench source-integrity receipt is stale, altered, or bound to a different source");
  }
  return {
    path: sourceReceiptPath,
    bytes,
    sha256: sha256Hex(bytes),
    receipt: live,
  };
}

function releaseDatasetRoot(lock) {
  return resolve(DEFAULT_REPO_ROOT, lock.path);
}

function selectedCanonicalTerminalBenchRecords(sourceReceipt) {
  const { lock, sha256: lockSha256 } = loadCanonicalTerminalBenchSourceLock();
  if (
    lockSha256 !== TERMINAL_BENCH_CANONICAL_LOCK_SHA256 ||
    lock.records !== TERMINAL_BENCH_CANONICAL_RECORD_COUNT ||
    Object.keys(lock.tasks).length !== TERMINAL_BENCH_CANONICAL_RECORD_COUNT
  ) {
    throw new Error("Terminal-Bench release gate requires the canonical full 89-task source lock map");
  }
  const datasetRoot = releaseDatasetRoot(lock);
  const receiptHashes = new Map(sourceReceipt.selectedTasks.map((entry) => [entry?.id, entry?.contentSha256]));
  return REAL_TEN_TRIAL_CANDIDATE_IDS.map((sourceId) => {
    const material = readTerminalBenchTaskMaterial(resolve(datasetRoot, sourceId));
    const lockedHash = checkedSha256(lock.tasks[sourceId], `source lock hash for ${sourceId}`);
    const receiptHash = checkedSha256(receiptHashes.get(sourceId), `source-integrity receipt hash for ${sourceId}`);
    if (material.contentSha256 !== lockedHash || lockedHash !== receiptHash) {
      throw new Error(`Terminal-Bench selected source task ${sourceId} does not match its receipt-bound content hash`);
    }
    return terminalBenchCorpusRecord(material);
  });
}

function exactCanonicalReleaseTasks(records, sourceReceipt) {
  if (!Array.isArray(records)) throw new Error("Terminal-Bench canonical corpus did not produce task records");
  const bySourceId = new Map();
  for (const task of records) {
    const sourceId = cleanText(task?.terminalBench?.taskName);
    if (sourceId !== undefined) bySourceId.set(sourceId, task);
  }
  const receiptHashes = new Map(sourceReceipt.selectedTasks.map((entry) => [entry?.id, entry?.contentSha256]));
  const selected = [];
  for (const sourceId of REAL_TEN_TRIAL_CANDIDATE_IDS) {
    const task = bySourceId.get(sourceId);
    if (task === undefined) {
      throw new Error(`Terminal-Bench canonical corpus is missing selected source task ${sourceId}`);
    }
    const canonicalId = `terminal-bench-2-1-${sourceId}`;
    if (
      task.id !== canonicalId ||
      task.family !== TERMINAL_BENCH_FAMILY ||
      task.terminalBench?.version !== TERMINAL_BENCH_DATASET_VERSION ||
      task.terminalBench?.taskName !== sourceId
    ) {
      throw new Error(`Terminal-Bench source task ${sourceId} did not map to its exact canonical record`);
    }
    const receiptHash = checkedSha256(receiptHashes.get(sourceId), `source-integrity receipt hash for ${sourceId}`);
    if (task.terminalBench.contentSha256 !== receiptHash || task.evaluator?.contentSha256 !== receiptHash) {
      throw new Error(`Terminal-Bench canonical record ${canonicalId} is not cryptographically bound to the source-integrity receipt`);
    }
    selected.push(task);
  }
  if (new Set(selected.map((task) => task.id)).size !== REAL_TEN_TRIAL_CANDIDATE_IDS.length) {
    throw new Error("Terminal-Bench release gate selected canonical records are not unique");
  }
  return selected;
}

function releaseChildEnvironment(_env, prepared) {
  const child = { ...prepared.paths.processEnvironment };
  Object.assign(child, {
    TUI_SIM_BACKEND: "openai",
    TUI_SIM_EFFORT: RELEASE_EFFORT,
    TUI_SIM_REQUIRED_MODEL: RELEASE_MODEL,
    TUI_SIM_REQUIRED_EFFORT: RELEASE_EFFORT,
    TUI_SIM_NO_PROGRESS_STALL_MS: "0",
    TUI_SIM_MAX_CONTINUATIONS: "0",
    TUI_SIM_CONTINUATIONS: "0",
    // The CLI checks this release-only mode before constructing a provider and
    // omits its normal 300-second operation deadline.
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    [RELEASE_CODEX_FORCE_HTTP1_ENV]: "1",
    [RELEASE_CODEX_FETCH_RETRIES_ENV]: "0",
    [RELEASE_UNBOUNDED_TURNS_ENV]: "unbounded",
    [RELEASE_UNBOUNDED_TOOL_TIMEOUT_ENV]: "0",
    [RELEASE_GATE_ENV]: "1",
    // Force chat's profile resolution onto the exact credential store audited
    // during preflight. This also prevents a persisted profile budget from
    // replacing the release gate's explicit no-cap policy.
    OMEGA_HOME: dirname(prepared.connectStorePath),
    OMEGA_PROFILE: "default",
    TUI_SIM_RUN_DIR: prepared.runDir,
    TUI_SIM_WORKSPACE_DIR: resolve(prepared.runDir, "workspaces"),
    [TERMINAL_BENCH_ROOT_ENV]: prepared.paths.taskSnapshot,
    TUI_SIM_RELEASE_TASK_SNAPSHOT_ROOT: prepared.paths.taskSnapshot,
    TUI_SIM_RELEASE_SELECTED_SPEC_SHA256: prepared.selectedSpecSha256,
    OMEGA_BIN: prepared.paths.launcher,
    TUI_SIM_RELEASE_OMEGA_BIN_SHA256: prepared.launcher.sha256,
    TUI_SIM_RELEASE_OAUTH_ACCOUNT_BINDING_SHA256: prepared.auth.accountBindingSha256,
    TUI_SIM_RELEASE_DOCKER_BIN: recheckPrivateReleaseDockerExecutable(prepared, prepared.paths).absolutePath,
    TUI_SIM_RELEASE_DOCKER_BIN_SHA256: prepared.toolchain.docker.sha256,
    TUI_SIM_RELEASE_NODE_BIN: prepared.toolchain.node.path,
    TUI_SIM_RELEASE_NODE_BIN_SHA256: prepared.toolchain.node.sha256,
    TUI_SIM_RELEASE_IMAGE_LOCK_SHA256: prepared.imageLock.sha256,
    TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256: RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
    [RELEASE_OUTPUT_BOUNDARY_ENV]: privateReleaseOutputBoundaryEnvironment(prepared.outputBoundary),
  });
  return child;
}

export async function prepareTerminalBenchReleaseGate(options = {}) {
  const env = options.env ?? process.env;
  assertReleaseInputsAreCanonical(options, env);
  assertNoTerminalBenchReleaseProcessInjection(env);
  assertNoApiKeyFallback(env);
  assertNoCredentialEnvironmentOverride(env);
  const policy = assertReleaseRuntimePolicy(env);
  const runDir = assertFreshReleaseRunDirectory(requirePath(options.runDir, "--run-dir"));
  const outputBoundary = captureReleaseOutputBoundary(runDir);
  if (pathWithin(DEFAULT_REPO_ROOT, runDir)) {
    throw new Error("Terminal-Bench release gate requires output outside the executing repository");
  }
  const toolchain = captureTerminalBenchReleaseToolchain({ ...options, env });
  recheckReleaseToolchain(toolchain);
  const boundOptions = { ...options, env, toolchain };
  const sourceBinding = captureCommittedReleaseSource(boundOptions);
  const governance = loadCanonicalReleaseGovernance(options);
  if (governance.testOnly !== true) {
    if (typeof options.verifySourceIntegrity === "function") {
      throw new Error("Terminal-Bench source-integrity verifier injection is test-only");
    }
    if (typeof options.loadCanonicalRecords === "function") {
      throw new Error("Terminal-Bench canonical record injection is test-only");
    }
    if (options.testDatasetRoot !== undefined) {
      throw new Error("Terminal-Bench dataset fixture injection is test-only");
    }
  }
  const dockerRuntime = captureTerminalBenchReleaseDockerRuntime(
    { ...options, env },
    toolchain,
    governance.testOnly === true,
  );
  const source = verifiedSourceReceipt({ ...options, env });
  const connectStorePath = configuredConnectStorePath({ ...options, env });
  const auth = storedOpenAiChatgptOauthBinding({ ...options, env, connectStorePath });
  if (governance.testOnly !== true && String(env[RELEASE_CLEAN_ENTRYPOINT_ENV] ?? "") !== "1") {
    throw new Error("Terminal-Bench promotional release requires the canonical pre-Node minimal-environment entrypoint");
  }
  const authority = loadTerminalBenchReleaseAuthority(options.authorityDir);
  const authorityPublicDer = authority.publicKey.export({ type: "spki", format: "der" });
  const governancePublicDer = governance.publicKey.export({ type: "spki", format: "der" });
  if (
    authority.keyId !== governance.keyId ||
    !Buffer.from(authorityPublicDer).equals(Buffer.from(governancePublicDer))
  ) {
    throw new Error("Terminal-Bench campaign authority does not match the committed canonical governance key");
  }
  const imageLock = options.loadImageLock?.() ?? loadTerminalBenchReleaseImageLock();
  if (
    imageLock?.sha256 !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256 ||
    imageLock?.lock?.kind !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_KIND
  ) {
    throw new Error("Terminal-Bench campaign image lock does not match the committed canonical lock");
  }
  const canonicalRecords = typeof options.loadCanonicalRecords === "function"
    ? options.loadCanonicalRecords(source.receipt)
    : selectedCanonicalTerminalBenchRecords(source.receipt);
  const canonicalTasks = exactCanonicalReleaseTasks(canonicalRecords, source.receipt);
  const canonicalCorpusBytes = Buffer.from(`${JSON.stringify(canonicalTasks, null, 2)}\n`, "utf8");
  const canonicalCorpusSha256 = sha256Hex(canonicalCorpusBytes);
  const selectedTasks = bindTerminalBenchReleaseImages(canonicalTasks, imageLock.lock).map((task) => ({
    ...task,
    fingerprints: materialTaskEvidenceFingerprints(task, canonicalCorpusSha256),
  }));
  const selectedSpecBytes = Buffer.from(`${JSON.stringify(selectedTasks, null, 2)}\n`, "utf8");
  initializeReleaseOutputBoundary(outputBoundary);
  const builderRoot = resolve(outputBoundary.privateDir, "builder");
  mkdirSync(builderRoot, { mode: 0o700 });
  chmodSync(builderRoot, 0o700);
  const builderIdentity = canonicalDirectoryIdentity(
    builderRoot,
    "Terminal-Bench private release builder",
    { ownerOnly: true },
  );
  revalidateReleaseOutputBoundary(outputBoundary, { requireRun: true, requirePrivate: true });
  const launcher = buildReleaseLauncher(sourceBinding, {
    ...boundOptions,
    builderRoot,
    testOnly: governance.testOnly === true,
  });
  const label = safeReleaseLabel(options.label, runDir);
  return {
    kind: RELEASE_GATE_KIND,
    createdAt: new Date().toISOString(),
    runDir,
    outputBoundary,
    builderIdentity,
    label,
    repoRoot: DEFAULT_REPO_ROOT,
    gitSha: sourceBinding.gitSha,
    sourceBinding,
    toolchain,
    dockerRuntime,
    processEnvironmentPolicy: publicReleaseProcessEnvironmentPolicy(toolchain, dockerRuntime),
    launcher,
    authority,
    governance,
    imageLock,
    connectStorePath,
    auth,
    policy,
    source,
    canonicalTasks,
    selectedTasks,
    canonicalCorpusBytes,
    canonicalCorpusSha256,
    selectedSpecBytes,
    selectedSpecSha256: sha256Hex(selectedSpecBytes),
    testDatasetRoot: options.testDatasetRoot === undefined
      ? undefined
      : realpathSync(requirePath(options.testDatasetRoot, "test dataset root")),
    sourceIntegrityVerifier: governance.testOnly === true ? options.verifySourceIntegrity : undefined,
    batchDrivePath: DEFAULT_BATCH_DRIVE_PATH,
    deployLauncher: options.deployLauncher,
    childEnvironment: undefined,
  };
}

function copyVerifiedSnapshotTree(source, destination) {
  const info = lstatSync(source);
  if (info.isSymbolicLink()) {
    throw new Error("Terminal-Bench release gate refuses symlinked source task material");
  }
  if (info.isDirectory()) {
    mkdirSync(destination, { mode: 0o700 });
    for (const name of readdirSync(source).sort()) {
      copyVerifiedSnapshotTree(resolve(source, name), resolve(destination, name));
    }
    chmodSync(destination, 0o500);
    return;
  }
  if (!info.isFile()) {
    throw new Error("Terminal-Bench release gate refuses non-regular source task material");
  }
  writeExclusiveFile(destination, readRegularFile(source, "Terminal-Bench source task material"), 0o400);
}

function snapshotSelectedTaskMaterial(prepared, paths) {
  mkdirSync(paths.taskSnapshot, { mode: 0o700 });
  const lock = loadCanonicalTerminalBenchSourceLock().lock;
  const sourceRoot = prepared.testDatasetRoot ?? releaseDatasetRoot(lock);
  const entries = [];
  for (const task of prepared.selectedTasks) {
    const taskName = task.terminalBench.taskName;
    const source = resolve(sourceRoot, taskName);
    const destination = resolve(paths.taskSnapshot, taskName);
    if (!pathWithin(paths.taskSnapshot, destination)) {
      throw new Error("Terminal-Bench release task snapshot escaped its private root");
    }
    const before = readTerminalBenchTaskMaterial(source);
    const expectedSourceHash = prepared.governance.testOnly === true
      ? task.terminalBench.contentSha256
      : lock.tasks[taskName];
    if (before.contentSha256 !== task.terminalBench.contentSha256 || before.contentSha256 !== expectedSourceHash) {
      throw new Error(`Terminal-Bench release source task ${taskName} changed before private snapshotting`);
    }
    mkdirSync(destination, { mode: 0o700 });
    copyVerifiedSnapshotTree(resolve(source, "instruction.md"), resolve(destination, "instruction.md"));
    copyVerifiedSnapshotTree(resolve(source, "task.toml"), resolve(destination, "task.toml"));
    copyVerifiedSnapshotTree(resolve(source, "tests"), resolve(destination, "tests"));
    const copied = readTerminalBenchTaskMaterial(destination);
    if (
      copied.contentSha256 !== before.contentSha256 ||
      copied.toml.dockerImage !== task.terminalBench.dockerImage ||
      copied.toml.verifierTimeoutSec !== task.terminalBench.verifierTimeoutSec
    ) {
      throw new Error(`Terminal-Bench release task ${taskName} did not produce a private verified snapshot`);
    }
    chmodSync(destination, 0o500);
    entries.push({
      sourceTaskId: taskName,
      contentSha256: copied.contentSha256,
      dockerImage: copied.toml.dockerImage,
      verifierTimeoutSec: copied.toml.verifierTimeoutSec,
    });
  }
  chmodSync(paths.taskSnapshot, 0o500);
  return entries;
}

function portableRelativePath(root, path) {
  return relative(root, path).split(sep).join("/");
}

function copyPrivateRuntimeArtifact(source, destination) {
  const info = lstatSync(source);
  if (info.isSymbolicLink()) {
    throw new Error("Terminal-Bench refuses symlinks while materializing a private workspace package");
  }
  if (info.isDirectory()) {
    mkdirSync(destination, { mode: 0o700 });
    for (const name of readdirSync(source).sort()) {
      copyPrivateRuntimeArtifact(resolve(source, name), resolve(destination, name));
    }
    chmodSync(destination, 0o500);
    return;
  }
  if (!info.isFile()) {
    throw new Error("Terminal-Bench refuses non-file workspace package artifacts");
  }
  const mode = (info.mode & 0o111) === 0 ? 0o400 : 0o500;
  writeExclusiveFile(destination, readRegularFile(source, "private workspace package artifact"), mode);
}

function validPnpmWorkspaceMaterializationBinding(value) {
  if (
    value?.kind !== RELEASE_PNPM_WORKSPACE_MATERIALIZATION_KIND ||
    value?.policy !== RELEASE_PNPM_WORKSPACE_MATERIALIZATION_POLICY ||
    !Number.isInteger(value?.materializedCount) ||
    value.materializedCount < 0 ||
    !Array.isArray(value?.entries) ||
    value.entries.length !== value.materializedCount
  ) {
    return false;
  }
  const paths = [];
  for (const entry of value.entries) {
    if (
      !/^node_modules\/\.pnpm\/node_modules\/@omega\/[a-z0-9][a-z0-9-]*$/u.test(String(entry?.path ?? "")) ||
      entry?.packageName !== `@omega/${basename(entry.path)}` ||
      entry?.sourcePath !== `packages/${basename(entry.path)}` ||
      !validTreeSummary(entry?.runtimeTree) ||
      entry.runtimeTree.fileCount <= 0 ||
      entry.runtimeTree.symlinkCount !== 0
    ) {
      return false;
    }
    paths.push(entry.path);
  }
  return sameStringArray(paths, [...new Set(paths)].sort());
}

function materializePrivatePnpmWorkspaceLinks(root, builder) {
  const canonicalRoot = realpathSync(resolve(root));
  const hoistRoot = resolve(canonicalRoot, "node_modules", ".pnpm", "node_modules", "@omega");
  const escaping = [];
  function visit(current) {
    for (const name of readdirSync(current).sort()) {
      const path = resolve(current, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        let resolved;
        try {
          resolved = realpathSync(path);
        } catch {
          throw new Error("Terminal-Bench private CLI runtime contains a broken symlink");
        }
        if (resolved !== canonicalRoot && !pathWithin(canonicalRoot, resolved)) {
          escaping.push({ path, resolved });
        }
      } else if (info.isDirectory()) {
        visit(path);
      } else if (!info.isFile()) {
        throw new Error("Terminal-Bench private CLI runtime contains a non-file artifact");
      }
    }
  }
  visit(canonicalRoot);
  const entries = [];
  for (const link of escaping.sort((left, right) => left.path.localeCompare(right.path))) {
    const packageSegment = basename(link.path);
    const expectedSource = resolve(builder.sourceRoot, "packages", packageSegment);
    let canonicalExpectedSource;
    try {
      canonicalExpectedSource = realpathSync(expectedSource);
    } catch {
      throw new Error("Terminal-Bench private CLI runtime contains an unsupported escaping symlink");
    }
    if (
      dirname(link.path) !== hoistRoot ||
      !/^[a-z0-9][a-z0-9-]*$/u.test(packageSegment) ||
      canonicalExpectedSource !== link.resolved
    ) {
      throw new Error("Terminal-Bench private CLI runtime contains an unsupported escaping symlink");
    }
    const packageJson = parseJsonBytes(
      readRegularFile(resolve(expectedSource, "package.json"), "private workspace package manifest"),
      "private workspace package manifest",
    );
    if (packageJson?.name !== `@omega/${packageSegment}` || !existsSync(resolve(expectedSource, "dist"))) {
      throw new Error("Terminal-Bench private workspace package is not a built Omega package");
    }
    rmSync(link.path);
    mkdirSync(link.path, { mode: 0o700 });
    for (const name of readdirSync(expectedSource).sort()) {
      if (name === "node_modules") continue;
      if (name === ".git") throw new Error("Terminal-Bench private workspace package contains nested Git state");
      copyPrivateRuntimeArtifact(resolve(expectedSource, name), resolve(link.path, name));
    }
    chmodSync(link.path, 0o500);
    const copiedPackageJson = parseJsonBytes(
      readRegularFile(resolve(link.path, "package.json"), "materialized private workspace package manifest"),
      "materialized private workspace package manifest",
    );
    if (copiedPackageJson?.name !== packageJson.name) {
      throw new Error("Terminal-Bench materialized workspace package identity changed");
    }
    entries.push({
      path: portableRelativePath(canonicalRoot, link.path),
      packageName: packageJson.name,
      sourcePath: `packages/${packageSegment}`,
      runtimeTree: immutableTreeSummary(link.path, "materialized private workspace package", {
        allowedRoot: link.path,
        rejectHardlinks: true,
      }),
    });
  }
  const binding = {
    kind: RELEASE_PNPM_WORKSPACE_MATERIALIZATION_KIND,
    policy: RELEASE_PNPM_WORKSPACE_MATERIALIZATION_POLICY,
    materializedCount: entries.length,
    entries,
  };
  if (!validPnpmWorkspaceMaterializationBinding(binding)) {
    throw new Error("Terminal-Bench private workspace materialization binding is incomplete");
  }
  return binding;
}

function recheckPnpmWorkspaceMaterialization(root, binding) {
  if (!validPnpmWorkspaceMaterializationBinding(binding)) {
    throw new Error("Terminal-Bench private workspace materialization binding is incomplete");
  }
  for (const entry of binding.entries) {
    const path = resolve(root, entry.path);
    if (!pathWithin(root, path)) {
      throw new Error("Terminal-Bench materialized workspace package escaped the private runtime");
    }
    const packageJson = parseJsonBytes(
      readRegularFile(resolve(path, "package.json"), "materialized private workspace package manifest"),
      "materialized private workspace package manifest",
    );
    const runtimeTree = immutableTreeSummary(path, "materialized private workspace package", {
      allowedRoot: path,
      rejectHardlinks: true,
    });
    if (packageJson?.name !== entry.packageName || !sameTreeSummary(runtimeTree, entry.runtimeTree)) {
      throw new Error("Terminal-Bench materialized private workspace package changed");
    }
  }
  return binding;
}

function assertInternalRuntimeSymlink(root, path) {
  const target = readlinkSync(path);
  const resolved = realpathSync(path);
  if (!pathWithin(root, resolved)) {
    throw new Error("Terminal-Bench private CLI runtime contains an escaping symlink");
  }
  return { target, resolved: portableRelativePath(root, resolved) };
}

function privatizeReleaseRuntimeTree(root, current = root) {
  const info = lstatSync(current);
  if (info.isSymbolicLink()) {
    assertInternalRuntimeSymlink(root, current);
    return;
  }
  if (info.isDirectory()) {
    for (const name of readdirSync(current).sort()) {
      privatizeReleaseRuntimeTree(root, resolve(current, name));
    }
    chmodSync(current, 0o500);
    return;
  }
  if (!info.isFile()) throw new Error("Terminal-Bench private CLI runtime contains a non-file artifact");
  if (info.nlink > 1) {
    const record = readRegularFileRecord(current, "deployed CLI runtime artifact");
    const replacement = `${current}.omega-private-${randomUUID()}`;
    writeExclusiveFile(replacement, record.bytes, info.mode & 0o777);
    renameSync(replacement, current);
  }
  const privateInfo = lstatSync(current);
  if (!privateInfo.isFile() || privateInfo.nlink !== 1) {
    throw new Error("Terminal-Bench private CLI runtime retains an externally mutable hardlink");
  }
  chmodSync(current, (privateInfo.mode & 0o111) === 0 ? 0o400 : 0o500);
}

function releaseRuntimeArtifactBinding(root) {
  assertRegularDirectory(root, "Terminal-Bench private CLI runtime");
  const entries = [];
  function visit(current) {
    for (const name of readdirSync(current).sort()) {
      const path = resolve(current, name);
      const relativePath = portableRelativePath(root, path);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        const link = assertInternalRuntimeSymlink(root, path);
        entries.push({ path: relativePath, type: "symlink", target: link.target, resolved: link.resolved });
      } else if (info.isDirectory()) {
        entries.push({ path: relativePath, type: "directory", mode: info.mode & 0o7777 });
        visit(path);
      } else if (info.isFile()) {
        const record = readRegularFileRecord(path, `private CLI runtime artifact ${relativePath}`);
        if (record.identity.nlink > 1) {
          throw new Error("Terminal-Bench private CLI runtime contains an externally mutable hardlink");
        }
        entries.push({
          path: relativePath,
          type: "file",
          sha256: record.sha256,
          size: record.identity.size,
          mode: record.identity.mode,
        });
      } else {
        throw new Error("Terminal-Bench private CLI runtime contains an unsupported artifact");
      }
    }
  }
  visit(root);
  const entryPath = "dist/index.js";
  const entry = entries.find((value) => value.path === entryPath && value.type === "file");
  if (entry === undefined) throw new Error("Terminal-Bench private CLI runtime has no deployed CLI entrypoint");
  return {
    kind: "omega-terminal-bench-private-cli-runtime/v1",
    entryPath,
    entrySha256: entry.sha256,
    treeSha256: sha256Hex(Buffer.from(canonicalJson(entries), "utf8")),
    fileCount: entries.filter((value) => value.type === "file").length,
    symlinkCount: entries.filter((value) => value.type === "symlink").length,
    entries,
  };
}

export function assertTerminalBenchReleaseRuntimeHasNoKnownCaps(root) {
  const canonicalRoot = realpathSync(resolve(root));
  if (canonicalRoot !== resolve(root)) {
    throw new Error("Terminal-Bench private CLI runtime must have a canonical non-symlink root before cap validation");
  }
  const visited = new Set();
  let scannedFiles = 0;
  function visit(path) {
    const canonical = realpathSync(path);
    if (!pathWithin(canonicalRoot, canonical) && canonical !== canonicalRoot) {
      throw new Error("Terminal-Bench private CLI runtime cap validation encountered an escaping path");
    }
    const info = lstatSync(path);
    if (info.isSymbolicLink()) {
      if (visited.has(canonical)) return;
      visit(canonical);
      return;
    }
    if (visited.has(canonical)) return;
    visited.add(canonical);
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(resolve(path, name));
      return;
    }
    if (!info.isFile()) throw new Error("Terminal-Bench private CLI runtime cap validation found an unsupported artifact");
    scannedFiles += 1;
    if (![".js", ".cjs", ".mjs"].includes(extname(path).toLowerCase())) return;
    const bytes = readRegularFileRecord(path, "private CLI runtime cap-validation artifact").bytes;
    if (/DEFAULT_BROWSER_GROUNDING_MAX_CHARS\s*=\s*8_?000\b/u.test(bytes.toString("utf8"))) {
      throw new Error("Terminal-Bench private CLI runtime retains the known 8000 browser-grounding cap");
    }
  }
  visit(canonicalRoot);
  return {
    kind: "omega-terminal-bench-release-child-runtime-cap-scan/v1",
    knownBrowserGroundingCap: "absent",
    scannedFiles,
  };
}

function pnpmWorkspaceStateRecord(record) {
  return {
    sha256: record.sha256,
    size: record.identity.size,
    mode: record.identity.mode,
  };
}

function validPnpmWorkspaceStateRecord(value) {
  return isRecord(value) &&
    SHA256_HEX.test(String(value.sha256 ?? "")) &&
    Number.isInteger(value.size) && value.size > 0 &&
    Number.isInteger(value.mode) && value.mode >= 0;
}

function assertPnpmDeployStateBinding(value) {
  if (
    value?.kind !== RELEASE_PNPM_DEPLOY_STATE_KIND ||
    value?.statePath !== RELEASE_PNPM_WORKSPACE_STATE_PATH ||
    value?.observedArtifactPath !== RELEASE_PNPM_WORKSPACE_STATE_OBSERVED_PATH ||
    value?.handling !== RELEASE_PNPM_DEPLOY_STATE_HANDLING ||
    typeof value?.changedDuringDeploy !== "boolean" ||
    !validPnpmWorkspaceStateRecord(value?.preDeploy) ||
    !validPnpmWorkspaceStateRecord(value?.deployObserved) ||
    !validPnpmWorkspaceStateRecord(value?.observedArtifact) ||
    !validPnpmWorkspaceStateRecord(value?.restored) ||
    value.preDeploy.sha256 !== value.restored.sha256 ||
    value.preDeploy.size !== value.restored.size ||
    value.preDeploy.mode !== value.restored.mode ||
    value.deployObserved.sha256 !== value.observedArtifact.sha256 ||
    value.deployObserved.size !== value.observedArtifact.size ||
    value.observedArtifact.mode !== 0o400 ||
    value.changedDuringDeploy !== (
      value.preDeploy.sha256 !== value.deployObserved.sha256 ||
      value.preDeploy.size !== value.deployObserved.size ||
      value.preDeploy.mode !== value.deployObserved.mode
    )
  ) {
    throw new Error("Terminal-Bench release pnpm deploy-state binding is incomplete");
  }
  return value;
}

function capturePnpmWorkspaceStateBeforeDeploy(builder) {
  if (realpathSync(builder.nodeModulesRoot) !== resolve(builder.nodeModulesRoot)) {
    throw new Error("Terminal-Bench private builder node_modules root changed before deploy");
  }
  const path = resolve(builder.nodeModulesRoot, ".pnpm-workspace-state.json");
  const record = readRegularFileRecord(path, "private builder pnpm workspace state before deploy");
  if (record.identity.nlink !== 1) {
    throw new Error("Terminal-Bench private builder pnpm workspace state must not be hardlinked");
  }
  return { path, bytes: record.bytes, record };
}

function restorePnpmWorkspaceStateAfterDeploy(builder, before) {
  const after = readRegularFileRecord(before.path, "private builder pnpm workspace state after deploy");
  if (after.identity.nlink !== 1) {
    throw new Error("Terminal-Bench deployed pnpm workspace state must not be hardlinked");
  }
  const observedPath = resolve(builder.root, "pnpm-workspace-state.after-deploy.json");
  if (existsSync(observedPath)) {
    throw new Error("Terminal-Bench release refuses an existing pnpm deploy-state artifact");
  }
  renameSync(before.path, observedPath);
  chmodSync(observedPath, 0o400);
  const observed = readRegularFileRecord(observedPath, "private builder observed pnpm deploy state");
  if (
    observed.identity.nlink !== 1 ||
    observed.sha256 !== after.sha256 ||
    observed.identity.size !== after.identity.size
  ) {
    throw new Error("Terminal-Bench observed pnpm deploy-state bytes changed while preserving evidence");
  }
  writeExclusiveFile(before.path, before.bytes, before.record.identity.mode);
  const restored = readRegularFileRecord(before.path, "private builder restored pnpm workspace state");
  if (
    restored.identity.nlink !== 1 ||
    restored.sha256 !== before.record.sha256 ||
    restored.identity.size !== before.record.identity.size ||
    restored.identity.mode !== before.record.identity.mode
  ) {
    throw new Error("Terminal-Bench could not restore the pre-deploy pnpm workspace state");
  }
  return assertPnpmDeployStateBinding({
    kind: RELEASE_PNPM_DEPLOY_STATE_KIND,
    statePath: RELEASE_PNPM_WORKSPACE_STATE_PATH,
    observedArtifactPath: RELEASE_PNPM_WORKSPACE_STATE_OBSERVED_PATH,
    handling: RELEASE_PNPM_DEPLOY_STATE_HANDLING,
    changedDuringDeploy: (
      before.record.sha256 !== after.sha256 ||
      before.record.identity.size !== after.identity.size ||
      before.record.identity.mode !== after.identity.mode
    ),
    preDeploy: pnpmWorkspaceStateRecord(before.record),
    deployObserved: pnpmWorkspaceStateRecord(after),
    observedArtifact: pnpmWorkspaceStateRecord(observed),
    restored: pnpmWorkspaceStateRecord(restored),
  });
}

function recheckPnpmDeployState(builder, binding) {
  assertPnpmDeployStateBinding(binding);
  const state = readRegularFileRecord(
    resolve(builder.nodeModulesRoot, ".pnpm-workspace-state.json"),
    "private builder restored pnpm workspace state",
  );
  const observed = readRegularFileRecord(
    resolve(builder.root, "pnpm-workspace-state.after-deploy.json"),
    "private builder observed pnpm deploy state",
  );
  if (
    state.identity.nlink !== 1 ||
    state.sha256 !== binding.restored.sha256 ||
    state.identity.size !== binding.restored.size ||
    state.identity.mode !== binding.restored.mode ||
    observed.identity.nlink !== 1 ||
    observed.sha256 !== binding.observedArtifact.sha256 ||
    observed.identity.size !== binding.observedArtifact.size ||
    observed.identity.mode !== binding.observedArtifact.mode
  ) {
    throw new Error("Terminal-Bench private builder pnpm deploy-state evidence changed");
  }
  return binding;
}

function deployPrivateReleaseRuntime(prepared, paths) {
  const pnpmWorkspaceStateBeforeDeploy = capturePnpmWorkspaceStateBeforeDeploy(prepared.launcher.builder);
  let result;
  if (typeof prepared.deployLauncher === "function") {
    if (prepared.governance.testOnly !== true) {
      throw new Error("Terminal-Bench production release gate forbids custom deploy seams");
    }
    result = prepared.deployLauncher({
      runtimeRoot: paths.runtime,
      launcherPath: paths.launcher,
      launcher: prepared.launcher,
      toolchain: prepared.toolchain,
      env: prepared.launcher.builder.environment,
      repoRoot: prepared.launcher.builder.sourceRoot,
      storeRoot: prepared.launcher.builder.storeRoot,
    });
  } else {
    result = runTrustedTool(
      prepared.toolchain.pnpm,
      [
        "--dir", prepared.launcher.builder.sourceRoot,
        "--store-dir", prepared.launcher.builder.storeRoot,
        "--config.ignore-scripts=true",
        "--filter", "@omega/cli",
        "deploy", "--prod", "--legacy", paths.runtime,
      ],
      prepared.toolchain,
      {
        spawnOptions: {
          cwd: prepared.launcher.builder.sourceRoot,
          env: prepared.launcher.builder.environment,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        },
      },
    );
  }
  if (result?.status !== 0 || result?.error !== undefined) {
    throw new Error("Terminal-Bench release gate could not deploy a private CLI runtime");
  }
  const pnpmWorkspaceState = restorePnpmWorkspaceStateAfterDeploy(
    prepared.launcher.builder,
    pnpmWorkspaceStateBeforeDeploy,
  );
  recheckReleaseBuilder(prepared);
  const pnpmWorkspaceMaterialization = materializePrivatePnpmWorkspaceLinks(
    paths.runtime,
    prepared.launcher.builder,
  );
  privatizeReleaseRuntimeTree(paths.runtime);
  recheckPnpmWorkspaceMaterialization(paths.runtime, pnpmWorkspaceMaterialization);
  const childRuntimeCaps = assertTerminalBenchReleaseRuntimeHasNoKnownCaps(paths.runtime);
  const binding = releaseRuntimeArtifactBinding(paths.runtime);
  if (binding.entrySha256 !== prepared.launcher.sha256) {
    throw new Error("Terminal-Bench private CLI runtime entrypoint differs from the freshly built repository launcher");
  }
  const manifest = {
    ...binding,
    cleanCommittedGitSha: prepared.gitSha,
    committedTreeSha: prepared.sourceBinding.treeSha,
    builderProvenanceSha256: sha256Hex(canonicalJson(prepared.launcher.builder.provenance)),
    pnpmWorkspaceState,
    pnpmWorkspaceMaterialization,
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeExclusiveFile(paths.runtimeManifest, bytes, 0o400);
  return {
    ...binding,
    childRuntimeCaps,
    pnpmWorkspaceState,
    pnpmWorkspaceMaterialization,
    manifestSha256: sha256Hex(bytes),
    manifestSize: bytes.length,
  };
}

function ensureReleaseOutputDirectory(prepared) {
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  const privateDir = prepared.outputBoundary.privateDir;
  const paths = {
    privateDir,
    processEnvironmentRoot: resolve(privateDir, "process-environment"),
    sourceReceipt: resolve(privateDir, "terminal-bench-source-integrity-receipt.json"),
    canonicalCorpus: resolve(privateDir, "terminal-bench-2-1-canonical-selected.json"),
    selectedSpec: resolve(privateDir, "terminal-bench-2-1-release-selected.json"),
    runtime: resolve(privateDir, "omega-cli-runtime"),
    runtimeManifest: resolve(privateDir, "omega-cli-runtime-manifest.json"),
    taskSnapshot: resolve(privateDir, "terminal-bench-2-1-task-snapshot"),
    privateResult: resolve(privateDir, "result.json"),
    batchStdout: resolve(privateDir, "batch.stdout.log"),
    batchStderr: resolve(privateDir, "batch.stderr.log"),
    privateEvidence: resolve(privateDir, "terminal-bench-release-private-evidence.json"),
    publicReceipt: resolve(prepared.runDir, "terminal-bench-release-gate.json"),
    privateReceipt: resolve(privateDir, "terminal-bench-release-gate.json"),
  };
  paths.processEnvironment = minimalReleaseProcessEnvironment(
    prepared.toolchain,
    paths.processEnvironmentRoot,
  );
  paths.dockerExecutableBinding = stagePrivateReleaseDockerExecutable(prepared, paths);
  paths.dockerRuntimeBinding = configurePrivateReleaseDockerRuntime(prepared, paths);
  paths.launcher = resolve(paths.runtime, "dist", "index.js");
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  writeExclusiveFile(paths.sourceReceipt, prepared.source.bytes, 0o600);
  writeExclusiveFile(paths.canonicalCorpus, prepared.canonicalCorpusBytes, 0o400);
  writeExclusiveFile(paths.selectedSpec, prepared.selectedSpecBytes, 0o400);
  paths.runtimeBinding = deployPrivateReleaseRuntime(prepared, paths);
  paths.snapshot = snapshotSelectedTaskMaterial(prepared, paths);
  recheckPrivateReleaseDockerRuntime(prepared, paths);
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  return paths;
}

export function terminalBenchReleaseBatchInvocation(prepared) {
  return {
    executable: prepared.toolchain?.node?.path ?? process.execPath,
    args: [
    prepared.batchDrivePath,
    prepared.paths.selectedSpec,
    prepared.label,
    "--model",
    RELEASE_MODEL,
    ],
  };
}

function defaultBatchRunner(prepared) {
  const invocation = terminalBenchReleaseBatchInvocation(prepared);
  const run = spawnSync(invocation.executable, invocation.args, {
    cwd: here,
    env: prepared.childEnvironment,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.from(run.stdout ?? "");
  const stderr = Buffer.isBuffer(run.stderr) ? run.stderr : Buffer.from(run.stderr ?? "");
  writeExclusiveFile(prepared.paths.batchStdout, stdout, 0o600);
  writeExclusiveFile(prepared.paths.batchStderr, stderr, 0o600);
  return {
    status: run.status,
    signal: run.signal ?? null,
    error: run.error === undefined ? undefined : "spawn-error",
    stdoutSha256: sha256Hex(stdout),
    stdoutSize: stdout.length,
    stderrSha256: sha256Hex(stderr),
    stderrSize: stderr.length,
  };
}

function validateReleaseModelIsolationPreflight(value, prepared) {
  const provenance = validateTerminalBenchReleaseModelSandboxProvenance(
    value?.provenance,
    prepared.childEnvironment,
  );
  const expectedChecks = [
    "workspace-read",
    "parent-traversal",
    "absolute-host-path",
    "find-root",
    "proc-environ",
    "ps-environ",
    "subprocess-read",
  ];
  if (
    value?.image !== RELEASE_MODEL_SANDBOX_TAG ||
    value?.imageId !== provenance.imageId ||
    value?.dockerfileSha256 !== RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ||
    value?.canary?.ok !== true ||
    value.canary.image !== provenance.imageId ||
    !sameStringArray(value.canary.checks, expectedChecks)
  ) {
    throw new Error("Terminal-Bench release model-isolation preflight did not prove the pinned immutable sandbox");
  }
  return {
    kind: "omega-terminal-bench-release-model-isolation-preflight/v1",
    imageId: provenance.imageId,
    provenance,
    canary: {
      ok: true,
      checks: expectedChecks,
    },
  };
}

function preflightReleaseModelIsolation(prepared, options = {}) {
  recheckPrivateReleaseDockerRuntime(prepared, prepared.paths);
  const injected = typeof options.ensureModelIsolation === "function";
  if (injected && prepared.governance.testOnly !== true) {
    throw new Error("Terminal-Bench production release gate forbids custom model-isolation preflight seams");
  }
  const ensureIsolation = injected ? options.ensureModelIsolation : ensureModelIsolationAvailable;
  const value = ensureIsolation(prepared.childEnvironment);
  const binding = validateReleaseModelIsolationPreflight(value, prepared);
  prepared.modelIsolation = binding;
  prepared.childEnvironment = {
    ...prepared.childEnvironment,
    TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID: binding.imageId,
  };
  recheckPrivateReleaseDockerRuntime(prepared, prepared.paths);
  return binding;
}

function validatePtyEvidence(value, result, artifactPath, taskId) {
  if (
    !isRecord(value) ||
    typeof value.path !== "string" ||
    value.path.length === 0 ||
    !Number.isInteger(value.sizeBytes) ||
    value.sizeBytes <= 0 ||
    !SHA256_HEX.test(String(value.sha256 ?? ""))
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} is missing real PTY evidence`);
  }
  const verified = verifiedRawPtyEvidence(result, artifactPath);
  if (
    verified === undefined ||
    verified.format !== "omega-pty-capture" ||
    verified.verifiedCapture?.format !== "omega-pty-capture"
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} is missing real PTY evidence`);
  }
  return {
    path: verified.path,
    sizeBytes: verified.sizeBytes,
    sha256: verified.sha256,
    format: verified.format,
  };
}

function readBoundPrivateArtifact(prepared, descriptor, label) {
  if (
    !isRecord(descriptor) ||
    typeof descriptor.path !== "string" ||
    !SAFE_PRIVATE_EVIDENCE_PATH.test(descriptor.path) ||
    isAbsolute(descriptor.path) ||
    !SHA256_HEX.test(String(descriptor.sha256 ?? "")) ||
    !Number.isInteger(descriptor.size) ||
    descriptor.size <= 0
  ) {
    throw new Error(`${label} descriptor is incomplete`);
  }
  const path = resolve(prepared.runDir, descriptor.path);
  if (!pathWithin(prepared.paths.privateDir, path)) {
    throw new Error(`${label} must remain inside the private release root`);
  }
  assertReleaseBoundaryDescendant(prepared.outputBoundary, path);
  const record = readRegularFileRecord(path, label);
  if (record.sha256 !== descriptor.sha256 || record.identity.size !== descriptor.size) {
    throw new Error(`${label} bytes do not match their runtime-produced digest`);
  }
  return { path, bytes: record.bytes, sha256: record.sha256, size: record.identity.size };
}

function validateRuntimeLimitsArtifact(attestation, prepared, taskId) {
  const limits = attestation.runtimeLimits;
  if (!isRecord(limits) || limits.kind !== TERMINAL_BENCH_RELEASE_RUNTIME_LIMITS_WITNESS_KIND) {
    throw new Error(`Terminal-Bench release result ${taskId} has no runtime-produced limits witness`);
  }
  const artifact = readBoundPrivateArtifact(prepared, limits.artifact, "Terminal-Bench runtime limits witness");
  const parsed = parseJsonBytes(artifact.bytes, "Terminal-Bench runtime limits witness");
  const verified = validateTerminalBenchRuntimeLimitsWitness(parsed, {
    accountBindingSha256: prepared.auth.accountBindingSha256,
  });
  const declared = { ...limits };
  delete declared.artifact;
  if (canonicalJson(declared) !== canonicalJson(verified)) {
    throw new Error(`Terminal-Bench release result ${taskId} runtime limits witness fields do not match the witnessed bytes`);
  }
  return { ...verified, artifact: { sha256: artifact.sha256, size: artifact.size } };
}

function validateRuntimeRouteArtifact(attestation, prepared, task) {
  const taskId = task.id;
  const route = attestation.runtimeRoute;
  if (!isRecord(route) || route.kind !== TERMINAL_BENCH_RELEASE_RUNTIME_ROUTE_WITNESS_KIND) {
    throw new Error(`Terminal-Bench release result ${taskId} has no post-setup runtime active-route witness`);
  }
  const artifact = readBoundPrivateArtifact(
    prepared,
    route.artifact,
    "Terminal-Bench runtime active-route witness",
  );
  const parsed = parseJsonBytes(artifact.bytes, "Terminal-Bench runtime active-route witness");
  const verified = validateTerminalBenchRuntimeRouteWitness(parsed, {
    accountBindingSha256: prepared.auth.accountBindingSha256,
    testOnly: prepared.governance.testOnly === true,
    taskId,
    taskBindingSha256: terminalBenchReleaseTaskBindingSha256(task),
  });
  const declared = { ...route };
  delete declared.artifact;
  if (canonicalJson(declared) !== canonicalJson(verified)) {
    throw new Error(
      `Terminal-Bench release result ${taskId} active model/provider/OAuth route does not match the runtime bytes`,
    );
  }
  return { ...verified, artifact: { sha256: artifact.sha256, size: artifact.size } };
}

function validateGraderEvidenceArtifact(task, result, attestation, prepared) {
  const artifact = readBoundPrivateArtifact(
    prepared,
    attestation.grader?.evidenceArtifact,
    "Terminal-Bench official grader evidence",
  );
  const value = parseJsonBytes(artifact.bytes, "Terminal-Bench official grader evidence");
  const binding = value?.image;
  if (
    value?.kind !== "omega-terminal-bench-release-grader-evidence/v1" ||
    value?.taskId !== task.id ||
    value?.taskName !== task.terminalBench.taskName ||
    value?.contentSha256 !== task.terminalBench.contentSha256 ||
    binding?.reference !== task.terminalBench.dockerImage ||
    binding?.repositoryDigest !== attestation.image?.digest ||
    binding?.imageId !== attestation.image?.imageId ||
    binding?.containerId !== attestation.image?.containerId ||
    binding?.launch !== "docker-create-by-locked-digest-run-by-image-id" ||
    binding?.tagVerification !== "local-tag-matches-committed-repository-digest" ||
    binding?.subsequentContainerAccess !== "immutable-container-id" ||
    binding?.dockerExecutableSha256 !== prepared.toolchain.docker.sha256 ||
    value?.invocation?.containerId !== binding.containerId ||
    value?.invocation?.workdir !== "/app" ||
    value?.invocation?.executable !== "bash" ||
    value?.invocation?.script !== "/tests/test.sh" ||
    canonicalJson(value?.output) !== canonicalJson(result.oracle)
  ) {
    throw new Error(`Terminal-Bench release result ${task.id} grader artifact is not bound to immutable execution and output bytes`);
  }
  return { sha256: artifact.sha256, size: artifact.size };
}

function validateTaskRuntimeArtifact(taskRuntime, attestation, prepared, task) {
  const taskId = task.id;
  const taskBindingSha256 = terminalBenchReleaseTaskBindingSha256(task);
  const expected = terminalBenchReleaseTaskRuntimeBinding({
    taskId,
    releaseImageBinding: {
      repositoryDigest: attestation.image?.digest,
      imageId: attestation.image?.imageId,
    },
    paths: { containerAppDir: attestation.workdir },
    lease: {
      containerId: attestation.image?.containerId,
      leaseId: taskRuntime?.leaseId,
      nonce: taskRuntime?.nonce,
    },
    toml: { allowInternet: taskRuntime?.network === "bridge" },
  }, taskBindingSha256);
  const artifact = readBoundPrivateArtifact(
    prepared,
    taskRuntime?.runtimeReceipt,
    "Terminal-Bench TUI task-runtime receipt",
  );
  const value = parseJsonBytes(artifact.bytes, "Terminal-Bench TUI task-runtime receipt");
  if (
    taskRuntime?.kind !== expected.kind ||
    taskRuntime?.taskId !== expected.taskId ||
    taskRuntime?.taskBindingSha256 !== expected.taskBindingSha256 ||
    taskRuntime?.repositoryDigest !== expected.repositoryDigest ||
    taskRuntime?.imageId !== expected.imageId ||
    taskRuntime?.workspaceRoot !== expected.workspaceRoot ||
    taskRuntime?.bindingSha256 !== expected.bindingSha256 ||
    taskRuntime?.containerId !== expected.containerId ||
    taskRuntime?.leaseId !== expected.leaseId ||
    taskRuntime?.nonce !== expected.nonce ||
    taskRuntime?.network !== expected.network ||
    taskRuntime?.containerBindingSha256 !== expected.containerBindingSha256 ||
    value?.kind !== "omega-tui-sim-hard-isolation/v1" ||
    value?.commandIsolation !== "docker-exec" ||
    value?.runtimeKind !== "terminal-bench-task-runtime" ||
    value?.image !== expected.imageId ||
    value?.imageId !== expected.imageId ||
    value?.repositoryDigest !== expected.repositoryDigest ||
    value?.workspaceMountRoot !== expected.workspaceRoot ||
    value?.taskRuntimeBindingSha256 !== expected.bindingSha256 ||
    value?.containerId !== expected.containerId ||
    value?.containerLeaseId !== expected.leaseId ||
    value?.containerNonce !== expected.nonce ||
    value?.containerBindingSha256 !== expected.containerBindingSha256 ||
    value?.persistentContainer !== true ||
    value?.writableRootFilesystem !== true ||
    value?.modelSandboxDockerfileSha256 !== undefined ||
    value?.dockerExecutable !== recheckPrivateReleaseDockerExecutable(prepared, prepared.paths).absolutePath ||
    value?.dockerExecutableSha256 !== prepared.toolchain.docker.sha256 ||
    value?.network !== expected.network ||
    value?.inheritedHostEnvironment !== false ||
    value?.extraReadRoots !== false ||
    value?.mcpServers !== false ||
    value?.solo !== true ||
    value?.sharedBrain !== false
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} TUI command tools were not bound to the immutable task runtime`);
  }
  return {
    ...expected,
    runtimeReceipt: { kind: value.kind, sha256: artifact.sha256, size: artifact.size },
  };
}

function validateReleaseResult(task, result, artifactPath, prepared) {
  const taskId = task.id;
  if (!isRecord(result) || result.id !== taskId || result.family !== TERMINAL_BENCH_FAMILY) {
    throw new Error(`Terminal-Bench release result does not match canonical task ${taskId}`);
  }
  if (result.campaign?.resumed === true) {
    throw new Error(`Terminal-Bench release result ${taskId} was resumed instead of run fresh`);
  }
  const campaign = result.campaign;
  if (
    !isRecord(campaign) ||
    campaign.kind !== CAMPAIGN_TASK_STATE_KIND ||
    campaign.evidence_version !== 3 ||
    campaign.selected !== true ||
    campaign.setup_failed !== false ||
    campaign.preflight_failed !== false ||
    campaign.provider_attempted !== true ||
    campaign.executed !== true ||
    campaign.evaluator_ran !== true ||
    campaign.accepted !== true ||
    campaign.retryable === true ||
    campaign.deferred === true ||
    campaign.provider?.backend !== "openai" ||
    campaign.provider?.mock !== false ||
    campaign.provider?.model !== RELEASE_MODEL ||
    campaign.provider?.effort !== RELEASE_EFFORT ||
    campaign.provider?.oauth?.kind !== TERMINAL_BENCH_RELEASE_OAUTH_WITNESS_KIND ||
    campaign.provider?.oauth?.source !== "stored-connect-read-after-provider-attempt"
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} does not prove one real OpenAI PTY trial`);
  }
  if (campaign.provider.oauth.accountBindingSha256 !== prepared.auth.accountBindingSha256) {
    throw new Error(`Terminal-Bench release result ${taskId} is not bound to the runtime OAuth account witness`);
  }
  const expectedFingerprint = task.fingerprints;
  if (
    result.fingerprints?.materialFingerprintAlgorithm !== expectedFingerprint.materialFingerprintAlgorithm ||
    result.fingerprints?.materialTaskSha256 !== expectedFingerprint.materialTaskSha256 ||
    result.fingerprints?.sourceCorpusSha256 !== expectedFingerprint.sourceCorpusSha256
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} has an invalid canonical-task binding`);
  }
  const attestation = result.terminalBenchRelease;
  if (
    !isRecord(attestation) ||
    attestation.kind !== RELEASE_TASK_ATTESTATION_KIND ||
    attestation.taskId !== taskId ||
    attestation.taskName !== task.terminalBench.taskName ||
    attestation.contentSha256 !== task.terminalBench.contentSha256
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} lacks the required task attestation`);
  }
  const imageDigest = attestation.image?.digest;
  const imageId = attestation.image?.imageId;
  const containerId = attestation.image?.containerId;
  if (
    typeof imageDigest !== "string" ||
    !IMAGE_DIGEST.test(imageDigest) ||
    imageDigest !== task.terminalBench.releaseImageRepositoryDigest ||
    !IMAGE_ID.test(String(imageId ?? "")) ||
    !/^[a-f0-9]{64}$/u.test(String(containerId ?? "")) ||
    attestation.image?.reference !== task.terminalBench.dockerImage ||
    attestation.image?.launch !== "docker-create-by-locked-digest-run-by-image-id" ||
    attestation.image?.tagVerification !== "local-tag-matches-committed-repository-digest" ||
    attestation.image?.subsequentContainerAccess !== "immutable-container-id" ||
    attestation.image?.dockerExecutableSha256 !== prepared.toolchain.docker.sha256 ||
    attestation.image?.evidence !== "docker-image-inspect-and-container-id-binding"
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} is missing immutable image and container execution binding`);
  }
  if (attestation.workdir !== "/app") {
    throw new Error(`Terminal-Bench release result ${taskId} used workdir ${String(attestation.workdir)} instead of /app`);
  }
  if (
    attestation.grader?.kind !== TERMINAL_BENCH_TESTS_KIND ||
    attestation.grader?.datasetVersion !== TERMINAL_BENCH_DATASET_VERSION ||
    attestation.grader?.verifierTimeoutSec !== task.terminalBench.verifierTimeoutSec ||
    attestation.grader?.rewardArtifact !== "/logs/verifier/reward.txt" ||
    attestation.grader?.invocation !== "docker-exec-official-tests-test-sh" ||
    attestation.grader?.required !== true ||
    result.oracle?.kind !== TERMINAL_BENCH_TESTS_KIND ||
    result.oracle?.required !== true
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} did not use the official Terminal-Bench verifier`);
  }
  const verifierEvidence = result.oracle.evidence;
  if (
    !isRecord(verifierEvidence) ||
    verifierEvidence.rewardBasedGrading !== true ||
    verifierEvidence.rewardPath !== "/logs/verifier/reward.txt" ||
    verifierEvidence.contentSha256 !== task.terminalBench.contentSha256 ||
    verifierEvidence.image !== imageDigest
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} did not bind the official verifier evidence`);
  }
  const modelSandbox = attestation.modelSandbox;
  if (
    modelSandbox?.kind !== "omega-terminal-bench-release-model-sandbox-provenance/v1" ||
    modelSandbox?.dockerfileSha256 !== RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ||
    modelSandbox?.expectedTag !== RELEASE_MODEL_SANDBOX_TAG ||
    !IMAGE_ID.test(String(modelSandbox?.imageId ?? "")) ||
    modelSandbox?.imageId !== prepared.modelIsolation?.imageId ||
    modelSandbox?.architecture !== "amd64" ||
    modelSandbox?.build !== "fresh-buildx-no-cache-from-committed-dockerfile" ||
    modelSandbox?.dockerExecutableSha256 !== prepared.toolchain.docker.sha256
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} lacks committed model-sandbox image provenance`);
  }
  const taskRuntime = validateTaskRuntimeArtifact(attestation.taskRuntime, attestation, prepared, task);
  const runtimeLimits = validateRuntimeLimitsArtifact(attestation, prepared, taskId);
  const taskBindingSha256 = terminalBenchReleaseTaskBindingSha256(task);
  const runtimeRoute = validateRuntimeRouteArtifact(attestation, prepared, task);
  if (
    attestation.officialTrial?.ordinal !== 1 ||
    attestation.officialTrial?.fresh !== true ||
    attestation.officialTrial?.resumed !== false ||
    attestation.officialTrial?.providerOperations !== runtimeRoute.providerOperations.operationCount ||
    attestation.officialTrial?.physicalProviderAttempts !== runtimeRoute.providerOperations.attemptCount
  ) {
    throw new Error(`Terminal-Bench release result ${taskId} does not bind one fresh official trial to every physical provider attempt`);
  }
  const graderArtifact = validateGraderEvidenceArtifact(task, result, attestation, prepared);
  const pty = validatePtyEvidence(campaign.raw_pty, result, artifactPath, taskId);
  return {
    sourceTaskId: task.terminalBench.taskName,
    taskId,
    taskBindingSha256,
    contentSha256: task.terminalBench.contentSha256,
    evidenceOrigin: prepared.governance.testOnly === true ? "test-fixture" : "live-runtime",
    officialTrial: {
      ordinal: 1,
      fresh: true,
      resumed: false,
      providerOperations: runtimeRoute.providerOperations.operationCount,
      physicalProviderAttempts: runtimeRoute.providerOperations.attemptCount,
    },
    image: {
      digest: imageDigest,
      imageId,
      containerId,
      workdir: attestation.workdir,
    },
    grader: {
      identity: attestation.grader.kind,
      datasetVersion: attestation.grader.datasetVersion,
      verifierTimeoutSec: attestation.grader.verifierTimeoutSec,
      rewardArtifact: attestation.grader.rewardArtifact,
      evidenceSha256: graderArtifact.sha256,
      evidenceSize: graderArtifact.size,
      passed: result.oracle.pass === true,
    },
    runtimeLimits,
    runtimeRoute,
    taskRuntime,
    modelSandbox: {
      kind: modelSandbox.kind,
      dockerfileSha256: modelSandbox.dockerfileSha256,
      expectedTag: modelSandbox.expectedTag,
      imageId: modelSandbox.imageId,
      architecture: modelSandbox.architecture,
      build: modelSandbox.build,
      dockerExecutableSha256: modelSandbox.dockerExecutableSha256,
    },
    pty: {
      sizeBytes: pty.sizeBytes,
      sha256: pty.sha256,
      ...(pty.format !== undefined ? { format: pty.format } : {}),
    },
    private: {
      rawPtyPath: pty.path,
    },
  };
}

function recheckReleaseSourceIntegrity(prepared, options = {}) {
  const receiptQuarantineIds = Array.isArray(prepared.source.receipt?.quarantined)
    ? prepared.source.receipt.quarantined.map((entry) => entry?.id)
    : [];
  const verify = prepared.sourceIntegrityVerifier ?? verifyTerminalBenchSourceIntegrity;
  const live = verify({
    env: options.env ?? process.env,
    quarantineIds: receiptQuarantineIds,
    release: true,
    selectedTaskIds: REAL_TEN_TRIAL_CANDIDATE_IDS,
  });
  if (canonicalJson(live) !== canonicalJson(prepared.source.receipt)) {
    throw new Error("Terminal-Bench source changed during release execution");
  }
  for (const entry of prepared.paths.snapshot) {
    const copied = readTerminalBenchTaskMaterial(resolve(prepared.paths.taskSnapshot, entry.sourceTaskId));
    if (
      copied.contentSha256 !== entry.contentSha256 ||
      copied.toml.dockerImage !== entry.dockerImage ||
      copied.toml.verifierTimeoutSec !== entry.verifierTimeoutSec
    ) {
      throw new Error("Terminal-Bench private task snapshot changed during release execution");
    }
  }
}

function recheckRuntimeOauthBinding(prepared, options = {}) {
  const auth = storedOpenAiChatgptOauthBinding({
    env: options.env ?? process.env,
    connectStorePath: prepared.connectStorePath,
  });
  if (auth.accountBindingSha256 !== prepared.auth.accountBindingSha256) {
    throw new Error("Terminal-Bench release OAuth account binding changed during execution");
  }
  return auth;
}

export function validateTerminalBenchReleaseResults(privateResult, prepared) {
  if (privateResult?.status !== "completed" || !Array.isArray(privateResult?.results)) {
    throw new Error("Terminal-Bench release gate requires a completed fresh batch result");
  }
  if (privateResult.results.length !== REAL_TEN_TRIAL_CANDIDATE_IDS.length) {
    throw new Error(`Terminal-Bench release gate requires exactly ${REAL_TEN_TRIAL_CANDIDATE_IDS.length} batch results`);
  }
  const byId = new Map();
  for (const result of privateResult.results) {
    const id = String(result?.id ?? "");
    if (byId.has(id)) throw new Error("Terminal-Bench release gate rejects duplicate task results");
    byId.set(id, result);
  }
  const expectedIds = new Set(prepared.selectedTasks.map((task) => task.id));
  if (byId.size !== expectedIds.size || [...byId.keys()].some((id) => !expectedIds.has(id))) {
    throw new Error("Terminal-Bench release gate result task IDs do not match the exact canonical ten-task set");
  }
  const artifactPath = prepared.paths?.privateResult;
  if (artifactPath === undefined) throw new Error("Terminal-Bench release gate has no private result artifact to verify");
  const trials = prepared.selectedTasks.map((task, index) => ({
    trial: index + 1,
    ...validateReleaseResult(task, byId.get(task.id), artifactPath, prepared),
  }));
  if (new Set(trials.map((trial) => canonicalJson(trial.modelSandbox))).size !== 1) {
    throw new Error("Terminal-Bench release trials did not share one immutable model-sandbox build");
  }
  return trials;
}

function safeExecutionReceipt(execution) {
  const value = isRecord(execution) ? execution : {};
  return {
    status: Number.isInteger(value.status) ? value.status : null,
    signal: typeof value.signal === "string" ? value.signal : null,
    ...(value.error === "spawn-error" ? { error: "spawn-error" } : {}),
    ...(SHA256_HEX.test(String(value.stdoutSha256 ?? "")) ? { stdoutSha256: value.stdoutSha256 } : {}),
    ...(Number.isInteger(value.stdoutSize) && value.stdoutSize >= 0 ? { stdoutSize: value.stdoutSize } : {}),
    ...(SHA256_HEX.test(String(value.stderrSha256 ?? "")) ? { stderrSha256: value.stderrSha256 } : {}),
    ...(Number.isInteger(value.stderrSize) && value.stderrSize >= 0 ? { stderrSize: value.stderrSize } : {}),
  };
}

function safeDeferredBatchReason(result) {
  if (result?.status !== "deferred") return "batch-not-completed";
  const reasons = [...new Set((Array.isArray(result?.results) ? result.results : [])
    .map((entry) => cleanText(entry?.summary?.reason))
    .filter((reason) => reason !== undefined && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(reason)))];
  return reasons.length === 1 ? reasons[0] : "batch-deferred";
}

export function terminalBenchReleasePromotionDecision(trials) {
  const values = Array.isArray(trials) ? trials : [];
  const observedPasses = values.filter((trial) => trial?.grader?.passed === true).length;
  const proofTrial = values.find((trial) => {
    const observed = trial?.runtimeRoute?.observations;
    return observed?.source === "runtime-observed-completed-operations" &&
      observed?.origin === "live-runtime-produced" &&
      trial?.evidenceOrigin === "live-runtime" &&
      observed.completedModelTurns > 16 &&
      observed.maxCompletedModelTurnIndex > 16 &&
      observed.maxCompletedTerminalToolDurationMs > 60_000 &&
      observed.maxCompletedProviderOperationDurationMs > 300_000;
  });
  const passThresholdMet = values.length === REAL_TEN_TRIAL_CANDIDATE_IDS.length &&
    observedPasses === REAL_TEN_TRIAL_CANDIDATE_IDS.length;
  const empiricalNoCapProof = proofTrial !== undefined;
  const reasons = [];
  if (!passThresholdMet) reasons.push("requires-exact-10-of-10-official-grader-passes");
  if (!empiricalNoCapProof) reasons.push("no-task-empirically-exceeded-all-prior-runtime-boundaries");
  return {
    kind: "omega-terminal-bench-public-alpha-promotion-policy/v1",
    passThreshold: {
      requiredPasses: REAL_TEN_TRIAL_CANDIDATE_IDS.length,
      totalTrials: REAL_TEN_TRIAL_CANDIDATE_IDS.length,
      observedPasses,
      met: passThresholdMet,
    },
    empiricalNoCapProof: {
      required: true,
      priorBoundaries: {
        modelTurns: 16,
        terminalToolDurationMs: 60_000,
        providerOperationDurationMs: 300_000,
      },
      met: empiricalNoCapProof,
      ...(proofTrial !== undefined ? {
        taskId: proofTrial.taskId,
        observations: proofTrial.runtimeRoute.observations,
      } : {}),
    },
    promotionEligible: passThresholdMet && empiricalNoCapProof,
    reasons,
  };
}

function publicReceipt(prepared, trials, execution, status = "completed") {
  return {
    kind: RELEASE_GATE_KIND,
    status,
    createdAt: prepared.createdAt,
    run: {
      label: prepared.label,
      cleanCommittedGitSha: prepared.gitSha,
      committedTreeSha: prepared.sourceBinding.treeSha,
      trialCount: REAL_TEN_TRIAL_CANDIDATE_IDS.length,
      freshOnly: true,
      resume: "forbidden",
      ...(prepared.governance.testOnly === true ? { testFixture: true } : {}),
    },
    sourceIntegrity: {
      receiptSha256: prepared.source.sha256,
      lock: prepared.source.receipt.lock,
      releaseImageLock: {
        kind: prepared.imageLock.lock.kind,
        file: "terminal-bench-release-images.lock.json",
        sha256: prepared.imageLock.sha256,
        taskCount: prepared.imageLock.lock.taskCount,
      },
      governance: {
        kind: prepared.governance.kind,
        file: "terminal-bench-release-governance.json",
        sha256: prepared.governance.fileSha256,
        generation: prepared.governance.generation,
        keyId: prepared.governance.keyId,
      },
      selected: prepared.canonicalTasks.map(publicTaskDescriptor),
      canonicalCorpusSha256: prepared.canonicalCorpusSha256,
      selectedSpecSha256: prepared.selectedSpecSha256,
    },
    model: {
      backend: prepared.policy.backend,
      model: prepared.policy.model,
      effort: prepared.policy.effort,
      auth: prepared.auth,
      tokenCap: prepared.policy.tokenCap,
      costCap: prepared.policy.costCap,
      officialTrialPolicy: prepared.policy.officialTrialPolicy,
      harnessWallClockCap: prepared.policy.harnessWallClockCap,
      providerOperationDeadline: prepared.policy.providerOperationDeadline,
      runtimeTurnCap: prepared.policy.runtimeTurnCap,
      toolOperationDeadline: prepared.policy.toolOperationDeadline,
      noProgressWatchdog: prepared.policy.noProgressWatchdog,
      harnessContinuationPolicy: prepared.policy.harnessContinuationPolicy,
      transportRetryPolicy: prepared.policy.transportRetryPolicy,
    },
    execution: {
      path: "pty-tui-batch-drive",
      runner: "batch-drive.mjs",
      officialGrader: TERMINAL_BENCH_TESTS_KIND,
      modelSandboxPolicy: {
        dockerfile: "model-sandbox.Dockerfile",
        dockerfileSha256: RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256,
        requiredProvenance: "fresh-release-build-from-committed-dockerfile",
        preflight: prepared.modelIsolation,
      },
      source: {
        committedTreeSha: prepared.sourceBinding.treeSha,
        files: prepared.sourceBinding.files,
        trees: prepared.sourceBinding.trees,
        coverage: prepared.sourceBinding.coverage,
      },
      launcher: {
        path: "packages/cli/dist/index.js",
        sha256: prepared.launcher.sha256,
        build: prepared.launcher.build,
        privateRuntime: prepared.paths === undefined ? undefined : {
          entryPath: prepared.paths.runtimeBinding.entryPath,
          treeSha256: prepared.paths.runtimeBinding.treeSha256,
          manifestSha256: prepared.paths.runtimeBinding.manifestSha256,
          fileCount: prepared.paths.runtimeBinding.fileCount,
          symlinkCount: prepared.paths.runtimeBinding.symlinkCount,
          childRuntimeCaps: prepared.paths.runtimeBinding.childRuntimeCaps,
          pnpmWorkspaceState: prepared.paths.runtimeBinding.pnpmWorkspaceState,
          pnpmWorkspaceMaterialization: prepared.paths.runtimeBinding.pnpmWorkspaceMaterialization,
        },
      },
      builder: prepared.launcher.builder.provenance,
      toolchain: Object.fromEntries(
        Object.entries(prepared.toolchain).map(([name, identity]) => [name, publicExecutableIdentity(identity)]),
      ),
      processEnvironment: prepared.processEnvironmentPolicy,
      outputBoundary: publicReleaseOutputBoundary(prepared.outputBoundary),
      inputBoundary: {
        reads: "O_NOFOLLOW descriptor bytes with inode and digest checks",
        writes: "O_NOFOLLOW O_EXCL private files",
        launcher: "private copied bytes executed by pinned Node",
        ancestry: "pre-existing canonical owner-only direct root with captured directory identities",
        differentUidGuarantee: "group/world-writable ancestry rejected; direct root/run/private are owner-only",
        sameUidGuarantee: "identity and digest revalidation at write, execution, and signing boundaries",
      },
      ...(execution !== undefined ? { batch: execution } : {}),
    },
    trials: trials.map(({ private: _private, ...trial }) => trial),
    promotion: terminalBenchReleasePromotionDecision(trials),
  };
}

function privateEvidenceArtifacts(root, current = root) {
  const artifacts = [];
  for (const name of readdirSync(current).sort()) {
    const path = resolve(current, name);
    const relativePath = relative(root, path).split(sep).join("/");
    if (current === root && ["builder", "omega-cli-runtime"].includes(name)) continue;
    if (["terminal-bench-release-private-evidence.json", "terminal-bench-release-gate.json"].includes(relativePath)) {
      continue;
    }
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error("Terminal-Bench private evidence contains a symlink");
    if (info.isDirectory()) {
      artifacts.push(...privateEvidenceArtifacts(root, path));
      continue;
    }
    if (!info.isFile() || !SAFE_PRIVATE_EVIDENCE_PATH.test(relativePath)) {
      throw new Error("Terminal-Bench private evidence contains an unsupported artifact path");
    }
    const record = readRegularFileRecord(path, `private evidence ${relativePath}`);
    artifacts.push({ path: relativePath, sha256: record.sha256, size: record.identity.size });
  }
  return artifacts;
}

function writePrivateEvidenceManifest(paths, prepared, trials, execution) {
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  const value = {
    kind: RELEASE_PRIVATE_EVIDENCE_KIND,
    authorityKeyId: prepared.authority.keyId,
    governance: {
      fileSha256: prepared.governance.fileSha256,
      generation: prepared.governance.generation,
      keyId: prepared.governance.keyId,
    },
    run: {
      label: prepared.label,
      cleanCommittedGitSha: prepared.gitSha,
      committedTreeSha: prepared.sourceBinding.treeSha,
    },
    auth: prepared.auth,
    toolchain: Object.fromEntries(Object.entries(prepared.toolchain).map(([name, identity]) => [name, {
      path: identity.path,
      sha256: identity.sha256,
      size: identity.size,
      dev: identity.dev,
      ino: identity.ino,
      mode: identity.mode,
      nodeScript: identity.nodeScript,
    }])),
    processEnvironment: {
      policy: prepared.processEnvironmentPolicy,
      pathSha256: sha256Hex(releaseToolPath(prepared.toolchain)),
      childVariableNames: Object.keys(prepared.childEnvironment ?? {}).sort(),
      dockerExecutable: paths.dockerExecutableBinding,
      dockerRuntime: {
        sourceContextName: prepared.dockerRuntime.sourceContextName,
        sourceHost: prepared.dockerRuntime.sourceHost,
        socket: prepared.dockerRuntime.socket,
        privateConfiguration: paths.dockerRuntimeBinding,
      },
    },
    modelIsolationPreflight: prepared.modelIsolation,
    builder: {
      provenance: prepared.launcher.builder.provenance,
      root: prepared.launcher.builder.root,
      sourceRoot: prepared.launcher.builder.sourceRoot,
      storeRoot: prepared.launcher.builder.storeRoot,
      nodeModulesRoot: prepared.launcher.builder.nodeModulesRoot,
      pnpmWorkspaceState: prepared.paths.runtimeBinding.pnpmWorkspaceState,
    },
    outputBoundary: {
      public: publicReleaseOutputBoundary(prepared.outputBoundary),
      releaseRoot: prepared.outputBoundary.releaseRoot,
      runDir: prepared.outputBoundary.runDir,
      privateDir: prepared.outputBoundary.privateDir,
    },
    execution,
    runtimeArtifact: {
      root: "omega-cli-runtime",
      manifestPath: "omega-cli-runtime-manifest.json",
      manifestSha256: prepared.paths.runtimeBinding.manifestSha256,
      manifestSize: prepared.paths.runtimeBinding.manifestSize,
      entrySha256: prepared.paths.runtimeBinding.entrySha256,
      treeSha256: prepared.paths.runtimeBinding.treeSha256,
      fileCount: prepared.paths.runtimeBinding.fileCount,
      symlinkCount: prepared.paths.runtimeBinding.symlinkCount,
      childRuntimeCaps: prepared.paths.runtimeBinding.childRuntimeCaps,
      pnpmWorkspaceMaterialization: prepared.paths.runtimeBinding.pnpmWorkspaceMaterialization,
    },
    trialEvidence: trials.map((trial) => ({
      taskId: trial.taskId,
      imageId: trial.image.imageId,
      containerId: trial.image.containerId,
      graderEvidenceSha256: trial.grader.evidenceSha256,
      runtimeLimitsWitnessSha256: trial.runtimeLimits.artifact.sha256,
      runtimeRouteWitnessSha256: trial.runtimeRoute.artifact.sha256,
      providerOperationCount: trial.runtimeRoute.providerOperations.operationCount,
      providerAttemptCount: trial.runtimeRoute.providerOperations.attemptCount,
      failedProviderAttemptCount: trial.runtimeRoute.providerOperations.operations
        .flatMap((operation) => operation.attempts)
        .filter((attempt) => attempt.outcome === "failed").length,
      taskRuntimeReceiptSha256: trial.taskRuntime.runtimeReceipt.sha256,
      rawPtySha256: trial.pty.sha256,
    })),
    filesystemTrust: {
      guarantee: "owner-only root plus descriptor-bound bytes and directory-identity rechecks",
      differentUidMutation: "prevented by owner-only direct root/run/private and safe ancestry modes",
      sameUidMutation: "detected at explicit identity and digest boundaries; not claimed impossible",
    },
    artifacts: privateEvidenceArtifacts(paths.privateDir),
  };
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  writeExclusiveFile(paths.privateEvidence, bytes, 0o600);
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  return { value, bytes, sha256: sha256Hex(bytes) };
}

function receiptSigningPayload(receipt) {
  const unsigned = structuredClone(receipt);
  if (isRecord(unsigned.authority)) delete unsigned.authority.signature;
  return Buffer.concat([RELEASE_SIGNATURE_DOMAIN, Buffer.from(canonicalJson(unsigned), "utf8")]);
}

function signedPublicReceipt(publicValue, prepared, privateEvidenceSha256) {
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  const unsigned = {
    ...publicValue,
    authority: {
      kind: RELEASE_RECEIPT_AUTHORITY_KIND,
      algorithm: "Ed25519",
      keyId: prepared.authority.keyId,
      governanceFileSha256: prepared.governance.fileSha256,
      governanceGeneration: prepared.governance.generation,
      privateEvidenceManifestSha256: privateEvidenceSha256,
    },
  };
  const signature = sign(null, receiptSigningPayload(unsigned), prepared.authority.privateKey).toString("base64");
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  return { ...unsigned, authority: { ...unsigned.authority, signature } };
}

function writeCompletedReceiptPair(paths, prepared, trials, execution) {
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  const privateEvidence = writePrivateEvidenceManifest(paths, prepared, trials, execution);
  const publicValue = signedPublicReceipt(
    publicReceipt(prepared, trials, execution, "completed"),
    prepared,
    privateEvidence.sha256,
  );
  const privateValue = {
    ...publicValue,
    private: {
      runDir: prepared.runDir,
      sourceReceiptPath: paths.sourceReceipt,
      canonicalCorpusPath: paths.canonicalCorpus,
      selectedSpecPath: paths.selectedSpec,
      cliRuntimePath: paths.runtime,
      cliRuntimeManifestPath: paths.runtimeManifest,
      taskSnapshotPath: paths.taskSnapshot,
      privateResultPath: paths.privateResult,
      ...(existsSync(paths.batchStdout) ? { batchStdoutPath: paths.batchStdout } : {}),
      ...(existsSync(paths.batchStderr) ? { batchStderrPath: paths.batchStderr } : {}),
      privateEvidenceManifestPath: paths.privateEvidence,
      trials: trials.map((trial) => ({ taskId: trial.taskId, rawPtyPath: trial.private.rawPtyPath })),
    },
  };
  writeExclusiveFile(paths.privateReceipt, `${JSON.stringify(privateValue, null, 2)}\n`, 0o600);
  writeExclusiveFile(paths.publicReceipt, `${JSON.stringify(publicValue, null, 2)}\n`, 0o600);
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  return publicValue;
}

function writeFailedReceiptPair(paths, prepared, execution) {
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  const publicValue = failedReceipt(prepared, execution);
  const privateValue = {
    ...publicValue,
    authority: { kind: RELEASE_RECEIPT_AUTHORITY_KIND, status: "not-signed-failed-run" },
    private: {
      runDir: prepared.runDir,
      ...(existsSync(paths.batchStdout) ? { batchStdoutPath: paths.batchStdout } : {}),
      ...(existsSync(paths.batchStderr) ? { batchStderrPath: paths.batchStderr } : {}),
      ...(existsSync(paths.privateResult) ? { privateResultPath: paths.privateResult } : {}),
    },
  };
  writeExclusiveFile(paths.privateReceipt, `${JSON.stringify(privateValue, null, 2)}\n`, 0o600);
  writeExclusiveFile(paths.publicReceipt, `${JSON.stringify(publicValue, null, 2)}\n`, 0o600);
  revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
  return publicValue;
}

function failedReceipt(prepared, execution) {
  return publicReceipt(prepared, [], execution, "failed");
}

function validTreeSummary(value) {
  return isRecord(value) &&
    SHA256_HEX.test(String(value.treeSha256 ?? "")) &&
    Number.isInteger(value.fileCount) && value.fileCount >= 0 &&
    Number.isInteger(value.directoryCount ?? 0) && (value.directoryCount ?? 0) >= 0 &&
    Number.isInteger(value.symlinkCount) && value.symlinkCount >= 0 &&
    Number.isInteger(value.totalBytes) && value.totalBytes >= 0;
}

function validateReceiptBuilderProvenance(receipt, execution) {
  const builder = execution.builder;
  const fixture = receipt.run?.testFixture === true;
  if (
    builder?.kind !== RELEASE_BUILDER_KIND ||
    builder?.cleanCommittedGitSha !== receipt.run.cleanCommittedGitSha ||
    builder?.committedTreeSha !== receipt.run.committedTreeSha ||
    !validTreeSummary(builder?.trackedSource) ||
    builder?.lockfile?.path !== "pnpm-lock.yaml" ||
    !SHA256_HEX.test(String(builder?.lockfile?.sha256 ?? "")) ||
    builder.lockfile.sha256 !== execution.source?.files?.["pnpm-lock.yaml"] ||
    builder?.lockfile?.frozen !== true ||
    builder?.packageManager?.pnpmExecutableSha256 !== execution.toolchain?.pnpm?.sha256 ||
    builder?.packageManager?.nodeExecutableSha256 !== execution.toolchain?.node?.sha256 ||
    builder?.install?.store !== "fresh-private-nonshared-content-addressed-store" ||
    builder?.install?.frozenLockfile !== true ||
    builder?.install?.verifyStoreIntegrity !== true ||
    builder?.install?.packageImportMethod !== "copy-no-shared-hardlinks" ||
    builder?.install?.dependencyLifecycleScripts !== "disabled" ||
    builder?.install?.parentEnvironmentInheritance !== "none" ||
    !validTreeSummary(builder?.dependencies) ||
    !validTreeSummary(builder?.store) ||
    builder?.build !== "pnpm --dir <private-clean-commit-snapshot> -r --sort run build" ||
    (fixture
      ? builder?.testFixture !== true || builder?.derivation !== "test-fixture-private-source-copy"
      : builder?.testFixture !== undefined ||
        builder?.derivation !== "private-no-local-clone-of-clean-commit" ||
        !/^pnpm@[0-9]+\.[0-9]+\.[0-9]+(?:[-+].*)?$/u.test(String(builder?.packageManager?.declared ?? "")) ||
        builder.packageManager.declared !== `pnpm@${builder.packageManager.pnpmVersion}` ||
        !/^v[0-9]+\.[0-9]+\.[0-9]+(?:[-+].*)?$/u.test(String(builder.packageManager.nodeVersion ?? "")))
  ) {
    throw new Error("Terminal-Bench release receipt does not prove a frozen clean-commit private dependency build");
  }
  if (
    canonicalJson(execution.batch?.postExecutionBuilder?.dependencies) !== canonicalJson(builder.dependencies) ||
    canonicalJson(execution.batch?.postExecutionBuilder?.store) !== canonicalJson(builder.store) ||
    execution.batch?.postExecutionBuilder?.launcherSha256 !== execution.launcher?.sha256
  ) {
    throw new Error("Terminal-Bench release receipt private builder changed after campaign execution");
  }
}

function validPublicDirectoryIdentity(value, ownerOnly = false) {
  return isRecord(value) &&
    SHA256_HEX.test(String(value.pathSha256 ?? "")) &&
    /^(?:0|[1-9][0-9]*)$/u.test(String(value.dev ?? "")) &&
    /^(?:0|[1-9][0-9]*)$/u.test(String(value.ino ?? "")) &&
    Number.isInteger(value.uid) && value.uid >= 0 &&
    Number.isInteger(value.gid) && value.gid >= 0 &&
    Number.isInteger(value.mode) &&
    (!ownerOnly || ((value.mode & 0o077) === 0 && (value.mode & 0o700) === 0o700));
}

function validateReceiptOutputBoundary(execution) {
  const boundary = execution.outputBoundary;
  if (
    boundary?.kind !== "omega-terminal-bench-release-output-boundary/v1" ||
    !validPublicDirectoryIdentity(boundary?.releaseRoot, true) ||
    !validPublicDirectoryIdentity(boundary?.runDirectory, true) ||
    !validPublicDirectoryIdentity(boundary?.privateDirectory, true) ||
    !Array.isArray(boundary?.ancestry) ||
    boundary.ancestry.length === 0 ||
    boundary.ancestry.some((entry) => (
      !validPublicDirectoryIdentity(entry) ||
      ((entry.mode & 0o022) !== 0 && (entry.mode & 0o1000) === 0)
    )) ||
    boundary?.ancestryPolicy !== "canonical-directories; no group/world-writable component" ||
    boundary?.creation !== "exclusive mkdir under pre-existing owner-only release root"
  ) {
    throw new Error("Terminal-Bench release receipt does not bind a safe owner-only output boundary");
  }
}

export function checkTerminalBenchReleaseReceiptSchema(receipt) {
  if (!isRecord(receipt) || receipt.kind !== RELEASE_GATE_KIND || receipt.status !== "completed") {
    throw new Error("Terminal-Bench release receipt must be a completed release-gate receipt");
  }
  const canonicalImageLock = loadTerminalBenchReleaseImageLock().lock;
  if (
    receipt.sourceIntegrity?.lock?.sha256 !== TERMINAL_BENCH_CANONICAL_LOCK_SHA256 ||
    receipt.sourceIntegrity?.lock?.file !== "terminal-bench-2-1.lock.json" ||
    !SAFE_RELEASE_LABEL.test(String(receipt.run?.label ?? "")) ||
    String(receipt.run?.label ?? "").includes("..") ||
    receipt.run?.trialCount !== REAL_TEN_TRIAL_CANDIDATE_IDS.length ||
    receipt.run?.freshOnly !== true ||
    receipt.run?.resume !== "forbidden" ||
    ![undefined, true].includes(receipt.run?.testFixture) ||
    !/^[a-f0-9]{40}$/u.test(String(receipt.run?.cleanCommittedGitSha ?? "")) ||
    !/^[a-f0-9]{40}$/u.test(String(receipt.run?.committedTreeSha ?? ""))
  ) {
    throw new Error("Terminal-Bench release receipt does not bind the canonical full source lock and fresh ten-trial run");
  }
  const releaseImageLock = receipt.sourceIntegrity?.releaseImageLock;
  const governance = receipt.sourceIntegrity?.governance;
  if (
    releaseImageLock?.kind !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_KIND ||
    releaseImageLock?.file !== "terminal-bench-release-images.lock.json" ||
    releaseImageLock?.sha256 !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256 ||
    releaseImageLock?.taskCount !== REAL_TEN_TRIAL_CANDIDATE_IDS.length ||
    governance?.kind !== RELEASE_GOVERNANCE_KIND ||
    governance?.file !== "terminal-bench-release-governance.json" ||
    governance?.sha256 !== RELEASE_GOVERNANCE_SHA256 ||
    !Number.isInteger(governance?.generation) ||
    governance.generation <= 0 ||
    !SHA256_HEX.test(String(governance?.keyId ?? ""))
  ) {
    throw new Error("Terminal-Bench release receipt does not bind canonical image-lock and governance inputs");
  }
  const selected = receipt.sourceIntegrity?.selected;
  if (!Array.isArray(selected) || selected.length !== REAL_TEN_TRIAL_CANDIDATE_IDS.length) {
    throw new Error("Terminal-Bench release receipt is missing the canonical selected task map");
  }
  for (const [index, task] of selected.entries()) {
    const sourceTaskId = REAL_TEN_TRIAL_CANDIDATE_IDS[index];
    if (
      task?.sourceTaskId !== sourceTaskId ||
      task?.taskId !== `terminal-bench-2-1-${sourceTaskId}` ||
      !SHA256_HEX.test(String(task?.contentSha256 ?? ""))
    ) {
      throw new Error("Terminal-Bench release receipt selected task map is not canonical");
    }
  }
  const execution = receipt.execution;
  try {
    assertPnpmDeployStateBinding(execution?.launcher?.privateRuntime?.pnpmWorkspaceState);
  } catch {
    throw new Error("Terminal-Bench release receipt does not bind the pnpm deploy-state restoration");
  }
  if (!validPnpmWorkspaceMaterializationBinding(
    execution?.launcher?.privateRuntime?.pnpmWorkspaceMaterialization,
  )) {
    throw new Error("Terminal-Bench release receipt does not bind private workspace materialization");
  }
  if (
    !isRecord(execution) ||
    execution.path !== "pty-tui-batch-drive" ||
    execution.runner !== "batch-drive.mjs" ||
    execution.officialGrader !== TERMINAL_BENCH_TESTS_KIND ||
    execution.modelSandboxPolicy?.dockerfile !== "model-sandbox.Dockerfile" ||
    execution.modelSandboxPolicy?.dockerfileSha256 !== RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ||
    execution.modelSandboxPolicy?.requiredProvenance !== "fresh-release-build-from-committed-dockerfile" ||
    execution.modelSandboxPolicy?.preflight?.kind !==
      "omega-terminal-bench-release-model-isolation-preflight/v1" ||
    !IMAGE_ID.test(String(execution.modelSandboxPolicy.preflight?.imageId ?? "")) ||
    execution.modelSandboxPolicy.preflight?.provenance?.imageId !==
      execution.modelSandboxPolicy.preflight?.imageId ||
    execution.modelSandboxPolicy.preflight?.provenance?.dockerfileSha256 !==
      RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ||
    execution.modelSandboxPolicy.preflight?.provenance?.dockerExecutableSha256 !==
      execution.toolchain?.docker?.sha256 ||
    execution.modelSandboxPolicy.preflight?.canary?.ok !== true ||
    !sameStringArray(execution.modelSandboxPolicy.preflight?.canary?.checks, [
      "workspace-read",
      "parent-traversal",
      "absolute-host-path",
      "find-root",
      "proc-environ",
      "ps-environ",
      "subprocess-read",
    ]) ||
    !SHA256_HEX.test(String(execution.launcher?.sha256 ?? "")) ||
    execution.launcher?.path !== "packages/cli/dist/index.js" ||
    execution.launcher?.privateRuntime?.entryPath !== "dist/index.js" ||
    execution.launcher?.privateRuntime?.treeSha256 === undefined ||
    !SHA256_HEX.test(String(execution.launcher?.privateRuntime?.treeSha256 ?? "")) ||
    !SHA256_HEX.test(String(execution.launcher?.privateRuntime?.manifestSha256 ?? "")) ||
    !Number.isInteger(execution.launcher?.privateRuntime?.fileCount) ||
    execution.launcher.privateRuntime.fileCount <= 0 ||
    !Number.isInteger(execution.launcher?.privateRuntime?.symlinkCount) ||
    execution.launcher.privateRuntime.symlinkCount < 0 ||
    execution.launcher.privateRuntime?.childRuntimeCaps?.kind !==
      "omega-terminal-bench-release-child-runtime-cap-scan/v1" ||
    execution.launcher.privateRuntime.childRuntimeCaps?.knownBrowserGroundingCap !== "absent" ||
    !Number.isInteger(execution.launcher.privateRuntime.childRuntimeCaps?.scannedFiles) ||
    execution.launcher.privateRuntime.childRuntimeCaps.scannedFiles <= 0 ||
    !SHA256_HEX.test(String(execution.batch?.privateResultSha256 ?? "")) ||
    execution.batch?.postExecutionCommittedGitSha !== receipt.run.cleanCommittedGitSha ||
    execution.batch?.postExecutionCommittedTreeSha !== receipt.run.committedTreeSha ||
    execution.batch?.postExecutionLauncherSha256 !== execution.launcher.sha256 ||
    canonicalJson(execution.batch?.postExecutionToolchain) !== canonicalJson(execution.toolchain)
  ) {
    throw new Error("Terminal-Bench release receipt execution binding is incomplete or changed after the batch");
  }
  const sourceFiles = execution.source?.files;
  if (!isRecord(sourceFiles) || Object.keys(sourceFiles).length !== RELEASE_SOURCE_FILES.length) {
    throw new Error("Terminal-Bench release receipt does not attest the executing source set");
  }
  if (execution.source?.committedTreeSha !== receipt.run.committedTreeSha) {
    throw new Error("Terminal-Bench release receipt source tree is not bound to the run");
  }
  for (const sourcePath of RELEASE_SOURCE_FILES) {
    if (!SHA256_HEX.test(String(sourceFiles[sourcePath] ?? ""))) {
      throw new Error(`Terminal-Bench release receipt is missing source hash ${sourcePath}`);
    }
  }
  if (
    sourceFiles["bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-governance.json"] !== RELEASE_GOVERNANCE_SHA256 ||
    sourceFiles["bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-release-images.lock.json"] !== TERMINAL_BENCH_RELEASE_IMAGE_LOCK_SHA256 ||
    sourceFiles["bench/harnesses/tui-real-simulation/pty-harness/model-sandbox.Dockerfile"] !== RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256
  ) {
    throw new Error("Terminal-Bench release receipt source hashes do not bind governance, image lock, and model sandbox inputs");
  }
  const sourceTrees = execution.source?.trees;
  if (
    !isRecord(sourceTrees) ||
    !sameStringArray(Object.keys(sourceTrees).sort(), [...RELEASE_SOURCE_TREES].sort()) ||
    Object.values(sourceTrees).some((tree) => !/^[a-f0-9]{40}$/u.test(String(tree))) ||
    execution.source?.coverage !== "clean-committed-complete-harness-and-package-source-trees"
  ) {
    throw new Error("Terminal-Bench release receipt does not cover the complete executable harness and package source trees");
  }
  const toolchain = execution.toolchain;
  if (!isRecord(toolchain) || !sameStringArray(Object.keys(toolchain).sort(), TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES)) {
    throw new Error("Terminal-Bench release receipt does not bind the trusted executable toolchain");
  }
  for (const name of TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES) {
    const identity = toolchain[name];
    if (
      identity?.name !== name ||
      typeof identity?.basename !== "string" ||
      identity.basename.length === 0 ||
      !SHA256_HEX.test(String(identity?.pathSha256 ?? "")) ||
      !SHA256_HEX.test(String(identity?.sha256 ?? "")) ||
      !Number.isInteger(identity?.size) ||
      identity.size <= 0 ||
      !Number.isInteger(identity?.mode)
    ) {
      throw new Error(`Terminal-Bench release receipt trusted ${name} executable identity is incomplete`);
    }
  }
  const processEnvironment = execution.processEnvironment;
  if (
    processEnvironment?.kind !== "omega-terminal-bench-release-process-environment/v1" ||
    processEnvironment?.parentInheritance !== "none" ||
    processEnvironment?.pathSource !== "directories-containing-pinned-toolchain-executables" ||
    !SHA256_HEX.test(String(processEnvironment?.pathSha256 ?? "")) ||
    processEnvironment?.home !== "private-empty-owner-only-root" ||
    processEnvironment?.temporaryStorage !== "private-owner-only-root" ||
    processEnvironment?.nodePreload !== "forbidden" ||
    processEnvironment?.shellStartup !== "forbidden" ||
    processEnvironment?.dynamicLoaderInjection !== "forbidden" ||
    processEnvironment?.packageManagerUserConfig !== "private-empty-root" ||
    processEnvironment?.gitConfig !== "private-home-and-system-config-disabled" ||
    processEnvironment?.dockerExecutable?.execution !== RELEASE_PRIVATE_DOCKER_EXECUTION_POLICY ||
    processEnvironment.dockerExecutable?.sourcePathSha256 !== toolchain.docker.pathSha256 ||
    processEnvironment.dockerExecutable?.sourceSha256 !== toolchain.docker.sha256 ||
    processEnvironment?.dockerTransport?.kind !== RELEASE_DOCKER_RUNTIME_KIND ||
    processEnvironment.dockerTransport?.context !== RELEASE_DOCKER_CONTEXT_NAME ||
    processEnvironment.dockerTransport?.transport !== "local-owner-only-unix-socket" ||
    !SHA256_HEX.test(String(processEnvironment.dockerTransport?.sourceContextNameSha256 ?? "")) ||
    !SHA256_HEX.test(String(processEnvironment.dockerTransport?.socketPathSha256 ?? "")) ||
    (processEnvironment.dockerTransport?.socket?.type !== "socket" && !(
      receipt.run?.testFixture === true &&
      processEnvironment.dockerTransport?.socket?.type === "test-file"
    )) ||
    !Number.isInteger(processEnvironment.dockerTransport?.socket?.mode) ||
    !SHA256_HEX.test(String(processEnvironment.dockerTransport?.buildxExecutableSha256 ?? "")) ||
    processEnvironment.dockerTransport?.buildxExecutableSha256 !== toolchain.dockerBuildx.sha256 ||
    processEnvironment.dockerTransport?.buildxExecutablePathSha256 !== toolchain.dockerBuildx.pathSha256 ||
    processEnvironment?.proxy !== "none" ||
    processEnvironment?.customCertificateAuthority !== "none" ||
    processEnvironment?.promotionalEntrypoint !== "pre-node-env-i-wrapper"
  ) {
    throw new Error("Terminal-Bench release receipt does not bind the minimal process environment policy");
  }
  validateReceiptBuilderProvenance(receipt, execution);
  validateReceiptOutputBoundary(execution);
  if (
    receipt.model?.backend !== "openai" ||
    receipt.model?.model !== RELEASE_MODEL ||
    receipt.model?.effort !== RELEASE_EFFORT ||
    receipt.model?.auth?.kind !== "openai-chatgpt-oauth" ||
    !SHA256_HEX.test(String(receipt.model?.auth?.accountBindingSha256 ?? "")) ||
    !["login", "reuse", "manual", "stored"].includes(receipt.model?.auth?.credentialSource) ||
    receipt.model?.tokenCap !== "none" ||
    receipt.model?.costCap !== "none" ||
    receipt.model?.harnessWallClockCap !== "none" ||
    receipt.model?.providerOperationDeadline !== "none" ||
    receipt.model?.runtimeTurnCap !== "none-release-unbounded-sentinel" ||
    receipt.model?.toolOperationDeadline !== "none" ||
    receipt.model?.noProgressWatchdog !== "disabled" ||
    receipt.model?.harnessContinuationPolicy !== "disabled" ||
    receipt.model?.officialTrialPolicy !== "one fresh official trial per selected task" ||
    receipt.model?.transportRetryPolicy !== RELEASE_TRANSPORT_RETRY_POLICY
  ) {
    throw new Error("Terminal-Bench release receipt misstates a release cap or harness policy");
  }
  const trials = receipt.trials;
  if (!Array.isArray(trials) || trials.length !== REAL_TEN_TRIAL_CANDIDATE_IDS.length) {
    throw new Error("Terminal-Bench release receipt requires ten official grader trials");
  }
  for (const [index, trial] of trials.entries()) {
    const sourceTaskId = REAL_TEN_TRIAL_CANDIDATE_IDS[index];
    const lockedImage = canonicalImageLock.images[sourceTaskId];
    const runtimeLimits = trial?.runtimeLimits;
    const runtimeWithoutArtifact = isRecord(runtimeLimits)
      ? Object.fromEntries(Object.entries(runtimeLimits).filter(([name]) => name !== "artifact"))
      : runtimeLimits;
    const runtimeRoute = trial?.runtimeRoute;
    const routeWithoutArtifact = isRecord(runtimeRoute)
      ? Object.fromEntries(Object.entries(runtimeRoute).filter(([name]) => name !== "artifact"))
      : runtimeRoute;
    let validatedRuntime;
    let validatedRoute;
    try {
      validatedRuntime = validateTerminalBenchRuntimeLimitsWitness(runtimeWithoutArtifact?.canonicalWitness, {
        accountBindingSha256: receipt.model.auth.accountBindingSha256,
      });
      validatedRoute = validateTerminalBenchRuntimeRouteWitness(routeWithoutArtifact?.canonicalEvidence, {
        accountBindingSha256: receipt.model.auth.accountBindingSha256,
        testOnly: receipt.run?.testFixture === true,
        taskId: trial?.taskId,
        taskBindingSha256: trial?.taskBindingSha256,
      });
    } catch {
      throw new Error("Terminal-Bench release receipt trial runtime limits or active-route witness is invalid");
    }
    if (
      trial?.trial !== index + 1 ||
      trial?.sourceTaskId !== sourceTaskId ||
      trial?.taskId !== `terminal-bench-2-1-${sourceTaskId}` ||
      !SHA256_HEX.test(String(trial?.taskBindingSha256 ?? "")) ||
      trial?.evidenceOrigin !== (receipt.run?.testFixture === true ? "test-fixture" : "live-runtime") ||
      trial?.officialTrial?.ordinal !== 1 ||
      trial?.officialTrial?.fresh !== true ||
      trial?.officialTrial?.resumed !== false ||
      trial?.officialTrial?.providerOperations !== validatedRoute.providerOperations.operationCount ||
      trial?.officialTrial?.physicalProviderAttempts !== validatedRoute.providerOperations.attemptCount ||
      trial?.grader?.identity !== TERMINAL_BENCH_TESTS_KIND ||
      typeof trial?.grader?.passed !== "boolean" ||
      !SHA256_HEX.test(String(trial?.grader?.evidenceSha256 ?? "")) ||
      !IMAGE_DIGEST.test(String(trial?.image?.digest ?? "")) ||
      trial?.image?.digest !== lockedImage.repositoryDigest ||
      !IMAGE_ID.test(String(trial?.image?.imageId ?? "")) ||
      !/^[a-f0-9]{64}$/u.test(String(trial?.image?.containerId ?? "")) ||
      trial?.image?.workdir !== "/app" ||
      canonicalJson(runtimeWithoutArtifact) !== canonicalJson(validatedRuntime) ||
      !SHA256_HEX.test(String(trial?.runtimeLimits?.artifact?.sha256 ?? "")) ||
      canonicalJson(routeWithoutArtifact) !== canonicalJson(validatedRoute) ||
      !SHA256_HEX.test(String(trial?.runtimeRoute?.artifact?.sha256 ?? "")) ||
      !Number.isInteger(trial?.runtimeRoute?.artifact?.size) ||
      trial.runtimeRoute.artifact.size <= 0 ||
      trial?.modelSandbox?.kind !== "omega-terminal-bench-release-model-sandbox-provenance/v1" ||
      trial?.modelSandbox?.dockerfileSha256 !== RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ||
      trial?.modelSandbox?.expectedTag !== RELEASE_MODEL_SANDBOX_TAG ||
      !IMAGE_ID.test(String(trial?.modelSandbox?.imageId ?? "")) ||
      trial?.modelSandbox?.architecture !== "amd64" ||
      trial?.modelSandbox?.build !== "fresh-buildx-no-cache-from-committed-dockerfile" ||
      trial?.modelSandbox?.dockerExecutableSha256 !== execution.toolchain.docker.sha256 ||
      trial?.taskRuntime?.kind !== "omega-terminal-bench-release-task-runtime/v1" ||
      trial?.taskRuntime?.taskId !== trial.taskId ||
      trial?.taskRuntime?.taskBindingSha256 !== trial.taskBindingSha256 ||
      trial?.taskRuntime?.repositoryDigest !== trial.image.digest ||
      trial?.taskRuntime?.imageId !== trial.image.imageId ||
      trial?.taskRuntime?.workspaceRoot !== "/app" ||
      trial?.taskRuntime?.bindingSha256 !== terminalBenchTaskRuntimeBindingSha256({
        taskId: trial.taskId,
        taskBindingSha256: trial.taskBindingSha256,
        repositoryDigest: trial.image.digest,
        imageId: trial.image.imageId,
        workspaceRoot: "/app",
      }) ||
      trial?.taskRuntime?.containerId !== trial.image.containerId ||
      typeof trial?.taskRuntime?.leaseId !== "string" ||
      trial.taskRuntime.leaseId.length === 0 ||
      typeof trial?.taskRuntime?.nonce !== "string" ||
      trial.taskRuntime.nonce.length === 0 ||
      (trial?.taskRuntime?.network !== "none" && trial?.taskRuntime?.network !== "bridge") ||
      trial?.taskRuntime?.containerBindingSha256 !== terminalBenchTaskContainerBindingSha256({
        taskRuntimeBindingSha256: trial.taskRuntime.bindingSha256,
        containerId: trial.taskRuntime.containerId,
        leaseId: trial.taskRuntime.leaseId,
        nonce: trial.taskRuntime.nonce,
        network: trial.taskRuntime.network,
      }) ||
      trial?.taskRuntime?.runtimeReceipt?.kind !== "omega-tui-sim-hard-isolation/v1" ||
      !SHA256_HEX.test(String(trial?.taskRuntime?.runtimeReceipt?.sha256 ?? "")) ||
      !Number.isInteger(trial?.taskRuntime?.runtimeReceipt?.size) ||
      trial.taskRuntime.runtimeReceipt.size <= 0 ||
      !SHA256_HEX.test(String(trial?.pty?.sha256 ?? ""))
    ) {
      throw new Error("Terminal-Bench release receipt trial evidence is incomplete");
    }
  }
  if (new Set(trials.map((trial) => canonicalJson(trial.modelSandbox))).size !== 1) {
    throw new Error("Terminal-Bench release receipt trials do not share one immutable model-sandbox build");
  }
  const authority = receipt.authority;
  let signatureBytes;
  try {
    signatureBytes = Buffer.from(String(authority?.signature ?? ""), "base64");
  } catch {
    signatureBytes = Buffer.alloc(0);
  }
  if (
    authority?.kind !== RELEASE_RECEIPT_AUTHORITY_KIND ||
    authority?.algorithm !== "Ed25519" ||
    !SHA256_HEX.test(String(authority?.keyId ?? "")) ||
    authority?.keyId !== governance.keyId ||
    authority?.governanceFileSha256 !== governance.sha256 ||
    authority?.governanceGeneration !== governance.generation ||
    !SHA256_HEX.test(String(authority?.privateEvidenceManifestSha256 ?? "")) ||
    signatureBytes.length !== 64
  ) {
    throw new Error("Terminal-Bench release receipt signature envelope schema is incomplete");
  }
  const promotion = terminalBenchReleasePromotionDecision(trials);
  if (canonicalJson(receipt.promotion) !== canonicalJson(promotion)) {
    throw new Error("Terminal-Bench release receipt promotion decision does not match the explicit signed policy");
  }
  return {
    kind: RELEASE_SCHEMA_CHECK_KIND,
    schemaValid: true,
    authenticity: "not-verified",
    promotionEligible: false,
    trialCount: trials.length,
  };
}

export function readAndCheckTerminalBenchReleaseReceiptSchema(path) {
  const bytes = readRegularFile(requirePath(path, "--check-receipt-schema"), "Terminal-Bench release receipt");
  return checkTerminalBenchReleaseReceiptSchema(parseJsonBytes(bytes, "Terminal-Bench release receipt"));
}

function validatePrivateEvidenceManifest(receipt, manifest, manifestPath) {
  if (
    manifest?.kind !== RELEASE_PRIVATE_EVIDENCE_KIND ||
    manifest?.authorityKeyId !== receipt.authority.keyId ||
    manifest?.governance?.fileSha256 !== receipt.sourceIntegrity.governance.sha256 ||
    manifest?.governance?.generation !== receipt.sourceIntegrity.governance.generation ||
    manifest?.governance?.keyId !== receipt.sourceIntegrity.governance.keyId ||
    manifest?.run?.label !== receipt.run.label ||
    manifest?.run?.cleanCommittedGitSha !== receipt.run.cleanCommittedGitSha ||
    manifest?.run?.committedTreeSha !== receipt.run.committedTreeSha ||
    !Array.isArray(manifest?.artifacts) ||
    !Array.isArray(manifest?.trialEvidence) ||
    canonicalJson(manifest?.auth) !== canonicalJson(receipt.model?.auth) ||
    canonicalJson(manifest?.processEnvironment?.policy) !== canonicalJson(receipt.execution?.processEnvironment) ||
    manifest?.processEnvironment?.pathSha256 !== receipt.execution?.processEnvironment?.pathSha256 ||
    !Array.isArray(manifest?.processEnvironment?.childVariableNames) ||
    canonicalJson(manifest?.modelIsolationPreflight) !==
      canonicalJson(receipt.execution?.modelSandboxPolicy?.preflight) ||
    canonicalJson(manifest?.builder?.provenance) !== canonicalJson(receipt.execution?.builder) ||
    canonicalJson(manifest?.builder?.pnpmWorkspaceState) !==
      canonicalJson(receipt.execution?.launcher?.privateRuntime?.pnpmWorkspaceState) ||
    canonicalJson(manifest?.outputBoundary?.public) !== canonicalJson(receipt.execution?.outputBoundary)
  ) {
    throw new Error("Terminal-Bench private evidence manifest is not bound to the signed campaign receipt");
  }
  const privateToolchain = manifest.toolchain;
  if (!isRecord(privateToolchain) || !sameStringArray(Object.keys(privateToolchain).sort(), TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES)) {
    throw new Error("Terminal-Bench private evidence manifest does not bind the trusted toolchain paths");
  }
  for (const name of TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES) {
    const privateIdentity = privateToolchain[name];
    const publicIdentity = receipt.execution.toolchain[name];
    if (
      typeof privateIdentity?.path !== "string" ||
      !isAbsolute(privateIdentity.path) ||
      sha256Hex(privateIdentity.path) !== publicIdentity.pathSha256 ||
      privateIdentity.sha256 !== publicIdentity.sha256 ||
      privateIdentity.size !== publicIdentity.size ||
      privateIdentity.mode !== publicIdentity.mode ||
      privateIdentity.nodeScript !== publicIdentity.nodeScript
    ) {
      throw new Error(`Terminal-Bench private evidence trusted ${name} executable path is not receipt-bound`);
    }
  }
  const privatePath = [...new Set(
    TERMINAL_BENCH_RELEASE_TOOLCHAIN_NAMES.map((name) => dirname(privateToolchain[name].path)),
  )].sort().join(delimiter);
  if (sha256Hex(privatePath) !== manifest.processEnvironment.pathSha256) {
    throw new Error("Terminal-Bench private evidence process PATH does not derive from the trusted toolchain");
  }
  const privateDocker = manifest.processEnvironment.dockerRuntime;
  const publicDocker = receipt.execution.processEnvironment.dockerTransport;
  if (
    typeof privateDocker?.sourceContextName !== "string" ||
    sha256Hex(privateDocker.sourceContextName) !== publicDocker.sourceContextNameSha256 ||
    typeof privateDocker?.sourceHost !== "string" ||
    !privateDocker.sourceHost.startsWith("unix:///") ||
    typeof privateDocker?.socket?.path !== "string" ||
    sha256Hex(privateDocker.socket.path) !== publicDocker.socketPathSha256 ||
    canonicalJson(Object.fromEntries(
      Object.entries(privateDocker.socket).filter(([name]) => name !== "path"),
    )) !== canonicalJson(publicDocker.socket) ||
    privateDocker?.privateConfiguration?.kind !== RELEASE_DOCKER_RUNTIME_KIND ||
    privateDocker.privateConfiguration?.context !== RELEASE_DOCKER_CONTEXT_NAME
  ) {
    throw new Error("Terminal-Bench private evidence Docker context is not bound to the signed release receipt");
  }
  const currentDockerSocket = dockerSocketIdentity(privateDocker.socket.path, {
    testOnly: receipt.run?.testFixture === true,
  });
  if (!sameDockerSocketIdentity(privateDocker.socket, currentDockerSocket)) {
    throw new Error("Terminal-Bench trusted receipt Docker socket changed after signing");
  }
  const privateDockerExecutable = manifest.processEnvironment.dockerExecutable;
  const privateDockerExecutablePath = resolve(dirname(manifestPath), String(privateDockerExecutable?.path ?? ""));
  if (
    privateDockerExecutable?.kind !== RELEASE_PRIVATE_DOCKER_EXECUTABLE_KIND ||
    privateDockerExecutable?.execution !== RELEASE_PRIVATE_DOCKER_EXECUTION_POLICY ||
    privateDockerExecutable?.path !== "process-environment/bin/docker" ||
    privateDockerExecutable?.sourcePathSha256 !== receipt.execution.toolchain.docker.pathSha256 ||
    privateDockerExecutable?.sourceSha256 !== receipt.execution.toolchain.docker.sha256 ||
    privateDockerExecutable?.sha256 !== receipt.execution.toolchain.docker.sha256 ||
    privateDockerExecutable?.size !== receipt.execution.toolchain.docker.size ||
    privateDockerExecutable?.mode !== 0o500 ||
    privateDockerExecutable?.nlink !== 1
  ) {
    throw new Error("Terminal-Bench private Docker executable is not bound to the signed release receipt");
  }
  const privateDockerExecutableRecord = readRegularFileRecord(
    privateDockerExecutablePath,
    "trusted private release Docker executable",
  );
  if (
    privateDockerExecutableRecord.sha256 !== privateDockerExecutable.sha256 ||
    privateDockerExecutableRecord.identity.size !== privateDockerExecutable.size ||
    privateDockerExecutableRecord.identity.mode !== privateDockerExecutable.mode ||
    privateDockerExecutableRecord.identity.nlink !== privateDockerExecutable.nlink
  ) {
    throw new Error("Terminal-Bench trusted private Docker executable changed after signing");
  }
  const manifestPrivateRoot = dirname(manifestPath);
  if (
    manifest.outputBoundary?.privateDir !== manifestPrivateRoot ||
    manifest.outputBoundary?.runDir !== dirname(manifestPrivateRoot) ||
    manifest.outputBoundary?.releaseRoot !== dirname(dirname(manifestPrivateRoot)) ||
    manifest.builder?.root !== resolve(manifestPrivateRoot, "builder") ||
    manifest.builder?.sourceRoot !== resolve(manifest.builder.root, "source") ||
    manifest.builder?.storeRoot !== resolve(manifest.builder.root, "pnpm-store") ||
    manifest.builder?.nodeModulesRoot !== resolve(manifest.builder.sourceRoot, "node_modules")
  ) {
    throw new Error("Terminal-Bench private evidence paths do not remain under the signed owner-only output boundary");
  }
  const boundary = receipt.execution.outputBoundary;
  for (const [path, expected, label] of [
    [manifest.outputBoundary.releaseRoot, boundary.releaseRoot, "release root"],
    [manifest.outputBoundary.runDir, boundary.runDirectory, "run directory"],
    [manifest.outputBoundary.privateDir, boundary.privateDirectory, "private directory"],
  ]) {
    const identity = canonicalDirectoryIdentity(path, `trusted receipt ${label}`, { ownerOnly: true });
    if (canonicalJson(publicDirectoryIdentity(path, identity)) !== canonicalJson(expected)) {
      throw new Error(`Terminal-Bench trusted receipt ${label} identity changed after signing`);
    }
  }
  const ancestry = captureReleaseRootAncestry(manifest.outputBoundary.releaseRoot)
    .map(({ path, ...identity }) => publicDirectoryIdentity(path, identity));
  if (canonicalJson(ancestry) !== canonicalJson(boundary.ancestry)) {
    throw new Error("Terminal-Bench trusted receipt output ancestry changed after signing");
  }
  const builderDependencies = immutableTreeSummary(
    manifest.builder.nodeModulesRoot,
    "trusted receipt private installed dependency tree",
    { allowedRoot: manifest.builder.sourceRoot, rejectHardlinks: true },
  );
  const builderStore = immutableTreeSummary(
    manifest.builder.storeRoot,
    "trusted receipt private pnpm store",
    { allowedRoot: manifest.builder.root, rejectHardlinks: true },
  );
  if (
    !sameTreeSummary(builderDependencies, receipt.execution.builder.dependencies) ||
    !sameTreeSummary(builderStore, receipt.execution.builder.store)
  ) {
    throw new Error("Terminal-Bench trusted receipt private builder bytes changed after signing");
  }
  recheckPnpmDeployState(manifest.builder, manifest.builder.pnpmWorkspaceState);
  const childVariableNames = manifest.processEnvironment.childVariableNames;
  if (
    !sameStringArray(childVariableNames, [...new Set(childVariableNames)].sort()) ||
    [
      "PATH",
      "HOME",
      "TMPDIR",
      "DOCKER_CONFIG",
      "OMEGA_BIN",
      RELEASE_GATE_ENV,
      "TUI_SIM_BACKEND",
      "TUI_SIM_REQUIRED_MODEL",
      "TUI_SIM_RELEASE_OAUTH_ACCOUNT_BINDING_SHA256",
      "TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID",
    ].some((name) => !childVariableNames.includes(name)) ||
    childVariableNames.some((name) => [
      "NODE_OPTIONS",
      "NODE_PATH",
      "BASH_ENV",
      "ENV",
      "ZDOTDIR",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "DOCKER_HOST",
      "DOCKER_CONTEXT",
    ].includes(name))
  ) {
    throw new Error("Terminal-Bench private evidence child environment is not the minimal gate-owned environment");
  }
  const root = dirname(manifestPath);
  for (const artifact of manifest.artifacts) {
    if (
      typeof artifact?.path !== "string" ||
      !SAFE_PRIVATE_EVIDENCE_PATH.test(artifact.path) ||
      isAbsolute(artifact.path) ||
      !SHA256_HEX.test(String(artifact?.sha256 ?? "")) ||
      !Number.isInteger(artifact?.size) ||
      artifact.size < 0
    ) {
      throw new Error("Terminal-Bench private evidence manifest contains an unsafe artifact descriptor");
    }
    const path = resolve(root, artifact.path);
    if (!pathWithin(root, path)) throw new Error("Terminal-Bench private evidence artifact escaped its manifest root");
    const record = readRegularFileRecord(path, `private campaign artifact ${artifact.path}`);
    if (record.sha256 !== artifact.sha256 || record.identity.size !== artifact.size) {
      throw new Error(`Terminal-Bench private campaign artifact changed: ${artifact.path}`);
    }
  }
  const runtime = manifest.runtimeArtifact;
  if (
    runtime?.root !== "omega-cli-runtime" ||
    runtime?.manifestPath !== "omega-cli-runtime-manifest.json" ||
    !SHA256_HEX.test(String(runtime?.manifestSha256 ?? "")) ||
    !SHA256_HEX.test(String(runtime?.entrySha256 ?? "")) ||
    !SHA256_HEX.test(String(runtime?.treeSha256 ?? "")) ||
    !Number.isInteger(runtime?.manifestSize) ||
    runtime.manifestSize <= 0 ||
    !Number.isInteger(runtime?.fileCount) ||
    runtime.fileCount <= 0 ||
    !Number.isInteger(runtime?.symlinkCount) ||
    runtime.symlinkCount < 0 ||
    runtime?.childRuntimeCaps?.kind !== "omega-terminal-bench-release-child-runtime-cap-scan/v1" ||
    runtime.childRuntimeCaps?.knownBrowserGroundingCap !== "absent" ||
    !Number.isInteger(runtime.childRuntimeCaps?.scannedFiles) ||
    runtime.childRuntimeCaps.scannedFiles <= 0 ||
    !validPnpmWorkspaceMaterializationBinding(runtime?.pnpmWorkspaceMaterialization)
  ) {
    throw new Error("Terminal-Bench private CLI runtime evidence is incomplete");
  }
  const publicRuntime = receipt.execution.launcher.privateRuntime;
  if (
    runtime.entrySha256 !== receipt.execution.launcher.sha256 ||
    runtime.treeSha256 !== publicRuntime.treeSha256 ||
    runtime.manifestSha256 !== publicRuntime.manifestSha256 ||
    runtime.fileCount !== publicRuntime.fileCount ||
    runtime.symlinkCount !== publicRuntime.symlinkCount ||
    canonicalJson(runtime.childRuntimeCaps) !== canonicalJson(publicRuntime.childRuntimeCaps) ||
    canonicalJson(runtime.pnpmWorkspaceMaterialization) !==
      canonicalJson(publicRuntime.pnpmWorkspaceMaterialization)
  ) {
    throw new Error("Terminal-Bench private CLI runtime is not bound to the signed public receipt");
  }
  const runtimeManifestPath = resolve(root, runtime.manifestPath);
  const runtimeManifestRecord = readRegularFileRecord(runtimeManifestPath, "private CLI runtime manifest");
  if (
    runtimeManifestRecord.sha256 !== runtime.manifestSha256 ||
    runtimeManifestRecord.identity.size !== runtime.manifestSize
  ) {
    throw new Error("Terminal-Bench private CLI runtime manifest changed");
  }
  const runtimeManifest = parseJsonBytes(runtimeManifestRecord.bytes, "private CLI runtime manifest");
  const runtimeRoot = resolve(root, runtime.root);
  if (!pathWithin(root, runtimeRoot)) throw new Error("Terminal-Bench private CLI runtime escaped its evidence root");
  const liveRuntime = releaseRuntimeArtifactBinding(runtimeRoot);
  const liveChildRuntimeCaps = assertTerminalBenchReleaseRuntimeHasNoKnownCaps(runtimeRoot);
  recheckPnpmWorkspaceMaterialization(runtimeRoot, publicRuntime.pnpmWorkspaceMaterialization);
  if (
    runtimeManifest?.kind !== liveRuntime.kind ||
    runtimeManifest?.cleanCommittedGitSha !== receipt.run.cleanCommittedGitSha ||
    runtimeManifest?.committedTreeSha !== receipt.run.committedTreeSha ||
    runtimeManifest?.builderProvenanceSha256 !== sha256Hex(canonicalJson(receipt.execution.builder)) ||
    canonicalJson(runtimeManifest?.pnpmWorkspaceState) !== canonicalJson(publicRuntime.pnpmWorkspaceState) ||
    canonicalJson(runtimeManifest?.pnpmWorkspaceMaterialization) !==
      canonicalJson(publicRuntime.pnpmWorkspaceMaterialization) ||
    runtimeManifest?.entrySha256 !== liveRuntime.entrySha256 ||
    runtimeManifest?.treeSha256 !== liveRuntime.treeSha256 ||
    runtimeManifest?.fileCount !== liveRuntime.fileCount ||
    runtimeManifest?.symlinkCount !== liveRuntime.symlinkCount ||
    canonicalJson(runtimeManifest?.entries) !== canonicalJson(liveRuntime.entries) ||
    canonicalJson(runtime.childRuntimeCaps) !== canonicalJson(liveChildRuntimeCaps)
  ) {
    throw new Error("Terminal-Bench private CLI runtime bytes do not match the signed artifact manifest");
  }
  const expectedTrials = receipt.trials.map((trial) => ({
    taskId: trial.taskId,
    imageId: trial.image.imageId,
    containerId: trial.image.containerId,
    graderEvidenceSha256: trial.grader.evidenceSha256,
    runtimeLimitsWitnessSha256: trial.runtimeLimits.artifact.sha256,
    runtimeRouteWitnessSha256: trial.runtimeRoute.artifact.sha256,
    providerOperationCount: trial.runtimeRoute.providerOperations.operationCount,
    providerAttemptCount: trial.runtimeRoute.providerOperations.attemptCount,
    failedProviderAttemptCount: trial.runtimeRoute.providerOperations.operations
      .flatMap((operation) => operation.attempts)
      .filter((attempt) => attempt.outcome === "failed").length,
    taskRuntimeReceiptSha256: trial.taskRuntime.runtimeReceipt.sha256,
    rawPtySha256: trial.pty.sha256,
  }));
  if (canonicalJson(manifest.trialEvidence) !== canonicalJson(expectedTrials)) {
    throw new Error("Terminal-Bench private trial evidence does not match the signed public receipt");
  }
}

export function verifyTrustedTerminalBenchReleaseReceipt(options = {}) {
  const receiptPath = requirePath(options.receiptPath, "--verify-trusted-receipt");
  const publicKeyPath = requirePath(options.authorityPublicKeyPath, "--authority-public-key");
  const privateEvidencePath = requirePath(options.privateEvidencePath, "--private-evidence");
  const expectedKeyId = checkedSha256(options.expectedKeyId, "--trusted-key-id");
  const receiptBytes = readRegularFile(receiptPath, "Terminal-Bench signed release receipt");
  const receipt = parseJsonBytes(receiptBytes, "Terminal-Bench signed release receipt");
  checkTerminalBenchReleaseReceiptSchema(receipt);
  if (receipt.run?.testFixture === true) {
    throw new Error("Terminal-Bench test-fixture receipts are never trusted promotion receipts");
  }
  // Trusted verification has no governance injection seam. The fixed committed
  // governance blob is the sole authority root for this public command/API.
  const governance = loadCanonicalReleaseGovernance();
  if (
    governance.fileSha256 !== receipt.sourceIntegrity.governance.sha256 ||
    governance.generation !== receipt.sourceIntegrity.governance.generation ||
    governance.keyId !== receipt.sourceIntegrity.governance.keyId ||
    governance.keyId !== receipt.authority.keyId
  ) {
    throw new Error("Terminal-Bench receipt authority does not match committed canonical governance");
  }

  const publicKeyBytes = readRegularFile(publicKeyPath, "trusted Terminal-Bench authority public key");
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyBytes);
  } catch {
    throw new Error("trusted Terminal-Bench authority public key is invalid");
  }
  const actualKeyId = releaseAuthorityKeyId(publicKey);
  const suppliedPublicDer = publicKey.export({ type: "spki", format: "der" });
  const governancePublicDer = governance.publicKey.export({ type: "spki", format: "der" });
  if (
    actualKeyId !== expectedKeyId ||
    receipt.authority.keyId !== expectedKeyId ||
    governance.keyId !== expectedKeyId ||
    !Buffer.from(suppliedPublicDer).equals(Buffer.from(governancePublicDer))
  ) {
    throw new Error("Terminal-Bench receipt authority does not match the separately trusted public key and key ID");
  }
  const signature = Buffer.from(receipt.authority.signature, "base64");
  if (!verify(null, receiptSigningPayload(receipt), publicKey, signature)) {
    throw new Error("Terminal-Bench release receipt signature is invalid");
  }

  const manifestRecord = readRegularFileRecord(privateEvidencePath, "Terminal-Bench private evidence manifest");
  if (manifestRecord.sha256 !== receipt.authority.privateEvidenceManifestSha256) {
    throw new Error("Terminal-Bench private evidence manifest is not bound by the trusted receipt signature");
  }
  const manifest = parseJsonBytes(manifestRecord.bytes, "Terminal-Bench private evidence manifest");
  validatePrivateEvidenceManifest(receipt, manifest, privateEvidencePath);
  const promotion = terminalBenchReleasePromotionDecision(receipt.trials);
  const result = {
    kind: RELEASE_TRUSTED_VERIFICATION_KIND,
    trusted: true,
    promotionEligible: promotion.promotionEligible,
    promotion,
    authorityKeyId: actualKeyId,
    receiptSha256: sha256Hex(receiptBytes),
    privateEvidenceManifestSha256: manifestRecord.sha256,
    trialCount: receipt.trials.length,
  };
  if (!result.promotionEligible && options.allowIneligible !== true) {
    throw new Error(`Terminal-Bench trusted receipt is not promotion-eligible (${promotion.reasons.join(", ")})`);
  }
  return result;
}

export async function runTerminalBenchReleaseGate(options = {}) {
  const prepared = await prepareTerminalBenchReleaseGate(options);
  if (options.execute !== true) {
    const paths = ensureReleaseOutputDirectory(prepared);
    prepared.paths = paths;
    prepared.childEnvironment = releaseChildEnvironment(options.env ?? process.env, prepared);
    preflightReleaseModelIsolation(prepared, options);
    recheckReleaseSourceIntegrity(prepared, { env: options.env ?? process.env });
    recheckRuntimeOauthBinding(prepared, { env: options.env ?? process.env });
    recheckReleaseBindings(prepared, { ...options, toolchain: prepared.toolchain });
    return publicReceipt(prepared, [], undefined, "preflight-ready");
  }

  const paths = ensureReleaseOutputDirectory(prepared);
  prepared.paths = paths;
  prepared.childEnvironment = releaseChildEnvironment(options.env ?? process.env, prepared);
  let execution;
  try {
    preflightReleaseModelIsolation(prepared, options);
    revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
    const runBatch = options.runBatch ?? defaultBatchRunner;
    if (options.runBatch !== undefined && prepared.governance.testOnly !== true) {
      throw new Error("Terminal-Bench production release gate forbids custom batch seams");
    }
    execution = await runBatch(prepared);
    revalidateReleaseOutputBoundary(prepared.outputBoundary, { requireRun: true, requirePrivate: true });
    if (execution?.status !== 0 || execution?.error !== undefined) {
      throw new Error("Terminal-Bench release PTY/TUI batch did not complete");
    }
    if (!existsSync(paths.privateResult)) {
      throw new Error("Terminal-Bench release PTY/TUI batch did not write its private result");
    }
    assertReleaseBoundaryDescendant(prepared.outputBoundary, paths.privateResult);
    const resultBytes = readRegularFile(paths.privateResult, "Terminal-Bench private batch result");
    const privateResult = parseJsonBytes(resultBytes, "Terminal-Bench private batch result");
    if (privateResult?.status !== "completed") {
      throw new Error(
        `Terminal-Bench release PTY/TUI batch did not complete (${safeDeferredBatchReason(privateResult)})`,
      );
    }
    const trials = validateTerminalBenchReleaseResults(privateResult, prepared);
    recheckReleaseSourceIntegrity(prepared, { env: options.env ?? process.env });
    recheckRuntimeOauthBinding(prepared, { env: options.env ?? process.env });
    const postExecutionBinding = recheckReleaseBindings(prepared, { ...options, toolchain: prepared.toolchain });
    const receiptExecution = {
      ...safeExecutionReceipt(execution),
      privateResultSha256: sha256Hex(resultBytes),
      postExecutionCommittedGitSha: postExecutionBinding.source.gitSha,
      postExecutionCommittedTreeSha: postExecutionBinding.source.treeSha,
      postExecutionLauncherSha256: prepared.launcher.sha256,
      postExecutionToolchain: Object.fromEntries(
        Object.entries(postExecutionBinding.toolchain).map(([name, identity]) => [name, publicExecutableIdentity(identity)]),
      ),
      postExecutionBuilder: postExecutionBinding.builder,
    };
    return writeCompletedReceiptPair(paths, prepared, trials, receiptExecution);
  } catch (error) {
    const safeExecution = execution === undefined
      ? { status: null, error: "release-gate-failed" }
      : safeExecutionReceipt(execution);
    if (paths !== undefined) writeFailedReceiptPair(paths, prepared, safeExecution);
    throw error;
  }
}

export function parseTerminalBenchReleaseGateCli(argv) {
  if (argv[0] === "--check-clean-entrypoint") {
    if (argv.length !== 1) throw new Error("--check-clean-entrypoint does not accept values");
    return { checkCleanEntrypoint: true };
  }
  if (argv[0] === "--init-authority") {
    if (argv.length !== 2 || cleanText(argv[1]) === undefined) throw new Error("--init-authority requires one new directory");
    return { initAuthorityDir: argv[1] };
  }
  if (argv[0] === "--check-receipt-schema") {
    if (argv.length !== 2 || cleanText(argv[1]) === undefined) throw new Error("--check-receipt-schema requires one receipt path");
    return { checkReceiptSchemaPath: argv[1] };
  }
  if (argv.includes("--verify-trusted-receipt")) {
    const trusted = {};
    for (let index = 0; index < argv.length; index += 2) {
      const arg = argv[index];
      const value = argv[index + 1];
      if (cleanText(value) === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--verify-trusted-receipt") trusted.receiptPath = value;
      else if (arg === "--authority-public-key") trusted.authorityPublicKeyPath = value;
      else if (arg === "--trusted-key-id") trusted.expectedKeyId = value;
      else if (arg === "--private-evidence") trusted.privateEvidencePath = value;
      else throw new Error(`${arg} cannot be combined with trusted receipt verification`);
    }
    for (const [name, value] of [
      ["--verify-trusted-receipt", trusted.receiptPath],
      ["--authority-public-key", trusted.authorityPublicKeyPath],
      ["--trusted-key-id", trusted.expectedKeyId],
      ["--private-evidence", trusted.privateEvidencePath],
    ]) {
      if (value === undefined) throw new Error(`trusted receipt verification requires ${name}`);
    }
    return { verifyTrustedReceipt: trusted };
  }
  const parsed = { quarantineIds: [], execute: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--execute") {
      parsed.execute = true;
      continue;
    }
    if (["--lock", "--dataset-root", "--repo"].includes(arg)) {
      throw new Error(`Terminal-Bench release mode rejects ${arg} overrides`);
    }
    if (["--source-receipt", "--run-dir", "--label", "--connect-store", "--quarantine", "--authority-dir"].includes(arg)) {
      const value = argv[++index];
      if (cleanText(value) === undefined) throw new Error(`${arg} requires a value`);
      if (arg === "--source-receipt") parsed.sourceReceiptPath = value;
      if (arg === "--run-dir") parsed.runDir = value;
      if (arg === "--label") parsed.label = value;
      if (arg === "--connect-store") parsed.connectStorePath = value;
      if (arg === "--authority-dir") parsed.authorityDir = value;
      if (arg === "--quarantine") parsed.quarantineIds.push(value);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  if (parsed.quarantineIds.length === 0) delete parsed.quarantineIds;
  return parsed;
}

export const TERMINAL_BENCH_RELEASE_GATE_HELP = `usage: node terminal-bench-release-gate.mjs --source-receipt <receipt.json> --run-dir <new-dir> --authority-dir <dir> [options]

Prepare the fixed, fresh ten-task Terminal-Bench 2.1 PTY/TUI release gate.
Without --execute this verifies the source, clean Git commit, stored account-bound
OpenAI ChatGPT OAuth credential, and release policy without invoking a model.

Options:
  --execute                 Run exactly ten fresh PTY/TUI trials (spend-bearing)
  --check-clean-entrypoint  Verify the pre-Node minimal-environment launcher only
  --source-receipt <path>  Required source-integrity receipt
  --run-dir <path>         Required new output directory; existing state is refused
  --label <label>          Receipt label (default: output directory name)
  --quarantine <ids>       Exact source-integrity quarantine override
  --connect-store <path>   Stored Omega Connect credential file
  --authority-dir <path>   Existing private Ed25519 campaign-signing authority
  --init-authority <dir>   Create a new local campaign-signing authority (standalone)
  --check-receipt-schema <path>
                            Check shape only; does not prove campaign authenticity
  --verify-trusted-receipt <path>
  --authority-public-key <path>
  --trusted-key-id <sha256>
  --private-evidence <path>
                            Verify signature and private evidence against separately trusted key inputs
  -h, --help               Show this help
`;

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const options = parseTerminalBenchReleaseGateCli(process.argv.slice(2));
    if (options.help) {
      console.log(TERMINAL_BENCH_RELEASE_GATE_HELP);
    } else if (options.checkCleanEntrypoint === true) {
      assertNoTerminalBenchReleaseProcessInjection(process.env);
      if (process.env[RELEASE_CLEAN_ENTRYPOINT_ENV] !== "1") {
        throw new Error("clean entrypoint marker is missing");
      }
      const toolchain = captureTerminalBenchReleaseToolchain({ env: process.env });
      console.log(JSON.stringify({
        kind: "omega-terminal-bench-release-clean-entrypoint-check/v1",
        clean: true,
        parentEnvironmentInheritance: "none",
        variableNames: Object.keys(process.env).sort(),
        toolchain: Object.fromEntries(
          Object.entries(toolchain).map(([name, identity]) => [name, publicExecutableIdentity(identity)]),
        ),
      }, null, 2));
    } else if (options.initAuthorityDir !== undefined) {
      console.log(JSON.stringify(initializeTerminalBenchReleaseAuthority(options.initAuthorityDir), null, 2));
    } else if (options.checkReceiptSchemaPath !== undefined) {
      console.log(JSON.stringify(readAndCheckTerminalBenchReleaseReceiptSchema(options.checkReceiptSchemaPath), null, 2));
    } else if (options.verifyTrustedReceipt !== undefined) {
      console.log(JSON.stringify(verifyTrustedTerminalBenchReleaseReceipt(options.verifyTrustedReceipt), null, 2));
    } else {
      const receipt = await runTerminalBenchReleaseGate(options);
      console.log(JSON.stringify(receipt, null, 2));
    }
  } catch (error) {
    // Errors deliberately carry policy labels and identifiers, never credential values.
    console.error(`Terminal-Bench release gate failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
