import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  canonicalJson,
  materialTaskFingerprint,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";

export const CAMPAIGN_TASK_RUNNER_PROTOCOL = "omega-tui-campaign-task/v1";
export const CAMPAIGN_TASK_EVIDENCE_KIND = "omega-tui-campaign-task-evidence/v1";
export const COORDINATOR_TASK_FINGERPRINT_ALGORITHM = "canonical-json-sha256/v1";
export const MAX_ENVELOPE_BYTES = 1024 * 1024;
export const MAX_BATCH_OUTPUT_BYTES = 2 * 1024 * 1024;
export const MAX_RESULT_BYTES = 8 * 1024 * 1024;

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_BATCH_DRIVE_PATH = resolve(here, "batch-drive.mjs");
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const SAFE_FAILURE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const SAFE_PROVIDER_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const REQUIRED_MODEL_ENV = "TUI_SIM_REQUIRED_MODEL";
const SUPPORTED_TASK_FINGERPRINT_ALGORITHMS = new Set([
  COORDINATOR_TASK_FINGERPRINT_ALGORITHM,
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertRecord(value, label) {
  if (!isRecord(value)) throw new TypeError(`${label} must be a JSON object`);
  return value;
}

function assertText(value, label, { max = 512 } = {}) {
  if (typeof value !== "string") throw new TypeError(`${label} must be text`);
  const text = value.trim();
  if (text.length === 0 || text.length > max || /[\0\r\n]/u.test(text)) {
    throw new TypeError(`${label} must be non-empty bounded single-line text`);
  }
  return text;
}

function assertInteger(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${label} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function assertSha256(value, label) {
  if (!SHA256_HEX.test(String(value ?? ""))) throw new TypeError(`${label} must be a lowercase SHA-256 digest`);
  return String(value);
}

function within(root, candidate) {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith("..") && !path.includes("/../") && !path.includes("\\..\\"));
}

function safeDetails(code) {
  return { code: SAFE_FAILURE_CODE.test(code) ? code : "RUNNER_FAILURE" };
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function taskFingerprint(task, algorithm) {
  if (algorithm === COORDINATOR_TASK_FINGERPRINT_ALGORITHM) {
    return sha256Hex(canonicalJson(task));
  }
  if (algorithm === MATERIAL_TASK_FINGERPRINT_ALGORITHM) {
    return materialTaskFingerprint(task);
  }
  throw new Error("unsupported material fingerprint algorithm");
}

function batchTaskIdentity(envelope) {
  return {
    materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
    materialTaskSha256: materialTaskFingerprint(envelope.task),
    sourceCorpusSha256: envelope.campaign.sourceCorpusSha256,
  };
}

function requiredModel(envelope, env) {
  const taskModel = envelope.task.requiredModel === undefined
    ? undefined
    : assertText(envelope.task.requiredModel, "task.requiredModel", { max: 256 });
  const policyModel = env?.[REQUIRED_MODEL_ENV] === undefined || String(env[REQUIRED_MODEL_ENV]).trim() === ""
    ? undefined
    : assertText(env[REQUIRED_MODEL_ENV], REQUIRED_MODEL_ENV, { max: 256 });
  if (taskModel !== undefined && policyModel !== undefined && taskModel !== policyModel) {
    throw new Error("task required model conflicts with the campaign model policy");
  }
  const model = taskModel ?? policyModel;
  if (model === undefined) {
    throw new Error(`campaign task requires task.requiredModel or ${REQUIRED_MODEL_ENV}`);
  }
  return model;
}

function atomicWrite(path, bytes, mode = 0o600) {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = resolve(dirname(target), `.${process.pid}.${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, "wx", mode);
  try {
    writeFileSync(descriptor, bytes);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, target);
}

function readRegularJson(path, label, maxBytes) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} must be a regular file`);
  if (stat.size < 1 || stat.size > maxBytes) throw new Error(`${label} exceeds the output limit`);
  const bytes = readFileSync(path);
  if (bytes.length !== stat.size) throw new Error(`${label} changed while being read`);
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  return { bytes, value };
}

function resultRecord(value, label) {
  const output = assertRecord(value, label);
  if (!Array.isArray(output.results) || output.results.length !== 1) {
    throw new Error(`${label}.results must contain exactly one task result`);
  }
  return assertRecord(output.results[0], `${label}.results[0]`);
}

function resultIdentity(result, expected) {
  if (String(result.id ?? "") !== expected.taskId) throw new Error("result task id does not match claim");
  const fingerprints = assertRecord(result.fingerprints, "result fingerprints");
  if (
    fingerprints.materialFingerprintAlgorithm !== expected.materialFingerprintAlgorithm ||
    fingerprints.materialTaskSha256 !== expected.materialTaskSha256 ||
    fingerprints.sourceCorpusSha256 !== expected.sourceCorpusSha256
  ) throw new Error("result material identity does not match claim");
}

function acceptedCampaign(result) {
  const campaign = isRecord(result?.campaign) ? result.campaign : undefined;
  return campaign?.accepted === true && campaign.executed === true && campaign.provider_attempted === true &&
    campaign.evaluator_ran === true && isRecord(result.summary) &&
    typeof result.summary.uiOk === "boolean" && typeof result.summary.taskOk === "boolean";
}

function providerCooldown(value) {
  if (!isRecord(value) || !Number.isSafeInteger(value.untilMs) || value.untilMs < 0) return undefined;
  const output = { untilMs: value.untilMs };
  if (typeof value.providerKey === "string" && SAFE_PROVIDER_KEY.test(value.providerKey)) output.providerKey = value.providerKey;
  if (typeof value.reason === "string" && SAFE_FAILURE_CODE.test(value.reason)) output.reason = value.reason;
  const metadata = isRecord(value.metadata) ? value.metadata : undefined;
  if (
    metadata !== undefined && Object.keys(metadata).every((key) => ["retryAfterMs", "statusCode", "class"].includes(key)) &&
    (metadata.retryAfterMs === undefined || (Number.isSafeInteger(metadata.retryAfterMs) && metadata.retryAfterMs >= 0)) &&
    (metadata.statusCode === undefined || (Number.isSafeInteger(metadata.statusCode) && metadata.statusCode >= 100 && metadata.statusCode <= 599)) &&
    (metadata.class === undefined || (typeof metadata.class === "string" && SAFE_FAILURE_CODE.test(metadata.class)))
  ) output.metadata = metadata;
  return output;
}

function batchFailure(result) {
  const campaign = isRecord(result?.campaign) ? result.campaign : {};
  const failureKind = String(campaign.failure_kind ?? "").toLowerCase();
  if (campaign.setup_failed === true || campaign.preflight_failed === true || failureKind === "setup") {
    return { status: "blocked_setup", reason: "batch-setup-failed", details: safeDetails("BATCH_SETUP_FAILED") };
  }
  if (campaign.provider_attempted === false || campaign.deferred === true || campaign.retryable === true) {
    const cooldown = providerCooldown(campaign.providerCooldown ?? result.providerCooldown);
    return {
      status: "deferred",
      reason: "batch-provider-or-transient-failure",
      details: safeDetails("BATCH_DEFERRED"),
      ...(cooldown === undefined ? {} : { providerCooldown: cooldown }),
    };
  }
  return { status: "deferred", reason: "batch-result-not-accepted", details: safeDetails("BATCH_NOT_ACCEPTED") };
}

function launchFailure(value) {
  const code = String(value?.failureCode ?? value?.code ?? "").toUpperCase();
  if (code.includes("PROVIDER") || code.includes("RATE") || code.includes("QUOTA")) {
    return {
      kind: "provider",
      result: {
        status: "executed",
        reason: "batch-provider-failure-counted",
        details: safeDetails("BATCH_LAUNCH_PROVIDER_FAILURE"),
      },
    };
  }
  if (code.includes("NETWORK") || code === "ETIMEDOUT") {
    return {
      kind: "transient",
      result: {
        status: "deferred",
        reason: "batch-launch-transient-failure",
        details: safeDetails("BATCH_LAUNCH_TRANSIENT"),
      },
    };
  }
  return {
    kind: "setup",
    result: { status: "blocked_setup", reason: "batch-launch-failed", details: safeDetails("BATCH_LAUNCH_FAILED") },
  };
}

function providerFailure(result) {
  const campaign = isRecord(result?.campaign) ? result.campaign : {};
  const attempted = campaign.provider_attempted === true;
  const failureKind = String(campaign.failure_kind ?? "").toLowerCase();
  if (!attempted || (failureKind !== "provider" && campaign.deferred !== true && campaign.retryable !== true)) {
    return undefined;
  }
  const cooldown = providerCooldown(campaign.providerCooldown ?? result.providerCooldown);
  return {
    status: "executed",
    reason: "batch-provider-failure-counted",
    details: safeDetails("BATCH_PROVIDER_FAILURE"),
    ...(cooldown === undefined ? {} : { providerCooldown: cooldown }),
  };
}

export function parseCampaignTaskEnvelope(value) {
  const envelope = assertRecord(value, "campaign task envelope");
  if (envelope.protocol !== CAMPAIGN_TASK_RUNNER_PROTOCOL) throw new Error("unsupported campaign task protocol");
  const campaign = assertRecord(envelope.campaign, "campaign");
  const claim = assertRecord(envelope.claim, "claim");
  const task = assertRecord(envelope.task, "task");
  const sourceCorpusSha256 = assertSha256(campaign.sourceCorpusSha256, "campaign.sourceCorpusSha256");
  const materialFingerprintAlgorithm = assertText(
    campaign.materialFingerprintAlgorithm,
    "campaign.materialFingerprintAlgorithm",
    { max: 64 },
  );
  if (!SUPPORTED_TASK_FINGERPRINT_ALGORITHMS.has(materialFingerprintAlgorithm)) {
    throw new Error("unsupported material fingerprint algorithm");
  }
  const materialTaskSha256 = assertSha256(claim.materialTaskSha256, "claim.materialTaskSha256");
  const taskId = assertText(claim.taskId, "claim.taskId");
  if (String(task.id ?? "") !== taskId) throw new Error("claim.taskId does not match task.id");
  assertInteger(claim.corpusIndex, "claim.corpusIndex");
  assertInteger(claim.logicalShard, "claim.logicalShard", { min: 0, max: 255 });
  const attempts = assertRecord(claim.attempts, "claim.attempts");
  const attempt = assertInteger(attempts.executions, "claim.attempts.executions", { min: 1, max: 1_000_000 });
  assertRecord(claim.lease, "claim.lease");
  if (taskFingerprint(task, materialFingerprintAlgorithm) !== materialTaskSha256) {
    throw new Error("claim material identity does not match task");
  }
  return {
    campaign: { sourceCorpusSha256, materialFingerprintAlgorithm },
    claim: { ...claim, materialTaskSha256, taskId, attempts: { ...attempts, executions: attempt } },
    task,
  };
}

export async function readCampaignTaskEnvelope(input = process.stdin, options = {}) {
  const maxBytes = assertInteger(options.maxBytes ?? MAX_ENVELOPE_BYTES, "max envelope bytes", { min: 1, max: MAX_ENVELOPE_BYTES });
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new Error("campaign task envelope exceeds input limit");
    chunks.push(bytes);
  }
  if (size === 0) throw new Error("campaign task envelope is empty");
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("campaign task envelope must be exactly one JSON object");
  }
  return parseCampaignTaskEnvelope(value);
}

function runPaths(envelope, options) {
  const root = resolve(options.outputRoot ?? process.env.TUI_SIM_CAMPAIGN_OUTPUT_ROOT ?? resolve(tuiSimulationRunsDir(options.env), "campaign-tasks"));
  const taskRoot = resolve(root, envelope.claim.materialTaskSha256);
  const runDir = resolve(taskRoot, `attempt-${envelope.claim.attempts.executions}`);
  if (!within(root, taskRoot) || !within(taskRoot, runDir)) throw new Error("campaign run directory escaped output root");
  return { root, taskRoot, runDir, privateDir: resolve(runDir, ".private") };
}

function initializeRun(paths) {
  mkdirSync(paths.taskRoot, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(paths.runDir, { mode: 0o700 });
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error("campaign attempt run directory already exists");
    throw error;
  }
  mkdirSync(paths.privateDir, { mode: 0o700 });
}

function taskSpec(envelope) {
  return [{
    ...envelope.task,
    fingerprints: batchTaskIdentity(envelope),
  }];
}

export function createBatchDriveLauncher(options = {}) {
  const batchDrivePath = resolve(options.batchDrivePath ?? DEFAULT_BATCH_DRIVE_PATH);
  const maxOutputBytes = assertInteger(options.maxOutputBytes ?? MAX_BATCH_OUTPUT_BYTES, "max batch output bytes", { min: 1, max: MAX_BATCH_OUTPUT_BYTES });
  return async function launchBatchDrive(context) {
    return await new Promise((resolvePromise) => {
      const child = spawn(process.execPath, [batchDrivePath, context.specPath, context.label, "--model", context.requiredModel], {
        cwd: options.cwd ?? here,
        env: context.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      let outputBytes = 0;
      let capped = false;
      const collect = (target) => (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > maxOutputBytes) {
          capped = true;
          child.kill("SIGKILL");
          return;
        }
        if (target === "stdout") stdout = Buffer.concat([stdout, chunk]);
        else stderr = Buffer.concat([stderr, chunk]);
      };
      child.stdout.on("data", collect("stdout"));
      child.stderr.on("data", collect("stderr"));
      child.once("error", (error) => resolvePromise({ code: null, failureCode: error.code ?? "SPAWN_FAILED", stdout, stderr }));
      child.once("close", (code) => resolvePromise({ code, failureCode: capped ? "OUTPUT_LIMIT" : undefined, stdout, stderr }));
    });
  };
}

function parseLaunchOutput(value, maxOutputBytes) {
  const output = assertRecord(value, "batch launcher result");
  const stdout = Buffer.isBuffer(output.stdout) ? output.stdout : Buffer.from(String(output.stdout ?? ""));
  const stderr = Buffer.isBuffer(output.stderr) ? output.stderr : Buffer.from(String(output.stderr ?? ""));
  if (stdout.length + stderr.length > maxOutputBytes || output.failureCode === "OUTPUT_LIMIT") {
    return {
      failure: {
        kind: "setup",
        result: { status: "blocked_setup", reason: "batch-output-limit", details: safeDetails("BATCH_OUTPUT_LIMIT") },
      },
    };
  }
  if (output.code !== 0) return { failure: launchFailure(output) };
  if (stdout.length === 0) {
    return {
      failure: {
        kind: "setup",
        result: { status: "blocked_setup", reason: "batch-output-missing", details: safeDetails("BATCH_OUTPUT_MISSING") },
      },
    };
  }
  try {
    return { output: JSON.parse(stdout.toString("utf8")) };
  } catch {
    return {
      failure: {
        kind: "setup",
        result: { status: "blocked_setup", reason: "batch-output-invalid", details: safeDetails("BATCH_OUTPUT_INVALID") },
      },
    };
  }
}

function deferredFromResult(error) {
  const message = error instanceof Error ? error.message : "";
  const code = message.includes("identity") ? "RESULT_IDENTITY_MISMATCH" : "RESULT_INVALID";
  return { status: "deferred", reason: "batch-result-invalid", details: safeDetails(code) };
}

function evidenceReceipt(envelope, model, classification, artifacts, taskResult) {
  const summary = isRecord(taskResult?.summary) ? taskResult.summary : {};
  const executionIdentity = batchTaskIdentity(envelope);
  return {
    kind: CAMPAIGN_TASK_EVIDENCE_KIND,
    version: 1,
    materialFingerprintAlgorithm: envelope.campaign.materialFingerprintAlgorithm,
    materialTaskSha256: envelope.claim.materialTaskSha256,
    sourceCorpusSha256: envelope.campaign.sourceCorpusSha256,
    attempt: envelope.claim.attempts.executions,
    taskId: envelope.claim.taskId,
    requiredModel: model,
    coordinatorIdentity: {
      materialFingerprintAlgorithm: envelope.campaign.materialFingerprintAlgorithm,
      materialTaskSha256: envelope.claim.materialTaskSha256,
    },
    batchIdentity: executionIdentity,
    classification,
    outcomes: {
      uiOk: typeof summary.uiOk === "boolean" ? summary.uiOk : null,
      taskOk: typeof summary.taskOk === "boolean" ? summary.taskOk : null,
    },
    artifacts,
  };
}

function retainEvidence(paths, envelope, model, classification, artifacts = {}, taskResult) {
  const receipt = evidenceReceipt(envelope, model, classification, artifacts, taskResult);
  const evidencePath = resolve(paths.runDir, "campaign-evidence.json");
  atomicWrite(evidencePath, Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8"), 0o600);
  const evidenceBytes = readFileSync(evidencePath);
  return {
    status: "executed",
    reason: classification.kind === "provider_failure"
      ? "batch-provider-failure-counted"
      : "batch-execution-completed",
    ...(classification.code === undefined ? {} : { details: safeDetails(classification.code) }),
    evidence: { path: evidencePath, sha256: sha256(evidenceBytes), metadata: receipt },
  };
}

export async function runCampaignTaskEnvelope(input, options = {}) {
  const envelope = parseCampaignTaskEnvelope(input);
  const maxBatchOutputBytes = assertInteger(options.maxBatchOutputBytes ?? MAX_BATCH_OUTPUT_BYTES, "max batch output bytes", {
    min: 1,
    max: MAX_BATCH_OUTPUT_BYTES,
  });
  const maxResultBytes = assertInteger(options.maxResultBytes ?? MAX_RESULT_BYTES, "max result bytes", {
    min: 1,
    max: MAX_RESULT_BYTES,
  });
  const paths = runPaths(envelope, options);
  const label = `campaign-${envelope.claim.materialTaskSha256.slice(0, 16)}-${envelope.claim.attempts.executions}`;
  const baseEnv = options.env ?? process.env;
  let model;
  try {
    model = requiredModel(envelope, baseEnv);
  } catch {
    return {
      status: "blocked_setup",
      reason: "campaign-required-model-unavailable",
      details: safeDetails("REQUIRED_MODEL_UNAVAILABLE"),
    };
  }
  const env = {
    ...baseEnv,
    [REQUIRED_MODEL_ENV]: model,
    TUI_SIM_RUN_DIR: paths.runDir,
    TUI_SIM_WORKSPACE_DIR: resolve(paths.privateDir, "workspaces"),
  };
  try {
    initializeRun(paths);
  } catch {
    return { status: "blocked_setup", reason: "campaign-run-directory-unavailable", details: safeDetails("RUN_DIRECTORY_UNAVAILABLE") };
  }
  const specPath = resolve(paths.privateDir, "task-spec.json");
  atomicWrite(specPath, Buffer.from(`${JSON.stringify(taskSpec(envelope), null, 2)}\n`, "utf8"));
  const launch = typeof options.launchBatchDrive === "function"
    ? options.launchBatchDrive
    : createBatchDriveLauncher({ batchDrivePath: options.batchDrivePath, cwd: options.cwd, maxOutputBytes: maxBatchOutputBytes });
  let launchResult;
  try {
    launchResult = await launch({
      batchDrivePath: resolve(options.batchDrivePath ?? DEFAULT_BATCH_DRIVE_PATH),
      specPath,
      label,
      runDir: paths.runDir,
      privateDir: paths.privateDir,
      requiredModel: model,
      env,
    });
  } catch (error) {
    const failure = launchFailure(error);
    if (failure.kind === "provider") {
      return retainEvidence(paths, envelope, model, {
        kind: "provider_failure",
        source: "launcher",
        countedAttempt: true,
        providerError: true,
        code: failure.result.details.code,
      });
    }
    return failure.result;
  }
  const parsedLaunch = parseLaunchOutput(launchResult, maxBatchOutputBytes);
  if (parsedLaunch.failure !== undefined) {
    if (parsedLaunch.failure.kind === "provider") {
      return retainEvidence(paths, envelope, model, {
        kind: "provider_failure",
        source: "launcher",
        countedAttempt: true,
        providerError: true,
        code: parsedLaunch.failure.result.details.code,
      });
    }
    return parsedLaunch.failure.result;
  }

  const publicPath = resolve(paths.runDir, "result.json");
  const privatePath = resolve(paths.privateDir, "result.json");
  let publicResult;
  let privateResult;
  try {
    publicResult = readRegularJson(publicPath, "public batch result", maxResultBytes);
    privateResult = readRegularJson(privatePath, "private batch result", maxResultBytes);
    resultRecord(parsedLaunch.output, "batch stdout");
  } catch {
    return { status: "blocked_setup", reason: "batch-result-unavailable", details: safeDetails("BATCH_RESULT_UNAVAILABLE") };
  }

  let publicTask;
  let privateTask;
  try {
    publicTask = resultRecord(publicResult.value, "public batch result");
    privateTask = resultRecord(privateResult.value, "private batch result");
    const expected = {
      ...batchTaskIdentity(envelope),
      taskId: envelope.claim.taskId,
    };
    resultIdentity(publicTask, expected);
    resultIdentity(privateTask, expected);
  } catch (error) {
    return deferredFromResult(error);
  }

  const artifacts = {
    publicResult: { path: "result.json", sha256: sha256(publicResult.bytes), sizeBytes: publicResult.bytes.length },
    privateResult: { path: ".private/result.json", sha256: sha256(privateResult.bytes), sizeBytes: privateResult.bytes.length },
  };
  const countedProviderFailure = providerFailure(privateTask);
  if (countedProviderFailure !== undefined) {
    return retainEvidence(paths, envelope, model, {
      kind: "provider_failure",
      source: "batch_result",
      countedAttempt: true,
      providerError: true,
      code: countedProviderFailure.details.code,
      ...(countedProviderFailure.providerCooldown === undefined
        ? {}
        : { providerCooldown: countedProviderFailure.providerCooldown }),
    }, artifacts, privateTask);
  }

  if (
    publicResult.value.status !== "completed" || privateResult.value.status !== "completed" ||
    !acceptedCampaign(publicTask) || !acceptedCampaign(privateTask)
  ) return batchFailure(privateTask);

  return retainEvidence(paths, envelope, model, {
    kind: "completed",
    source: "batch_result",
    countedAttempt: true,
    providerError: false,
  }, artifacts, privateTask);
}

export async function campaignTaskRunnerCli(options = {}) {
  const envelope = await readCampaignTaskEnvelope(options.stdin ?? process.stdin, { maxBytes: options.maxEnvelopeBytes });
  return await runCampaignTaskEnvelope(envelope, options);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.stdout.write(`${JSON.stringify(await campaignTaskRunnerCli())}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "campaign task runner failed"}\n`);
    process.exitCode = 2;
  }
}
