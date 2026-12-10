import { createHash } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { nowIso, type JsonObject } from "@omega/core";
import { summarizeReliabilityAndCost } from "./official-reliability.js";
import { redactTerminalBenchOfficialRunManifestSecrets } from "./official-run-receipt.js";
import type {
  TerminalBenchBridgeAssetGroundingPreflightEvidence,
  TerminalBenchBridgeGeneratedArtifactStubSignal,
  TerminalBenchBridgeHostVerificationEvidence,
  TerminalBenchBridgeTerminalExecCommand,
  TerminalBenchBridgeVerificationRetryPlanEvidence,
  TerminalBenchBridgeVerificationRetryPolicyEvidence,
  TerminalBenchBridgeProgressSummaryEvidence,
  TerminalBenchBridgeTransportFailureEvidence,
  TerminalBenchBridgeVerificationSummary,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialAgentParityReceiptEvidence,
  TerminalBenchOfficialAgentParityStatus,
  TerminalBenchOfficialAgentParityTrialStatus,
  TerminalBenchOfficialRunImportOptions,
  TerminalBenchOfficialRunManifest,
  TerminalBenchOfficialRunMetadata,
  TerminalBenchOfficialRunSummary,
  TerminalBenchOfficialTrialEvidence,
  TerminalBenchOfficialParityModeEvidence,
  TerminalBenchOfficialAlphaParityLaunchEvidence,
  TerminalBenchOfficialAlphaParityLaunchTrialStatus
} from "./types.js";
import {
  normalizeTerminalBenchResultRecords,
  summarizeTerminalBenchResultRecords
} from "./terminal-bench-results.js";
import {
  evaluateTerminalBenchBridgeVerification,
  terminalBenchGeneratedArtifactStubSignals,
  terminalBenchBridgeVerificationGeneratedArtifactStubSignals,
  terminalBenchBridgeVerificationAssetGroundingCounts,
  terminalBenchBridgeVerificationCommandSha256,
  terminalBenchBridgeVerificationMatchedAssetTokens,
  terminalBenchBridgeObservedOutputMatchesExecutedCommand,
  terminalBenchTerminalExecCommandsFromToolResults,
  terminalBenchHostVerificationMissingFields,
  terminalBenchBridgeVerificationProofQualityMissingFields,
  type TerminalBenchBridgeGeneratedArtifactProofInput
} from "./bridge-verification.js";
import { resolveTerminalBenchHtmlSanitizerVerificationProfile } from "./html-sanitizer-verification.js";

const TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL = "omega-terminal-bench-bridge-verification/v0" as const;
const TERMINAL_BENCH_ASSET_GROUNDING_PREFLIGHT_PROTOCOL = "omega-terminal-bench-asset-grounding-preflight/v0" as const;
const TERMINAL_BENCH_PROVIDER_TRANSPORT_FAILURE_PROTOCOL = "omega-terminal-bench-provider-transport-failure/v0" as const;
const CODEX_TRANSPORT_REQUEST_FAILED = "CODEX_TRANSPORT_REQUEST_FAILED" as const;
const OMEGA_PROVIDER_BROWNOUT_CODES = new Set([
  "OMEGA_PROVIDER_OVERLOADED",
  "OMEGA_PROVIDER_RATE_LIMITED",
  "OMEGA_PROVIDER_UNAVAILABLE"
]);
const BRIDGE_ASSET_GROUNDING_PREFLIGHT_EVIDENCE_LIMIT = 5;
const BRIDGE_ASSET_GROUNDING_PREFLIGHT_PREVIEW_LIMIT = 2400;
const BRIDGE_GENERATED_ARTIFACT_CONTENT_LIMIT = 20000;
const BRIDGE_CODE_WORKER_SIDECAR_LIMIT = 24;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ALPHA_PARITY_RECEIPT_V1 = "omega-agent-parity-receipt/v1" as const;
const ALPHA_PARITY_RECEIPT_V4 = "omega-alpha-parity-receipt/v4" as const;
const ALPHA_PARITY_RELEASE_ATTEMPT_V1 = "omega-alpha-parity-release-attempt/v1" as const;
const ALPHA_PARITY_COMPOSITION_V1 = "omega-alpha-runtime-composition-reference/v1" as const;
const ALPHA_PARITY_LAUNCH_MANIFEST_V1 = "omega-terminal-bench-alpha-launch-manifest/v1" as const;
const ALPHA_PARITY_LAUNCH_MANIFEST_V2 = "omega-terminal-bench-alpha-launch-manifest/v2" as const;
const ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1 =
  "omega-alpha-parity-official-grader-handoff/v1" as const;
const ALPHA_PARITY_OFFICIAL_GRADER_RESULT_V1 =
  "omega-alpha-parity-official-grader-result/v1" as const;
const ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_AUTHORITY =
  "harbor_terminal_bench_official_grader" as const;
const ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_V1 =
  "omega-terminal-bench-official-harbor-runtime/v1" as const;
const TERMINAL_BENCH_OFFICIAL_GRADER_AUTHORITY =
  "terminal_bench_official_grader_exact_task_runtime/v1" as const;
const OFFICIAL_GRADER_RESULT_KEYS = [
  "omega_alpha_parity_official_grader",
  "omegaAlphaParityOfficialGrader",
  "omega_official_grader_result",
  "omegaOfficialGraderResult",
  "official_grader_result",
  "officialGraderResult"
] as const;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
const CONTAINER_ID = /^[0-9a-f]{64}$/;
const EXECUTED_VERIFIER_LABEL = "com.futureagi.omega.executed-verifier";
const EXECUTED_VERIFIER_ATTEMPT_LABEL = "com.futureagi.omega.executed-verifier-attempt";
const EXECUTED_VERIFIER_CONTAINER_LABEL = "com.futureagi.omega.executed-verifier-container";

/**
 * Binds an official code-worker artifact to Harbor's current trial directory.
 * The readable prefix is intentionally restricted to CLI-safe characters; the
 * digest preserves uniqueness when Harbor trial names normalize to the same text.
 */
export function terminalBenchOfficialCodeWorkerSessionId(trialName: string): string {
  const normalizedTrialName = trialName.trim();
  if (normalizedTrialName.length === 0) {
    throw new Error("Official Terminal-Bench code-worker session requires a non-empty Harbor trial name.");
  }
  const safeTrialName = normalizedTrialName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72) || "trial";
  const digest = createHash("sha256").update(normalizedTrialName).digest("hex").slice(0, 16);
  return `omega-tb-${safeTrialName}-${digest}`;
}

export async function importTerminalBenchOfficialRunEvidence(
  options: TerminalBenchOfficialRunImportOptions
): Promise<TerminalBenchOfficialRunEvidence> {
  const runDir = path.resolve(options.runDir);
  const artifacts = await readOfficialRunArtifacts(runDir, options.manifest);
  const metadata = parseOfficialRunMetadata(artifacts.metadataJson);
  const trials = await parseOfficialTrialResults(artifacts.resultsJson, runDir);
  const resultSummary = summarizeTerminalBenchResultRecords(artifacts.resultsJson);
  const parityRequired = manifestRequiresAgentParity(options.manifest);
  const alphaLaunchRequired = manifestRequiresStandardAlphaParityLaunch(options.manifest);
  const summary = summarizeOfficialTrials(
    trials,
    readPassAtK(artifacts.resultsJson),
    resultSummary.integrityViolations,
    parityRequired,
    alphaLaunchRequired,
    manifestStandardAlphaCommandMatches(options.manifest)
  );
  const evidenceWithoutId: Omit<TerminalBenchOfficialRunEvidence, "id"> = {
    importedAt: nowIso(),
    runDir,
    resultsPath: artifacts.resultsPath,
    metadataPath: artifacts.metadataPath,
    ...(options.manifest !== undefined ? { manifest: redactTerminalBenchOfficialRunManifestSecrets(options.manifest) } : {}),
    metadata,
    summary,
    trials,
    integrity: {
      officialResultsPresent: true,
      metadataPresent: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      ...(options.manifest !== undefined ? { leaderboardCompatible: options.manifest.integrity.leaderboardCompatible } : {}),
      ...(options.manifest !== undefined ? { runKind: options.manifest.integrity.runKind } : {}),
      bridgeIntegrityViolations: summary.integrityViolations,
      bridgeBlockedIntegrityAttempts: summary.blockedIntegrityAttempts ?? 0,
      agentParity: {
        required: parityRequired || alphaLaunchRequired,
        status: summary.agentParityStatus
      },
      antiLeakNotes: [
        "Official Terminal-Bench results were imported from harness output files, not from task solution files.",
        "Trial instructions are represented only by hash and character count in this evidence object.",
        "Keep this evidence benchmark-private until task, transcript, and result-retention policy is reviewed."
      ]
    }
  };
  const evidenceId = `tb_official_evidence_${hashStrings([canonicalJson(evidencePayloadForId(evidenceWithoutId))]).slice(0, 16)}`;

  return { id: evidenceId, ...evidenceWithoutId };
}

export function parseTerminalBenchOfficialRunManifestArtifact(
  raw: unknown,
  label = "Terminal-Bench official run manifest"
): TerminalBenchOfficialRunManifest {
  const manifest = asJsonObject(raw, label);
  if ((manifest.runner !== "tb" && manifest.runner !== "harbor") || !Array.isArray(manifest.command) || jsonObjectField(manifest, "integrity") === undefined) {
    throw new Error(`Official manifest is missing runner, command, or integrity: ${label}`);
  }
  return manifest as unknown as TerminalBenchOfficialRunManifest;
}

export function parseTerminalBenchOfficialEvidenceArtifact(
  raw: unknown,
  label = "Terminal-Bench official evidence"
): TerminalBenchOfficialRunEvidence {
  const envelope = asJsonObject(raw, label);
  const evidence = jsonObjectField(envelope, "evidence") ?? envelope;
  if (typeof evidence.id !== "string" || jsonObjectField(evidence, "summary") === undefined || jsonObjectField(evidence, "integrity") === undefined) {
    throw new Error(`Official evidence file must contain evidence with id, summary, and integrity: ${label}`);
  }
  return evidence as unknown as TerminalBenchOfficialRunEvidence;
}

export interface TerminalBenchOfficialHarborJobValidationOptions {
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly jobPath: string;
}

export interface TerminalBenchOfficialHarborJobIdentity {
  readonly jobPath: string;
  readonly configPath: string;
  readonly jobName: string;
}

export async function validateTerminalBenchOfficialHarborJob(
  options: TerminalBenchOfficialHarborJobValidationOptions
): Promise<TerminalBenchOfficialHarborJobIdentity> {
  const manifest = options.manifest;
  if (manifest.runner !== "harbor") {
    throw new Error("Official resume requires a Harbor manifest.");
  }
  if (typeof manifest.id !== "string" || manifest.id.trim().length === 0) {
    throw new Error("Official Harbor resume requires a manifest with an id.");
  }
  const jobName = manifest.jobName ?? manifest.runId;
  if (jobName === undefined || jobName.trim().length === 0) {
    throw new Error("Official Harbor resume requires a manifest with jobName or runId.");
  }

  const requestedJobPath = path.resolve(options.jobPath);
  let canonicalJobPath: string;
  try {
    canonicalJobPath = await realpath(requestedJobPath);
  } catch (error) {
    if (isMissingFileError(error)) {
      throw new Error(`Harbor job directory does not exist: ${requestedJobPath}`);
    }
    throw error;
  }

  const expectedJobPath = path.resolve(manifest.outputPath ?? "jobs", jobName);
  const canonicalExpectedJobPath = await canonicalPathIfPresent(expectedJobPath);
  const configPath = path.join(requestedJobPath, "config.json");
  const config = await readOptionalJsonObject(configPath);
  if (config === undefined) {
    throw new Error(`Harbor job config not found: ${configPath}`);
  }

  const mismatches: string[] = [];
  if (canonicalJobPath !== canonicalExpectedJobPath) {
    mismatches.push("jobPath");
  }
  if (path.basename(canonicalJobPath) !== jobName) {
    mismatches.push("job directory name");
  }
  if (stringField(config, "job_name") !== jobName) {
    mismatches.push("config.job_name");
  }

  const configuredJobsDir = stringField(config, "jobs_dir") ?? "jobs";
  const canonicalConfiguredJobsDir = await canonicalPathIfPresent(path.resolve(configuredJobsDir));
  if (canonicalConfiguredJobsDir !== await canonicalPathIfPresent(path.dirname(canonicalJobPath))) {
    mismatches.push("config.jobs_dir");
  }

  const datasets = jsonObjectArrayField(config, "datasets");
  if (datasets.length !== 1) {
    mismatches.push("config.datasets");
  }
  if (jsonObjectArrayField(config, "tasks").length > 0) {
    mismatches.push("config.tasks");
  }
  const dataset = datasets[0] ?? {};
  const configuredDatasetPath = stringField(dataset, "path");
  if (!optionalPathMatches(manifest.datasetPath, configuredDatasetPath)) {
    mismatches.push("config.datasets[0].path");
  }
  if (manifest.datasetPath === undefined) {
    if (!optionalTextMatches(manifest.datasetName, stringField(dataset, "name"))) {
      mismatches.push("config.datasets[0].name");
    }
    if (!optionalTextMatches(manifest.datasetVersion, stringField(dataset, "version"))) {
      mismatches.push("config.datasets[0].version");
    }
  } else {
    // Harbor serializes local --path datasets with null registry identity.
    // Reject a mixed path/registry config instead of comparing those nulls to
    // the manifest's source-lock metadata.
    if (stringField(dataset, "name") !== undefined) {
      mismatches.push("config.datasets[0].name");
    }
    if (stringField(dataset, "version") !== undefined) {
      mismatches.push("config.datasets[0].version");
    }
  }
  if (!sameStringSet(manifest.taskIds, stringArrayField(dataset, "task_names"))) {
    mismatches.push("config.datasets[0].task_names");
  }
  if (!sameStringSet(manifest.excludeTaskIds, stringArrayField(dataset, "exclude_task_names"))) {
    mismatches.push("config.datasets[0].exclude_task_names");
  }
  if (!optionalNumberMatches(manifest.nTasks, numberField(dataset, "n_tasks"))) {
    mismatches.push("config.datasets[0].n_tasks");
  }

  const configuredAgents = jsonObjectArrayField(config, "agents");
  const agents = configuredAgents.length === 0 && config.agents === undefined
    ? [{}]
    : configuredAgents;
  if (agents.length !== 1) {
    mismatches.push("config.agents");
  }
  const agent = agents[0] ?? {};
  const configuredAgentName = stringField(agent, "name")
    ?? (stringField(agent, "import_path") === undefined ? "oracle" : undefined);
  if (!optionalTextMatches(manifest.agent, configuredAgentName)) {
    mismatches.push("config.agents[0].name");
  }
  if (!optionalTextMatches(manifest.agentImportPath, stringField(agent, "import_path"))) {
    mismatches.push("config.agents[0].import_path");
  }
  if (!optionalTextMatches(manifest.model, stringField(agent, "model_name"))) {
    mismatches.push("config.agents[0].model_name");
  }
  if ((manifest.nAttempts ?? 1) !== (numberField(config, "n_attempts") ?? 1)) {
    mismatches.push("config.n_attempts");
  }
  if ((manifest.nConcurrent ?? 4) !== (numberField(config, "n_concurrent_trials") ?? 4)) {
    mismatches.push("config.n_concurrent_trials");
  }

  if (mismatches.length > 0) {
    throw new Error(`Official manifest/job mismatch: ${mismatches.join(", ")}.`);
  }
  return { jobPath: requestedJobPath, configPath, jobName };
}

interface OfficialRunArtifacts {
  readonly resultsPath: string;
  readonly metadataPath: string;
  readonly resultsJson: JsonObject;
  readonly metadataJson: JsonObject;
}

async function readOfficialRunArtifacts(
  runDir: string,
  manifest: TerminalBenchOfficialRunManifest | undefined
): Promise<OfficialRunArtifacts> {
  const legacyResultsPath = path.join(runDir, "results.json");
  const legacyMetadataPath = path.join(runDir, "run_metadata.json");
  const harborResultPath = path.join(runDir, "result.json");
  const preferCanonicalHarborArtifacts = manifest?.runner === "harbor";
  const harborJobResult = preferCanonicalHarborArtifacts
    ? await readOptionalTrustedJsonObject(runDir, "result.json")
    : undefined;

  if (harborJobResult !== undefined) {
    return readCanonicalHarborRunArtifacts(runDir, harborResultPath, harborJobResult);
  }

  const legacyResults = await readOptionalTrustedJsonObject(runDir, "results.json");
  if (legacyResults !== undefined) {
    const legacyMetadata = await readOptionalTrustedJsonObject(runDir, "run_metadata.json");
    if (legacyMetadata === undefined) {
      throw new Error(`Terminal-Bench run metadata not found: ${legacyMetadataPath}`);
    }
    return {
      resultsPath: legacyResultsPath,
      metadataPath: legacyMetadataPath,
      resultsJson: legacyResults,
      metadataJson: legacyMetadata
    };
  }

  const fallbackHarborJobResult = preferCanonicalHarborArtifacts
    ? undefined
    : await readOptionalTrustedJsonObject(runDir, "result.json");
  if (fallbackHarborJobResult === undefined) {
    throw new Error(`Terminal-Bench results not found: ${legacyResultsPath} or ${harborResultPath}`);
  }
  return readCanonicalHarborRunArtifacts(runDir, harborResultPath, fallbackHarborJobResult);
}

async function readCanonicalHarborRunArtifacts(
  runDir: string,
  harborResultPath: string,
  harborJobResult: JsonObject
): Promise<OfficialRunArtifacts> {
  const harborConfigPath = path.join(runDir, "config.json");
  const harborConfig = await readOptionalTrustedJsonObject(runDir, "config.json");
  const trialResults = await readHarborTrialResults(runDir);
  return {
    resultsPath: harborResultPath,
    metadataPath: harborConfig !== undefined ? harborConfigPath : harborResultPath,
    resultsJson: {
      ...harborJobResult,
      results: trialResults,
      ...(readHarborPassAtK(harborJobResult) !== undefined ? { pass_at_k: readHarborPassAtK(harborJobResult)! } : {})
    },
    metadataJson: harborMetadataJson(runDir, harborJobResult, harborConfig, trialResults)
  };
}

async function readOptionalTrustedJsonObject(
  rootDir: string,
  relativePath: string
): Promise<JsonObject | undefined> {
  const content = await readTrustedOfficialArtifact(rootDir, relativePath);
  return content === undefined
    ? undefined
    : parseJsonObject(content, path.join(rootDir, relativePath));
}

interface TrustedDirectorySnapshot {
  readonly path: string;
  readonly canonicalPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

async function readTrustedOfficialArtifact(
  rootDir: string,
  relativePath: string
): Promise<string | undefined> {
  const requestedRoot = path.resolve(rootDir);
  if (
    path.isAbsolute(relativePath) ||
    relativePath.length === 0 ||
    relativePath === "." ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`)
  ) {
    throw new Error(`Official artifact path must stay inside its run directory: ${relativePath}`);
  }
  const segments = relativePath.split(path.sep);
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new Error(`Official artifact path contains an unsafe segment: ${relativePath}`);
  }

  const rootSnapshot = await trustedDirectorySnapshot(requestedRoot);
  const directorySnapshots: TrustedDirectorySnapshot[] = [rootSnapshot];
  let currentDirectory = requestedRoot;
  let currentCanonicalDirectory = rootSnapshot.canonicalPath;
  for (const segment of segments.slice(0, -1)) {
    currentDirectory = path.join(currentDirectory, segment);
    currentCanonicalDirectory = path.join(currentCanonicalDirectory, segment);
    directorySnapshots.push(
      await trustedDirectorySnapshot(currentDirectory, currentCanonicalDirectory)
    );
  }

  const requestedArtifact = path.join(requestedRoot, ...segments);
  let candidateStat: Stats;
  try {
    candidateStat = await lstat(requestedArtifact);
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
  assertTrustedOfficialFile(candidateStat, requestedArtifact);
  const expectedCanonicalArtifact = path.join(rootSnapshot.canonicalPath, ...segments);
  const canonicalArtifact = await realpath(requestedArtifact);
  if (canonicalArtifact !== expectedCanonicalArtifact) {
    throw new Error(`Official artifact path resolves outside its canonical location: ${requestedArtifact}`);
  }

  const handle = await open(requestedArtifact, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const openedStat = await handle.stat();
    assertTrustedOfficialFile(openedStat, requestedArtifact);
    if (!sameTrustedArtifactFileStats(candidateStat, openedStat)) {
      throw new Error(`Official artifact changed before it was opened: ${requestedArtifact}`);
    }

    const content = await handle.readFile({ encoding: "utf8" });
    const [postReadStat, postReadPathStat, postReadCanonicalPath] = await Promise.all([
      handle.stat(),
      lstat(requestedArtifact),
      realpath(requestedArtifact)
    ]);
    assertTrustedOfficialFile(postReadStat, requestedArtifact);
    assertTrustedOfficialFile(postReadPathStat, requestedArtifact);
    if (
      !sameTrustedArtifactFileStats(openedStat, postReadStat) ||
      !sameTrustedArtifactFileStats(openedStat, postReadPathStat) ||
      postReadCanonicalPath !== expectedCanonicalArtifact
    ) {
      throw new Error(`Official artifact changed while it was read: ${requestedArtifact}`);
    }
    for (const expected of directorySnapshots) {
      const current = await trustedDirectorySnapshot(expected.path, expected.canonicalPath);
      if (!sameTrustedDirectorySnapshot(expected, current)) {
        throw new Error(`Official artifact parent changed while it was read: ${expected.path}`);
      }
    }
    return content;
  } finally {
    await handle.close();
  }
}

async function trustedDirectorySnapshot(
  directoryPath: string,
  expectedCanonicalPath?: string
): Promise<TrustedDirectorySnapshot> {
  const requestedPath = path.resolve(directoryPath);
  const before = await lstat(requestedPath);
  const canonicalPath = await realpath(requestedPath);
  const after = await lstat(requestedPath);
  if (
    before.isSymbolicLink() ||
    !before.isDirectory() ||
    !after.isDirectory() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    (expectedCanonicalPath !== undefined && canonicalPath !== path.resolve(expectedCanonicalPath))
  ) {
    throw new Error(`Untrusted official artifact directory: ${requestedPath}`);
  }
  assertTrustedOfficialOwnerAndMode(after, requestedPath);
  return {
    path: requestedPath,
    canonicalPath,
    dev: after.dev,
    ino: after.ino,
    mode: after.mode,
    uid: after.uid,
    gid: after.gid,
    mtimeMs: after.mtimeMs,
    ctimeMs: after.ctimeMs
  };
}

function assertTrustedOfficialFile(stat: Stats, filePath: string): void {
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new Error(`Untrusted official result artifact must be a regular single-link file: ${filePath}`);
  }
  assertTrustedOfficialOwnerAndMode(stat, filePath);
}

function assertTrustedOfficialOwnerAndMode(
  stat: Pick<Stats, "uid" | "mode">,
  artifactPath: string
): void {
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (currentUid !== undefined && stat.uid !== currentUid && stat.uid !== 0) {
    throw new Error(`Untrusted official artifact owner: ${artifactPath}`);
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`Untrusted official artifact is group- or world-writable: ${artifactPath}; official run evidence must be writable only by its owner (chmod -R go-w on the run directory)`);
  }
}

function sameTrustedDirectorySnapshot(
  left: TrustedDirectorySnapshot,
  right: TrustedDirectorySnapshot
): boolean {
  return left.path === right.path &&
    left.canonicalPath === right.canonicalPath &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

async function readOptionalJsonObject(filePath: string): Promise<JsonObject | undefined> {
  try {
    return parseJsonObject(await readFile(filePath, "utf8"), filePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined;
    }
    throw error;
  }
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { readonly code?: unknown }).code === "ENOENT";
}

async function canonicalPathIfPresent(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch (error) {
    if (isMissingFileError(error)) {
      return path.resolve(value);
    }
    throw error;
  }
}

function optionalPathMatches(expected: string | undefined, actual: string | undefined): boolean {
  if (expected === undefined || actual === undefined) {
    return expected === actual;
  }
  return path.resolve(expected) === path.resolve(actual);
}

function optionalTextMatches(expected: string | undefined, actual: string | undefined): boolean {
  return expected === actual;
}

function optionalNumberMatches(expected: number | undefined, actual: number | undefined): boolean {
  return expected === actual;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return [...new Set(left)].sort().join("\0") === [...new Set(right)].sort().join("\0");
}

async function readHarborTrialResults(runDir: string): Promise<JsonObject[]> {
  const rootSnapshot = await trustedDirectorySnapshot(runDir);
  const entries = await readdir(runDir, { withFileTypes: true });
  const trials: JsonObject[] = [];
  const trialNames = new Set<string>();
  const trialIdentities = new Set<string>();
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Untrusted official Harbor artifact entry is a symlink: ${path.join(runDir, entry.name)}`);
    }
    if (!entry.isDirectory()) {
      continue;
    }
    const trial = await readOptionalTrustedJsonObject(runDir, path.join(entry.name, "result.json"));
    const trialName = trial === undefined ? undefined : stringField(trial, "trial_name");
    if (trial === undefined || trialName === undefined) {
      continue;
    }
    const taskId = officialTaskId(trial) ?? "";
    const identity = `${taskId}\0${trialName}`;
    if (trialNames.has(trialName) || trialIdentities.has(identity)) {
      throw new Error(`Duplicate official Harbor trial artifact identity: ${trialName}`);
    }
    trialNames.add(trialName);
    trialIdentities.add(identity);
    trials.push(trial);
  }
  const currentRootSnapshot = await trustedDirectorySnapshot(runDir, rootSnapshot.canonicalPath);
  if (!sameTrustedDirectorySnapshot(rootSnapshot, currentRootSnapshot)) {
    throw new Error(`Official Harbor artifact directory changed while it was read: ${runDir}`);
  }
  return trials.sort((left, right) => (stringField(left, "trial_name") ?? "").localeCompare(stringField(right, "trial_name") ?? ""));
}

function harborMetadataJson(
  runDir: string,
  jobResult: JsonObject,
  config: JsonObject | undefined,
  trials: readonly JsonObject[]
): JsonObject {
  const dataset = firstJsonObject(config, "datasets");
  const agent = firstJsonObject(config, "agents");
  return {
    run_id: stringField(config ?? {}, "job_name") ?? path.basename(runDir),
    ...(stringField(jobResult, "id") !== undefined ? { uuid: stringField(jobResult, "id")! } : {}),
    ...(stringField(dataset, "path") !== undefined ? { dataset_path: stringField(dataset, "path")! } : {}),
    ...(stringField(dataset, "name") !== undefined ? { dataset_name: stringField(dataset, "name")! } : {}),
    ...(stringField(dataset, "version") !== undefined ? { dataset_version: stringField(dataset, "version")! } : {}),
    ...(stringField(config ?? {}, "jobs_dir") !== undefined ? { output_path: stringField(config ?? {}, "jobs_dir")! } : {}),
    ...(stringField(agent, "name") !== undefined ? { agent_name: stringField(agent, "name")! } : {}),
    ...(stringField(agent, "model_name") !== undefined ? { model_name: stringField(agent, "model_name")! } : {}),
    ...(booleanField(jsonObjectField(config ?? {}, "environment") ?? {}, "delete") !== undefined
      ? { cleanup: booleanField(jsonObjectField(config ?? {}, "environment") ?? {}, "delete")! }
      : {}),
    task_ids: stringArrayField(dataset, "task_names"),
    exclude_task_ids: stringArrayField(dataset, "exclude_task_names"),
    ...(numberField(dataset, "n_tasks") !== undefined ? { n_tasks: numberField(dataset, "n_tasks")! } : {}),
    ...(numberField(config ?? {}, "n_concurrent_trials") !== undefined ? { n_concurrent_trials: numberField(config ?? {}, "n_concurrent_trials")! } : {}),
    ...(numberField(config ?? {}, "n_attempts") !== undefined ? { n_attempts: numberField(config ?? {}, "n_attempts")! } : {}),
    ...(numberField(jobResult, "n_total_trials") !== undefined ? { dataset_size: numberField(jobResult, "n_total_trials")! } : { dataset_size: trials.length }),
    ...(stringField(jobResult, "started_at") !== undefined ? { start_time: stringField(jobResult, "started_at")! } : {}),
    ...(stringField(jobResult, "finished_at") !== undefined ? { end_time: stringField(jobResult, "finished_at")! } : {}),
    ...(readHarborPassAtK(jobResult) !== undefined ? { pass_at_k: readHarborPassAtK(jobResult)! } : {})
  };
}

function firstJsonObject(raw: JsonObject | undefined, key: string): JsonObject {
  const value = raw?.[key];
  if (!Array.isArray(value)) {
    return {};
  }
  const first = value.find((item) => item !== null && typeof item === "object" && !Array.isArray(item));
  return first === undefined ? {} : first as JsonObject;
}

function readHarborPassAtK(jobResult: JsonObject): Readonly<Record<string, number | null>> | undefined {
  const stats = jsonObjectField(jobResult, "stats");
  const evals = jsonObjectField(stats ?? {}, "evals");
  if (evals === undefined) {
    return undefined;
  }
  for (const value of Object.values(evals)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const passAtK = normalizePassAtKValue((value as JsonObject).pass_at_k ?? (value as JsonObject).passAtK);
    if (passAtK !== undefined) {
      return passAtK;
    }
  }
  return undefined;
}

function normalizePassAtKValue(value: unknown): Readonly<Record<string, number | null>> | undefined {
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries: Array<[string, number | null]> = [];
  for (const [key, item] of Object.entries(value as JsonObject)) {
    if (item === null) {
      entries.push([key, null]);
    } else if (typeof item === "number" && Number.isFinite(item)) {
      entries.push([key, item]);
    }
  }
  return entries.length === 0 ? {} : Object.fromEntries(entries);
}

function parseOfficialRunMetadata(raw: JsonObject): TerminalBenchOfficialRunMetadata {
  const runId = stringField(raw, "run_id") ?? stringField(raw, "runId");
  if (runId === undefined) {
    throw new Error("Terminal-Bench run_metadata.json is missing run_id.");
  }
  return {
    runId,
    ...(stringField(raw, "uuid") !== undefined ? { uuid: stringField(raw, "uuid")! } : {}),
    ...(stringField(raw, "dataset_path") !== undefined ? { datasetPath: stringField(raw, "dataset_path")! } : {}),
    ...(stringField(raw, "dataset_name") !== undefined ? { datasetName: stringField(raw, "dataset_name")! } : {}),
    ...(stringField(raw, "dataset_version") !== undefined ? { datasetVersion: stringField(raw, "dataset_version")! } : {}),
    ...(stringField(raw, "output_path") !== undefined ? { outputPath: stringField(raw, "output_path")! } : {}),
    ...(stringField(raw, "agent_name") !== undefined ? { agentName: stringField(raw, "agent_name")! } : {}),
    ...(stringField(raw, "model_name") !== undefined ? { modelName: stringField(raw, "model_name")! } : {}),
    ...(booleanField(raw, "no_rebuild") !== undefined ? { noRebuild: booleanField(raw, "no_rebuild")! } : {}),
    ...(booleanField(raw, "cleanup") !== undefined ? { cleanup: booleanField(raw, "cleanup")! } : {}),
    taskIds: stringArrayField(raw, "task_ids"),
    excludeTaskIds: stringArrayField(raw, "exclude_task_ids"),
    ...(numberField(raw, "n_tasks") !== undefined ? { nTasks: numberField(raw, "n_tasks")! } : {}),
    ...(numberField(raw, "n_concurrent_trials") !== undefined ? { nConcurrentTrials: numberField(raw, "n_concurrent_trials")! } : {}),
    ...(numberField(raw, "n_attempts") !== undefined ? { nAttempts: numberField(raw, "n_attempts")! } : {}),
    ...(numberField(raw, "dataset_size") !== undefined ? { datasetSize: numberField(raw, "dataset_size")! } : {}),
    ...(stringField(raw, "start_time") !== undefined ? { startTime: stringField(raw, "start_time")! } : {}),
    ...(stringField(raw, "end_time") !== undefined ? { endTime: stringField(raw, "end_time")! } : {}),
    ...(stringField(raw, "commit_hash") !== undefined ? { commitHash: stringField(raw, "commit_hash")! } : {}),
    ...(stringField(raw, "username") !== undefined ? { username: stringField(raw, "username")! } : {}),
    ...(readPassAtK(raw) !== undefined ? { passAtK: readPassAtK(raw)! } : {})
  };
}

async function parseOfficialTrialResults(raw: JsonObject, runDir: string): Promise<TerminalBenchOfficialTrialEvidence[]> {
  const results = raw.results;
  if (!Array.isArray(results)) {
    throw new Error("Terminal-Bench results.json is missing results array.");
  }
  return Promise.all(results.map((result, index) => parseOfficialTrialResult(asJsonObject(result, `results[${index}]`), index, runDir)));
}

async function parseOfficialTrialResult(raw: JsonObject, index: number, runDir: string): Promise<TerminalBenchOfficialTrialEvidence> {
  const taskId = officialTaskId(raw) ?? `unknown-task-${index}`;
  const trialName = stringField(raw, "trial_name") ?? `trial-${index + 1}`;
  const instruction = stringField(raw, "instruction");
  const isResolved = officialTrialResolved(raw);
  const normalized = normalizeTerminalBenchResultRecords([raw])[0];
  const omegaBridge = officialOmegaBridgeMetadata(raw);
  const bridgeMetadata = await readBridgeMetadata(raw, runDir, taskId, trialName, omegaBridge);
  const rawCodeWorker = jsonObjectField(raw, "code_worker")
    ?? jsonObjectField(raw, "codeWorker")
    ?? jsonObjectField(omegaBridge ?? {}, "code_worker")
    ?? jsonObjectField(omegaBridge ?? {}, "codeWorker");
  const codeWorker = rawCodeWorker ?? bridgeMetadata?.codeWorker;
  const bridgeTransportFailure = officialBridgeTransportFailureMetadata(
    raw,
    omegaBridge,
    bridgeMetadata?.raw,
    bridgeMetadata?.result,
    codeWorker
  );
  const bridgeVerification = officialBridgeVerificationMetadata(
    raw,
    omegaBridge,
    bridgeMetadata?.raw,
    bridgeMetadata?.result,
    bridgeMetadata?.generatedArtifacts,
    instruction,
    trustedHarborTerminalExecCommands(raw, bridgeMetadata?.terminalExecCommands)
  );
  const bridgeVerificationRetryPolicy = officialBridgeVerificationRetryPolicyMetadata(raw, omegaBridge, bridgeMetadata?.raw, bridgeMetadata?.result);
  const rawBridgeProgress = officialBridgeProgressRawMetadata(raw, omegaBridge, bridgeMetadata?.raw, bridgeMetadata?.result, bridgeMetadata?.progress);
  const bridgeProgress = rawBridgeProgress === undefined ? undefined : normalizeBridgeProgress(rawBridgeProgress);
  const bridgeAssetGroundingPreflights = officialBridgeAssetGroundingPreflightMetadata(raw, omegaBridge, bridgeMetadata?.raw, bridgeMetadata?.result);
  const parity = officialAgentParityMetadata(raw, omegaBridge, bridgeMetadata?.raw, bridgeMetadata?.result);
  const attemptIndex = officialAttemptIndexMetadata(raw, omegaBridge, bridgeMetadata?.raw, bridgeMetadata?.result, bridgeVerification, rawBridgeProgress);
  const attemptStrategy = officialAttemptStrategyMetadata(raw, omegaBridge, bridgeMetadata?.raw, bridgeMetadata?.result, bridgeVerification, rawBridgeProgress);
  const bridgeIntegrityViolations = Math.max(
    countBridgeIntegrityViolations(bridgeMetadata?.raw),
    countBridgeIntegrityViolations(bridgeMetadata?.result),
    countBridgeIntegrityViolations(omegaBridge)
  );
  const blockedIntegrityAttempts = Math.max(
    countBridgeBlockedIntegrityAttempts(raw),
    countBridgeBlockedIntegrityAttempts(bridgeMetadata?.raw),
    countBridgeBlockedIntegrityAttempts(bridgeMetadata?.result),
    countBridgeBlockedIntegrityAttempts(omegaBridge)
  );
  const normalizedIntegrityViolations = normalized?.integrityViolations ?? 0;
  const agentExecution = jsonObjectField(raw, "agent_execution");
  const verifier = jsonObjectField(raw, "verifier");
  return {
    ...(stringField(raw, "id") !== undefined ? { id: stringField(raw, "id")! } : {}),
    trialName,
    taskId,
    ...(attemptIndex !== undefined ? { attemptIndex } : {}),
    ...(attemptStrategy !== undefined ? { attemptStrategy } : {}),
    ...(instruction !== undefined
      ? {
          instructionSha256: hashStrings([instruction]),
          instructionChars: instruction.length
        }
      : {}),
    isResolved,
    failureMode: officialFailureMode(raw, isResolved),
    parserStatusCounts: parserStatusCounts(raw.parser_results),
    integrityViolations: Math.max(normalizedIntegrityViolations, bridgeIntegrityViolations),
    blockedIntegrityAttempts,
    ...(parity.receiptStatus !== undefined ? { agentParityStatus: parity.receiptStatus } : {}),
    ...(parity.receipt !== undefined ? { agentParity: parity.receipt } : {}),
    ...(parity.mode !== undefined ? { parityMode: parity.mode } : {}),
    ...(parity.launchStatus !== undefined ? { alphaParityLaunchStatus: parity.launchStatus } : {}),
    ...(parity.launch !== undefined ? { alphaParityLaunch: parity.launch } : {}),
    ...(codeWorker !== undefined ? { codeWorker } : {}),
    ...(bridgeTransportFailure !== undefined ? { bridgeTransportFailure } : {}),
    ...(bridgeVerification !== undefined ? { bridgeVerification } : {}),
    ...(bridgeVerificationRetryPolicy !== undefined ? { bridgeVerificationRetryPolicy } : {}),
    ...(bridgeProgress !== undefined ? { bridgeProgress } : {}),
    ...(bridgeAssetGroundingPreflights.length > 0 ? { bridgeAssetGroundingPreflights } : {}),
    ...(bridgeMetadata?.path !== undefined ? { bridgeMetadataPath: bridgeMetadata.path } : {}),
    ...(stringField(raw, "recording_path") !== undefined ? { recordingPath: stringField(raw, "recording_path")! } : {}),
    ...(officialInputTokens(raw) !== undefined ? { totalInputTokens: officialInputTokens(raw)! } : {}),
    ...(officialOutputTokens(raw) !== undefined ? { totalOutputTokens: officialOutputTokens(raw)! } : {}),
    ...(stringField(raw, "trial_started_at") !== undefined ? { trialStartedAt: stringField(raw, "trial_started_at")! } : {}),
    ...(stringField(raw, "trial_ended_at") !== undefined ? { trialEndedAt: stringField(raw, "trial_ended_at")! } : {}),
    ...(stringField(raw, "started_at") !== undefined ? { trialStartedAt: stringField(raw, "started_at")! } : {}),
    ...(stringField(raw, "finished_at") !== undefined ? { trialEndedAt: stringField(raw, "finished_at")! } : {}),
    ...(stringField(raw, "agent_started_at") !== undefined ? { agentStartedAt: stringField(raw, "agent_started_at")! } : {}),
    ...(stringField(raw, "agent_ended_at") !== undefined ? { agentEndedAt: stringField(raw, "agent_ended_at")! } : {}),
    ...(stringField(agentExecution ?? {}, "started_at") !== undefined ? { agentStartedAt: stringField(agentExecution ?? {}, "started_at")! } : {}),
    ...(stringField(agentExecution ?? {}, "finished_at") !== undefined ? { agentEndedAt: stringField(agentExecution ?? {}, "finished_at")! } : {}),
    ...(stringField(raw, "test_started_at") !== undefined ? { testStartedAt: stringField(raw, "test_started_at")! } : {}),
    ...(stringField(raw, "test_ended_at") !== undefined ? { testEndedAt: stringField(raw, "test_ended_at")! } : {}),
    ...(stringField(verifier ?? {}, "started_at") !== undefined ? { testStartedAt: stringField(verifier ?? {}, "started_at")! } : {}),
    ...(stringField(verifier ?? {}, "finished_at") !== undefined ? { testEndedAt: stringField(verifier ?? {}, "finished_at")! } : {})
  };
}

function officialAgentParityMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined
): {
  readonly receiptStatus: TerminalBenchOfficialAgentParityTrialStatus | undefined;
  readonly receipt?: TerminalBenchOfficialAgentParityReceiptEvidence;
  readonly mode?: TerminalBenchOfficialParityModeEvidence;
  readonly launchStatus: TerminalBenchOfficialAlphaParityLaunchTrialStatus | undefined;
  readonly launch?: TerminalBenchOfficialAlphaParityLaunchEvidence;
} {
  const sources = [bridgeResult, omegaBridge, bridgeMetadata, raw].filter(
    (candidate): candidate is JsonObject => candidate !== undefined
  );
  const receiptSelection = selectUniqueJsonObjectField(sources, ["agent_parity", "agentParity"]);
  const rawReceipt = receiptSelection.value;
  const handoffSelection = selectUniqueJsonObjectField(sources, [
    "agent_official_grader_handoff",
    "agentOfficialGraderHandoff"
  ]);
  const rawHandoff = handoffSelection.value;
  const hasConflictingParityArtifacts =
    receiptSelection.conflict ||
    handoffSelection.conflict ||
    (receiptSelection.present && handoffSelection.present);
  const hasNonCanonicalGraderEnvelope = sources
    .slice(0, -1)
    .some((source) => hasEmbeddedOfficialGraderResult(source));
  const finalizedHandoff =
    hasConflictingParityArtifacts ||
    hasNonCanonicalGraderEnvelope ||
    rawHandoff === undefined
    ? undefined
    : normalizeOfficialGraderHandoff(rawHandoff, raw);
  const receipt = hasConflictingParityArtifacts || hasNonCanonicalGraderEnvelope
    ? undefined
    : rawReceipt === undefined
      ? finalizedHandoff
      : normalizeAgentParityReceipt(rawReceipt);
  const modeSelection = selectUniqueJsonObjectField(sources, ["parity_mode", "parityMode"]);
  const rawMode = modeSelection.value;
  const mode = modeSelection.conflict || rawMode === undefined ? undefined : normalizeParityMode(rawMode);
  const launchSelection = selectUniqueJsonObjectField(sources, [
    "alpha_launch_manifest",
    "alphaLaunchManifest"
  ]);
  const rawLaunch = launchSelection.value;
  const launch = launchSelection.conflict || rawLaunch === undefined
    ? undefined
    : normalizeAlphaParityLaunchManifest(rawLaunch, rawReceipt);
  const rawParityArtifactPresent = receiptSelection.present || handoffSelection.present;
  return {
    receiptStatus: rawParityArtifactPresent || hasNonCanonicalGraderEnvelope
      ? receipt === undefined ? "invalid" : "present"
      : undefined,
    ...(receipt !== undefined ? { receipt } : {}),
    ...(mode !== undefined ? { mode } : {}),
    launchStatus: launchSelection.present
      ? launch === undefined ? "invalid" : "present"
      : undefined,
    ...(launch !== undefined ? { launch } : {})
  };
}

function firstJsonObjectField(sources: readonly JsonObject[], keys: readonly string[]): JsonObject | undefined {
  for (const source of sources) {
    for (const key of keys) {
      const value = jsonObjectField(source, key);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function selectUniqueJsonObjectField(
  sources: readonly JsonObject[],
  keys: readonly string[]
): {
  readonly value?: JsonObject;
  readonly present: boolean;
  readonly conflict: boolean;
} {
  let selected: JsonObject | undefined;
  let selectedCanonical: string | undefined;
  let present = false;
  for (const source of sources) {
    for (const key of keys) {
      const value = jsonObjectField(source, key);
      if (value === undefined) continue;
      present = true;
      const canonical = canonicalJson(value);
      if (selectedCanonical !== undefined && canonical !== selectedCanonical) {
        return { present: true, conflict: true };
      }
      selected = value;
      selectedCanonical = canonical;
    }
  }
  return {
    ...(selected !== undefined ? { value: selected } : {}),
    present,
    conflict: false
  };
}

function normalizeAgentParityReceipt(raw: JsonObject): TerminalBenchOfficialAgentParityReceiptEvidence | undefined {
  if (raw.protocol === ALPHA_PARITY_RECEIPT_V4) {
    return normalizeCurrentAlphaParityReceipt(raw);
  }
  const sharedIdentity = jsonObjectField(raw, "sharedIdentity") ?? jsonObjectField(raw, "shared_identity");
  const organProfile = jsonObjectField(sharedIdentity ?? {}, "organProfile") ?? jsonObjectField(sharedIdentity ?? {}, "organ_profile");
  const executionMode = jsonObjectField(sharedIdentity ?? {}, "executionMode") ?? jsonObjectField(sharedIdentity ?? {}, "execution_mode");
  const declaredSurface = jsonObjectField(raw, "declaredSurface") ?? jsonObjectField(raw, "declared_surface");
  const sharedFingerprint = stringField(raw, "sharedFingerprint") ?? stringField(raw, "shared_fingerprint");
  if (
    raw.protocol !== ALPHA_PARITY_RECEIPT_V1 ||
    sharedFingerprint === undefined ||
    !SHA256_HEX.test(sharedFingerprint) ||
    stringField(organProfile ?? {}, "profileId") === undefined || executionMode === undefined ||
    declaredSurface === undefined
  ) {
    return undefined;
  }
  const surfaceName = stringField(declaredSurface, "surfaceName") ?? stringField(declaredSurface, "surface_name");
  const promptHash = stringField(declaredSurface, "promptHash") ?? stringField(declaredSurface, "prompt_hash");
  const toolInventoryHash = stringField(declaredSurface, "toolInventoryHash") ?? stringField(declaredSurface, "tool_inventory_hash");
  const sandboxId = stringField(declaredSurface, "sandboxId") ?? stringField(declaredSurface, "sandbox_id");
  const approvalMode = stringField(declaredSurface, "approvalMode") ?? stringField(declaredSurface, "approval_mode");
  const durabilityBackend = stringField(declaredSurface, "durabilityBackend") ?? stringField(declaredSurface, "durability_backend");
  const rsiEnabled = booleanField(declaredSurface, "rsiEnabled") ?? booleanField(declaredSurface, "rsi_enabled");
  const bridge = stringField(executionMode, "bridge");
  const relay = stringField(executionMode, "relay");
  const replay = stringField(executionMode, "replay");
  if (
    surfaceName === undefined || promptHash === undefined || !SHA256_HEX.test(promptHash) ||
    toolInventoryHash === undefined || !SHA256_HEX.test(toolInventoryHash) || sandboxId === undefined ||
    approvalMode === undefined || durabilityBackend === undefined || rsiEnabled === undefined ||
    bridge === undefined || relay === undefined || replay === undefined
  ) {
    return undefined;
  }
  return {
    protocol: ALPHA_PARITY_RECEIPT_V1,
    sharedFingerprint,
    profileId: stringField(organProfile!, "profileId")!,
    executionMode: { bridge, relay, replay },
    declaredSurface: { surfaceName, promptHash, toolInventoryHash, sandboxId, approvalMode, durabilityBackend, rsiEnabled }
  };
}

function normalizeAlphaParityLaunchManifest(
  raw: JsonObject,
  rawReceipt: JsonObject | undefined
): TerminalBenchOfficialAlphaParityLaunchEvidence | undefined {
  if (raw.protocol === ALPHA_PARITY_LAUNCH_MANIFEST_V2) {
    return normalizeCurrentAlphaParityLaunchManifest(raw, rawReceipt);
  }
  const executionMode = jsonObjectField(raw, "execution_mode") ?? jsonObjectField(raw, "executionMode");
  const runtime = jsonObjectField(raw, "runtime");
  const benchmarkSide = jsonObjectField(raw, "benchmark_side") ?? jsonObjectField(raw, "benchmarkSide");
  const receiptProtocol = stringField(raw, "receipt_protocol") ?? stringField(raw, "receiptProtocol");
  const sharedFingerprint = stringField(raw, "shared_fingerprint") ?? stringField(raw, "sharedFingerprint");
  const profileId = stringField(raw, "profile_id") ?? stringField(raw, "profileId");
  const codeWorkerAttempts = numberField(raw, "code_worker_attempts") ?? numberField(raw, "codeWorkerAttempts");
  if (
    raw.protocol !== ALPHA_PARITY_LAUNCH_MANIFEST_V1 ||
    receiptProtocol !== ALPHA_PARITY_RECEIPT_V1 ||
    sharedFingerprint === undefined || !SHA256_HEX.test(sharedFingerprint) ||
    profileId !== "alpha-parity-v1" || codeWorkerAttempts !== 1 || executionMode === undefined ||
    runtime === undefined || benchmarkSide === undefined ||
    stringField(executionMode, "bridge") !== "standard" ||
    stringField(executionMode, "relay") !== "single" ||
    stringField(executionMode, "replay") !== "none" ||
    stringField(runtime, "bridge") !== "standard" ||
    (booleanField(runtime, "official_run") ?? booleanField(runtime, "officialRun")) !== true ||
    (booleanField(runtime, "alpha_parity") ?? booleanField(runtime, "alphaParity")) !== true ||
    (booleanField(runtime, "code_worker_alpha_parity") ?? booleanField(runtime, "codeWorkerAlphaParity")) !== true ||
    booleanField(benchmarkSide, "decomposition") !== false ||
    (booleanField(benchmarkSide, "adversarial_verification") ?? booleanField(benchmarkSide, "adversarialVerification")) !== false ||
    (booleanField(benchmarkSide, "proof_search") ?? booleanField(benchmarkSide, "proofSearch")) !== false ||
    (booleanField(benchmarkSide, "verification_retry") ?? booleanField(benchmarkSide, "verificationRetry")) !== false ||
    (booleanField(benchmarkSide, "process_retry") ?? booleanField(benchmarkSide, "processRetry")) !== false ||
    booleanField(benchmarkSide, "replay") !== false ||
    (booleanField(benchmarkSide, "multi_model_relay") ?? booleanField(benchmarkSide, "multiModelRelay")) !== false
  ) {
    return undefined;
  }
  return {
    protocol: ALPHA_PARITY_LAUNCH_MANIFEST_V1,
    receiptProtocol,
    sharedFingerprint,
    profileId,
    executionMode: { bridge: "standard", relay: "single", replay: "none" },
    runtime: { bridge: "standard", officialRun: true, alphaParity: true, codeWorkerAlphaParity: true },
    codeWorkerAttempts: 1,
    benchmarkSide: {
      decomposition: false,
      adversarialVerification: false,
      proofSearch: false,
      verificationRetry: false,
      processRetry: false,
      replay: false,
      multiModelRelay: false
    }
  };
}

/**
 * Bench consumes an archival receipt, not the in-process capability. Recompute every archive
 * digest and validate the release binding before reducing it to the long-lived public evidence
 * projection. The public types are still v1-shaped for historical artifacts, hence the narrow
 * cast at this compatibility boundary; the runtime value retains its v4 protocol.
 */
function normalizeCurrentAlphaParityReceipt(
  raw: JsonObject
): TerminalBenchOfficialAgentParityReceiptEvidence | undefined {
  if (!hasExactKeys(raw, ["composition", "protocol", "receiptFingerprint", "release", "run", "verifier"])) {
    return undefined;
  }
  const release = jsonObjectField(raw, "release");
  const composition = jsonObjectField(raw, "composition");
  const run = jsonObjectField(raw, "run");
  const verifier = jsonObjectField(raw, "verifier");
  const receiptFingerprint = stringField(raw, "receiptFingerprint");
  if (
    receiptFingerprint === undefined || !SHA256_HEX.test(receiptFingerprint) ||
    !isCurrentAlphaRelease(release) || !isCurrentAlphaComposition(composition) ||
    !isCurrentAlphaRun(run) || !isCurrentAlphaVerifier(verifier, composition!)
  ) {
    return undefined;
  }
  if (
    release!.target !== "terminal-bench-v2" ||
    run!.taskId !== release!.taskId ||
    numberField(verifier!, "startedAtMs")! < numberField(run!, "startedAtMs")! ||
    numberField(verifier!, "endedAtMs")! > numberField(run!, "endedAtMs")! ||
    receiptFingerprint !== sha256CanonicalJson({
      protocol: ALPHA_PARITY_RECEIPT_V4,
      release,
      composition,
      run,
      verifier
    })
  ) {
    return undefined;
  }
  return {
    protocol: ALPHA_PARITY_RECEIPT_V4,
    sharedFingerprint: composition!.compositionFingerprint,
    profileId: composition!.profileId,
    executionMode: { bridge: "standard", relay: "single", replay: "none" },
    declaredSurface: {
      surfaceName: "terminal-bench-official",
      promptHash: composition!.compositionFingerprint,
      toolInventoryHash: receiptFingerprint,
      sandboxId: verifier!.isolation.implementationId,
      approvalMode: "operator-approval",
      durabilityBackend: "omega-run-memory/v1",
      rsiEnabled: false
    },
    releaseTaskId: release!.taskId,
    releaseTaskBindingSha256: release!.taskBindingSha256
  } as unknown as TerminalBenchOfficialAgentParityReceiptEvidence;
}

/**
 * A handoff is only a pending runtime claim until Harbor's authoritative verifier result
 * returns a separately bound pass. Keep the handoff protocol visible in the public projection
 * so downstream promotion code cannot confuse it with an in-process v4 verifier receipt.
 */
function normalizeOfficialGraderHandoff(
  raw: JsonObject,
  officialTrial: JsonObject
): TerminalBenchOfficialAgentParityReceiptEvidence | undefined {
  if (!hasExactKeys(raw, [
    "composition", "deferral", "handoffFingerprint", "officialGrader", "protocol", "release", "run"
  ])) {
    return undefined;
  }
  const release = jsonObjectField(raw, "release");
  const composition = jsonObjectField(raw, "composition");
  const run = jsonObjectField(raw, "run");
  const deferral = jsonObjectField(raw, "deferral");
  const officialGrader = jsonObjectField(raw, "officialGrader");
  const handoffFingerprint = stringField(raw, "handoffFingerprint");
  if (
    raw.protocol !== ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1 ||
    handoffFingerprint === undefined || !SHA256_HEX.test(handoffFingerprint) ||
    !isCurrentAlphaRelease(release) ||
    !isCurrentAlphaComposition(composition) ||
    !isCurrentAlphaRun(run) ||
    !isOfficialGraderDeferral(deferral) ||
    !isPendingOfficialGraderReference(officialGrader) ||
    run!.taskId !== release!.taskId ||
    officialGrader!.runtime.taskId !== release!.taskId ||
    officialGrader!.runtime.taskBindingSha256 !== release!.taskBindingSha256 ||
    handoffFingerprint !== sha256CanonicalJson({
      protocol: ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1,
      release,
      composition,
      run,
      deferral,
      officialGrader
    })
  ) {
    return undefined;
  }

  const taskId = officialTaskId(officialTrial);
  const trialName = stringField(officialTrial, "trial_name");
  const graderResult = officialAlphaParityGraderResult(officialTrial);
  if (
    taskId === undefined ||
    !officialTaskIdentityMatches(taskId, release!.taskId) ||
    trialName === undefined ||
    trialName !== officialGrader!.runtime.trialName ||
    officialTrialResolved(officialTrial) !== true ||
    (officialReward(officialTrial) ?? 0) <= 0 ||
    !isMatchingOfficialGraderPass(graderResult, {
      handoffFingerprint,
      taskId: release!.taskId,
      taskBindingSha256: release!.taskBindingSha256,
      trialName,
      containerId: officialGrader!.runtime.containerId,
      imageId: officialGrader!.runtime.imageId,
      runtimeBindingSha256: officialGrader!.runtime.runtimeBindingSha256
    })
  ) {
    return undefined;
  }

  return {
    protocol: ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1,
    sharedFingerprint: composition!.compositionFingerprint,
    profileId: composition!.profileId,
    executionMode: { bridge: "standard", relay: "single", replay: "none" },
    declaredSurface: {
      surfaceName: "terminal-bench-official",
      promptHash: composition!.compositionFingerprint,
      toolInventoryHash: handoffFingerprint,
      sandboxId: officialGrader!.runtime.containerId,
      approvalMode: "official-grader",
      durabilityBackend: "omega-run-memory/v1",
      rsiEnabled: false
    },
    releaseTaskId: release!.taskId,
    releaseTaskBindingSha256: release!.taskBindingSha256,
    officialGraderHandoffFingerprint: handoffFingerprint,
    officialGraderTrialName: trialName,
    officialGraderContainerId: officialGrader!.runtime.containerId,
    officialGraderContainerName: officialGrader!.runtime.containerName,
    officialGraderRuntimeBindingSha256: officialGrader!.runtime.runtimeBindingSha256
  } as unknown as TerminalBenchOfficialAgentParityReceiptEvidence;
}

function isOfficialGraderDeferral(value: JsonObject | undefined): boolean {
  return value !== undefined &&
    hasExactKeys(value, [
      "authority", "capability", "executedVerificationStatus", "status"
    ]) &&
    value.status === "deferred_to_official_grader" &&
    value.authority === TERMINAL_BENCH_OFFICIAL_GRADER_AUTHORITY &&
    value.executedVerificationStatus === "not-run" &&
    value.capability === "isolated_source_dependencies";
}

function isPendingOfficialGraderReference(value: JsonObject | undefined): value is JsonObject & {
  readonly runtime: JsonObject & {
    readonly trialName: string;
    readonly taskId: string;
    readonly taskBindingSha256: string;
    readonly containerId: string;
    readonly containerName: string;
    readonly imageId: string;
    readonly runtimeBindingSha256: string;
  };
} {
  const runtime = value === undefined ? undefined : jsonObjectField(value, "runtime");
  return value !== undefined &&
    hasExactKeys(value, ["authority", "runtime", "status"]) &&
    value.authority === ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_AUTHORITY &&
    value.status === "pending" &&
    isOfficialHarborRuntimeReference(runtime);
}

function isOfficialHarborRuntimeReference(value: JsonObject | undefined): value is JsonObject & {
  readonly trialName: string;
  readonly taskId: string;
  readonly taskBindingSha256: string;
  readonly containerId: string;
  readonly containerName: string;
  readonly imageId: string;
  readonly runtimeBindingSha256: string;
} {
  if (
    value === undefined ||
    !hasExactKeys(value, [
      "composeProject", "composeService", "containerId", "containerName",
      "dockerExecutableSha256", "imageId", "networkMode", "protocol",
      "runtimeBindingSha256", "taskBindingSha256", "taskId", "trialName"
    ]) ||
    value.protocol !== ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_V1 ||
    !isResourceId(stringField(value, "trialName")) ||
    !isResourceId(stringField(value, "taskId")) ||
    !SHA256_HEX.test(stringField(value, "taskBindingSha256") ?? "") ||
    !CONTAINER_ID.test(stringField(value, "containerId") ?? "") ||
    !isResourceId(stringField(value, "containerName")) ||
    !IMAGE_DIGEST.test(stringField(value, "imageId") ?? "") ||
    !isResourceId(stringField(value, "composeProject")) ||
    value.composeService !== "main" ||
    !isResourceId(stringField(value, "networkMode")) ||
    value.networkMode === "host" ||
    !SHA256_HEX.test(stringField(value, "dockerExecutableSha256") ?? "") ||
    !SHA256_HEX.test(stringField(value, "runtimeBindingSha256") ?? "")
  ) {
    return false;
  }
  return value.runtimeBindingSha256 === officialHarborRuntimeBindingSha256(value);
}

function officialHarborRuntimeBindingSha256(value: JsonObject): string {
  return createHash("sha256").update([
    ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_V1,
    stringField(value, "trialName")!,
    stringField(value, "taskId")!,
    stringField(value, "taskBindingSha256")!,
    stringField(value, "containerId")!,
    stringField(value, "containerName")!,
    stringField(value, "imageId")!,
    stringField(value, "composeProject")!,
    stringField(value, "composeService")!,
    stringField(value, "networkMode")!,
    stringField(value, "dockerExecutableSha256")!
  ].join("\0"), "utf8").digest("hex");
}

function officialAlphaParityGraderResult(raw: JsonObject): JsonObject | undefined {
  const verifierResult = jsonObjectField(raw, "verifier_result");
  if (verifierResult === undefined || jsonObjectField(raw, "verifierResult") !== undefined) {
    return undefined;
  }
  const metadata = jsonObjectField(verifierResult, "metadata");
  const canonicalResult = jsonObjectField(metadata ?? {}, "omega_alpha_parity_official_grader");
  if (canonicalResult === undefined) {
    return undefined;
  }

  let resultCount = 0;
  for (const container of [raw, verifierResult, metadata].filter(
    (value): value is JsonObject => value !== undefined
  )) {
    for (const key of OFFICIAL_GRADER_RESULT_KEYS) {
      if (jsonObjectField(container, key) !== undefined) {
        resultCount += 1;
      }
    }
  }
  return resultCount === 1 ? canonicalResult : undefined;
}

function hasEmbeddedOfficialGraderResult(source: JsonObject): boolean {
  const verifierResult = jsonObjectField(source, "verifier_result") ??
    jsonObjectField(source, "verifierResult");
  const metadata = jsonObjectField(verifierResult ?? {}, "metadata");
  return [source, verifierResult, metadata]
    .filter((value): value is JsonObject => value !== undefined)
    .some((container) =>
      OFFICIAL_GRADER_RESULT_KEYS.some((key) => jsonObjectField(container, key) !== undefined)
    );
}

function isMatchingOfficialGraderPass(
  value: JsonObject | undefined,
  expected: {
    readonly handoffFingerprint: string;
    readonly taskId: string;
    readonly taskBindingSha256: string;
    readonly trialName: string;
    readonly containerId: string;
    readonly imageId: string;
    readonly runtimeBindingSha256: string;
  }
): boolean {
  return value !== undefined &&
    hasExactKeys(value, [
      "authority", "containerId", "handoffFingerprint", "imageId", "protocol",
      "runtimeBindingSha256", "status", "taskBindingSha256", "taskId", "trialName"
    ]) &&
    value.protocol === ALPHA_PARITY_OFFICIAL_GRADER_RESULT_V1 &&
    value.authority === TERMINAL_BENCH_OFFICIAL_GRADER_AUTHORITY &&
    value.status === "passed" &&
    value.handoffFingerprint === expected.handoffFingerprint &&
    value.taskId === expected.taskId &&
    value.taskBindingSha256 === expected.taskBindingSha256 &&
    value.trialName === expected.trialName &&
    value.containerId === expected.containerId &&
    value.imageId === expected.imageId &&
    value.runtimeBindingSha256 === expected.runtimeBindingSha256;
}

function officialTaskIdentityMatches(officialTaskId: string, releaseTaskId: string): boolean {
  return officialTaskId === releaseTaskId ||
    officialTaskId.endsWith(`/${releaseTaskId}`) ||
    releaseTaskId.endsWith(`/${officialTaskId}`);
}

function normalizeCurrentAlphaParityLaunchManifest(
  raw: JsonObject,
  rawReceipt: JsonObject | undefined
): TerminalBenchOfficialAlphaParityLaunchEvidence | undefined {
  const receipt = rawReceipt === undefined ? undefined : normalizeCurrentAlphaReceiptBinding(rawReceipt);
  const executionMode = jsonObjectField(raw, "execution_mode");
  const runtime = jsonObjectField(raw, "runtime");
  const benchmarkSide = jsonObjectField(raw, "benchmark_side");
  const receiptFingerprint = stringField(raw, "receipt_fingerprint");
  const archiveSha256 = stringField(raw, "receipt_archive_sha256");
  const releaseAttemptId = stringField(raw, "release_attempt_id");
  const codeWorkerRunId = stringField(raw, "code_worker_run_id");
  const taskAttemptId = stringField(raw, "task_attempt_id");
  const compositionFingerprint = stringField(raw, "composition_fingerprint");
  const profileId = stringField(raw, "profile_id");
  const verifierImplementationId = stringField(raw, "executed_verifier_implementation_id");
  const releaseTarget = stringField(raw, "release_target");
  const attempts = numberField(raw, "code_worker_attempts");
  if (
    !hasExactKeys(raw, [
      "benchmark_side", "code_worker_attempts", "composition_fingerprint",
      "code_worker_run_id", "executed_verifier_implementation_id", "execution_mode", "profile_id", "protocol",
      "receipt_archive_protocol", "receipt_archive_sha256", "receipt_fingerprint", "release_attempt_id",
      "release_target", "runtime", "task_attempt_id"
    ]) ||
    raw.protocol !== ALPHA_PARITY_LAUNCH_MANIFEST_V2 ||
    raw.receipt_archive_protocol !== ALPHA_PARITY_RECEIPT_V4 ||
    receipt === undefined || receiptFingerprint === undefined || receiptFingerprint !== receipt.receiptFingerprint ||
    archiveSha256 === undefined || archiveSha256 !== receipt.archiveSha256 ||
    releaseAttemptId === undefined || releaseAttemptId !== receipt.releaseAttemptId ||
    codeWorkerRunId === undefined || codeWorkerRunId !== receipt.runId ||
    taskAttemptId === undefined || taskAttemptId !== receipt.taskAttemptId ||
    releaseTarget !== "terminal-bench-v2" || releaseTarget !== receipt.releaseTarget ||
    compositionFingerprint === undefined || compositionFingerprint !== receipt.compositionFingerprint ||
    profileId !== "alpha-parity-v1" || profileId !== receipt.profileId ||
    verifierImplementationId === undefined || verifierImplementationId !== receipt.verifierImplementationId ||
    attempts !== 1 || !standardAlphaLaunchMode(executionMode, runtime, benchmarkSide)
  ) {
    return undefined;
  }
  return {
    protocol: ALPHA_PARITY_LAUNCH_MANIFEST_V2,
    receiptProtocol: ALPHA_PARITY_RECEIPT_V4,
    sharedFingerprint: receipt.compositionFingerprint,
    profileId,
    executionMode: { bridge: "standard", relay: "single", replay: "none" },
    runtime: { bridge: "standard", officialRun: true, alphaParity: true, codeWorkerAlphaParity: true },
    codeWorkerAttempts: 1,
    benchmarkSide: {
      decomposition: false,
      adversarialVerification: false,
      proofSearch: false,
      verificationRetry: false,
      processRetry: false,
      replay: false,
      multiModelRelay: false
    }
  } as unknown as TerminalBenchOfficialAlphaParityLaunchEvidence;
}

function normalizeCurrentAlphaReceiptBinding(raw: JsonObject): {
  readonly receiptFingerprint: string;
  readonly archiveSha256: string;
  readonly releaseAttemptId: string;
  readonly releaseTarget: string;
  readonly releaseTaskId: string;
  readonly releaseTaskBindingSha256: string;
  readonly runId: string;
  readonly taskAttemptId: string;
  readonly compositionFingerprint: string;
  readonly profileId: string;
  readonly verifierImplementationId: string;
} | undefined {
  const projection = normalizeCurrentAlphaParityReceipt(raw);
  if (projection === undefined) return undefined;
  const release = jsonObjectField(raw, "release")!;
  const composition = jsonObjectField(raw, "composition")!;
  const verifier = jsonObjectField(raw, "verifier")!;
  const isolation = jsonObjectField(verifier, "isolation")!;
  return {
    receiptFingerprint: stringField(raw, "receiptFingerprint")!,
    archiveSha256: sha256CanonicalJson(raw),
    releaseAttemptId: stringField(release, "attemptId")!,
    releaseTarget: stringField(release, "target")!,
    releaseTaskId: stringField(release, "taskId")!,
    releaseTaskBindingSha256: stringField(release, "taskBindingSha256")!,
    runId: stringField(jsonObjectField(raw, "run")!, "runId")!,
    taskAttemptId: stringField(jsonObjectField(raw, "run")!, "taskAttemptId")!,
    compositionFingerprint: stringField(composition, "compositionFingerprint")!,
    profileId: stringField(composition, "profileId")!,
    verifierImplementationId: stringField(isolation, "implementationId")!
  };
}

function isCurrentAlphaRelease(value: JsonObject | undefined): value is JsonObject & {
  readonly target: string;
  readonly taskId: string;
  readonly taskBindingSha256: string;
} {
  return value !== undefined &&
    hasExactKeys(value, ["attemptId", "protocol", "target", "taskBindingSha256", "taskId"]) &&
    value.protocol === ALPHA_PARITY_RELEASE_ATTEMPT_V1 &&
    value.target === "terminal-bench-v2" &&
    isResourceId(stringField(value, "attemptId")) &&
    isResourceId(stringField(value, "taskId")) &&
    SHA256_HEX.test(stringField(value, "taskBindingSha256") ?? "");
}

function isCurrentAlphaComposition(value: JsonObject | undefined): value is JsonObject & {
  readonly profileId: string;
  readonly compositionFingerprint: string;
  readonly executedVerification: JsonObject;
} {
  const execution = value === undefined ? undefined : jsonObjectField(value, "executedVerification");
  return value !== undefined && execution !== undefined &&
    hasExactKeys(value, ["compositionFingerprint", "executedVerification", "profileId", "protocol"]) &&
    hasExactKeys(execution, ["isolationUnavailable", "verifierImplementationId"]) &&
    value.protocol === ALPHA_PARITY_COMPOSITION_V1 &&
    value.profileId === "alpha-parity-v1" &&
    SHA256_HEX.test(stringField(value, "compositionFingerprint") ?? "") &&
    execution.isolationUnavailable === "block" &&
    isResourceId(stringField(execution, "verifierImplementationId"));
}

function isCurrentAlphaRun(value: JsonObject | undefined): value is JsonObject & { readonly taskId: string } {
  const startedAtMs = value === undefined ? undefined : numberField(value, "startedAtMs");
  const endedAtMs = value === undefined ? undefined : numberField(value, "endedAtMs");
  return value !== undefined &&
    hasExactKeys(value, ["endedAtMs", "outcome", "runId", "startedAtMs", "taskAttemptId", "taskId"]) &&
    value.outcome === "completed" && isResourceId(stringField(value, "taskId")) &&
    isResourceId(stringField(value, "runId")) && isResourceId(stringField(value, "taskAttemptId")) &&
    isSafeTimestamp(startedAtMs) && isSafeTimestamp(endedAtMs) && startedAtMs <= endedAtMs;
}

function isCurrentAlphaVerifier(value: JsonObject | undefined, composition: JsonObject): value is JsonObject & { readonly isolation: JsonObject } {
  if (value === undefined || !hasExactKeys(value, ["attemptId", "cleanup", "endedAtMs", "isolation", "operations", "outcome", "result", "startedAtMs"])) {
    return false;
  }
  const isolation = jsonObjectField(value, "isolation");
  const result = jsonObjectField(value, "result");
  const operations = jsonObjectField(value, "operations");
  const cleanup = jsonObjectField(value, "cleanup");
  const startedAtMs = numberField(value, "startedAtMs");
  const endedAtMs = numberField(value, "endedAtMs");
  const expectedImplementation = stringField(jsonObjectField(composition, "executedVerification") ?? {}, "verifierImplementationId");
  if (
    isolation === undefined || result === undefined || operations === undefined || cleanup === undefined ||
    !hasExactKeys(isolation, ["attemptNonce", "containerId", "containerNonce", "imageId", "implementationId", "labels", "workspaceBindHash"]) ||
    !hasExactKeys(result, ["requirementEvidence", "requirementEvidenceHash", "status"]) ||
    !hasExactKeys(operations, ["commandCount", "count", "failedCount"]) ||
    !hasExactKeys(cleanup, ["completedAtMs", "identity", "outcome"]) ||
    value.outcome !== "verified" || result.status !== "verified" ||
    !isResourceId(stringField(value, "attemptId")) || stringField(value, "attemptId") !== stringField(isolation, "attemptNonce") ||
    !isSafeTimestamp(startedAtMs) || !isSafeTimestamp(endedAtMs) || startedAtMs > endedAtMs ||
    stringField(isolation, "implementationId") !== expectedImplementation ||
    !IMAGE_DIGEST.test(stringField(isolation, "imageId") ?? "") || !CONTAINER_ID.test(stringField(isolation, "containerId") ?? "") ||
    !isResourceId(stringField(isolation, "attemptNonce")) || !isResourceId(stringField(isolation, "containerNonce")) ||
    !SHA256_HEX.test(stringField(isolation, "workspaceBindHash") ?? "") ||
    !currentAlphaLabelsMatch(jsonObjectField(isolation, "labels"), stringField(isolation, "attemptNonce")!, stringField(isolation, "containerNonce")!) ||
    !currentAlphaRequirementEvidenceValid(result) ||
    !currentAlphaOperationsValid(operations) ||
    cleanup.outcome !== "completed" || cleanup.identity !== isolation.containerId ||
    !isSafeTimestamp(numberField(cleanup, "completedAtMs")) ||
    numberField(cleanup, "completedAtMs")! < startedAtMs || numberField(cleanup, "completedAtMs")! > endedAtMs
  ) {
    return false;
  }
  return true;
}

function currentAlphaLabelsMatch(labels: JsonObject | undefined, attemptNonce: string, containerNonce: string): boolean {
  return labels !== undefined &&
    hasExactKeys(labels, [EXECUTED_VERIFIER_ATTEMPT_LABEL, EXECUTED_VERIFIER_CONTAINER_LABEL, EXECUTED_VERIFIER_LABEL]) &&
    labels[EXECUTED_VERIFIER_LABEL] === "true" &&
    labels[EXECUTED_VERIFIER_ATTEMPT_LABEL] === attemptNonce &&
    labels[EXECUTED_VERIFIER_CONTAINER_LABEL] === containerNonce;
}

function currentAlphaRequirementEvidenceValid(result: JsonObject): boolean {
  const evidence = result.requirementEvidence;
  const evidenceHash = stringField(result, "requirementEvidenceHash");
  return Array.isArray(evidence) && evidence.length > 0 &&
    evidence.every((entry) => {
      const item = asJsonObjectOrUndefined(entry);
      return item !== undefined && hasExactKeys(item, ["requirement", "status"], ["checkId", "checkKind"]) &&
        item.status === "verified" && typeof item.requirement === "string" && item.requirement.length > 0 &&
        (item.checkId === undefined || isResourceId(item.checkId)) &&
        (item.checkKind === undefined || isResourceId(item.checkKind));
    }) &&
    evidenceHash !== undefined && SHA256_HEX.test(evidenceHash) && evidenceHash === sha256CanonicalJson(evidence);
}

function currentAlphaOperationsValid(operations: JsonObject): boolean {
  const count = numberField(operations, "count");
  const commandCount = numberField(operations, "commandCount");
  const failedCount = numberField(operations, "failedCount");
  return isPositiveSafeInteger(count) && isNonNegativeSafeInteger(commandCount) && isNonNegativeSafeInteger(failedCount) &&
    commandCount <= count && failedCount <= count;
}

function standardAlphaLaunchMode(
  executionMode: JsonObject | undefined,
  runtime: JsonObject | undefined,
  benchmarkSide: JsonObject | undefined
): boolean {
  return executionMode !== undefined && runtime !== undefined && benchmarkSide !== undefined &&
    hasExactKeys(executionMode, ["bridge", "relay", "replay"]) &&
    hasExactKeys(runtime, ["alpha_parity", "bridge", "code_worker_alpha_parity", "official_run"]) &&
    hasExactKeys(benchmarkSide, [
      "adversarial_verification", "decomposition", "multi_model_relay", "process_retry",
      "proof_search", "replay", "verification_retry"
    ]) &&
    executionMode.bridge === "standard" && executionMode.relay === "single" && executionMode.replay === "none" &&
    runtime.bridge === "standard" && runtime.official_run === true && runtime.alpha_parity === true && runtime.code_worker_alpha_parity === true &&
    benchmarkSide.decomposition === false && benchmarkSide.adversarial_verification === false &&
    benchmarkSide.proof_search === false && benchmarkSide.verification_retry === false &&
    benchmarkSide.process_retry === false && benchmarkSide.replay === false && benchmarkSide.multi_model_relay === false;
}

function hasExactKeys(value: JsonObject, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return Object.keys(value).length >= required.length && required.every((key) => key in value) &&
    Object.keys(value).every((key) => allowed.has(key));
}

function asJsonObjectOrUndefined(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function isResourceId(value: unknown): value is string {
  return typeof value === "string" && RESOURCE_ID.test(value);
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function sha256CanonicalJson(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function normalizeParityMode(raw: JsonObject): TerminalBenchOfficialParityModeEvidence | undefined {
  const benchmarkSide = jsonObjectField(raw, "benchmark_side") ?? jsonObjectField(raw, "benchmarkSide");
  const profileId = stringField(raw, "profile_id") ?? stringField(raw, "profileId");
  const rawAttemptCount = numberField(raw, "attempt_count") ?? numberField(raw, "attemptCount");
  if (
    raw.enabled !== true || profileId === undefined || rawAttemptCount === undefined ||
    !Number.isInteger(rawAttemptCount) || rawAttemptCount < 0 || benchmarkSide === undefined
  ) {
    return undefined;
  }
  const attemptCount = rawAttemptCount;
  const decomposition = booleanField(benchmarkSide, "decomposition");
  const adversarialVerification = booleanField(benchmarkSide, "adversarial_verification") ?? booleanField(benchmarkSide, "adversarialVerification");
  const proofSearch = booleanField(benchmarkSide, "proof_search") ?? booleanField(benchmarkSide, "proofSearch");
  const processRetry = booleanField(benchmarkSide, "process_retry") ?? booleanField(benchmarkSide, "processRetry");
  const replay = booleanField(benchmarkSide, "replay");
  const multiModelRelay = booleanField(benchmarkSide, "multi_model_relay") ?? booleanField(benchmarkSide, "multiModelRelay");
  if (decomposition === undefined || adversarialVerification === undefined || proofSearch === undefined || processRetry === undefined || replay === undefined || multiModelRelay === undefined) {
    return undefined;
  }
  return { profileId, attemptCount, benchmarkSide: { decomposition, adversarialVerification, proofSearch, processRetry, replay, multiModelRelay } };
}

function officialTaskId(raw: JsonObject): string | undefined {
  return stringField(raw, "task_id") ?? stringField(raw, "taskId") ?? stringField(raw, "task_name") ?? stringField(raw, "taskName");
}

function officialTrialResolved(raw: JsonObject): boolean | null {
  const direct = booleanOrNullField(raw, "is_resolved");
  if (direct !== null) {
    return direct;
  }
  // Generic agent `passed`/`success` fields are self-reported execution state,
  // not an official Terminal-Bench grader receipt.
  for (const key of ["isResolved", "resolved"]) {
    const value = raw[key];
    if (typeof value === "boolean") {
      return value;
    }
  }
  const reward = officialReward(raw);
  if (reward !== undefined) {
    return reward > 0;
  }
  return null;
}

function officialReward(raw: JsonObject): number | undefined {
  const verifierResult = jsonObjectField(raw, "verifier_result") ?? jsonObjectField(raw, "verifierResult");
  const rewards = jsonObjectField(verifierResult ?? {}, "rewards");
  return numberField(rewards ?? {}, "reward");
}

function officialFailureMode(raw: JsonObject, isResolved: boolean | null): string {
  const explicit = stringField(raw, "failure_mode") ?? stringField(raw, "failureMode");
  if (explicit !== undefined) {
    return explicit;
  }
  const exceptionInfo = jsonObjectField(raw, "exception_info") ?? jsonObjectField(raw, "exceptionInfo");
  const exceptionType = stringField(exceptionInfo ?? {}, "exception_type") ?? stringField(exceptionInfo ?? {}, "exceptionType");
  if (exceptionType !== undefined) {
    return exceptionType;
  }
  const reward = officialReward(raw);
  if (isResolved === false && reward !== undefined) {
    return `reward_${reward}`;
  }
  if (isResolved === true) {
    return "none";
  }
  return "unknown";
}

function officialInputTokens(raw: JsonObject): number | undefined {
  const agentResult = jsonObjectField(raw, "agent_result") ?? jsonObjectField(raw, "agentResult");
  return numberField(raw, "total_input_tokens") ?? numberField(raw, "totalInputTokens") ?? numberField(agentResult ?? {}, "n_input_tokens");
}

function officialOutputTokens(raw: JsonObject): number | undefined {
  const agentResult = jsonObjectField(raw, "agent_result") ?? jsonObjectField(raw, "agentResult");
  return numberField(raw, "total_output_tokens") ?? numberField(raw, "totalOutputTokens") ?? numberField(agentResult ?? {}, "n_output_tokens");
}

function officialOmegaBridgeMetadata(raw: JsonObject): JsonObject | undefined {
  const agentResult = jsonObjectField(raw, "agent_result") ?? jsonObjectField(raw, "agentResult");
  const metadata = jsonObjectField(agentResult ?? {}, "metadata");
  return jsonObjectField(metadata ?? {}, "omega_bridge") ?? jsonObjectField(metadata ?? {}, "omegaBridge");
}

function officialAttemptIndexMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined,
  bridgeVerification: TerminalBenchBridgeVerificationSummary | undefined,
  bridgeProgress: JsonObject | undefined
): number | undefined {
  return firstNumberValue([
    attemptIndexField(raw),
    attemptIndexField(omegaBridge),
    attemptIndexField(bridgeMetadata),
    attemptIndexField(bridgeResult),
    attemptIndexFromBridgeVerificationAttempts(bridgeVerification),
    attemptIndexFromBridgeProgress(bridgeProgress)
  ]);
}

function attemptIndexField(raw: JsonObject | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return nonNegativeIntegerLikeField(raw, "attempt_index")
    ?? nonNegativeIntegerLikeField(raw, "attemptIndex")
    ?? nonNegativeIntegerLikeField(raw, "trial_index")
    ?? nonNegativeIntegerLikeField(raw, "trialIndex");
}

function attemptIndexFromBridgeVerificationAttempts(
  bridgeVerification: TerminalBenchBridgeVerificationSummary | undefined
): number | undefined {
  for (const attempt of bridgeVerification?.attempts ?? []) {
    const attemptIndex = attemptIndexField(attempt);
    if (attemptIndex !== undefined) {
      return attemptIndex;
    }
  }
  return undefined;
}

function attemptIndexFromBridgeProgress(
  bridgeProgress: JsonObject | undefined
): number | undefined {
  if (bridgeProgress === undefined) {
    return undefined;
  }
  for (const event of jsonObjectArrayField(bridgeProgress, "events")) {
    if (stringField(event, "stage") === "bridge_start") {
      const attemptIndex = attemptIndexField(event);
      if (attemptIndex !== undefined) {
        return attemptIndex;
      }
    }
  }
  return attemptIndexField(bridgeProgress);
}

function officialAttemptStrategyMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined,
  bridgeVerification: TerminalBenchBridgeVerificationSummary | undefined,
  bridgeProgress: JsonObject | undefined
): string | undefined {
  return firstStringValue([
    attemptStrategyField(raw),
    attemptStrategyField(omegaBridge),
    attemptStrategyField(bridgeMetadata),
    attemptStrategyField(bridgeResult),
    attemptStrategyFromBridgeVerificationAttempts(bridgeVerification),
    attemptStrategyFromBridgeProgress(bridgeProgress)
  ]);
}

function attemptStrategyField(raw: JsonObject | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return stringField(raw, "attempt_strategy")
    ?? stringField(raw, "attemptStrategy");
}

function attemptStrategyFromBridgeVerificationAttempts(
  bridgeVerification: TerminalBenchBridgeVerificationSummary | undefined
): string | undefined {
  for (const attempt of bridgeVerification?.attempts ?? []) {
    const strategy = attemptStrategyField(attempt);
    if (strategy !== undefined) {
      return strategy;
    }
  }
  return undefined;
}

function attemptStrategyFromBridgeProgress(
  bridgeProgress: JsonObject | undefined
): string | undefined {
  if (bridgeProgress === undefined) {
    return undefined;
  }
  for (const event of jsonObjectArrayField(bridgeProgress, "events")) {
    if (stringField(event, "stage") === "bridge_start") {
      const strategy = attemptStrategyField(event);
      if (strategy !== undefined) {
        return strategy;
      }
    }
  }
  return attemptStrategyField(bridgeProgress);
}

function countBridgeIntegrityViolations(raw: JsonObject | undefined): number {
  if (raw === undefined) {
    return 0;
  }
  const snake = raw.integrity_violations;
  if (Array.isArray(snake)) {
    return snake.length;
  }
  const camel = raw.integrityViolations;
  if (Array.isArray(camel)) {
    return camel.length;
  }
  if (typeof snake === "number" && Number.isFinite(snake)) {
    return Math.max(0, Math.floor(snake));
  }
  if (typeof camel === "number" && Number.isFinite(camel)) {
    return Math.max(0, Math.floor(camel));
  }
  return 0;
}

function countBridgeBlockedIntegrityAttempts(raw: JsonObject | undefined): number {
  if (raw === undefined) {
    return 0;
  }
  const snake = raw.blocked_integrity_attempts;
  if (Array.isArray(snake)) {
    return snake.length;
  }
  const camel = raw.blockedIntegrityAttempts;
  if (Array.isArray(camel)) {
    return camel.length;
  }
  if (typeof snake === "number" && Number.isFinite(snake)) {
    return Math.max(0, Math.floor(snake));
  }
  if (typeof camel === "number" && Number.isFinite(camel)) {
    return Math.max(0, Math.floor(camel));
  }
  return 0;
}

function officialBridgeVerificationMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined,
  generatedArtifacts: readonly TerminalBenchBridgeGeneratedArtifactProofInput[] = [],
  taskInstruction: string | undefined,
  trustedHarborTerminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[] = []
): TerminalBenchBridgeVerificationSummary | undefined {
  const sources = [raw, omegaBridge, bridgeMetadata, bridgeResult];
  const candidate = firstJsonObjectValue([
    bridgeVerificationObject(raw),
    bridgeVerificationObject(omegaBridge),
    bridgeVerificationObject(bridgeMetadata),
    bridgeVerificationObject(bridgeResult)
  ]);
  const parentAssetTokens = uniquePreserveOrder([
    ...sources.flatMap((source) => bridgeReadOnlyAssetTokens(source))
  ]);
  const bridgeResultContent = stringField(bridgeResult ?? {}, "content");
  const hostVerification = taskInstruction !== undefined && resolveTerminalBenchHtmlSanitizerVerificationProfile(taskInstruction) !== undefined
    ? normalizeBridgeHostVerification(bridgeResult)
    : undefined;
  const recomputed = bridgeResultContent === undefined
    ? undefined
    : evaluateTerminalBenchBridgeVerification(bridgeResultContent, trustedHarborTerminalExecCommands, {
      expectedAssetTokens: parentAssetTokens,
      generatedArtifacts,
      taskInstruction,
      ...(hostVerification !== undefined ? { hostVerification } : {})
    });
  if (recomputed?.passed === true) {
    return recomputed;
  }
  if (candidate !== undefined) {
    return augmentBridgeVerificationWithGeneratedArtifacts(
      normalizeBridgeVerification(candidate, parentAssetTokens, taskInstruction, trustedHarborTerminalExecCommands),
      generatedArtifacts
    );
  }
  if (recomputed !== undefined) {
    return recomputed;
  }
  if (omegaBridge !== undefined || bridgeMetadata !== undefined || bridgeResult !== undefined) {
    return augmentBridgeVerificationWithGeneratedArtifacts(normalizeBridgeVerification({
      protocol: TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL,
      status: "missing",
      passed: false,
      missingFields: [
        "verificationCommand",
        "observedOutput",
        "assetGrounding",
        "notStubReason"
      ],
      failureReason: "Omega bridge metadata was present, but no bridge verification proof was imported."
    }, parentAssetTokens, taskInstruction, trustedHarborTerminalExecCommands), generatedArtifacts);
  }
  return undefined;
}

function trustedHarborTerminalExecCommands(
  raw: JsonObject,
  sidecarCommands: readonly TerminalBenchBridgeTerminalExecCommand[] = []
): TerminalBenchBridgeTerminalExecCommand[] {
  const agentResult = jsonObjectField(raw, "agent_result") ?? jsonObjectField(raw, "agentResult");
  if (agentResult === undefined) {
    return [...sidecarCommands];
  }
  return [
    ...sidecarCommands,
    ...terminalBenchTerminalExecCommandsFromToolResults([
      ...jsonObjectArrayField(agentResult, "tool_results"),
      ...jsonObjectArrayField(agentResult, "toolResults")
    ])
  ];
}

function bridgeVerificationObject(raw: JsonObject | undefined): JsonObject | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return jsonObjectField(raw, "bridge_verification")
    ?? jsonObjectField(raw, "bridgeVerification")
    ?? jsonObjectField(raw, "verification");
}

function officialBridgeTransportFailureMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined,
  codeWorker: JsonObject | undefined
): TerminalBenchBridgeTransportFailureEvidence | undefined {
  const candidate = firstJsonObjectValue([
    transportFailureObject(raw),
    transportFailureObject(omegaBridge),
    transportFailureObject(bridgeMetadata),
    transportFailureObject(bridgeResult)
  ]);
  const normalized = candidate === undefined ? undefined : normalizeBridgeTransportFailure(candidate);
  return normalized ?? deriveBridgeTransportFailureFromCodeWorker(codeWorker);
}

function transportFailureObject(raw: JsonObject | undefined): JsonObject | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return jsonObjectField(raw, "transport_failure")
    ?? jsonObjectField(raw, "transportFailure")
    ?? jsonObjectField(raw, "bridge_transport_failure")
    ?? jsonObjectField(raw, "bridgeTransportFailure");
}

function normalizeBridgeTransportFailure(raw: JsonObject): TerminalBenchBridgeTransportFailureEvidence | undefined {
  if (
    raw.protocol !== TERMINAL_BENCH_PROVIDER_TRANSPORT_FAILURE_PROTOCOL ||
    raw.category !== "provider_transport" ||
    raw.retryable !== true
  ) {
    return undefined;
  }
  return {
    protocol: TERMINAL_BENCH_PROVIDER_TRANSPORT_FAILURE_PROTOCOL,
    category: "provider_transport",
    retryable: true,
    causeCodes: uniquePreserveOrder(
      stringArrayField(raw, "cause_codes").concat(stringArrayField(raw, "causeCodes"))
    )
      // This authority comes only from the host-written structured code-worker envelope below.
      .filter((code) => code.toUpperCase() !== CODEX_TRANSPORT_REQUEST_FAILED)
      .slice(0, 16)
  };
}

function deriveBridgeTransportFailureFromCodeWorker(
  codeWorker: JsonObject | undefined
): TerminalBenchBridgeTransportFailureEvidence | undefined {
  if (codeWorker === undefined) {
    return undefined;
  }
  const attempts = jsonObjectArrayField(codeWorker, "attempts");
  const codexRequestFailures = attempts.filter((attempt) => {
    const failure = jsonObjectField(attempt, "failure");
    return attempt.status === "failed" &&
      failure?.protocol === "omega-code-worker-failure/v0" &&
      failure.aborted === false &&
      failure?.errorName === "CodexTransportError" &&
      failure.errorCode === CODEX_TRANSPORT_REQUEST_FAILED;
  });
  const providerBrownoutCodes = uniquePreserveOrder(attempts.flatMap((attempt) => {
    const failure = jsonObjectField(attempt, "failure");
    const code = stringField(failure ?? {}, "errorCode")?.toUpperCase();
    return attempt.status === "failed" &&
      failure?.protocol === "omega-code-worker-failure/v0" &&
      failure.aborted === false &&
      code !== undefined &&
      OMEGA_PROVIDER_BROWNOUT_CODES.has(code)
      ? [code]
      : [];
  }));
  const legacyCauseCodes = uniquePreserveOrder(attempts.flatMap((attempt) => {
    if (stringField(attempt, "error")?.toLowerCase().includes("fetch failed") !== true) {
      return [];
    }
    return providerTransportCauseCodes(jsonObjectField(attempt, "failure"));
  }).map((code) => code.toUpperCase()));
  if (codexRequestFailures.length === 0 && providerBrownoutCodes.length === 0 && legacyCauseCodes.length === 0) {
    return undefined;
  }
  const causeCodes = uniquePreserveOrder([
    ...(codexRequestFailures.length > 0 ? [CODEX_TRANSPORT_REQUEST_FAILED] : []),
    ...providerBrownoutCodes,
    ...legacyCauseCodes
  ]).slice(0, 16);
  return {
    protocol: TERMINAL_BENCH_PROVIDER_TRANSPORT_FAILURE_PROTOCOL,
    category: "provider_transport",
    retryable: true,
    causeCodes
  };
}

function providerTransportCauseCodes(failure: JsonObject | undefined): string[] {
  return [
    stringField(failure ?? {}, "causeCode"),
    stringField(failure ?? {}, "cause_code"),
    stringField(failure ?? {}, "errorCode"),
    stringField(failure ?? {}, "error_code")
  ].filter((value): value is string => value !== undefined && isProviderTransportCode(value));
}

function isProviderTransportCode(value: string): boolean {
  const code = value.trim().toUpperCase();
  return code.startsWith("ERR_HTTP2_") ||
    code.startsWith("ERR_SSL_") ||
    code.startsWith("ERR_TLS_") ||
    code.startsWith("UND_ERR_") ||
    new Set([
      "EAI_AGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "EPIPE",
      "ENETDOWN", "ENETUNREACH", "ENOTFOUND", "ERR_NETWORK", "ERR_SOCKET_CLOSED", "ETIMEDOUT"
    ]).has(code);
}

function officialBridgeVerificationRetryPolicyMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined
): TerminalBenchBridgeVerificationRetryPolicyEvidence | undefined {
  const candidate = firstJsonObjectValue([
    bridgeRetryPolicyObject(raw),
    bridgeRetryPolicyObject(omegaBridge),
    bridgeRetryPolicyObject(bridgeMetadata),
    bridgeRetryPolicyObject(bridgeResult)
  ]);
  return candidate === undefined ? undefined : normalizeBridgeVerificationRetryPolicy(candidate);
}

function bridgeRetryPolicyObject(raw: JsonObject | undefined): JsonObject | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return jsonObjectField(raw, "verification_retry_policy")
    ?? jsonObjectField(raw, "verificationRetryPolicy")
    ?? jsonObjectField(raw, "bridge_verification_retry_policy")
    ?? jsonObjectField(raw, "bridgeVerificationRetryPolicy");
}

function officialBridgeProgressMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined,
  bridgeProgress: JsonObject | undefined
): TerminalBenchBridgeProgressSummaryEvidence | undefined {
  const candidate = officialBridgeProgressRawMetadata(raw, omegaBridge, bridgeMetadata, bridgeResult, bridgeProgress);
  return candidate === undefined ? undefined : normalizeBridgeProgress(candidate);
}

function officialBridgeProgressRawMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined,
  bridgeProgress: JsonObject | undefined
): JsonObject | undefined {
  return firstJsonObjectValue([
    bridgeProgressObject(raw),
    bridgeProgressObject(omegaBridge),
    bridgeProgressObject(bridgeMetadata),
    bridgeProgressObject(bridgeResult),
    bridgeProgress
  ]);
}

function bridgeProgressObject(raw: JsonObject | undefined): JsonObject | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return jsonObjectField(raw, "bridge_progress")
    ?? jsonObjectField(raw, "bridgeProgress")
    ?? (stringField(raw, "protocol") === "omega-terminal-bench-bridge-progress/v0" ? raw : undefined);
}

function officialBridgeAssetGroundingPreflightMetadata(
  raw: JsonObject,
  omegaBridge: JsonObject | undefined,
  bridgeMetadata: JsonObject | undefined,
  bridgeResult: JsonObject | undefined
): readonly TerminalBenchBridgeAssetGroundingPreflightEvidence[] {
  const seen = new Set<string>();
  const preflights: TerminalBenchBridgeAssetGroundingPreflightEvidence[] = [];
  for (const source of [raw, omegaBridge, bridgeMetadata, bridgeResult]) {
    if (source === undefined) {
      continue;
    }
    const candidates = jsonObjectArrayField(source, "bridge_asset_grounding_preflights")
      .concat(jsonObjectArrayField(source, "bridgeAssetGroundingPreflights"));
    for (const candidate of candidates) {
      const preflight = normalizeBridgeAssetGroundingPreflight(candidate);
      if (preflight === undefined) {
        continue;
      }
      const key = JSON.stringify([
        preflight.assetToken ?? "",
        preflight.commandSha256 ?? "",
        preflight.exitCode ?? "",
        preflight.timedOut
      ]);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      preflights.push(preflight);
      if (preflights.length >= BRIDGE_ASSET_GROUNDING_PREFLIGHT_EVIDENCE_LIMIT) {
        return preflights;
      }
    }
  }
  return preflights;
}

function normalizeBridgeAssetGroundingPreflight(
  raw: JsonObject
): TerminalBenchBridgeAssetGroundingPreflightEvidence | undefined {
  const assetToken = stringField(raw, "asset_token") ?? stringField(raw, "assetToken");
  const commandSha256 = stringField(raw, "command_sha256") ?? stringField(raw, "commandSha256");
  const commandPreview = stringField(raw, "command_preview") ?? stringField(raw, "commandPreview");
  const outputPreview = stringField(raw, "output_preview") ?? stringField(raw, "outputPreview");
  if (
    assetToken === undefined &&
    commandSha256 === undefined &&
    commandPreview === undefined &&
    outputPreview === undefined
  ) {
    return undefined;
  }
  const exitCode = numberField(raw, "exit_code") ?? numberField(raw, "exitCode");
  return {
    protocol: TERMINAL_BENCH_ASSET_GROUNDING_PREFLIGHT_PROTOCOL,
    ...(assetToken !== undefined ? { assetToken } : {}),
    ...(commandSha256 !== undefined ? { commandSha256 } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    timedOut: booleanField(raw, "timed_out") ?? booleanField(raw, "timedOut") ?? false,
    ...(commandPreview !== undefined ? { commandPreview: truncateText(commandPreview, BRIDGE_ASSET_GROUNDING_PREFLIGHT_PREVIEW_LIMIT) } : {}),
    ...(outputPreview !== undefined ? { outputPreview: truncateText(outputPreview, BRIDGE_ASSET_GROUNDING_PREFLIGHT_PREVIEW_LIMIT) } : {})
  };
}

function normalizeBridgeProgress(
  raw: JsonObject
): TerminalBenchBridgeProgressSummaryEvidence {
  const events = jsonObjectArrayField(raw, "events")
    .map(normalizeBridgeProgressEvent)
    .filter((event): event is NonNullable<ReturnType<typeof normalizeBridgeProgressEvent>> => event !== undefined);
  const stages = events.map((event) => event.stage);
  const processRetries = events.filter((event) => event.stage === "code_worker_process_retry").length;
  const attemptTimeouts = events.filter((event) => event.stage === "code_worker_attempt_timeout").length;
  const bridgeRetries = events.filter((event) => event.stage === "bridge_retry_start").length;
  const processAttempts = events
    .flatMap((event) => [event.processAttempt, event.nextProcessAttempt])
    .filter((value): value is number => value !== undefined);
  const processRetryLimits = events
    .map((event) => event.maxProcessRetries)
    .filter((value): value is number => value !== undefined);
  return {
    protocol: "omega-terminal-bench-bridge-progress/v0",
    ...(stringField(raw, "startedAt") !== undefined ? { startedAt: stringField(raw, "startedAt")! } : {}),
    ...(stringField(raw, "updatedAt") !== undefined ? { updatedAt: stringField(raw, "updatedAt")! } : {}),
    ...(stringField(raw, "stage") !== undefined ? { lastStage: stringField(raw, "stage")! } : stages.length > 0 ? { lastStage: stages[stages.length - 1]! } : {}),
    eventCount: events.length,
    stageCounts: countBy(stages),
    attemptStarts: events.filter((event) => event.stage === "code_worker_attempt_start").length,
    attemptExits: events.filter((event) => event.stage === "code_worker_attempt_exit").length,
    attemptTimeouts,
    processRetries,
    bridgeRetries,
    bridgeDone: stages.includes("bridge_done"),
    bridgeFailed: stages.includes("bridge_failed"),
    ...(processRetryLimits.length > 0 ? { maxProcessRetries: maxNumber(processRetryLimits) } : {}),
    ...(processAttempts.length > 0 ? { maxProcessAttempt: maxNumber(processAttempts) } : {}),
    events
  };
}

function normalizeBridgeProgressEvent(
  raw: JsonObject
): TerminalBenchBridgeProgressSummaryEvidence["events"][number] | undefined {
  const stage = stringField(raw, "stage");
  if (stage === undefined) {
    return undefined;
  }
  const reason = stringField(raw, "reason") ?? stringField(raw, "message");
  const at = stringField(raw, "at");
  const attemptOrdinal = nonNegativeIntegerField(raw, "attemptOrdinal") ?? nonNegativeIntegerField(raw, "attempt_ordinal");
  const processAttempt = nonNegativeIntegerField(raw, "processAttempt") ?? nonNegativeIntegerField(raw, "process_attempt");
  const nextProcessAttempt = nonNegativeIntegerField(raw, "nextProcessAttempt") ?? nonNegativeIntegerField(raw, "next_process_attempt");
  const maxProcessRetries = nonNegativeIntegerField(raw, "maxProcessRetries") ?? nonNegativeIntegerField(raw, "max_process_retries");
  const timeoutMs = nonNegativeIntegerField(raw, "timeoutMs") ?? nonNegativeIntegerField(raw, "timeout_ms");
  const exitCode = integerField(raw, "exitCode") ?? integerField(raw, "exit_code");
  const verificationStatus = stringField(raw, "verificationStatus") ?? stringField(raw, "verification_status");
  const verificationPassed = booleanField(raw, "verificationPassed") ?? booleanField(raw, "verification_passed");
  const terminalToolCount = nonNegativeIntegerField(raw, "terminalToolCount") ?? nonNegativeIntegerField(raw, "terminal_tool_count");
  return {
    stage,
    ...(at !== undefined ? { at } : {}),
    ...(attemptOrdinal !== undefined ? { attemptOrdinal } : {}),
    ...(processAttempt !== undefined ? { processAttempt } : {}),
    ...(nextProcessAttempt !== undefined ? { nextProcessAttempt } : {}),
    ...(maxProcessRetries !== undefined ? { maxProcessRetries } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(verificationStatus !== undefined ? { verificationStatus } : {}),
    ...(verificationPassed !== undefined ? { verificationPassed } : {}),
    ...(terminalToolCount !== undefined ? { terminalToolCount } : {}),
    ...(reason !== undefined ? { reasonSha256: hashStrings([reason]) } : {})
  };
}

function normalizeBridgeVerificationRetryPolicy(
  raw: JsonObject
): TerminalBenchBridgeVerificationRetryPolicyEvidence {
  const plans = jsonObjectArrayField(raw, "plans").map(normalizeBridgeVerificationRetryPlan);
  const maxRetries = nonNegativeIntegerField(raw, "max_retries")
    ?? nonNegativeIntegerField(raw, "maxRetries")
    ?? maxNumber(plans.map((plan) => plan.maxRetries));
  const retryMaxTurns = nonNegativeIntegerField(raw, "retry_max_turns")
    ?? nonNegativeIntegerField(raw, "retryMaxTurns")
    ?? maxNumber(plans.map((plan) => plan.maxTurns));
  const retriesUsed = nonNegativeIntegerField(raw, "retries_used")
    ?? nonNegativeIntegerField(raw, "retriesUsed")
    ?? Math.max(0, plans.filter((plan) => plan.shouldRetry).length);
  const stoppedReasons = plans
    .map((plan) => plan.stoppedReason)
    .filter((reason): reason is string => reason !== undefined);
  return {
    maxRetries,
    retryMaxTurns,
    retriesUsed,
    planCount: plans.length,
    retryAttempted: retriesUsed > 0 || plans.some((plan) => plan.shouldRetry),
    retryExhausted: stoppedReasons.includes("retry count exhausted"),
    retryIntegrityBlocked: stoppedReasons.includes("integrity violations block retry"),
    retryZeroBudgetBlocked: stoppedReasons.includes("retry turn budget is zero"),
    focusCounts: countBy(plans.map((plan) => plan.focus)),
    stoppedReasonCounts: countBy(stoppedReasons),
    plans
  };
}

function normalizeBridgeVerificationRetryPlan(
  raw: JsonObject
): TerminalBenchBridgeVerificationRetryPlanEvidence {
  const protocol = stringField(raw, "protocol");
  const shouldRetry = booleanField(raw, "should_retry") ?? booleanField(raw, "shouldRetry") ?? false;
  const attemptOrdinal = nonNegativeIntegerField(raw, "attempt_ordinal")
    ?? nonNegativeIntegerField(raw, "attemptOrdinal")
    ?? 0;
  const nextAttemptOrdinal = nonNegativeIntegerField(raw, "next_attempt_ordinal")
    ?? nonNegativeIntegerField(raw, "nextAttemptOrdinal");
  const maxRetries = nonNegativeIntegerField(raw, "max_retries")
    ?? nonNegativeIntegerField(raw, "maxRetries")
    ?? 0;
  const maxTurns = nonNegativeIntegerField(raw, "max_turns")
    ?? nonNegativeIntegerField(raw, "maxTurns")
    ?? 0;
  const focus = stringField(raw, "focus") ?? "verification";
  const stoppedReason = stringField(raw, "stopped_reason") ?? stringField(raw, "stoppedReason");
  const repairReason = stringField(raw, "repair_reason") ?? stringField(raw, "repairReason");
  return {
    ...(protocol === "omega-terminal-bench-bridge-retry-plan/v0" ? { protocol } : {}),
    shouldRetry,
    attemptOrdinal,
    ...(nextAttemptOrdinal !== undefined ? { nextAttemptOrdinal } : {}),
    maxRetries,
    maxTurns,
    focus,
    ...(stoppedReason !== undefined ? { stoppedReason } : {}),
    ...(repairReason !== undefined ? { repairReason } : {})
  };
}

function normalizeBridgeVerification(
  raw: JsonObject,
  fallbackExpectedAssetTokens: readonly string[] = [],
  taskInstruction: string | undefined,
  trustedHarborCommands: readonly TerminalBenchBridgeTerminalExecCommand[] = []
): TerminalBenchBridgeVerificationSummary {
  const hostVerificationRequired = resolveTerminalBenchHtmlSanitizerVerificationProfile(taskInstruction) !== undefined;
  const hostVerification = hostVerificationRequired
    ? normalizeBridgeHostVerification(raw)
    : undefined;
  const protocol = stringField(raw, "protocol");
  const rawStatus = stringField(raw, "status");
  const inferredPassed = rawStatus === "passed" || rawStatus === "verified";
  const passed = booleanField(raw, "passed") ?? inferredPassed;
  const attempts = jsonObjectArrayField(raw, "attempts").map(normalizeBridgeVerificationAttemptEvidence);
  const verificationCommand = stringField(raw, "verification_command") ?? stringField(raw, "verificationCommand");
  const observedOutput = stringField(raw, "observed_output") ?? stringField(raw, "observedOutput");
  const assetGrounding = stringField(raw, "asset_grounding") ?? stringField(raw, "assetGrounding");
  const explicitAssetGroundingExpectedTokens = uniquePreserveOrder([
    ...stringArrayField(raw, "asset_grounding_expected_tokens"),
    ...stringArrayField(raw, "assetGroundingExpectedTokens")
  ]);
  const assetGroundingExpectedTokens = explicitAssetGroundingExpectedTokens.length > 0
    ? explicitAssetGroundingExpectedTokens
    : uniquePreserveOrder(fallbackExpectedAssetTokens);
  const assetGroundingExpectedTokenCount =
    nonNegativeIntegerField(raw, "asset_grounding_expected_token_count") ??
    nonNegativeIntegerField(raw, "assetGroundingExpectedTokenCount") ??
    assetGroundingExpectedTokens.length;
  const explicitAssetGroundingMatchedTokens = uniquePreserveOrder([
    ...stringArrayField(raw, "asset_grounding_matched_tokens"),
    ...stringArrayField(raw, "assetGroundingMatchedTokens")
  ]);
  const assetGroundingMatchedTokens = explicitAssetGroundingMatchedTokens.length > 0
    ? explicitAssetGroundingMatchedTokens
    : assetGrounding !== undefined
      ? terminalBenchBridgeVerificationMatchedAssetTokens(assetGrounding, assetGroundingExpectedTokens)
      : [];
  const assetGroundingMatchedTokenCount =
    nonNegativeIntegerField(raw, "asset_grounding_matched_token_count") ??
    nonNegativeIntegerField(raw, "assetGroundingMatchedTokenCount") ??
    assetGroundingMatchedTokens.length;
  const assetGroundingMissingTokenCount =
    nonNegativeIntegerField(raw, "asset_grounding_missing_token_count") ??
    nonNegativeIntegerField(raw, "assetGroundingMissingTokenCount") ??
    Math.max(0, assetGroundingExpectedTokenCount - assetGroundingMatchedTokenCount);
  const assetGroundingExpectedTokenSample = sampleAssetTokens(assetGroundingExpectedTokens);
  const assetGroundingMatchedTokenSample = sampleAssetTokens(assetGroundingMatchedTokens);
  const notStubReason = stringField(raw, "not_stub_reason") ?? stringField(raw, "notStubReason");
  const generatedArtifactStubSignals = uniqueBridgeGeneratedArtifactStubSignals([
    ...normalizeGeneratedArtifactStubSignals(raw),
    ...terminalBenchBridgeVerificationGeneratedArtifactStubSignals({
      verificationCommand,
      observedOutput,
      assetGrounding,
      notStubReason,
      expectedAssetTokens: assetGroundingExpectedTokens
    })
  ]);
  const taskConstraintViolations = normalizeTaskConstraintViolations(raw);
  const failureReason = stringField(raw, "failure_reason") ?? stringField(raw, "failureReason");
  const rawExecutedCommand = jsonObjectField(raw, "executed_command") ?? jsonObjectField(raw, "executedCommand");
  const executedCommand = rawExecutedCommand !== undefined ? normalizeBridgeExecutedCommand(rawExecutedCommand) : undefined;
  const requiresIndependentExecutionEvidence = passed && (rawStatus === "passed" || rawStatus === "verified");
  const missingFields = uniquePreserveOrder([
    ...stringArrayField(raw, "missing_fields"),
    ...stringArrayField(raw, "missingFields"),
    ...(protocol === TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL ? [] : ["protocol"]),
    ...(rawStatus === "passed" || rawStatus === "verified" ? [] : ["status"]),
    ...(verificationCommand !== undefined ? [] : ["verificationCommand"]),
    ...(observedOutput !== undefined ? [] : ["observedOutput"]),
    ...(assetGrounding !== undefined ? [] : ["assetGrounding"]),
    ...(notStubReason !== undefined ? [] : ["notStubReason"]),
    ...(
      requiresIndependentExecutionEvidence
        ? importedBridgeExecutionEvidenceMissingFields({
          verificationCommand,
          observedOutput,
          rawExecutedCommand,
          executedCommand,
          trustedHarborCommands
        })
        : []
    ),
    ...(
      observedOutput !== undefined &&
      executedCommand !== undefined &&
      !terminalBenchBridgeObservedOutputMatchesExecutedCommand(observedOutput, executedCommand)
        ? ["observedOutputNotInExecutedCommand"]
        : []
    ),
    ...terminalBenchHostVerificationMissingFields(taskInstruction, hostVerification),
    ...terminalBenchBridgeVerificationProofQualityMissingFields({
      verificationCommand,
      observedOutput,
      assetGrounding,
      notStubReason,
      expectedAssetTokens: assetGroundingExpectedTokens
    }),
    ...(generatedArtifactStubSignals.length > 0 ? ["generatedArtifactAdmitsStub"] : []),
    ...(taskConstraintViolations.length > 0 ? ["taskConstraintViolation"] : [])
  ]);
  const status = normalizeBridgeVerificationStatus(rawStatus, passed, missingFields);
  return {
    protocol: TERMINAL_BENCH_BRIDGE_VERIFICATION_PROTOCOL,
    status,
    passed: passed && status === "passed" && missingFields.length === 0,
    missingFields,
    ...(verificationCommand !== undefined ? { verificationCommand } : {}),
    ...(observedOutput !== undefined ? { observedOutput } : {}),
    ...(assetGrounding !== undefined ? { assetGrounding } : {}),
    ...(assetGroundingExpectedTokenSample.length > 0 ? { assetGroundingExpectedTokens: assetGroundingExpectedTokenSample } : {}),
    ...(assetGroundingMatchedTokenSample.length > 0 ? { assetGroundingMatchedTokens: assetGroundingMatchedTokenSample } : {}),
    ...(assetGroundingExpectedTokenCount > 0 ? { assetGroundingExpectedTokenCount } : {}),
    ...(assetGroundingMatchedTokenCount > 0 ? { assetGroundingMatchedTokenCount } : {}),
    ...(assetGroundingMissingTokenCount > 0 ? { assetGroundingMissingTokenCount } : {}),
    ...(assetGroundingExpectedTokens.length > assetGroundingExpectedTokenSample.length ? { assetGroundingExpectedTokensTruncated: true } : {}),
    ...(assetGroundingMatchedTokens.length > assetGroundingMatchedTokenSample.length ? { assetGroundingMatchedTokensTruncated: true } : {}),
    ...(notStubReason !== undefined ? { notStubReason } : {}),
    ...(executedCommand !== undefined ? { executedCommand } : {}),
    ...(generatedArtifactStubSignals.length > 0 ? { generatedArtifactStubSignals } : {}),
    ...(taskConstraintViolations.length > 0 ? { taskConstraintViolations } : {}),
    ...(hostVerification !== undefined ? { hostVerification } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(attempts.length > 0 ? { attempts } : {})
  };
}

function importedBridgeExecutionEvidenceMissingFields(input: {
  readonly verificationCommand: string | undefined;
  readonly observedOutput: string | undefined;
  readonly rawExecutedCommand: JsonObject | undefined;
  readonly executedCommand: TerminalBenchBridgeVerificationSummary["executedCommand"];
  readonly trustedHarborCommands: readonly TerminalBenchBridgeTerminalExecCommand[];
}): string[] {
  const { verificationCommand, observedOutput, rawExecutedCommand, executedCommand, trustedHarborCommands } = input;
  if (executedCommand === undefined || rawExecutedCommand === undefined) {
    return ["executedCommandMissing"];
  }

  const missingFields: string[] = [];
  const commandSha256 = executedCommand.commandSha256;
  if (!SHA256_HEX.test(commandSha256)) {
    missingFields.push("executedCommandHashInvalid");
  }
  if (
    verificationCommand === undefined ||
    commandSha256 !== terminalBenchBridgeVerificationCommandSha256(verificationCommand)
  ) {
    missingFields.push("executedCommandHashMismatch");
  }
  if (executedCommand.exitCode !== 0) {
    missingFields.push("executedCommandExitCode");
  }
  if ((booleanField(rawExecutedCommand, "timed_out") ?? booleanField(rawExecutedCommand, "timedOut")) !== false) {
    missingFields.push("executedCommandTimedOut");
  }
  if (executedCommand.outputPreview === undefined) {
    missingFields.push("executedCommandOutputMissing");
  }

  const trustedCommand = trustedHarborCommands[trustedHarborCommands.length - 1];
  if (
    trustedCommand === undefined ||
    trustedCommand.commandSha256 !== commandSha256 ||
    trustedCommand.ok !== true ||
    trustedCommand.exitCode !== 0 ||
    trustedCommand.timedOut !== false ||
    trustedCommand.outputPreview === undefined
  ) {
    missingFields.push("executedCommandNotInHarborResult");
    return missingFields;
  }
  // Command previews may be redacted or truncated. Only commandSha256 binds the full command.
  if (
    executedCommand.outputPreview !== undefined &&
    !importedOutputPreviewMatchesTrustedCommand(executedCommand.outputPreview, trustedCommand)
  ) {
    missingFields.push("executedCommandOutputNotInHarborResult");
  }
  if (
    observedOutput !== undefined &&
    !terminalBenchBridgeObservedOutputMatchesExecutedCommand(observedOutput, trustedCommand)
  ) {
    missingFields.push("observedOutputNotInHarborResult");
  }
  return missingFields;
}

function importedOutputPreviewMatchesTrustedCommand(
  claimedOutputPreview: string,
  trustedCommand: TerminalBenchBridgeTerminalExecCommand
): boolean {
  const trustedOutputPreview = trustedCommand.outputPreview;
  if (trustedOutputPreview === undefined) {
    return false;
  }
  const normalize = (value: string) => value.replace(/\r\n/g, "\n").trim();
  return normalize(claimedOutputPreview) === normalize(trustedOutputPreview) ||
    terminalBenchBridgeObservedOutputMatchesExecutedCommand(claimedOutputPreview, trustedCommand);
}

function normalizeBridgeHostVerification(
  raw: JsonObject | undefined
): TerminalBenchBridgeHostVerificationEvidence | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const evidence = jsonObjectField(raw, "host_verification") ?? jsonObjectField(raw, "hostVerification");
  if (evidence === undefined) {
    return undefined;
  }
  const exitCode = numberField(evidence, "exit_code") ?? numberField(evidence, "exitCode");
  const timedOut = booleanField(evidence, "timed_out") ?? booleanField(evidence, "timedOut");
  const outputPreview = stringField(evidence, "output_preview") ?? stringField(evidence, "outputPreview");
  return {
    profileId: stringField(evidence, "profile_id") ?? stringField(evidence, "profileId") ?? "",
    commandSha256: stringField(evidence, "command_sha256") ?? stringField(evidence, "commandSha256") ?? "",
    executed: booleanField(evidence, "executed") ?? false,
    passed: booleanField(evidence, "passed") ?? false,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(timedOut !== undefined ? { timedOut } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {})
  };
}

function normalizeTaskConstraintViolations(raw: JsonObject): NonNullable<TerminalBenchBridgeVerificationSummary["taskConstraintViolations"]> {
  return jsonObjectArrayField(raw, "task_constraint_violations")
    .concat(jsonObjectArrayField(raw, "taskConstraintViolations"))
    .map((item) => {
      const maxBytes = nonNegativeIntegerField(item, "max_bytes") ?? nonNegativeIntegerField(item, "maxBytes") ?? 0;
      const actualBytes = nonNegativeIntegerField(item, "actual_bytes") ?? nonNegativeIntegerField(item, "actualBytes") ?? 0;
      const comparator = stringField(item, "comparator") === "<" ? "<" : "<=";
      return {
        kind: "generated-artifact-max-bytes" as const,
        path: stringField(item, "path") ?? "unknown",
        maxBytes,
        actualBytes,
        comparator,
        reason: stringField(item, "reason") ?? "generated artifact violates an explicit task constraint"
      };
    });
}

function normalizeGeneratedArtifactStubSignals(raw: JsonObject): NonNullable<TerminalBenchBridgeVerificationSummary["generatedArtifactStubSignals"]> {
  return jsonObjectArrayField(raw, "generated_artifact_stub_signals")
    .concat(jsonObjectArrayField(raw, "generatedArtifactStubSignals"))
    .map((item) => {
      const contentSha256 = stringField(item, "content_sha256") ?? stringField(item, "contentSha256");
      return {
        path: stringField(item, "path") ?? "unknown",
        ...(contentSha256 !== undefined ? { contentSha256 } : {}),
        reason: stringField(item, "reason") ?? "generated artifact contains placeholder or incomplete implementation signal"
      };
    });
}

function uniqueBridgeGeneratedArtifactStubSignals(
  signals: readonly TerminalBenchBridgeGeneratedArtifactStubSignal[]
): TerminalBenchBridgeGeneratedArtifactStubSignal[] {
  const seen = new Set<string>();
  const unique: TerminalBenchBridgeGeneratedArtifactStubSignal[] = [];
  for (const signal of signals) {
    const key = [
      signal.path,
      signal.contentSha256 ?? "",
      signal.reason
    ].join("\0");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(signal);
  }
  return unique;
}

function bridgeReadOnlyAssetTokens(raw: JsonObject | undefined): string[] {
  if (raw === undefined) {
    return [];
  }
  return uniquePreserveOrder([
    ...stringArrayField(raw, "read_only_asset_tokens"),
    ...stringArrayField(raw, "readOnlyAssetTokens")
  ]);
}

const BRIDGE_ASSET_TOKEN_EVIDENCE_SAMPLE_LIMIT = 20;

function sampleAssetTokens(tokens: readonly string[]): string[] {
  return tokens.slice(0, BRIDGE_ASSET_TOKEN_EVIDENCE_SAMPLE_LIMIT);
}

function normalizeBridgeVerificationAttemptEvidence(raw: JsonObject): JsonObject {
  const evidence: JsonObject = { ...raw };
  capBridgeTokenArrayField(evidence, "read_only_asset_tokens", "read_only_asset_token_count", "read_only_asset_tokens_truncated");
  capBridgeTokenArrayField(evidence, "readOnlyAssetTokens", "readOnlyAssetTokenCount", "readOnlyAssetTokensTruncated");
  capBridgeTokenArrayField(evidence, "asset_grounding_expected_tokens", "asset_grounding_expected_token_count", "asset_grounding_expected_tokens_truncated");
  capBridgeTokenArrayField(evidence, "assetGroundingExpectedTokens", "assetGroundingExpectedTokenCount", "assetGroundingExpectedTokensTruncated");
  capBridgeTokenArrayField(evidence, "asset_grounding_matched_tokens", "asset_grounding_matched_token_count", "asset_grounding_matched_tokens_truncated");
  capBridgeTokenArrayField(evidence, "assetGroundingMatchedTokens", "assetGroundingMatchedTokenCount", "assetGroundingMatchedTokensTruncated");
  return evidence;
}

function capBridgeTokenArrayField(
  raw: JsonObject,
  tokenKey: string,
  countKey: string,
  truncatedKey: string
): void {
  const value = raw[tokenKey];
  if (!Array.isArray(value)) {
    return;
  }
  const tokens = uniquePreserveOrder(value.filter((item): item is string => typeof item === "string"));
  const sample = sampleAssetTokens(tokens);
  raw[tokenKey] = sample;
  if (tokens.length > 0 && nonNegativeIntegerField(raw, countKey) === undefined) {
    raw[countKey] = tokens.length;
  }
  if (tokens.length > sample.length) {
    raw[truncatedKey] = true;
  }
}

function normalizeBridgeExecutedCommand(raw: JsonObject): TerminalBenchBridgeVerificationSummary["executedCommand"] | undefined {
  const commandSha256 = stringField(raw, "command_sha256") ?? stringField(raw, "commandSha256");
  if (commandSha256 === undefined) {
    return undefined;
  }
  const exitCode = numberField(raw, "exit_code") ?? numberField(raw, "exitCode");
  const commandPreview = stringField(raw, "command_preview") ?? stringField(raw, "commandPreview");
  const outputPreview = stringField(raw, "output_preview") ?? stringField(raw, "outputPreview");
  const cwd = stringField(raw, "cwd");
  return {
    commandSha256,
    ...(exitCode !== undefined ? { exitCode } : {}),
    timedOut: booleanField(raw, "timed_out") ?? booleanField(raw, "timedOut") ?? false,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(commandPreview !== undefined ? { commandPreview } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {})
  };
}

function normalizeBridgeVerificationStatus(
  rawStatus: string | undefined,
  passed: boolean,
  missingFields: readonly string[]
): TerminalBenchBridgeVerificationSummary["status"] {
  if (rawStatus === "invalid" || rawStatus === "failed") {
    return rawStatus;
  }
  if (missingFields.length > 0) {
    return "missing";
  }
  if (rawStatus === "passed" || rawStatus === "missing") {
    return rawStatus;
  }
  if (rawStatus === "verified") {
    return "passed";
  }
  return passed ? "passed" : "failed";
}

async function readBridgeMetadata(
  raw: JsonObject,
  runDir: string,
  taskId: string,
  trialName: string,
  omegaBridge: JsonObject | undefined
): Promise<{
  readonly path: string;
  readonly raw: JsonObject;
  readonly codeWorker?: JsonObject;
  readonly result?: JsonObject;
  readonly progress?: JsonObject;
  readonly generatedArtifacts?: readonly TerminalBenchBridgeGeneratedArtifactProofInput[];
  readonly terminalExecCommands?: readonly TerminalBenchBridgeTerminalExecCommand[];
} | undefined> {
  const explicitPath = stringField(raw, "omega_bridge_metadata_path") ?? stringField(raw, "bridge_metadata_path");
  const recordingPath = stringField(raw, "recording_path");
  const candidates = uniquePreserveOrder([
    ...(explicitPath !== undefined ? [path.resolve(runDir, explicitPath)] : []),
    path.join(runDir, `${safePathPart(taskId)}__${safePathPart(trialName)}`, "omega-bridge.meta.json"),
    path.join(runDir, safePathPart(taskId), safePathPart(trialName), "omega-bridge.meta.json"),
    path.join(runDir, safePathPart(trialName), "omega-bridge.meta.json"),
    path.join(runDir, safePathPart(trialName), "agent", "omega-bridge.meta.json"),
    ...(recordingPath !== undefined ? [path.join(path.dirname(path.resolve(runDir, recordingPath)), "omega-bridge.meta.json")] : [])
  ]);
  for (const candidate of candidates) {
    const parsed = await readOptionalTrustedBridgeResult(runDir, candidate);
    if (parsed === undefined) {
      continue;
    }
    const agentDir = path.dirname(candidate);
    const result = await readOptionalTrustedBridgeResult(runDir, path.join(agentDir, "omega-tb-result.json"));
    const progress = bridgeProgressObject(parsed)
      ?? bridgeProgressObject(result)
      ?? await readOptionalTrustedBridgeResult(runDir, path.join(agentDir, "omega-tb-result.json.progress.json"));
    const codeWorker = jsonObjectField(parsed, "code_worker")
      ?? jsonObjectField(parsed, "codeWorker")
      ?? jsonObjectField(result ?? {}, "code_worker")
      ?? jsonObjectField(result ?? {}, "codeWorker")
      ?? jsonObjectField(omegaBridge ?? {}, "code_worker")
      ?? jsonObjectField(omegaBridge ?? {}, "codeWorker");
    const sidecarEvidence = await readBridgeCodeWorkerSidecarEvidence(
      agentDir,
      [parsed, result, omegaBridge, codeWorker],
      terminalBenchOfficialCodeWorkerSessionId(trialName)
    );
    return {
      path: candidate,
      raw: parsed,
      ...(codeWorker !== undefined ? { codeWorker } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(sidecarEvidence.generatedArtifacts.length > 0 ? { generatedArtifacts: sidecarEvidence.generatedArtifacts } : {}),
      ...(sidecarEvidence.terminalExecCommands.length > 0 ? { terminalExecCommands: sidecarEvidence.terminalExecCommands } : {})
    };
  }
  const resultCandidates = uniquePreserveOrder(candidates.map((candidate) =>
    path.basename(candidate) === "omega-tb-result.json"
      ? candidate
      : path.join(path.dirname(candidate), "omega-tb-result.json")
  ));
  for (const candidate of resultCandidates) {
    const result = await readOptionalTrustedBridgeResult(runDir, candidate);
    if (result === undefined) {
      continue;
    }
    const progress = bridgeProgressObject(result)
      ?? await readOptionalTrustedBridgeResult(runDir, `${candidate}.progress.json`);
    const codeWorker = jsonObjectField(result, "code_worker")
      ?? jsonObjectField(result, "codeWorker")
      ?? jsonObjectField(omegaBridge ?? {}, "code_worker")
      ?? jsonObjectField(omegaBridge ?? {}, "codeWorker");
    const sidecarEvidence = await readBridgeCodeWorkerSidecarEvidence(
      path.dirname(candidate),
      [result, omegaBridge, codeWorker],
      terminalBenchOfficialCodeWorkerSessionId(trialName)
    );
    return {
      path: candidate,
      raw: {},
      ...(codeWorker !== undefined ? { codeWorker } : {}),
      result,
      ...(progress !== undefined ? { progress } : {}),
      ...(sidecarEvidence.generatedArtifacts.length > 0 ? { generatedArtifacts: sidecarEvidence.generatedArtifacts } : {}),
      ...(sidecarEvidence.terminalExecCommands.length > 0 ? { terminalExecCommands: sidecarEvidence.terminalExecCommands } : {})
    };
  }
  return undefined;
}

async function readOptionalTrustedBridgeResult(rootDir: string, resultPath: string): Promise<JsonObject | undefined> {
  const content = await readTrustedRegularArtifact(rootDir, resultPath);
  if (content === undefined) {
    return undefined;
  }
  try {
    return parseJsonObject(content, resultPath);
  } catch {
    return undefined;
  }
}

interface BridgeCodeWorkerSidecarEvidence {
  readonly generatedArtifacts: readonly TerminalBenchBridgeGeneratedArtifactProofInput[];
  readonly terminalExecCommands: readonly TerminalBenchBridgeTerminalExecCommand[];
}

interface BridgeCodeWorkerSidecarReference {
  readonly path: string;
  readonly codeWorker: JsonObject;
}

async function readBridgeCodeWorkerSidecarEvidence(
  agentDir: string,
  sources: readonly (JsonObject | undefined)[],
  expectedSessionId: string
): Promise<BridgeCodeWorkerSidecarEvidence> {
  const artifacts: TerminalBenchBridgeGeneratedArtifactProofInput[] = [];
  const terminalExecCommands: TerminalBenchBridgeTerminalExecCommand[] = [];
  const references = uniqueBridgeCodeWorkerSidecarReferences(
    sources.flatMap((source) => bridgeCodeWorkerSidecarReferences(source))
  ).slice(0, BRIDGE_CODE_WORKER_SIDECAR_LIMIT);
  for (const reference of references) {
    const sidecarPath = resolveBridgeSidecarPath(agentDir, reference.path);
    const sidecar = await readOptionalTrustedBridgeResult(agentDir, sidecarPath);
    if (sidecar === undefined) {
      continue;
    }
    if (!codeWorkerSidecarMatchesReference(sidecar, reference.codeWorker, expectedSessionId)) {
      continue;
    }
    artifacts.push(...generatedArtifactsFromCodeWorkerSidecar(sidecar));
    terminalExecCommands.push(...terminalExecCommandsFromCodeWorkerSidecar(sidecar));
  }

  return {
    generatedArtifacts: mergeBridgeGeneratedArtifacts(artifacts).slice(0, BRIDGE_CODE_WORKER_SIDECAR_LIMIT),
    terminalExecCommands
  };
}

function bridgeCodeWorkerSidecarReferences(raw: JsonObject | undefined): BridgeCodeWorkerSidecarReference[] {
  if (raw === undefined) {
    return [];
  }
  const candidates = [
    raw,
    jsonObjectField(raw, "code_worker"),
    jsonObjectField(raw, "codeWorker")
  ];
  return candidates.flatMap((codeWorker) => {
    const out = stringField(codeWorker ?? {}, "out");
    return codeWorker !== undefined && out !== undefined
      ? [{ path: out, codeWorker }]
      : [];
  });
}

function uniqueBridgeCodeWorkerSidecarReferences(
  references: readonly BridgeCodeWorkerSidecarReference[]
): BridgeCodeWorkerSidecarReference[] {
  const seen = new Set<string>();
  return references.filter((reference) => {
    if (seen.has(reference.path)) {
      return false;
    }
    seen.add(reference.path);
    return true;
  });
}

function resolveBridgeSidecarPath(agentDir: string, sidecarPath: string): string {
  return path.isAbsolute(sidecarPath)
    ? path.resolve(sidecarPath)
    : path.resolve(agentDir, sidecarPath);
}

function codeWorkerSidecarMatchesReference(
  sidecar: JsonObject,
  codeWorker: JsonObject,
  expectedSessionId: string
): boolean {
  if (
    stringField(codeWorker, "protocol") !== "omega-code-worker-chat-run/v0" ||
    stringField(sidecar, "protocol") !== "omega-code-worker-chat-run/v0"
  ) {
    return false;
  }
  if (
    stringField(codeWorker, "sessionId") !== expectedSessionId ||
    stringField(sidecar, "sessionId") !== expectedSessionId
  ) {
    return false;
  }
  for (const key of ["runId", "traceId", "sessionId", "agentId", "providerId"] as const) {
    const expected = stringField(codeWorker, key);
    const actual = stringField(sidecar, key);
    if (expected === undefined || actual === undefined || actual !== expected) {
      return false;
    }
  }
  return true;
}

function terminalExecCommandsFromCodeWorkerSidecar(raw: JsonObject): TerminalBenchBridgeTerminalExecCommand[] {
  return terminalBenchTerminalExecCommandsFromToolResults([
    ...jsonObjectArrayField(raw, "toolResults"),
    ...jsonObjectArrayField(raw, "tool_results")
  ]);
}

async function readTrustedRegularArtifact(rootDir: string, candidatePath: string): Promise<string | undefined> {
  const requestedRoot = path.resolve(rootDir);
  const requestedCandidate = path.resolve(candidatePath);
  try {
    const canonicalRoot = await realpath(requestedRoot);
    const relative = pathIsInside(requestedRoot, requestedCandidate)
      ? path.relative(requestedRoot, requestedCandidate)
      : pathIsInside(canonicalRoot, requestedCandidate)
        ? path.relative(canonicalRoot, requestedCandidate)
        : undefined;
    if (relative === undefined) {
      return undefined;
    }
    const expectedCanonicalPath = path.resolve(canonicalRoot, relative);
    const candidateStat = await lstat(requestedCandidate);
    const canonicalCandidate = await realpath(requestedCandidate);
    if (
      candidateStat.isSymbolicLink() ||
      !candidateStat.isFile() ||
      candidateStat.nlink !== 1 ||
      canonicalCandidate !== expectedCanonicalPath
    ) {
      return undefined;
    }
    const handle = await open(requestedCandidate, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const [openedStat, currentStat, currentCanonicalPath] = await Promise.all([
        handle.stat(),
        lstat(requestedCandidate),
        realpath(requestedCandidate)
      ]);
      if (
        !openedStat.isFile() ||
        openedStat.nlink !== 1 ||
        openedStat.dev !== candidateStat.dev ||
        openedStat.ino !== candidateStat.ino ||
        currentStat.isSymbolicLink() ||
        !currentStat.isFile() ||
        currentStat.nlink !== 1 ||
        currentStat.dev !== openedStat.dev ||
        currentStat.ino !== openedStat.ino ||
        currentCanonicalPath !== expectedCanonicalPath
      ) {
        return undefined;
      }
      const content = await handle.readFile({ encoding: "utf8" });
      const [postReadStat, postReadPathStat, postReadCanonicalPath] = await Promise.all([
        handle.stat(),
        lstat(requestedCandidate),
        realpath(requestedCandidate)
      ]);
      if (
        !sameTrustedArtifactFileStats(openedStat, postReadStat) ||
        !sameTrustedArtifactFileStats(openedStat, postReadPathStat) ||
        postReadCanonicalPath !== expectedCanonicalPath
      ) {
        return undefined;
      }
      return content;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

function sameTrustedArtifactFileStats(
  left: {
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
    readonly dev: number;
    readonly ino: number;
    readonly nlink: number;
    readonly mode: number;
    readonly uid: number;
    readonly gid: number;
  },
  right: {
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
    readonly dev: number;
    readonly ino: number;
    readonly nlink: number;
    readonly mode: number;
    readonly uid: number;
    readonly gid: number;
  }
): boolean {
  return left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid;
}

function pathIsInside(rootDir: string, candidatePath: string): boolean {
  const relative = path.relative(rootDir, candidatePath);
  return relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
}

function generatedArtifactsFromCodeWorkerSidecar(
  raw: JsonObject
): TerminalBenchBridgeGeneratedArtifactProofInput[] {
  const artifacts: TerminalBenchBridgeGeneratedArtifactProofInput[] = [];
  for (const result of jsonObjectArrayField(raw, "toolResults")) {
    const name = stringField(result, "name");
    const ok = booleanField(result, "ok");
    const contentPreview = stringField(result, "contentPreview") ?? stringField(result, "content_preview");
    if (ok !== true || contentPreview === undefined) {
      continue;
    }
    if (name === "terminal.read_file") {
      const preview = parseBridgeReadFileContentPreview(contentPreview);
      const pathValue = typeof preview?.path === "string" ? preview.path.trim() : "";
      const content = typeof preview?.content === "string" ? preview.content : undefined;
      const bytes = nonNegativeNumberValue(preview?.bytes)
        ?? (content === undefined ? undefined : Buffer.byteLength(content));
      if (pathValue.length > 0 && content !== undefined && isBridgeGeneratedSourceArtifactPath(pathValue, bytes)) {
        artifacts.push({
          path: pathValue,
          content: content.slice(0, BRIDGE_GENERATED_ARTIFACT_CONTENT_LIMIT),
          ...(bytes !== undefined ? { actualBytes: bytes } : {})
        });
      }
    } else if (name === "terminal.write_file") {
      const preview = parseBridgeContentPreviewJson(contentPreview);
      const pathValue = typeof preview?.path === "string" ? preview.path.trim() : "";
      const content = typeof preview?.content === "string" ? preview.content : undefined;
      const bytes = nonNegativeNumberValue(preview?.bytes)
        ?? (content === undefined ? undefined : Buffer.byteLength(content));
      if (pathValue.length > 0 && isBridgeGeneratedSourceArtifactPath(pathValue, bytes)) {
        artifacts.push({
          path: pathValue,
          ...(content !== undefined ? { content: content.slice(0, BRIDGE_GENERATED_ARTIFACT_CONTENT_LIMIT) } : {}),
          ...(bytes !== undefined ? { actualBytes: bytes } : {})
        });
      }
    }
  }
  return artifacts;
}

function parseBridgeReadFileContentPreview(value: string): JsonObject | undefined {
  const parsed = parseBridgeContentPreviewJson(value);
  if (typeof parsed?.path === "string" && typeof parsed?.content === "string") {
    return parsed;
  }
  const jsonText = bridgeContentPreviewJsonPrefix(value);
  const pathValue = extractJsonStringFieldPrefix(jsonText, "path");
  const content = extractJsonStringFieldPrefix(jsonText, "content");
  if (pathValue === undefined || content === undefined) {
    return undefined;
  }
  return { path: pathValue, content };
}

function parseBridgeContentPreviewJson(value: string): JsonObject | undefined {
  try {
    const parsed = JSON.parse(bridgeContentPreviewJsonPrefix(value));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : undefined;
  } catch {
    return undefined;
  }
}

function bridgeContentPreviewJsonPrefix(value: string): string {
  const trimmed = value.trim();
  const truncationIndex = trimmed.indexOf("\n[omega truncated ");
  return truncationIndex >= 0 ? trimmed.slice(0, truncationIndex) : trimmed;
}

function extractJsonStringFieldPrefix(jsonText: string, fieldName: string): string | undefined {
  const match = new RegExp(`"${escapeRegExp(fieldName)}"\\s*:\\s*"`).exec(jsonText);
  if (match === null) {
    return undefined;
  }
  let raw = "";
  let escaped = false;
  for (let index = match.index + match[0].length; index < jsonText.length; index += 1) {
    const char = jsonText[index];
    if (!escaped && char === "\"") {
      return decodeJsonStringPrefix(raw);
    }
    raw += char;
    if (escaped) {
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    }
  }
  return decodeJsonStringPrefix(raw);
}

function decodeJsonStringPrefix(raw: string): string {
  let candidate = raw;
  for (let trimmed = 0; trimmed <= 8 && candidate.length >= 0; trimmed += 1) {
    try {
      return JSON.parse(`"${candidate}"`);
    } catch {
      candidate = candidate.slice(0, -1);
    }
  }
  return raw.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function nonNegativeNumberValue(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function isBridgeGeneratedSourceArtifactPath(pathValue: string, bytes: number | undefined): boolean {
  const name = path.basename(pathValue).toLowerCase();
  if (name.length === 0 || name === "run-tests.sh" || name === "solution.sh") {
    return false;
  }
  if (bytes !== undefined && bytes > 250000) {
    return false;
  }
  return /\.(?:c|cc|cpp|cxx|h|hpp|py|js|mjs|cjs|ts|tsx|sh|bash|rs|go|java|kt|rb|php|pl|r|lua|sql|html|css|json|yaml|yml|toml|ini|cfg|md|txt)$/i.test(name);
}

function mergeBridgeGeneratedArtifacts(
  artifacts: readonly TerminalBenchBridgeGeneratedArtifactProofInput[]
): TerminalBenchBridgeGeneratedArtifactProofInput[] {
  const byPath = new Map<string, TerminalBenchBridgeGeneratedArtifactProofInput>();
  for (const artifact of artifacts) {
    const pathValue = artifact.path.trim();
    if (pathValue.length === 0) {
      continue;
    }
    const previous = byPath.get(pathValue) ?? { path: pathValue };
    byPath.set(pathValue, {
      ...previous,
      ...artifact,
      path: pathValue,
      ...(artifact.content === undefined && previous.content !== undefined ? { content: previous.content } : {})
    });
  }
  return [...byPath.values()];
}

function augmentBridgeVerificationWithGeneratedArtifacts(
  verification: TerminalBenchBridgeVerificationSummary,
  generatedArtifacts: readonly TerminalBenchBridgeGeneratedArtifactProofInput[]
): TerminalBenchBridgeVerificationSummary {
  if (generatedArtifacts.length === 0) {
    return verification;
  }
  const generatedArtifactStubSignals = uniqueBridgeGeneratedArtifactStubSignals([
    ...(verification.generatedArtifactStubSignals ?? []),
    ...terminalBenchGeneratedArtifactStubSignals(generatedArtifacts)
  ]);
  if (generatedArtifactStubSignals.length === 0) {
    return verification;
  }
  return {
    ...verification,
    status: "missing",
    passed: false,
    missingFields: uniquePreserveOrder([
      ...verification.missingFields,
      "generatedArtifactAdmitsStub"
    ]),
    generatedArtifactStubSignals
  };
}

function summarizeOfficialTrials(
  trials: readonly TerminalBenchOfficialTrialEvidence[],
  rawPassAtK: Readonly<Record<string, number | null>> | undefined,
  integrityViolations: number,
  parityRequired: boolean,
  alphaLaunchRequired: boolean,
  standardAlphaCommandMatches: boolean
): TerminalBenchOfficialRunSummary {
  const resolvedTrials = trials.filter((trial) => trial.isResolved === true).length;
  const unresolvedTrials = trials.length - resolvedTrials;
  const resolvedTaskIds = uniqueSorted(trials.filter((trial) => trial.isResolved === true).map((trial) => trial.taskId));
  const unresolvedTaskIds = uniqueSorted(trials.filter((trial) => trial.isResolved !== true).map((trial) => trial.taskId));
  const passAtK = rawPassAtK ?? computePassAtK(trials);
  const bridgeVerificationCounts = summarizeBridgeVerification(trials);
  const attemptStrategyDiversity = summarizeAttemptStrategyDiversity(trials);
  const agentParity = summarizeAgentParity(trials, parityRequired, alphaLaunchRequired, standardAlphaCommandMatches);
  const runIntegrityViolations = Math.max(
    integrityViolations,
    sum(trials.map((trial) => trial.integrityViolations)) + agentParity.integrityViolations
  );
  const reliabilityAndCost = summarizeReliabilityAndCost(trials);
  return {
    totalTrials: trials.length,
    resolvedTrials,
    unresolvedTrials,
    accuracy: trials.length === 0 ? 0 : resolvedTrials / trials.length,
    passAtK,
    resolvedTaskIds,
    unresolvedTaskIds,
    failureModeCounts: countBy(trials.filter((trial) => trial.isResolved !== true).map((trial) => trial.failureMode)),
    integrityViolations: runIntegrityViolations,
    blockedIntegrityAttempts: sum(trials.map((trial) => trial.blockedIntegrityAttempts ?? 0)),
    agentParityStatus: agentParity.status,
    agentParityTrialCount: agentParity.trialCount,
    agentParityMissingCount: agentParity.missingCount,
    agentParityInvalidCount: agentParity.invalidCount,
    agentParityDistinctFingerprints: agentParity.distinctFingerprints,
    ...(agentParity.expectedAlphaFingerprint !== undefined ? { agentParityExpectedAlphaFingerprint: agentParity.expectedAlphaFingerprint } : {}),
    agentParityExpectedAlphaFingerprintConsistent: agentParity.expectedAlphaFingerprintConsistent,
    agentParityAttemptCount: agentParity.attemptCount,
    agentParityAttemptCountViolations: agentParity.attemptCountViolations,
    agentParityBenchmarkSideExtraViolations: agentParity.benchmarkSideExtraViolations,
    agentParityLaunchMissingCount: agentParity.launchMissingCount,
    agentParityLaunchInvalidCount: agentParity.launchInvalidCount,
    agentParityLaunchMismatchCount: agentParity.launchMismatchCount,
    bridgeVerificationPassed: bridgeVerificationCounts.passed,
    bridgeVerificationFailed: bridgeVerificationCounts.failed,
    bridgeVerificationMissing: bridgeVerificationCounts.missing,
    bridgeVerificationExecutedCommandMatched: bridgeVerificationCounts.executedCommandMatched,
    bridgeVerificationExecutedCommandMissing: bridgeVerificationCounts.executedCommandMissing,
    bridgeVerificationExecutedCommandFailed: bridgeVerificationCounts.executedCommandFailed,
    bridgeVerificationFutureIntentFinalAnswers: bridgeVerificationCounts.futureIntentFinalAnswers,
    bridgeVerificationGeneratedArtifactStubs: bridgeVerificationCounts.generatedArtifactStubs,
    bridgeVerificationGeneratedArtifactStubTrials: bridgeVerificationCounts.generatedArtifactStubTrials,
    bridgeVerificationAttemptCount: bridgeVerificationCounts.attemptCount,
    bridgeVerificationRetriedTrials: bridgeVerificationCounts.retriedTrials,
    bridgeVerificationRepairSucceeded: bridgeVerificationCounts.repairSucceeded,
    bridgeVerificationRepairFailed: bridgeVerificationCounts.repairFailed,
    bridgeVerificationRetryPolicyTrials: bridgeVerificationCounts.retryPolicyTrials,
    bridgeVerificationRetryPolicyPlanCount: bridgeVerificationCounts.retryPolicyPlanCount,
    bridgeVerificationRetryPolicyRetriesUsed: bridgeVerificationCounts.retryPolicyRetriesUsed,
    bridgeVerificationRetryPolicyExhausted: bridgeVerificationCounts.retryPolicyExhausted,
    bridgeVerificationRetryPolicyIntegrityBlocked: bridgeVerificationCounts.retryPolicyIntegrityBlocked,
    bridgeVerificationRetryPolicyZeroBudgetBlocked: bridgeVerificationCounts.retryPolicyZeroBudgetBlocked,
    bridgeVerificationRetryFocusCounts: bridgeVerificationCounts.retryFocusCounts,
    bridgeVerificationRetryStoppedReasonCounts: bridgeVerificationCounts.retryStoppedReasonCounts,
    bridgeVerificationAssetGroundingExpectedTrials: bridgeVerificationCounts.assetGroundingExpectedTrials,
    bridgeVerificationAssetGroundingMatchedTrials: bridgeVerificationCounts.assetGroundingMatchedTrials,
    bridgeVerificationAssetGroundingMissingTrials: bridgeVerificationCounts.assetGroundingMissingTrials,
    bridgeVerificationAssetGroundingExpectedTokens: bridgeVerificationCounts.assetGroundingExpectedTokens,
    bridgeVerificationAssetGroundingMatchedTokens: bridgeVerificationCounts.assetGroundingMatchedTokens,
    bridgeVerificationAssetGroundingMissingTokens: bridgeVerificationCounts.assetGroundingMissingTokens,
    bridgeProgressTrials: bridgeVerificationCounts.progressTrials,
    bridgeProgressProcessRetries: bridgeVerificationCounts.progressProcessRetries,
    bridgeProgressAttemptTimeouts: bridgeVerificationCounts.progressAttemptTimeouts,
    bridgeProgressBridgeRetries: bridgeVerificationCounts.progressBridgeRetries,
    bridgeProgressDone: bridgeVerificationCounts.progressDone,
    bridgeProgressFailed: bridgeVerificationCounts.progressFailed,
    bridgeAssetGroundingPreflightTrials: bridgeVerificationCounts.assetGroundingPreflightTrials,
    bridgeAssetGroundingPreflightCount: bridgeVerificationCounts.assetGroundingPreflightCount,
    bridgeAssetGroundingPreflightSucceeded: bridgeVerificationCounts.assetGroundingPreflightSucceeded,
    bridgeAssetGroundingPreflightFailed: bridgeVerificationCounts.assetGroundingPreflightFailed,
    attemptStrategyCounts: attemptStrategyDiversity.counts,
    attemptStrategyDistinctCount: attemptStrategyDiversity.distinctCount,
    attemptStrategyMissingTrials: attemptStrategyDiversity.missingTrials,
    attemptStrategyPassAt5Tasks: attemptStrategyDiversity.passAt5Tasks,
    attemptStrategyDiversePassAt5Tasks: attemptStrategyDiversity.diversePassAt5Tasks,
    attemptStrategyCollapsedPassAt5Tasks: attemptStrategyDiversity.collapsedPassAt5Tasks,
    totalInputTokens: sum(trials.map((trial) => trial.totalInputTokens ?? 0)),
    totalOutputTokens: sum(trials.map((trial) => trial.totalOutputTokens ?? 0)),
    ...(reliabilityAndCost ? { reliabilityAndCost } : {}),
    benchmarkPrivate: true
  };
}

function summarizeAgentParity(
  trials: readonly TerminalBenchOfficialTrialEvidence[],
  required: boolean,
  alphaLaunchRequired: boolean,
  standardAlphaCommandMatches: boolean
): {
  readonly status: TerminalBenchOfficialAgentParityStatus;
  readonly trialCount: number;
  readonly missingCount: number;
  readonly invalidCount: number;
  readonly distinctFingerprints: readonly string[];
  readonly expectedAlphaFingerprint?: string;
  readonly expectedAlphaFingerprintConsistent: boolean;
  readonly attemptCount: number;
  readonly attemptCountViolations: number;
  readonly benchmarkSideExtraViolations: number;
  readonly launchMissingCount: number;
  readonly launchInvalidCount: number;
  readonly launchMismatchCount: number;
  readonly integrityViolations: number;
} {
  const receipts = trials.flatMap((trial) => trial.agentParity === undefined ? [] : [trial.agentParity]);
  const modes = trials.flatMap((trial) => trial.parityMode === undefined ? [] : [trial.parityMode]);
  const distinctFingerprints = uniqueSorted(receipts.map((receipt) => receipt.sharedFingerprint));
  const expectedAlphaFingerprint = receipts[0]?.sharedFingerprint;
  const expectedAlphaFingerprintConsistent = receipts.length > 0 && distinctFingerprints.length === 1;
  const missingCount = required
    ? trials.filter((trial) => trial.agentParityStatus !== "present" && trial.agentParityStatus !== "invalid").length
    : 0;
  const invalidCount = required ? trials.filter((trial) => trial.agentParityStatus === "invalid").length : 0;
  const attemptCountViolations = required
    ? trials.filter((trial) => trial.parityMode?.attemptCount !== 1).length
    : 0;
  const benchmarkSideExtraViolations = required
    ? trials.reduce((count, trial) => count + Number(
      trial.parityMode === undefined || Object.values(trial.parityMode.benchmarkSide).some(Boolean)
    ), 0)
    : 0;
  const profileViolations = required
    ? trials.filter((trial) => trial.agentParity?.profileId !== "alpha-parity-v1" || trial.parityMode?.profileId !== "alpha-parity-v1").length
    : 0;
  const launchMissingCount = alphaLaunchRequired
    ? trials.filter((trial) =>
      !isFinalizedOfficialGraderHandoffEvidence(trial.agentParity) &&
      (trial.alphaParityLaunchStatus === undefined || trial.alphaParityLaunchStatus === "missing")
    ).length
    : 0;
  const launchInvalidCount = alphaLaunchRequired
    ? trials.filter((trial) => trial.alphaParityLaunchStatus === "invalid").length
    : 0;
  const launchMismatchCount = alphaLaunchRequired
    ? trials.reduce((count, trial) => count + Number(
      trial.alphaParityLaunch !== undefined && (
        trial.agentParity === undefined ||
        trial.alphaParityLaunch.sharedFingerprint !== trial.agentParity.sharedFingerprint ||
        trial.alphaParityLaunch.profileId !== trial.agentParity.profileId ||
        trial.alphaParityLaunch.receiptProtocol !== trial.agentParity.protocol ||
        trial.alphaParityLaunch.executionMode.bridge !== trial.agentParity.executionMode.bridge ||
        trial.alphaParityLaunch.executionMode.relay !== trial.agentParity.executionMode.relay ||
        trial.alphaParityLaunch.executionMode.replay !== trial.agentParity.executionMode.replay
      )
    ), 0) + Number(!standardAlphaCommandMatches)
    : 0;
  const receiptViolations = required ? missingCount + invalidCount : 0;
  const fingerprintViolations = required && (!expectedAlphaFingerprintConsistent || distinctFingerprints.length !== 1) ? 1 : 0;
  const integrityViolations = receiptViolations + profileViolations + fingerprintViolations + attemptCountViolations + benchmarkSideExtraViolations + launchMissingCount + launchInvalidCount + launchMismatchCount;
  return {
    status: required ? integrityViolations === 0 ? "passed" : "failed" : "not_requested",
    trialCount: receipts.length,
    missingCount,
    invalidCount,
    distinctFingerprints,
    ...(expectedAlphaFingerprint !== undefined ? { expectedAlphaFingerprint } : {}),
    expectedAlphaFingerprintConsistent,
    attemptCount: sum(modes.map((mode) => mode.attemptCount)),
    attemptCountViolations,
    benchmarkSideExtraViolations,
    launchMissingCount,
    launchInvalidCount,
    launchMismatchCount,
    integrityViolations
  };
}

function isFinalizedOfficialGraderHandoffEvidence(
  receipt: TerminalBenchOfficialAgentParityReceiptEvidence | undefined
): boolean {
  return (receipt?.protocol as string | undefined) === ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_V1;
}

function manifestRequiresAgentParity(manifest: TerminalBenchOfficialRunManifest | undefined): boolean {
  return manifest?.agentKwargs?.some((entry) => /^omega_agent_parity\s*=\s*1\s*$/.test(entry)) === true;
}

function manifestRequiresStandardAlphaParityLaunch(manifest: TerminalBenchOfficialRunManifest | undefined): boolean {
  return manifestRequiresAgentParity(manifest) &&
    manifest?.runner === "harbor" &&
    manifest.agentImportPath === "omega_tb_agent:OmegaTerminalBenchAgent";
}

function manifestStandardAlphaCommandMatches(manifest: TerminalBenchOfficialRunManifest | undefined): boolean {
  if (!manifestRequiresStandardAlphaParityLaunch(manifest)) return true;
  const command = manifest!.command;
  return sameStrings(command, [manifest!.executable, ...manifest!.args]) &&
    optionValue(command, "--agent-import-path") === "omega_tb_agent:OmegaTerminalBenchAgent" &&
    optionValues(command, "--agent-kwarg").filter((value) => /^omega_agent_parity\s*=\s*1\s*$/.test(value)).length === 1 &&
    manifest!.agentKwargs?.filter((value) => /^omega_agent_parity\s*=\s*1\s*$/.test(value)).length === 1 &&
    alphaLaunchRetryControlsAreDisabled(optionValues(command, "--agent-kwarg")) &&
    alphaLaunchRetryControlsAreDisabled(manifest!.agentKwargs ?? []);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function alphaLaunchRetryControlsAreDisabled(agentKwargs: readonly string[]): boolean {
  const prohibited = new Set([
    "omega_code_worker_process_retry_count",
    "omega_verification_retry_count",
    "omega_proof_finalization_count",
    "omega_timeout_recovery_max_turns"
  ]);
  return agentKwargs.every((entry) => {
    const separator = entry.indexOf("=");
    if (separator < 1 || !prohibited.has(entry.slice(0, separator).trim())) return true;
    return entry.slice(separator + 1).trim() === "0";
  });
}

function optionValue(command: readonly string[], option: string): string | undefined {
  const index = command.indexOf(option);
  return index < 0 ? undefined : command[index + 1];
}

function optionValues(command: readonly string[], option: string): readonly string[] {
  return command.flatMap((value, index) => value === option && command[index + 1] !== undefined ? [command[index + 1]!] : []);
}

function summarizeAttemptStrategyDiversity(trials: readonly TerminalBenchOfficialTrialEvidence[]): {
  readonly counts: Readonly<Record<string, number>>;
  readonly distinctCount: number;
  readonly missingTrials: number;
  readonly passAt5Tasks: number;
  readonly diversePassAt5Tasks: number;
  readonly collapsedPassAt5Tasks: number;
} {
  const strategies = trials
    .map((trial) => trial.attemptStrategy)
    .filter((strategy): strategy is string => strategy !== undefined);
  const groups = new Map<string, TerminalBenchOfficialTrialEvidence[]>();
  for (const trial of trials) {
    groups.set(trial.taskId, [...(groups.get(trial.taskId) ?? []), trial]);
  }
  let passAt5Tasks = 0;
  let diversePassAt5Tasks = 0;
  let collapsedPassAt5Tasks = 0;
  for (const taskTrials of groups.values()) {
    if (taskTrials.length < 5) {
      continue;
    }
    passAt5Tasks += 1;
    const taskStrategies = taskTrials
      .map((trial) => trial.attemptStrategy)
      .filter((strategy): strategy is string => strategy !== undefined);
    const distinctStrategies = uniquePreserveOrder(taskStrategies);
    if (taskStrategies.length === taskTrials.length && distinctStrategies.length >= 5) {
      diversePassAt5Tasks += 1;
    } else {
      collapsedPassAt5Tasks += 1;
    }
  }
  return {
    counts: countBy(strategies),
    distinctCount: uniquePreserveOrder(strategies).length,
    missingTrials: trials.length - strategies.length,
    passAt5Tasks,
    diversePassAt5Tasks,
    collapsedPassAt5Tasks
  };
}

function summarizeBridgeVerification(trials: readonly TerminalBenchOfficialTrialEvidence[]): {
  readonly passed: number;
  readonly failed: number;
  readonly missing: number;
  readonly executedCommandMatched: number;
  readonly executedCommandMissing: number;
  readonly executedCommandFailed: number;
  readonly futureIntentFinalAnswers: number;
  readonly generatedArtifactStubs: number;
  readonly generatedArtifactStubTrials: number;
  readonly attemptCount: number;
  readonly retriedTrials: number;
  readonly repairSucceeded: number;
  readonly repairFailed: number;
  readonly retryPolicyTrials: number;
  readonly retryPolicyPlanCount: number;
  readonly retryPolicyRetriesUsed: number;
  readonly retryPolicyExhausted: number;
  readonly retryPolicyIntegrityBlocked: number;
  readonly retryPolicyZeroBudgetBlocked: number;
  readonly retryFocusCounts: Readonly<Record<string, number>>;
  readonly retryStoppedReasonCounts: Readonly<Record<string, number>>;
  readonly assetGroundingExpectedTrials: number;
  readonly assetGroundingMatchedTrials: number;
  readonly assetGroundingMissingTrials: number;
  readonly assetGroundingExpectedTokens: number;
  readonly assetGroundingMatchedTokens: number;
  readonly assetGroundingMissingTokens: number;
  readonly progressTrials: number;
  readonly progressProcessRetries: number;
  readonly progressAttemptTimeouts: number;
  readonly progressBridgeRetries: number;
  readonly progressDone: number;
  readonly progressFailed: number;
  readonly assetGroundingPreflightTrials: number;
  readonly assetGroundingPreflightCount: number;
  readonly assetGroundingPreflightSucceeded: number;
  readonly assetGroundingPreflightFailed: number;
} {
  let passed = 0;
  let failed = 0;
  let missing = 0;
  let executedCommandMatched = 0;
  let executedCommandMissing = 0;
  let executedCommandFailed = 0;
  let futureIntentFinalAnswers = 0;
  let generatedArtifactStubs = 0;
  let generatedArtifactStubTrials = 0;
  let attemptCount = 0;
  let retriedTrials = 0;
  let repairSucceeded = 0;
  let repairFailed = 0;
  let retryPolicyTrials = 0;
  let retryPolicyPlanCount = 0;
  let retryPolicyRetriesUsed = 0;
  let retryPolicyExhausted = 0;
  let retryPolicyIntegrityBlocked = 0;
  let retryPolicyZeroBudgetBlocked = 0;
  let assetGroundingExpectedTrials = 0;
  let assetGroundingMatchedTrials = 0;
  let assetGroundingMissingTrials = 0;
  let assetGroundingExpectedTokens = 0;
  let assetGroundingMatchedTokens = 0;
  let assetGroundingMissingTokens = 0;
  let progressTrials = 0;
  let progressProcessRetries = 0;
  let progressAttemptTimeouts = 0;
  let progressBridgeRetries = 0;
  let progressDone = 0;
  let progressFailed = 0;
  let assetGroundingPreflightTrials = 0;
  let assetGroundingPreflightCount = 0;
  let assetGroundingPreflightSucceeded = 0;
  let assetGroundingPreflightFailed = 0;
  const retryFocuses: string[] = [];
  const retryStoppedReasons: string[] = [];
  for (const trial of trials) {
    const verification = trial.bridgeVerification;
    const retryPolicy = trial.bridgeVerificationRetryPolicy;
    const progress = trial.bridgeProgress;
    const preflights = trial.bridgeAssetGroundingPreflights ?? [];
    if (preflights.length > 0) {
      assetGroundingPreflightTrials += 1;
      assetGroundingPreflightCount += preflights.length;
      for (const preflight of preflights) {
        if (!preflight.timedOut && preflight.exitCode === 0) {
          assetGroundingPreflightSucceeded += 1;
        } else {
          assetGroundingPreflightFailed += 1;
        }
      }
    }
    if (progress !== undefined) {
      progressTrials += 1;
      progressProcessRetries += progress.processRetries;
      progressAttemptTimeouts += progress.attemptTimeouts;
      progressBridgeRetries += progress.bridgeRetries;
      progressDone += progress.bridgeDone ? 1 : 0;
      progressFailed += progress.bridgeFailed ? 1 : 0;
    }
    if (retryPolicy !== undefined) {
      retryPolicyTrials += 1;
      retryPolicyPlanCount += retryPolicy.planCount;
      retryPolicyRetriesUsed += retryPolicy.retriesUsed;
      retryPolicyExhausted += retryPolicy.retryExhausted ? 1 : 0;
      retryPolicyIntegrityBlocked += retryPolicy.retryIntegrityBlocked ? 1 : 0;
      retryPolicyZeroBudgetBlocked += retryPolicy.retryZeroBudgetBlocked ? 1 : 0;
      retryFocuses.push(...Object.entries(retryPolicy.focusCounts).flatMap(([focus, count]) => Array(Math.max(0, Math.floor(count))).fill(focus)));
      retryStoppedReasons.push(...Object.entries(retryPolicy.stoppedReasonCounts).flatMap(([reason, count]) => Array(Math.max(0, Math.floor(count))).fill(reason)));
    }
    if ((verification?.missingFields ?? []).includes("futureIntentFinalAnswer")) {
      futureIntentFinalAnswers += 1;
    }
    const {
      expectedTokens: expectedAssetTokenCount,
      matchedTokens: matchedAssetTokenCount,
      missingTokens: missingAssetTokenCount
    } = terminalBenchBridgeVerificationAssetGroundingCounts(verification);
    if (expectedAssetTokenCount > 0) {
      assetGroundingExpectedTrials += 1;
      assetGroundingExpectedTokens += expectedAssetTokenCount;
      if (matchedAssetTokenCount > 0) {
        assetGroundingMatchedTrials += 1;
      }
      if (missingAssetTokenCount > 0) {
        assetGroundingMissingTrials += 1;
        assetGroundingMissingTokens += missingAssetTokenCount;
      }
    } else if (matchedAssetTokenCount > 0) {
      assetGroundingMatchedTrials += 1;
    }
    assetGroundingMatchedTokens += matchedAssetTokenCount;
    const stubSignals = verification?.generatedArtifactStubSignals ?? [];
    const attempts = verification?.attempts ?? [];
    const finalGeneratedArtifactStubCount = bridgeVerificationMissingFieldsAdmitGeneratedStub(verification?.missingFields ?? []) ? 1 : 0;
    const attemptGeneratedArtifactStubCount = bridgeVerificationAttemptGeneratedArtifactStubCount(attempts);
    if (stubSignals.length > 0 || finalGeneratedArtifactStubCount > 0 || attemptGeneratedArtifactStubCount > 0) {
      generatedArtifactStubTrials += 1;
      generatedArtifactStubs += Math.max(stubSignals.length, finalGeneratedArtifactStubCount, attemptGeneratedArtifactStubCount);
    }
    attemptCount += attempts.length;
    if (attempts.length > 1) {
      retriedTrials += 1;
      const hadFailedInitialAttempt = attempts.slice(0, -1).some((attempt) =>
        booleanField(attempt, "verificationPassed") === false ||
        stringField(attempt, "verificationStatus") !== "passed"
      );
      if (hadFailedInitialAttempt && verification?.passed === true) {
        repairSucceeded += 1;
      } else if (verification?.passed !== true) {
        repairFailed += 1;
      }
    }
    if (verification === undefined || verification.status === "missing") {
      missing += 1;
    } else if (verification.passed) {
      passed += 1;
      if (verification.executedCommand !== undefined) {
        executedCommandMatched += 1;
      } else {
        executedCommandMissing += 1;
      }
    } else {
      failed += 1;
      if (verification.executedCommand !== undefined) {
        executedCommandFailed += 1;
      }
    }
  }
  return {
    passed,
    failed,
    missing,
    executedCommandMatched,
    executedCommandMissing,
    executedCommandFailed,
    futureIntentFinalAnswers,
    generatedArtifactStubs,
    generatedArtifactStubTrials,
    attemptCount,
    retriedTrials,
    repairSucceeded,
    repairFailed,
    retryPolicyTrials,
    retryPolicyPlanCount,
    retryPolicyRetriesUsed,
    retryPolicyExhausted,
    retryPolicyIntegrityBlocked,
    retryPolicyZeroBudgetBlocked,
    retryFocusCounts: countBy(retryFocuses),
    retryStoppedReasonCounts: countBy(retryStoppedReasons),
    assetGroundingExpectedTrials,
    assetGroundingMatchedTrials,
    assetGroundingMissingTrials,
    assetGroundingExpectedTokens,
    assetGroundingMatchedTokens,
    assetGroundingMissingTokens,
    progressTrials,
    progressProcessRetries,
    progressAttemptTimeouts,
    progressBridgeRetries,
    progressDone,
    progressFailed,
    assetGroundingPreflightTrials,
    assetGroundingPreflightCount,
    assetGroundingPreflightSucceeded,
    assetGroundingPreflightFailed
  };
}

function bridgeVerificationAttemptGeneratedArtifactStubCount(attempts: readonly JsonObject[]): number {
  let count = 0;
  for (const attempt of attempts) {
    const missingFields = [
      ...stringArrayField(attempt, "missing_fields"),
      ...stringArrayField(attempt, "missingFields")
    ];
    const stubSignals = normalizeGeneratedArtifactStubSignals(attempt);
    if (stubSignals.length > 0) {
      count += stubSignals.length;
    } else if (bridgeVerificationMissingFieldsAdmitGeneratedStub(missingFields)) {
      count += 1;
    }
  }
  return count;
}

function bridgeVerificationMissingFieldsAdmitGeneratedStub(missingFields: readonly string[]): boolean {
  return missingFields.includes("generatedArtifactAdmitsStub") ||
    missingFields.includes("notStubReasonAdmitsStub");
}

function computePassAtK(trials: readonly TerminalBenchOfficialTrialEvidence[]): Readonly<Record<string, number | null>> {
  const taskCounts = new Map<string, number[]>();
  for (const trial of trials) {
    const counts = taskCounts.get(trial.taskId) ?? [];
    counts.push(trial.isResolved === true ? 1 : 0);
    taskCounts.set(trial.taskId, counts);
  }
  if (taskCounts.size === 0) {
    return {};
  }
  const minAttempts = Math.min(...Array.from(taskCounts.values()).map((values) => values.length));
  const kValues = new Set<number>();
  for (let power = 1; 2 ** power <= minAttempts; power += 1) {
    kValues.add(2 ** power);
  }
  if (minAttempts >= 5) {
    kValues.add(5);
  }
  if (minAttempts >= 10) {
    kValues.add(10);
  }
  const result: Record<string, number | null> = {};
  for (const k of Array.from(kValues).sort((left, right) => left - right)) {
    const scores = Array.from(taskCounts.values()).filter((values) => values.length >= k).map((values) => passAtKEstimator(values.length, sum(values), k));
    result[String(k)] = scores.length === 0 ? null : sum(scores) / scores.length;
  }
  return result;
}

function passAtKEstimator(n: number, c: number, k: number): number {
  if (n - c < k) {
    return 1;
  }
  let product = 1;
  for (let item = n - c + 1; item <= n; item += 1) {
    product *= 1 - k / item;
  }
  return 1 - product;
}

function parserStatusCounts(value: unknown): Readonly<Record<string, number>> {
  if (value === null || value === undefined) {
    return {};
  }
  const object = asJsonObject(value, "parser_results");
  return countBy(Object.values(object).map((item) => String(item)));
}

function readPassAtK(raw: JsonObject): Readonly<Record<string, number | null>> | undefined {
  const value = raw.pass_at_k ?? raw.passAtK;
  if (value === undefined || value === null) {
    return undefined;
  }
  const object = asJsonObject(value, "pass_at_k");
  const entries: Array<[string, number | null]> = [];
  for (const [key, item] of Object.entries(object)) {
    if (item === null) {
      entries.push([key, null]);
    } else if (typeof item === "number" && Number.isFinite(item)) {
      entries.push([key, item]);
    }
  }
  return Object.fromEntries(entries);
}

function parseJsonObject(content: string, filePath: string): JsonObject {
  return asJsonObject(JSON.parse(content) as unknown, filePath);
}

function asJsonObject(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected object at ${label}.`);
  }
  return value as JsonObject;
}

function stringField(raw: JsonObject, key: string): string | undefined {
  const value = raw[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function booleanField(raw: JsonObject, key: string): boolean | undefined {
  const value = raw[key];
  return typeof value === "boolean" ? value : undefined;
}

function booleanOrNullField(raw: JsonObject, key: string): boolean | null {
  const value = raw[key];
  return typeof value === "boolean" ? value : null;
}

function numberField(raw: JsonObject, key: string): number | undefined {
  const value = raw[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeIntegerField(raw: JsonObject, key: string): number | undefined {
  const value = numberField(raw, key);
  return value === undefined ? undefined : Math.max(0, Math.floor(value));
}

function integerField(raw: JsonObject, key: string): number | undefined {
  const value = numberField(raw, key);
  return value === undefined ? undefined : Math.trunc(value);
}

function nonNegativeIntegerLikeField(raw: JsonObject, key: string): number | undefined {
  const numeric = nonNegativeIntegerField(raw, key);
  if (numeric !== undefined) {
    return numeric;
  }
  const value = raw[key];
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Math.max(0, Math.floor(Number(value.trim())));
  }
  return undefined;
}

function stringArrayField(raw: JsonObject, key: string): string[] {
  const value = raw[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function jsonObjectArrayField(raw: JsonObject, key: string): JsonObject[] {
  const value = raw[key];
  return Array.isArray(value) ? value.filter((item): item is JsonObject => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
}

function jsonObjectField(raw: JsonObject, key: string): JsonObject | undefined {
  const value = raw[key];
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function firstJsonObjectValue(values: readonly (JsonObject | undefined)[]): JsonObject | undefined {
  return values.find((value): value is JsonObject => value !== undefined);
}

function firstNumberValue(values: readonly (number | undefined)[]): number | undefined {
  return values.find((value): value is number => value !== undefined);
}

function firstStringValue(values: readonly (string | undefined)[]): string | undefined {
  return values.find((value): value is string => value !== undefined);
}

function countBy(values: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort();
}

function uniquePreserveOrder(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function maxNumber(values: readonly number[]): number {
  return values.length === 0 ? 0 : Math.max(...values);
}

function truncateText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}...[truncated]`;
}

function hashStrings(values: readonly string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
      .join(",")}}`;
  }
  throw new Error("Evidence payload contains a non-JSON value.");
}

function evidencePayloadForId(evidence: Omit<TerminalBenchOfficialRunEvidence, "id">): Omit<TerminalBenchOfficialRunEvidence, "id" | "importedAt"> {
  // import time is envelope metadata, not normalized imported artifact content.
  const { importedAt: _importedAt, ...payload } = evidence;
  return payload;
}

function safePathPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_");
}
