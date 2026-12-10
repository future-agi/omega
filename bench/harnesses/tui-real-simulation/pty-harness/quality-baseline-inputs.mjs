import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectExactPtyCapture } from "./pty-capture-parser.mjs";
import { verifyPtyActionReceipt } from "./pty-action-log.mjs";
import { verifyXtermTimelineArtifact } from "./xterm-timeline.mjs";

export const QUALITY_BASELINE_INPUTS_SCHEMA = "omega-tui-quality-baseline-inputs/v2";
export const QUALITY_BASELINE_REQUIRED_OBJECTIVES = Object.freeze([
  "action_and_result_logging", "final_50_release_gate", "category_coverage", "live_provider_for_quality",
  "ongoing_task_interaction", "organ_integration", "real_tui_capture", "repeat_batch_loop", "task_quality_progress",
]);
export const QUALITY_BASELINE_REQUIRED_CATEGORIES = Object.freeze([
  "browser", "coding", "research", "terminal", "tool-call", "tool-use",
]);

const MAX_INPUTS = 128;
const MAX_DISCOVERED_FILES = 20_000;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_PATH_BYTES = 4096;
const READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT = /^[0-9a-f]{7,64}$/u;
const CATEGORY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PROVIDER_FAILURE = /(?:provider(?:[_ -]error| rejected| recovery failed| unavailable)|authentication_error|invalid authentication credentials|couldn'?t reach the ai provider|fetch failed|econnreset|etimedout|usage_limit_reached|rate.?limit|quota)/iu;
const SECRET_VALUE = /(?:^|[^a-z0-9])(?:bearer\s+|basic\s+[a-z0-9+/=]{12,}|sk-(?:proj-)?[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|xox[baprs]-[a-z0-9-]{12,}|ya29\.|AIza[a-z0-9_-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|eyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}|-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----)/iu;
const SECRET_KEY = /(?:^|[_-])(auth(?:orization)?|bearer|cookie|credential(?:s)?|password|passphrase|secret|token(?:s)?|api[_-]?key|private[_-]?key)(?:$|[_-])/iu;

export class QualityBaselineInputsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "QualityBaselineInputsError";
    this.code = code;
  }
}

function error(code, message) { return new QualityBaselineInputsError(code, message); }
function hash(value) { return createHash("sha256").update(value).digest("hex"); }
function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}
function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function nonEmptyText(value) { return typeof value === "string" && value.trim().length > 0; }
function safeDigest(value) { return typeof value === "string" && SHA256.test(value); }
function pathInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function normaliseMap(categoryMap = {}) {
  if (!isRecord(categoryMap)) throw error("category_map_invalid", "categoryMap must be an object.");
  const mapped = new Map(QUALITY_BASELINE_REQUIRED_CATEGORIES.map((category) => [category, category]));
  for (const [from, to] of Object.entries(categoryMap)) {
    const source = String(from).trim().toLowerCase();
    const target = String(to).trim().toLowerCase();
    if (!CATEGORY.test(source) || !QUALITY_BASELINE_REQUIRED_CATEGORIES.includes(target)) {
      throw error("category_map_invalid", "Each category mapping must map a non-empty category to a supported quality category.");
    }
    mapped.set(source, target);
  }
  return mapped;
}

export function normalizeQualityCategory(category, categoryMap = {}) {
  if (!nonEmptyText(category)) throw error("category_missing", "Each result must have a category.");
  const source = category.trim().toLowerCase();
  const mapped = normaliseMap(categoryMap).get(source);
  if (mapped === undefined) throw error("category_unknown", `Unknown quality category ${JSON.stringify(category)}; provide an explicit categoryMap entry.`);
  return mapped;
}

function credentialBearing(value, path = "$") {
  if (typeof value === "string" && SECRET_VALUE.test(value)) return path;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = credentialBearing(value[index], `${path}[${index}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (SECRET_KEY.test(key) && child !== null && child !== "" && !safeDigest(child)) return childPath;
    const found = credentialBearing(child, childPath);
    if (found !== undefined) return found;
  }
  return undefined;
}

function readJson(text, label) {
  let value;
  try { value = JSON.parse(text); } catch { throw error("artifact_malformed", `${label} is not valid JSON.`); }
  const secret = credentialBearing(value);
  if (secret !== undefined) throw error("artifact_contains_credential", `${label} contains credential-bearing data at ${secret}.`);
  return value;
}

function defaultIo() { return { lstat, mkdir, open, readdir, rename, rm }; }

async function statRegular(io, file, label) {
  const metadata = await io.lstat(file);
  if (metadata.isSymbolicLink()) throw error("artifact_symlink", `${label} must not be a symbolic link.`);
  if (!metadata.isFile()) throw error("artifact_not_regular", `${label} must be a regular file.`);
  if (!Number.isSafeInteger(metadata.size) || metadata.size < 1 || metadata.size > MAX_RESULT_BYTES) {
    throw error("artifact_too_large", `${label} exceeds the retained-result size limit.`);
  }
  return metadata;
}

async function readRegularFile(io, file, label) {
  await statRegular(io, file, label);
  let handle;
  try {
    handle = await io.open(file, READ_FLAGS);
    const metadata = await handle.stat();
    if (!metadata.isFile() || !Number.isSafeInteger(metadata.size) || metadata.size < 1 || metadata.size > MAX_RESULT_BYTES) {
      throw error("artifact_not_regular", `${label} changed while it was being read.`);
    }
    const bytes = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw error("artifact_malformed", `${label} changed while it was being read.`);
      offset += bytesRead;
    }
    return bytes.toString("utf8");
  } catch (cause) {
    if (cause instanceof QualityBaselineInputsError) throw cause;
    throw error("artifact_unreadable", `${label} cannot be opened safely.`);
  } finally { await handle?.close().catch(() => {}); }
}

async function collectExplicitArtifacts(inputs, io) {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > MAX_INPUTS) {
    throw error("input_invalid", `Provide between 1 and ${MAX_INPUTS} explicit result files or directories.`);
  }
  const files = [];
  const seen = new Set();
  for (const rawInput of inputs) {
    const input = resolve(String(rawInput));
    if (Buffer.byteLength(input, "utf8") > MAX_PATH_BYTES) throw error("input_invalid", "An input path exceeds the safety limit.");
    let metadata;
    try { metadata = await io.lstat(input); } catch { throw error("artifact_unreadable", `Cannot inspect explicitly supplied input ${basename(input)}.`); }
    if (metadata.isSymbolicLink()) throw error("artifact_symlink", "Explicit inputs must not be symbolic links.");
    if (metadata.isFile()) {
      if (!seen.has(input)) { seen.add(input); files.push(input); }
      continue;
    }
    if (!metadata.isDirectory()) throw error("artifact_not_regular", "An explicit input must be a regular file or directory.");
    const queue = [input];
    while (queue.length > 0) {
      const directory = queue.shift();
      const entries = await io.readdir(directory, { withFileTypes: true });
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        const path = resolve(directory, entry.name);
        if (entry.isSymbolicLink()) throw error("artifact_symlink", `Directory input contains a symbolic link: ${entry.name}.`);
        if (entry.isDirectory()) queue.push(path);
        else if (entry.isFile() && extname(entry.name).toLowerCase() === ".json") {
          if (!seen.has(path)) { seen.add(path); files.push(path); }
        } else if (!entry.isFile()) throw error("artifact_not_regular", `Directory input contains a non-regular artifact: ${entry.name}.`);
        if (files.length > MAX_DISCOVERED_FILES) throw error("artifact_count_exceeded", "Too many retained result files were supplied.");
      }
    }
  }
  if (files.length === 0) throw error("input_empty", "The explicit inputs did not contain any JSON result files.");
  return files.sort();
}

function resultEntries(value, label) {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Array.isArray(value.results)) return value.results;
  if (isRecord(value) && isRecord(value.campaign)) return [value];
  throw error("artifact_malformed", `${label} must be a canonical result, a result array, or an object with results.`);
}

function boundIdentity(result) {
  const fingerprints = result?.fingerprints;
  if (!nonEmptyText(result?.id) || !isRecord(fingerprints) || !safeDigest(fingerprints.materialTaskSha256) ||
    !safeDigest(fingerprints.sourceCorpusSha256) || !nonEmptyText(fingerprints.materialFingerprintAlgorithm)) {
    throw error("identity_unbound", "Each retained attempt must carry a bound task id and material/source-corpus fingerprints.");
  }
  return {
    taskId: result.id.trim(), materialFingerprintAlgorithm: fingerprints.materialFingerprintAlgorithm.trim(),
    materialTaskSha256: fingerprints.materialTaskSha256, sourceCorpusSha256: fingerprints.sourceCorpusSha256,
  };
}

function exactReceipt(receipt, label, required = []) {
  if (!isRecord(receipt) || receipt.ok !== true) throw error("pty_evidence_invalid", `${label} is not a successful retained evidence receipt.`);
  for (const field of required) if (receipt[field] !== true) throw error("pty_evidence_invalid", `${label} does not prove ${field}.`);
}

function retainedProviderError(result) {
  if (result?.diag?.providerError === true || result?.verdict?.providerErrorVisible === true) return true;
  if (String(result?.campaign?.failure_kind ?? "").trim().toLowerCase() === "provider") return true;
  const retainedSignals = [
    result?.summary?.reason,
    result?.verdict?.why,
    result?.verdict?.runnerError,
    result?.diag?.errorSurfaced,
  ].filter(nonEmptyText).join("\n");
  return PROVIDER_FAILURE.test(retainedSignals);
}

function providerReceipt(result) {
  const campaign = result?.campaign;
  const provider = campaign?.provider;
  if (!isRecord(campaign) || campaign.provider_attempted !== true ||
    !isRecord(provider) || !nonEmptyText(provider.backend) || provider.mock !== false) {
    throw error("provider_evidence_invalid", "Result does not prove an attempted, non-mock provider operation.");
  }
  if (/echo|mock|fixture|probe/iu.test(provider.backend)) throw error("provider_evidence_invalid", "Provider backend is a mock/control backend.");
  const witness = provider.oauth;
  if (!isRecord(witness) || !nonEmptyText(witness.kind) || !/oauth/iu.test(witness.kind) ||
    !nonEmptyText(witness.source) || !safeDigest(witness.accountBindingSha256) || witness.mock === true) {
    throw error("provider_evidence_invalid", "Result lacks a retained, account-bound OAuth provider operation witness.");
  }
  return provider;
}

function evaluatorReceipt(result, identity, providerError) {
  const evaluator = result?.evaluator ?? result?.oracle;
  const campaignEvaluatorRan = result?.campaign?.evaluator_ran === true;
  if (!isRecord(evaluator)) {
    if (providerError && !campaignEvaluatorRan) return null;
    throw error("evaluator_evidence_invalid", "Result lacks a retained evaluator receipt.");
  }
  if (evaluator.ran !== true && !campaignEvaluatorRan) {
    throw error("evaluator_evidence_invalid", "Result does not prove that its evaluator ran.");
  }
  if (typeof evaluator.pass !== "boolean" && typeof evaluator.taskPassed !== "boolean") {
    throw error("evaluator_evidence_invalid", "Evaluator receipt lacks an explicit pass or fail verdict.");
  }
  const taskId = evaluator.taskId ?? evaluator.boundTaskId ?? identity.taskId;
  const resultId = evaluator.resultId ?? evaluator.boundResultId ?? identity.materialTaskSha256;
  if (taskId !== identity.taskId || resultId !== identity.materialTaskSha256) {
    throw error("evaluator_identity_mismatch", "Evaluator task/result identity does not match the bound result identity.");
  }
  return evaluator;
}

function retainedEvidenceRoot(artifactPath) {
  const artifactDirectory = dirname(resolve(artifactPath));
  return basename(artifactDirectory) === ".private" ? dirname(artifactDirectory) : artifactDirectory;
}

function defaultEvidenceVerifier(result, artifactPath, context = {}) {
  const campaign = result.campaign;
  const raw = campaign.raw_pty;
  if (!isRecord(raw) || !nonEmptyText(raw.path) || isAbsolute(raw.path) || !safeDigest(raw.sha256) ||
    !Number.isSafeInteger(raw.sizeBytes) || raw.sizeBytes < 1) {
    throw error("pty_evidence_invalid", "Raw PTY evidence is not a bounded, relative capture receipt.");
  }
  const root = context.evidenceRoot ?? retainedEvidenceRoot(artifactPath);
  const capturePath = resolve(root, raw.path);
  if (!pathInside(root, capturePath)) throw error("pty_evidence_invalid", "Raw PTY evidence escapes its retained artifact directory.");
  let capture;
  try { capture = inspectExactPtyCapture(capturePath); } catch { throw error("pty_evidence_invalid", "Raw PTY capture cannot be verified exactly."); }
  if (capture.rawSha256 !== raw.sha256 || capture.rawBytes !== raw.sizeBytes) throw error("pty_evidence_invalid", "Raw PTY capture does not match its retained receipt.");
  const actions = campaign.raw_actions;
  exactReceipt(actions, "PTY action evidence");
  if (!nonEmptyText(actions.path) || isAbsolute(actions.path)) throw error("pty_evidence_invalid", "PTY action evidence path is invalid.");
  const actionPath = resolve(root, actions.path);
  if (!pathInside(root, actionPath)) throw error("pty_evidence_invalid", "PTY action evidence escapes its retained artifact directory.");
  let verifiedActions;
  try { verifiedActions = verifyPtyActionReceipt(actionPath, actions, raw); } catch { verifiedActions = undefined; }
  if (verifiedActions?.ok !== true) throw error("pty_evidence_invalid", "PTY action evidence does not bind to the retained capture.");
  const timeline = campaign.raw_timeline;
  exactReceipt(timeline, "PTY UI timeline evidence", ["captureBound"]);
  if (!nonEmptyText(timeline.artifact) || isAbsolute(timeline.artifact)) throw error("pty_evidence_invalid", "PTY UI timeline path is invalid.");
  const timelinePath = resolve(root, timeline.artifact);
  if (!pathInside(root, timelinePath)) throw error("pty_evidence_invalid", "PTY UI timeline escapes its retained artifact directory.");
  let verifiedTimeline;
  try { verifiedTimeline = verifyXtermTimelineArtifact(timelinePath, timeline.receipt, raw, actions); } catch { verifiedTimeline = undefined; }
  if (verifiedTimeline?.ok !== true) throw error("pty_evidence_invalid", "PTY UI timeline does not bind to the retained capture and action receipt.");
  if (typeof result.summary?.uiOk !== "boolean") throw error("pty_evidence_invalid", "Result lacks an explicit user-visible UI outcome.");
  return true;
}

function evidenceVerifier(dependencies) {
  const verifier = dependencies.verifyEvidence ?? defaultEvidenceVerifier;
  if (typeof verifier !== "function") throw new TypeError("verifyEvidence must be a function.");
  return verifier;
}

function outcomeReceipt(result) {
  if (!isRecord(result.summary) || typeof result.summary.uiOk !== "boolean" || typeof result.summary.taskOk !== "boolean") {
    throw error("outcome_evidence_invalid", "Result must retain explicit boolean UI and task outcomes.");
  }
  return result.summary;
}

function attemptId(result, identity) {
  const value = result.attemptId ?? result.campaign?.attemptId ?? result.campaign?.attempt;
  if (nonEmptyText(value)) return value.trim();
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return identity.materialTaskSha256;
}

function taskPassed(result, evaluator, providerError) {
  return providerError !== true && result.summary.taskOk === true &&
    evaluator !== null && (evaluator.pass === true || evaluator.taskPassed === true);
}

function attemptProjection(result, identity, category, provider, evaluator, providerError) {
  return {
    attemptId: attemptId(result, identity),
    backend: provider.backend.trim(), category, effort: provider.effort ?? null,
    evaluatorSha256: evaluator === null ? null : hash(stable(evaluator)),
    materialFingerprintAlgorithm: identity.materialFingerprintAlgorithm,
    materialTaskSha256: identity.materialTaskSha256, model: provider.model ?? null,
    providerError,
    sourceCorpusSha256: identity.sourceCorpusSha256, taskId: identity.taskId,
    taskPassed: taskPassed(result, evaluator, providerError), uiPassed: result.summary.uiOk === true,
  };
}
function observedEvidence(result) { return isRecord(result?.objectiveEvidence) ? result.objectiveEvidence : {}; }
function boolEvidence(results, key) { return results.some(({ result }) => observedEvidence(result)[key] === true); }
function allEvidence(results, key) { return results.length > 0 && results.every(({ result }) => observedEvidence(result)[key] === true); }
function objectiveStatus(condition, partial = false) { return condition ? "pass" : partial ? "partial" : "blocked"; }

function deriveObjectiveAudit(attempts, population) {
  const categoryComplete = QUALITY_BASELINE_REQUIRED_CATEGORIES.every((category) => population.categories[category]?.attempts > 0);
  const allBoundPty = attempts.length > 0 && attempts.every(({ evidenceVerified }) => evidenceVerified === true);
  const requirements = [
    ["action_and_result_logging", allBoundPty],
    ["final_50_release_gate", attempts.some(({ result }) => (
      Number(observedEvidence(result).final50TaskCount) === 50
      && observedEvidence(result).final50FreezeVerified === true
    ))],
    ["category_coverage", categoryComplete, population.attempts > 0],
    ["live_provider_for_quality", attempts.length > 0],
    ["ongoing_task_interaction", allEvidence(attempts, "ongoingTaskInteraction"), boolEvidence(attempts, "ongoingTaskInteraction")],
    ["organ_integration", allEvidence(attempts, "organIntegration"), boolEvidence(attempts, "organIntegration")],
    ["real_tui_capture", allBoundPty],
    ["repeat_batch_loop", allEvidence(attempts, "repeatBatchLoop"), boolEvidence(attempts, "repeatBatchLoop")],
    ["task_quality_progress", allEvidence(attempts, "taskQualityProgress"), boolEvidence(attempts, "taskQualityProgress")],
  ].map(([id, pass, partial]) => ({ id, status: objectiveStatus(pass, partial) }));
  const unmetObjectives = requirements.filter((requirement) => requirement.status !== "pass").map(({ id }) => id);
  return { complete: unmetObjectives.length === 0, requirements, unmetObjectives };
}

function sortedUnique(values) { return [...new Set(values.filter((value) => value !== null && value !== undefined && value !== ""))].sort(); }
function provenanceFor(attempts) {
  const sourceCommits = [];
  const tools = [];
  const runtimes = [];
  const evaluators = [];
  for (const { result, provider, evaluator } of attempts) {
    const provenance = isRecord(result.provenance) ? result.provenance : {};
    if (nonEmptyText(provenance.sourceCommit) && COMMIT.test(provenance.sourceCommit.trim())) sourceCommits.push(provenance.sourceCommit.trim());
    for (const tool of Array.isArray(provenance.tools) ? provenance.tools : []) tools.push(hash(stable(tool)));
    if (provenance.runtime !== undefined) runtimes.push(hash(stable(provenance.runtime)));
    if (evaluator !== null) evaluators.push(hash(stable(evaluator)));
    if (provider.tools !== undefined) tools.push(hash(stable(provider.tools)));
    if (provider.runtime !== undefined) runtimes.push(hash(stable(provider.runtime)));
  }
  return {
    sourceCommits: sortedUnique(sourceCommits), corpusSha256s: sortedUnique(attempts.map(({ identity }) => identity.sourceCorpusSha256)),
    models: sortedUnique(attempts.map(({ provider }) => provider.model)), backends: sortedUnique(attempts.map(({ provider }) => provider.backend)),
    efforts: sortedUnique(attempts.map(({ provider }) => provider.effort)), toolSha256s: sortedUnique(tools),
    runtimeSha256s: sortedUnique(runtimes), evaluatorSha256s: sortedUnique(evaluators),
  };
}

function releaseReadiness(population, objectiveAudit) {
  const reasons = [];
  if (population.attempts !== 50) reasons.push("attempt_count_not_release_cohort_size");
  if (population.uniqueTasks !== 50) reasons.push("unique_task_count_not_release_cohort_size");
  const denominator = Math.max(1, population.attempts);
  if (population.uiPassed / denominator < 0.98) reasons.push("ui_pass_rate_below_release_minimum");
  if (population.taskPassed / denominator < 0.8) reasons.push("task_pass_rate_below_release_minimum");
  if (population.providerErrors / denominator > 0.02) reasons.push("provider_error_rate_above_release_maximum");
  for (const category of QUALITY_BASELINE_REQUIRED_CATEGORIES) {
    if ((population.categories[category]?.attempts ?? 0) < 5) reasons.push(`category_attempt_count_below_release_minimum:${category}`);
  }
  if (!objectiveAudit.complete) reasons.push("objective_audit_incomplete");
  return { ready: reasons.length === 0, reasons };
}

/** Assemble quality-report inputs from explicit retained artifacts only. */
export async function assembleQualityBaselineInputs(options, dependencies = {}) {
  if (!isRecord(options)) throw new TypeError("assembleQualityBaselineInputs options must be an object.");
  const io = { ...defaultIo(), ...(dependencies.io ?? {}) };
  const files = await collectExplicitArtifacts(options.inputs, io);
  const verifier = evidenceVerifier(dependencies);
  const attempts = [];
  const identities = new Set();
  let totalBytes = 0;
  for (const file of files) {
    const text = await readRegularFile(io, file, basename(file));
    totalBytes += Buffer.byteLength(text, "utf8");
    if (totalBytes > MAX_TOTAL_BYTES) throw error("artifact_total_too_large", "The explicit retained result set exceeds the total size limit.");
    for (const result of resultEntries(readJson(text, basename(file)), basename(file))) {
      if (!isRecord(result)) throw error("artifact_malformed", "A retained result entry must be an object.");
      const identity = boundIdentity(result);
      const category = normalizeQualityCategory(result.category, options.categoryMap ?? {});
      outcomeReceipt(result);
      const providerError = retainedProviderError(result);
      const provider = providerReceipt(result);
      const evaluator = evaluatorReceipt(result, identity, providerError);
      const projection = attemptProjection(result, identity, category, provider, evaluator, providerError);
      const key = `${identity.taskId}\u0000${identity.materialTaskSha256}\u0000${identity.sourceCorpusSha256}\u0000${projection.attemptId}`;
      if (identities.has(key)) continue;
      const evidenceVerified = await verifier(result, file, {
        identity,
        category,
        evidenceRoot: retainedEvidenceRoot(file),
        evaluator,
        provider,
        providerError,
      });
      if (evidenceVerified !== true) throw error("pty_evidence_invalid", "Retained PTY evidence verifier did not return an explicit success.");
      identities.add(key);
      attempts.push({ result, identity, category, provider, evaluator, evidenceVerified: true, projection });
    }
  }
  if (attempts.length === 0) throw error("result_set_empty", "No retained attempt passed provider, PTY, outcome, evaluator, and identity verification.");
  attempts.sort((left, right) => stable(left.projection).localeCompare(stable(right.projection)));
  const categories = Object.fromEntries(QUALITY_BASELINE_REQUIRED_CATEGORIES.map((category) => [
    category,
    { attempts: 0, providerErrors: 0, taskPassed: 0, uiPassed: 0 },
  ]));
  for (const entry of attempts) {
    categories[entry.category].attempts += 1;
    if (entry.projection.providerError) categories[entry.category].providerErrors += 1;
    if (entry.projection.taskPassed) categories[entry.category].taskPassed += 1;
    if (entry.projection.uiPassed) categories[entry.category].uiPassed += 1;
  }
  const population = {
    attempts: attempts.length, uniqueTasks: new Set(attempts.map(({ identity }) => identity.taskId)).size,
    uiPassed: attempts.filter(({ projection }) => projection.uiPassed).length,
    taskPassed: attempts.filter(({ projection }) => projection.taskPassed).length,
    providerErrors: attempts.filter(({ projection }) => projection.providerError).length,
    categories,
  };
  const objectiveAudit = deriveObjectiveAudit(attempts, population);
  return {
    schemaVersion: QUALITY_BASELINE_INPUTS_SCHEMA, population, objectiveAudit,
    resultSetSha256: hash(stable(attempts.map(({ projection }) => projection))), provenance: provenanceFor(attempts),
    releaseReadiness: releaseReadiness(population, objectiveAudit),
  };
}

export async function writeQualityBaselineInputsAtomic(outputPath, value, dependencies = {}) {
  if (!nonEmptyText(outputPath) || Buffer.byteLength(outputPath, "utf8") > MAX_PATH_BYTES) throw error("output_invalid", "--out must be one bounded output path.");
  const io = { ...defaultIo(), ...(dependencies.io ?? {}) };
  const out = resolve(outputPath);
  const parent = dirname(out);
  await io.mkdir(parent, { recursive: true });
  const temporary = resolve(parent, `.${basename(out)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    const handle = await io.open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8"); await handle.sync(); } finally { await handle.close(); }
    await io.rename(temporary, out);
  } catch (cause) {
    await io.rm(temporary, { force: true }).catch(() => {});
    if (cause instanceof QualityBaselineInputsError) throw cause;
    throw error("output_write_failed", "Quality baseline inputs could not be written atomically.");
  }
}

export function parseQualityBaselineInputsArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError("CLI argv must be an array.");
  const inputs = [];
  const categoryMap = {};
  let out;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") { help = true; continue; }
    const take = (flag) => {
      const value = argv[++index];
      if (!nonEmptyText(value) || value.startsWith("--")) throw error("argv_invalid", `${flag} requires a value.`);
      return value;
    };
    if (argument === "--input") inputs.push(take(argument));
    else if (argument === "--out") {
      if (out !== undefined) throw error("argv_invalid", "--out may only be supplied once.");
      out = take(argument);
    } else if (argument === "--category-map") {
      const value = take(argument);
      const split = value.indexOf("=");
      if (split < 1 || split === value.length - 1) throw error("argv_invalid", "--category-map must use from=to.");
      categoryMap[value.slice(0, split)] = value.slice(split + 1);
    } else throw error("argv_invalid", `Unknown argument ${JSON.stringify(argument)}.`);
  }
  if (help) {
    if (argv.length !== 1) throw error("argv_invalid", "--help cannot be combined with other arguments.");
    return { help: true };
  }
  if (inputs.length === 0 || out === undefined) throw error("argv_invalid", "Use one or more --input values and exactly one --out.");
  return { inputs, categoryMap, out };
}

export async function runQualityBaselineInputsCli(argv, dependencies = {}) {
  const options = parseQualityBaselineInputsArgs(argv);
  if (options.help) return { help: true };
  const result = await assembleQualityBaselineInputs(options, dependencies);
  await writeQualityBaselineInputsAtomic(options.out, result, dependencies);
  return result;
}

function usage() {
  return "usage: node quality-baseline-inputs.mjs --input retained-result-or-dir [--input retained-result-or-dir] --out quality-inputs.json [--category-map source=browser]";
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runQualityBaselineInputsCli(process.argv.slice(2));
    if (result.help) console.log(usage());
    else console.log(JSON.stringify({ attempts: result.population.attempts, resultSetSha256: result.resultSetSha256, releaseReady: result.releaseReadiness.ready }));
  } catch (cause) {
    console.error(`quality-baseline-inputs: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exitCode = 2;
  }
}
