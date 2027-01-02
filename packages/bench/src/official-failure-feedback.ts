import { createHash } from "node:crypto";
import { nowIso, type JsonObject, type JsonValue } from "@omega/core";
import type {
  TerminalBenchBridgeGeneratedArtifactStubSignal,
  TerminalBenchBridgeVerificationRetryPolicyEvidence,
  TerminalBenchBridgeVerificationStatus,
  TerminalBenchFailureCategory,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialTrialEvidence
} from "./types.js";
import {
  isPrivateOmegaProbeVerificationCommand,
  terminalBenchBridgeVerificationAssetGroundingCounts
} from "./bridge-verification.js";

export const OMEGA_TERMINAL_BENCH_OFFICIAL_FAILURE_FEEDBACK_PROTOCOL =
  "omega-terminal-bench-official-failure-feedback/v0" as const;

export type TerminalBenchOfficialFailureFeedbackReason =
  | "unresolved_official_trial"
  | "unknown_resolution_trial"
  | "bridge_process_failed"
  | "bridge_progress_attempt_timeout"
  | "bridge_container_setup_failure"
  | "bridge_verification_missing"
  | "bridge_verification_failed"
  | "bridge_executed_command_missing"
  | "bridge_executed_command_failed"
  | "private_probe_verification_gap"
  | "local_verifier_overfit"
  | "future_intent_final_answer"
  | "asset_grounding_gap"
  | "generated_artifact_stub"
  | "task_constraint_violation"
  | "integrity_violation"
  | "bridge_retry_exhausted"
  | "bridge_retry_integrity_blocked"
  | "bridge_retry_zero_budget"
  | "bridge_retry_last_command_failure"
  | "bridge_retry_semantic_verifier_failure"
  | "bridge_retry_dependency_interpreter_mismatch";

export type TerminalBenchOfficialFailureFeedbackSeverity = "info" | "warning" | "critical";
export type TerminalBenchOfficialFailureFeedbackExecutedCommandStatus = "matched" | "missing" | "failed" | "unknown";

export interface TerminalBenchOfficialFailureFeedbackRetryPolicySignal {
  readonly retriesUsed: number;
  readonly planCount: number;
  readonly retryExhausted: boolean;
  readonly retryIntegrityBlocked: boolean;
  readonly retryZeroBudgetBlocked: boolean;
  readonly focusCounts: Readonly<Record<string, number>>;
  readonly stoppedReasonCounts: Readonly<Record<string, number>>;
}

export interface TerminalBenchOfficialFailureFeedbackBridgeProgressSignal {
  readonly eventCount: number;
  readonly lastStage?: string;
  readonly processRetries: number;
  readonly attemptTimeouts: number;
  readonly bridgeRetries: number;
  readonly bridgeDone: boolean;
  readonly bridgeFailed: boolean;
}

export interface TerminalBenchOfficialFailureFeedbackAssetGroundingSignal {
  readonly expectedTokens: number;
  readonly matchedTokens: number;
  readonly missingTokens: number;
}

export interface TerminalBenchOfficialFailureFeedbackAssetGroundingPreflightSignal {
  readonly count: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly assetTokens: readonly string[];
}

export interface TerminalBenchOfficialFailureFeedbackTrialSignal {
  readonly signalId: string;
  readonly taskId: string;
  readonly trialName: string;
  readonly failureMode: string;
  readonly isResolved: boolean | null;
  readonly category: TerminalBenchFailureCategory;
  readonly severity: TerminalBenchOfficialFailureFeedbackSeverity;
  readonly reasons: readonly TerminalBenchOfficialFailureFeedbackReason[];
  readonly bridgeVerificationStatus?: TerminalBenchBridgeVerificationStatus | "absent";
  readonly bridgeMissingFields: readonly string[];
  readonly bridgeExecutedCommandStatus: TerminalBenchOfficialFailureFeedbackExecutedCommandStatus;
  readonly bridgeRetryPolicy?: TerminalBenchOfficialFailureFeedbackRetryPolicySignal;
  readonly bridgeProgress?: TerminalBenchOfficialFailureFeedbackBridgeProgressSignal;
  readonly bridgeAssetGrounding?: TerminalBenchOfficialFailureFeedbackAssetGroundingSignal;
  readonly bridgeAssetGroundingPreflight?: TerminalBenchOfficialFailureFeedbackAssetGroundingPreflightSignal;
  readonly generatedArtifactStubSignals?: readonly TerminalBenchBridgeGeneratedArtifactStubSignal[];
  readonly taskConstraintViolations?: readonly JsonObject[];
  readonly integrityViolations: number;
  readonly strategyIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly lesson: string;
  readonly promotionAllowed: false;
  readonly reviewRequired: true;
  readonly suggestedScope: "task-workspace" | "procedural-review";
  readonly blockedPromotionTags: readonly string[];
}

export interface TerminalBenchOfficialFailureFeedbackSummary {
  readonly officialRuns: number;
  readonly totalTrials: number;
  readonly signalTrials: number;
  readonly unresolvedOfficialTrials: number;
  readonly failedOfficialTrials: number;
  readonly unknownResolutionTrials: number;
  readonly bridgeProcessFailures: number;
  readonly bridgeContainerSetupFailures?: number;
  readonly bridgeVerificationMissing: number;
  readonly bridgeVerificationFailed: number;
  readonly bridgeExecutedCommandMissing: number;
  readonly bridgeExecutedCommandFailed: number;
  readonly bridgePrivateProbeVerificationGaps?: number;
  readonly localVerifierOverfitTrials?: number;
  readonly futureIntentFinalAnswers: number;
  readonly bridgeAssetGroundingExpectedTrials?: number;
  readonly bridgeAssetGroundingMatchedTrials?: number;
  readonly bridgeAssetGroundingMissingTrials?: number;
  readonly bridgeAssetGroundingExpectedTokens?: number;
  readonly bridgeAssetGroundingMatchedTokens?: number;
  readonly bridgeAssetGroundingMissingTokens?: number;
  readonly generatedArtifactStubs: number;
  readonly taskConstraintViolations?: number;
  readonly bridgeRetryPolicyTrials: number;
  readonly bridgeRetryPolicyRetriesUsed: number;
  readonly bridgeRetryPolicyExhausted: number;
  readonly bridgeRetryPolicyIntegrityBlocked: number;
  readonly bridgeRetryPolicyZeroBudgetBlocked: number;
  readonly bridgeRetryLastCommandFailures: number;
  readonly bridgeRetrySemanticVerifierFailures?: number;
  readonly bridgeRetryDependencyInterpreterMismatches?: number;
  readonly bridgeProgressTrials?: number;
  readonly bridgeProgressProcessRetries?: number;
  readonly bridgeProgressAttemptTimeouts?: number;
  readonly bridgeProgressBridgeRetries?: number;
  readonly bridgeProgressDone?: number;
  readonly bridgeProgressFailed?: number;
  readonly bridgeAssetGroundingPreflightTrials?: number;
  readonly bridgeAssetGroundingPreflightCount?: number;
  readonly bridgeAssetGroundingPreflightSucceeded?: number;
  readonly bridgeAssetGroundingPreflightFailed?: number;
  readonly integrityViolations: number;
  readonly failureCategoryCounts: Readonly<Record<TerminalBenchFailureCategory, number>>;
}

export interface TerminalBenchOfficialFailureFeedbackRepairCommand {
  readonly taskId: string;
  readonly trialName: string;
  readonly repairRunId: string;
  readonly repair: readonly string[];
  readonly harborRepairProof: readonly string[];
}

export interface TerminalBenchOfficialFailureFeedbackCommands {
  readonly attemptFeedback: readonly string[];
  readonly repairs: readonly TerminalBenchOfficialFailureFeedbackRepairCommand[];
}

export interface TerminalBenchOfficialFailureFeedback {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_FAILURE_FEEDBACK_PROTOCOL;
  readonly feedbackId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly evidenceId: string;
  readonly runId: string;
  readonly runDir: string;
  readonly dataset?: string;
  readonly datasetVersion?: string;
  readonly modelName?: string;
  readonly summary: TerminalBenchOfficialFailureFeedbackSummary;
  readonly recommendedStrategyIds: readonly string[];
  readonly trialSignals: readonly TerminalBenchOfficialFailureFeedbackTrialSignal[];
  readonly commands: TerminalBenchOfficialFailureFeedbackCommands;
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly instructionsRedacted: true;
    readonly rawTrialInstructionImported: false;
    readonly promotionAllowed: false;
    readonly antiLeakNotes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export interface TerminalBenchOfficialFailureFeedbackOptions {
  readonly evidence: TerminalBenchOfficialRunEvidence;
  readonly evidencePath?: string;
  readonly repairStorePath?: string;
  readonly feedbackOut?: string;
  readonly checkpointStorePath?: string;
  readonly snapshotStorePath?: string;
  readonly taskDirById?: Readonly<Record<string, string>>;
  readonly now?: string;
  readonly feedbackId?: string;
  readonly metadata?: JsonObject;
}

const DEFAULT_ATTEMPT_STRATEGY_IDS = [
  "baseline-repair",
  "test-first",
  "spec-audit",
  "dependency-scout",
  "adversarial-verifier"
] as const;

const SUPPORTED_ATTEMPT_STRATEGY_IDS = [
  ...DEFAULT_ATTEMPT_STRATEGY_IDS,
  "asset-verifier"
] as const;

const BRIDGE_PROCESS_FAILURE_PREFIX = "Omega bridge failed before verification proof:";
const BRIDGE_PROCESS_FAILURE_RETRY_STOPPED_REASON = "bridge process failed before verification retry";

const CATEGORY_STRATEGIES: Record<TerminalBenchFailureCategory, readonly string[]> = {
  missing_artifact: ["spec-audit", "baseline-repair", "test-first"],
  dependency_missing: ["dependency-scout", "test-first", "baseline-repair"],
  syntax_or_compile_error: ["test-first", "adversarial-verifier", "baseline-repair"],
  test_assertion: ["test-first", "adversarial-verifier", "spec-audit"],
  timeout: ["dependency-scout", "test-first", "baseline-repair"],
  permission: ["dependency-scout", "test-first", "baseline-repair"],
  tool_error: ["dependency-scout", "test-first", "baseline-repair"],
  sandbox_error: ["spec-audit", "adversarial-verifier", "dependency-scout"],
  controller_error: ["dependency-scout", "test-first", "baseline-repair"],
  insufficient_action: ["baseline-repair", "spec-audit", "test-first"],
  unknown: ["spec-audit", "baseline-repair", "test-first"]
};

export function createTerminalBenchOfficialFailureFeedback(
  options: TerminalBenchOfficialFailureFeedbackOptions
): TerminalBenchOfficialFailureFeedback {
  const createdAt = options.now ?? nowIso();
  const trialSignals = options.evidence.trials
    .map((trial) => officialFailureTrialSignal(options.evidence, trial))
    .filter((signal): signal is TerminalBenchOfficialFailureFeedbackTrialSignal => signal !== undefined);
  const summary = officialFailureFeedbackSummary(options.evidence, trialSignals);
  const recommendedStrategyIds = trialSignals.length > 0
    ? rankedStrategyIds(trialSignals.flatMap((signal) => signal.strategyIds))
    : [];
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_FAILURE_FEEDBACK_PROTOCOL,
    createdAt,
    evidenceId: options.evidence.id,
    runId: options.evidence.metadata.runId,
    runDir: options.evidence.runDir,
    dataset: options.evidence.metadata.datasetName ?? options.evidence.metadata.datasetPath,
    datasetVersion: options.evidence.metadata.datasetVersion,
    modelName: options.evidence.metadata.modelName,
    summary,
    recommendedStrategyIds,
    trialSignals,
    commands: officialFailureFeedbackCommands(options, trialSignals),
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: options.evidence.integrity.instructionsRedacted,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Official failure feedback is benchmark-private and never imports exact task instructions, solution files, or raw terminal logs.",
        "Trial instructions are referenced only through the redacted official evidence object and its instruction hashes.",
        "Signals are review-gated learning inputs for attempt strategy, repair planning, and Harbor repair proof generation."
      ]
    },
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    ...shape,
    feedbackId: options.feedbackId ?? `tb-official-failure-feedback-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as TerminalBenchOfficialFailureFeedback;
}

export function terminalBenchOfficialFailureFeedbackToJson(
  feedback: TerminalBenchOfficialFailureFeedback
): JsonObject {
  return cleanObject(normalizeTerminalBenchOfficialFailureFeedback(feedback));
}

export function parseTerminalBenchOfficialFailureFeedback(
  value: unknown,
  source = "Terminal-Bench official failure feedback"
): TerminalBenchOfficialFailureFeedback {
  const candidate = isJsonObject(value) && isJsonObject(value.officialFailureFeedback)
    ? value.officialFailureFeedback
    : isJsonObject(value) && isJsonObject(value.failureFeedback)
      ? value.failureFeedback
      : value;
  if (!isJsonObject(candidate) || candidate.protocol !== OMEGA_TERMINAL_BENCH_OFFICIAL_FAILURE_FEEDBACK_PROTOCOL) {
    throw new Error(`${source} is not an ${OMEGA_TERMINAL_BENCH_OFFICIAL_FAILURE_FEEDBACK_PROTOCOL} artifact.`);
  }
  return normalizeTerminalBenchOfficialFailureFeedback(candidate as unknown as TerminalBenchOfficialFailureFeedback);
}

export function normalizeTerminalBenchOfficialFailureFeedback(
  feedback: TerminalBenchOfficialFailureFeedback
): TerminalBenchOfficialFailureFeedback {
  const trialSignals = feedback.trialSignals.filter((signal) => signal.isResolved !== true);
  const activeTaskIds = new Set(trialSignals.map((signal) => signal.taskId));
  const repairs = feedback.commands.repairs.filter((command) => activeTaskIds.has(command.taskId));
  return cleanObject({
    ...feedback,
    summary: normalizedOfficialFailureFeedbackSummary(feedback.summary, trialSignals),
    recommendedStrategyIds: trialSignals.length > 0
      ? rankedStrategyIds(trialSignals.flatMap((signal) => signal.strategyIds))
      : [],
    trialSignals,
    commands: {
      ...feedback.commands,
      repairs
    }
  }) as TerminalBenchOfficialFailureFeedback;
}

export function summarizeTerminalBenchOfficialFailureFeedback(
  feedback: TerminalBenchOfficialFailureFeedback
): JsonObject {
  const normalized = normalizeTerminalBenchOfficialFailureFeedback(feedback);
  return cleanObject({
    protocol: normalized.protocol,
    feedbackId: normalized.feedbackId,
    evidenceId: normalized.evidenceId,
    runId: normalized.runId,
    recommendedStrategyIds: normalized.recommendedStrategyIds,
    signalTrials: normalized.summary.signalTrials,
    unresolvedOfficialTrials: normalized.summary.unresolvedOfficialTrials,
    bridgeProcessFailures: normalized.summary.bridgeProcessFailures,
    bridgeContainerSetupFailures: normalized.summary.bridgeContainerSetupFailures,
    bridgeVerificationMissing: normalized.summary.bridgeVerificationMissing,
    bridgeVerificationFailed: normalized.summary.bridgeVerificationFailed,
    bridgeExecutedCommandMissing: normalized.summary.bridgeExecutedCommandMissing,
    bridgeExecutedCommandFailed: normalized.summary.bridgeExecutedCommandFailed,
    bridgePrivateProbeVerificationGaps: normalized.summary.bridgePrivateProbeVerificationGaps,
    localVerifierOverfitTrials: normalized.summary.localVerifierOverfitTrials,
    futureIntentFinalAnswers: normalized.summary.futureIntentFinalAnswers,
    bridgeAssetGroundingExpectedTrials: normalized.summary.bridgeAssetGroundingExpectedTrials,
    bridgeAssetGroundingMatchedTrials: normalized.summary.bridgeAssetGroundingMatchedTrials,
    bridgeAssetGroundingMissingTrials: normalized.summary.bridgeAssetGroundingMissingTrials,
    bridgeAssetGroundingExpectedTokens: normalized.summary.bridgeAssetGroundingExpectedTokens,
    bridgeAssetGroundingMatchedTokens: normalized.summary.bridgeAssetGroundingMatchedTokens,
    bridgeAssetGroundingMissingTokens: normalized.summary.bridgeAssetGroundingMissingTokens,
    generatedArtifactStubs: normalized.summary.generatedArtifactStubs,
    bridgeRetryPolicyTrials: normalized.summary.bridgeRetryPolicyTrials,
    bridgeRetryPolicyRetriesUsed: normalized.summary.bridgeRetryPolicyRetriesUsed,
    bridgeRetryPolicyExhausted: normalized.summary.bridgeRetryPolicyExhausted,
    bridgeRetryPolicyIntegrityBlocked: normalized.summary.bridgeRetryPolicyIntegrityBlocked,
    bridgeRetryPolicyZeroBudgetBlocked: normalized.summary.bridgeRetryPolicyZeroBudgetBlocked,
    bridgeRetryLastCommandFailures: normalized.summary.bridgeRetryLastCommandFailures,
    bridgeRetrySemanticVerifierFailures: normalized.summary.bridgeRetrySemanticVerifierFailures ?? 0,
    bridgeRetryDependencyInterpreterMismatches: normalized.summary.bridgeRetryDependencyInterpreterMismatches,
    bridgeProgressTrials: normalized.summary.bridgeProgressTrials,
    bridgeProgressProcessRetries: normalized.summary.bridgeProgressProcessRetries,
    bridgeProgressAttemptTimeouts: normalized.summary.bridgeProgressAttemptTimeouts,
    bridgeProgressBridgeRetries: normalized.summary.bridgeProgressBridgeRetries,
    bridgeProgressDone: normalized.summary.bridgeProgressDone,
    bridgeProgressFailed: normalized.summary.bridgeProgressFailed,
    bridgeAssetGroundingPreflightTrials: normalized.summary.bridgeAssetGroundingPreflightTrials,
    bridgeAssetGroundingPreflightCount: normalized.summary.bridgeAssetGroundingPreflightCount,
    bridgeAssetGroundingPreflightSucceeded: normalized.summary.bridgeAssetGroundingPreflightSucceeded,
    bridgeAssetGroundingPreflightFailed: normalized.summary.bridgeAssetGroundingPreflightFailed,
    integrityViolations: normalized.summary.integrityViolations
  });
}

function officialFailureTrialSignal(
  evidence: TerminalBenchOfficialRunEvidence,
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackTrialSignal | undefined {
  const reasons = officialFailureReasons(trial);
  if (reasons.length === 0) {
    return undefined;
  }
  const category = officialFailureCategory(trial, reasons);
  const severity = officialFailureSeverity(reasons);
  const strategyIds = strategyIdsForSignal(category, reasons);
  const generatedArtifactStubSignals = generatedArtifactStubSignalsForTrial(trial);
  const taskConstraintViolations = taskConstraintViolationsForTrial(trial);
  const retryPolicySignal = retryPolicySignalForTrial(trial);
  const bridgeProgress = bridgeProgressSignalForTrial(trial);
  const bridgeAssetGrounding = assetGroundingSignalForTrial(trial);
  const bridgeAssetGroundingPreflight = assetGroundingPreflightSignalForTrial(trial);
  const evidenceRefs = [
    `omega://terminal-bench/official-evidence/${evidence.id}`,
    `omega://terminal-bench/official-evidence/${evidence.id}/trials/${safeRefPart(trial.taskId)}:${safeRefPart(trial.trialName)}`
  ];
  const shape = cleanObject({
    taskId: trial.taskId,
    trialName: trial.trialName,
    failureMode: trial.failureMode,
    isResolved: trial.isResolved,
    category,
    severity,
    reasons,
    bridgeVerificationStatus: trial.bridgeVerification?.status ?? "absent",
    bridgeMissingFields: trial.bridgeVerification?.missingFields ?? [],
    bridgeExecutedCommandStatus: bridgeExecutedCommandStatus(trial),
    ...(retryPolicySignal !== undefined ? { bridgeRetryPolicy: retryPolicySignal } : {}),
    ...(bridgeProgress !== undefined ? { bridgeProgress } : {}),
    ...(bridgeAssetGrounding !== undefined ? { bridgeAssetGrounding } : {}),
    ...(bridgeAssetGroundingPreflight !== undefined ? { bridgeAssetGroundingPreflight } : {}),
    ...(generatedArtifactStubSignals.length > 0 ? { generatedArtifactStubSignals } : {}),
    ...(taskConstraintViolations.length > 0 ? { taskConstraintViolations } : {}),
    integrityViolations: trial.integrityViolations,
    strategyIds,
    evidenceRefs,
    lesson: officialFailureLesson(category, reasons),
    promotionAllowed: false,
    reviewRequired: true,
    suggestedScope: reasons.includes("integrity_violation") || reasons.includes("bridge_retry_integrity_blocked") || reasons.includes("bridge_process_failed") || reasons.includes("bridge_progress_attempt_timeout") ? "procedural-review" : "task-workspace",
    blockedPromotionTags: ["benchmark-private", "private-task", "terminal-bench", "raw-task-input", "hidden-tests", "solution-files"]
  });
  const signalFingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    signalId: `tb-official-failure-signal-${signalFingerprint.slice(0, 12)}`,
    ...shape
  }) as TerminalBenchOfficialFailureFeedbackTrialSignal;
}

function officialFailureReasons(
  trial: TerminalBenchOfficialTrialEvidence
): readonly TerminalBenchOfficialFailureFeedbackReason[] {
  if (trial.isResolved === true) {
    return [];
  }
  const reasons: TerminalBenchOfficialFailureFeedbackReason[] = [];
  if (trial.isResolved === false) {
    reasons.push("unresolved_official_trial");
  } else if (trial.isResolved === null) {
    reasons.push("unknown_resolution_trial");
  }
  const bridge = trial.bridgeVerification;
  if (bridge === undefined || bridge.status === "missing") {
    reasons.push("bridge_verification_missing");
  } else if (bridge.status === "failed" || bridge.status === "invalid" || bridge.passed !== true) {
    reasons.push("bridge_verification_failed");
  } else if (bridge.missingFields.length > 0) {
    reasons.push("bridge_verification_missing");
  }
  if (bridgeProcessFailed(trial)) {
    reasons.push("bridge_process_failed");
  }
  if (bridgeProgressAttemptTimedOut(trial)) {
    reasons.push("bridge_progress_attempt_timeout");
  }
  if (bridgeContainerSetupFailed(trial)) {
    reasons.push("bridge_container_setup_failure");
  }
  if (bridgeHasFutureIntentFinalAnswer(bridge)) {
    reasons.push("future_intent_final_answer");
  }
  if (bridge !== undefined && bridge.status === "passed") {
    const executed = bridge.executedCommand;
    if (executed === undefined) {
      reasons.push("bridge_executed_command_missing");
    } else if (executed.timedOut || (executed.exitCode !== undefined && executed.exitCode !== 0)) {
      reasons.push("bridge_executed_command_failed");
    }
  }
  if (privateProbeVerificationGap(trial)) {
    reasons.push("private_probe_verification_gap");
  }
  if (localVerifierOverfit(trial)) {
    reasons.push("local_verifier_overfit");
  }
  if (assetGroundingGap(trial)) {
    reasons.push("asset_grounding_gap");
  }
  if (generatedArtifactStubSignalsForTrial(trial).length > 0) {
    reasons.push("generated_artifact_stub");
  }
  if (taskConstraintViolationsForTrial(trial).length > 0 || trial.bridgeVerification?.missingFields.includes("taskConstraintViolation") === true) {
    reasons.push("task_constraint_violation");
  }
  if (trial.integrityViolations > 0) {
    reasons.push("integrity_violation");
  }
  const retryPolicy = trial.bridgeVerificationRetryPolicy;
  if (retryPolicy?.retryExhausted) {
    reasons.push("bridge_retry_exhausted");
  }
  if (retryPolicy?.retryIntegrityBlocked) {
    reasons.push("bridge_retry_integrity_blocked");
  }
  if (retryPolicy?.retryZeroBudgetBlocked) {
    reasons.push("bridge_retry_zero_budget");
  }
  if ((retryPolicy?.focusCounts["last-command-failure"] ?? 0) > 0) {
    reasons.push("bridge_retry_last_command_failure");
  }
  if ((retryPolicy?.focusCounts["semantic-verifier-failure"] ?? 0) > 0) {
    reasons.push("bridge_retry_semantic_verifier_failure");
  }
  if ((retryPolicy?.focusCounts["dependency-interpreter-mismatch"] ?? 0) > 0) {
    reasons.push("bridge_retry_dependency_interpreter_mismatch");
  }
  return uniqueStrings(reasons);
}

function retryPolicySignalForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackRetryPolicySignal | undefined {
  const retryPolicy = trial.bridgeVerificationRetryPolicy;
  if (
    retryPolicy === undefined ||
    (!retryPolicy.retryExhausted &&
      !retryPolicy.retryIntegrityBlocked &&
      !retryPolicy.retryZeroBudgetBlocked &&
      (retryPolicy.focusCounts["last-command-failure"] ?? 0) < 1 &&
      (retryPolicy.focusCounts["dependency-interpreter-mismatch"] ?? 0) < 1 &&
      !bridgeProcessFailed(trial))
  ) {
    return undefined;
  }
  return retryPolicySignal(retryPolicy);
}

function bridgeProcessFailed(
  trial: TerminalBenchOfficialTrialEvidence
): boolean {
  return bridgeFailureReasonIsProcessFailure(trial.bridgeVerification?.failureReason) ||
    bridgeRetryPolicyStoppedForProcessFailure(trial.bridgeVerificationRetryPolicy);
}

function bridgeContainerSetupFailed(
  trial: TerminalBenchOfficialTrialEvidence
): boolean {
  if (!bridgeProcessFailed(trial)) {
    return false;
  }
  return bridgeContainerSetupFailureText([
    trial.failureMode,
    trial.bridgeVerification?.failureReason,
    ...bridgeRetryPolicyTextSignals(trial.bridgeVerificationRetryPolicy)
  ]);
}

function bridgeProgressAttemptTimedOut(
  trial: TerminalBenchOfficialTrialEvidence
): boolean {
  return (trial.bridgeProgress?.attemptTimeouts ?? 0) > 0;
}

function bridgeFailureReasonIsProcessFailure(reason: string | undefined): boolean {
  return reason?.trim().toLowerCase().startsWith(BRIDGE_PROCESS_FAILURE_PREFIX.toLowerCase()) === true;
}

function bridgeRetryPolicyTextSignals(
  retryPolicy: TerminalBenchBridgeVerificationRetryPolicyEvidence | undefined
): readonly string[] {
  if (retryPolicy === undefined) {
    return [];
  }
  return [
    ...Object.keys(retryPolicy.stoppedReasonCounts),
    ...retryPolicy.plans.flatMap((plan) => [
      plan.focus,
      plan.stoppedReason,
      plan.repairReason
    ]).filter((value): value is string => value !== undefined)
  ];
}

function bridgeContainerSetupFailureText(values: readonly (string | undefined)[]): boolean {
  const text = values
    .filter((value): value is string => value !== undefined)
    .join("\n")
    .toLowerCase();
  if (text.length === 0) {
    return false;
  }
  return [
    "no such container",
    "container not found",
    "container lookup",
    "container resolution",
    "docker exec",
    "docker compose",
    "compose service",
    "compose sidecar",
    "sidecar",
    "service_healthy",
    "service healthy",
    "missing service",
    "main container"
  ].some((needle) => text.includes(needle));
}

function bridgeRetryPolicyStoppedForProcessFailure(
  retryPolicy: TerminalBenchBridgeVerificationRetryPolicyEvidence | undefined
): boolean {
  if (retryPolicy === undefined) {
    return false;
  }
  return (retryPolicy.stoppedReasonCounts[BRIDGE_PROCESS_FAILURE_RETRY_STOPPED_REASON] ?? 0) > 0 ||
    retryPolicy.plans.some((plan) => plan.stoppedReason === BRIDGE_PROCESS_FAILURE_RETRY_STOPPED_REASON);
}

function retryPolicySignal(
  retryPolicy: TerminalBenchBridgeVerificationRetryPolicyEvidence
): TerminalBenchOfficialFailureFeedbackRetryPolicySignal {
  return {
    retriesUsed: retryPolicy.retriesUsed,
    planCount: retryPolicy.planCount,
    retryExhausted: retryPolicy.retryExhausted,
    retryIntegrityBlocked: retryPolicy.retryIntegrityBlocked,
    retryZeroBudgetBlocked: retryPolicy.retryZeroBudgetBlocked,
    focusCounts: retryPolicy.focusCounts,
    stoppedReasonCounts: retryPolicy.stoppedReasonCounts
  };
}

function bridgeProgressSignalForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackBridgeProgressSignal | undefined {
  const progress = trial.bridgeProgress;
  if (progress === undefined) {
    return undefined;
  }
  return cleanObject({
    eventCount: progress.eventCount,
    lastStage: progress.lastStage,
    processRetries: progress.processRetries,
    attemptTimeouts: progress.attemptTimeouts,
    bridgeRetries: progress.bridgeRetries,
    bridgeDone: progress.bridgeDone,
    bridgeFailed: progress.bridgeFailed
  }) as TerminalBenchOfficialFailureFeedbackBridgeProgressSignal;
}

function assetGroundingSignalForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackAssetGroundingSignal | undefined {
  const counts = assetGroundingCountsForTrial(trial);
  if (counts.expectedTokens === 0 || counts.missingTokens === 0) {
    return undefined;
  }
  return counts;
}

function assetGroundingPreflightSignalForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackAssetGroundingPreflightSignal | undefined {
  const counts = assetGroundingPreflightCountsForTrial(trial);
  return counts.count === 0 ? undefined : counts;
}

function assetGroundingPreflightCountsForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackAssetGroundingPreflightSignal {
  const preflights = trial.bridgeAssetGroundingPreflights ?? [];
  const assetTokens = uniqueStrings(preflights
    .map((preflight) => preflight.assetToken)
    .filter((assetToken): assetToken is string => assetToken !== undefined));
  const succeeded = preflights.filter((preflight) => !preflight.timedOut && preflight.exitCode === 0).length;
  return {
    count: preflights.length,
    succeeded,
    failed: preflights.length - succeeded,
    assetTokens
  };
}

function assetGroundingGap(
  trial: TerminalBenchOfficialTrialEvidence
): boolean {
  const bridge = trial.bridgeVerification;
  if (bridge === undefined) {
    return false;
  }
  return assetGroundingCountsForTrial(trial).missingTokens > 0 ||
    bridge.missingFields.includes("assetGroundingDiscoveredAsset");
}

function assetGroundingCountsForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackAssetGroundingSignal {
  return {
    ...terminalBenchBridgeVerificationAssetGroundingCounts(trial.bridgeVerification)
  };
}

function generatedArtifactStubSignalsForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): readonly TerminalBenchBridgeGeneratedArtifactStubSignal[] {
  const seen = new Set<string>();
  const signals: TerminalBenchBridgeGeneratedArtifactStubSignal[] = [];
  for (const signal of trial.bridgeVerification?.generatedArtifactStubSignals ?? []) {
    const normalized = normalizeGeneratedArtifactStubSignal(signal);
    if (normalized === undefined) {
      continue;
    }
    const key = `${normalized.path}\u0000${normalized.contentSha256 ?? ""}\u0000${normalized.reason}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    signals.push(normalized);
  }
  const explicitFinalSignalCount = signals.length;
  const bridgeMissingFields = trial.bridgeVerification?.missingFields ?? [];
  if (explicitFinalSignalCount === 0 && bridgeVerificationMissingFieldsAdmitGeneratedStub(bridgeMissingFields)) {
    const normalized = normalizeGeneratedArtifactStubSignal({
      path: "OMEGA_TB_VERIFICATION",
      reason: trial.bridgeVerification?.failureReason ??
        `missing or invalid proof fields: ${bridgeMissingFields.join(", ")}`
    });
    if (normalized !== undefined) {
      const key = `${normalized.path}\u0000${normalized.contentSha256 ?? ""}\u0000${normalized.reason}`;
      if (!seen.has(key)) {
        seen.add(key);
        signals.push(normalized);
      }
    }
  }
  for (const [index, attempt] of (trial.bridgeVerification?.attempts ?? []).entries()) {
    for (const signal of generatedArtifactStubSignalsForAttempt(attempt, index)) {
      const normalized = normalizeGeneratedArtifactStubSignal(signal);
      if (normalized === undefined) {
        continue;
      }
      const key = `${normalized.path}\u0000${normalized.contentSha256 ?? ""}\u0000${normalized.reason}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      signals.push(normalized);
    }
  }
  return signals.sort((left, right) =>
    left.path.localeCompare(right.path) ||
    (left.contentSha256 ?? "").localeCompare(right.contentSha256 ?? "") ||
    left.reason.localeCompare(right.reason)
  );
}

function taskConstraintViolationsForTrial(
  trial: TerminalBenchOfficialTrialEvidence
): readonly JsonObject[] {
  return (trial.bridgeVerification?.taskConstraintViolations ?? []).map((violation) =>
    cleanObject({
      kind: violation.kind,
      path: violation.path,
      maxBytes: violation.maxBytes,
      actualBytes: violation.actualBytes,
      comparator: violation.comparator,
      reason: violation.reason
    }) as JsonObject
  );
}

function generatedArtifactStubSignalsForAttempt(
  attempt: JsonObject,
  index: number
): readonly TerminalBenchBridgeGeneratedArtifactStubSignal[] {
  const explicitSignals = jsonObjectArrayValue(attempt.generated_artifact_stub_signals)
    .concat(jsonObjectArrayValue(attempt.generatedArtifactStubSignals))
    .map((signal) => {
      const contentSha256 = stringValue(signal.content_sha256) ?? stringValue(signal.contentSha256);
      return {
        path: stringValue(signal.path) ?? `OMEGA_TB_VERIFICATION.attempts[${index}]`,
        ...(contentSha256 !== undefined ? { contentSha256 } : {}),
        reason: stringValue(signal.reason) ?? "bridge retry attempt admitted generated-artifact stub behavior"
      };
    });
  if (explicitSignals.length > 0) {
    return explicitSignals;
  }
  const missingFields = new Set([
    ...stringArrayValue(attempt.missing_fields),
    ...stringArrayValue(attempt.missingFields)
  ]);
  if (!bridgeVerificationMissingFieldsAdmitGeneratedStub([...missingFields])) {
    return [];
  }
  const attemptOrdinal = Number.isInteger(attempt.attemptOrdinal)
    ? Number(attempt.attemptOrdinal)
    : Number.isInteger(attempt.attempt_ordinal)
      ? Number(attempt.attempt_ordinal)
      : index;
  return [{
    path: `OMEGA_TB_VERIFICATION.attempts[${attemptOrdinal}]`,
    reason: stringValue(attempt.failureReason) ??
      stringValue(attempt.failure_reason) ??
      "bridge retry attempt admitted generated-artifact stub behavior"
  }];
}

function bridgeVerificationMissingFieldsAdmitGeneratedStub(missingFields: readonly string[]): boolean {
  return missingFields.includes("generatedArtifactAdmitsStub") ||
    missingFields.includes("notStubReasonAdmitsStub");
}

function normalizeGeneratedArtifactStubSignal(
  signal: TerminalBenchBridgeGeneratedArtifactStubSignal
): TerminalBenchBridgeGeneratedArtifactStubSignal | undefined {
  const path = boundedText(signal.path, 240);
  const reason = boundedText(signal.reason, 320);
  const contentSha256 = signal.contentSha256 !== undefined
    ? boundedText(signal.contentSha256, 96)
    : undefined;
  if (path.length === 0 || reason.length === 0) {
    return undefined;
  }
  return cleanObject({
    path,
    ...(contentSha256 !== undefined && contentSha256.length > 0 ? { contentSha256 } : {}),
    reason
  }) as TerminalBenchBridgeGeneratedArtifactStubSignal;
}

function officialFailureCategory(
  trial: TerminalBenchOfficialTrialEvidence,
  reasons: readonly TerminalBenchOfficialFailureFeedbackReason[]
): TerminalBenchFailureCategory {
  if (reasons.includes("integrity_violation")) {
    return "sandbox_error";
  }
  if (reasons.includes("bridge_retry_integrity_blocked")) {
    return "sandbox_error";
  }
  if (reasons.includes("bridge_progress_attempt_timeout")) {
    return "controller_error";
  }
  if (reasons.includes("bridge_process_failed") || reasons.includes("bridge_container_setup_failure")) {
    return "controller_error";
  }
  if (reasons.includes("bridge_retry_dependency_interpreter_mismatch")) {
    return "dependency_missing";
  }
  if (reasons.includes("bridge_retry_exhausted") || reasons.includes("bridge_retry_zero_budget")) {
    return "insufficient_action";
  }
  if (reasons.includes("asset_grounding_gap")) {
    return "insufficient_action";
  }
  if (reasons.includes("generated_artifact_stub")) {
    return "insufficient_action";
  }
  if (reasons.includes("task_constraint_violation")) {
    return "test_assertion";
  }
  if (reasons.includes("future_intent_final_answer")) {
    return "insufficient_action";
  }
  if (reasons.includes("bridge_verification_missing")) {
    return "missing_artifact";
  }
  if (reasons.includes("bridge_verification_failed") || reasons.includes("bridge_executed_command_failed")) {
    return "test_assertion";
  }
  if (reasons.includes("bridge_executed_command_missing")) {
    return "missing_artifact";
  }
  return failureCategoryFromMode(trial.failureMode);
}

function failureCategoryFromMode(failureMode: string): TerminalBenchFailureCategory {
  const normalized = failureMode.toLowerCase();
  if (normalized.includes("timeout")) {
    return "timeout";
  }
  if (normalized.includes("permission") || normalized.includes("eacces") || normalized.includes("eperm")) {
    return "permission";
  }
  if (normalized.includes("module") || normalized.includes("dependency") || normalized.includes("import") || normalized.includes("not_found") || normalized.includes("not found")) {
    return "dependency_missing";
  }
  if (normalized.includes("syntax") || normalized.includes("compile") || normalized.includes("type_error") || normalized.includes("typeerror")) {
    return "syntax_or_compile_error";
  }
  if (normalized.includes("assert") || normalized.includes("test") || normalized.startsWith("reward_")) {
    return "test_assertion";
  }
  if (normalized.includes("tool")) {
    return "tool_error";
  }
  if (normalized.includes("controller") || normalized.includes("runner")) {
    return "controller_error";
  }
  if (normalized === "none") {
    return "insufficient_action";
  }
  return "unknown";
}

function officialFailureSeverity(
  reasons: readonly TerminalBenchOfficialFailureFeedbackReason[]
): TerminalBenchOfficialFailureFeedbackSeverity {
  if (reasons.includes("integrity_violation")) {
    return "critical";
  }
  if (reasons.includes("bridge_retry_integrity_blocked")) {
    return "critical";
  }
  if (reasons.includes("bridge_progress_attempt_timeout") || reasons.includes("bridge_retry_exhausted") || reasons.includes("bridge_retry_zero_budget") || reasons.includes("bridge_retry_last_command_failure") || reasons.includes("bridge_retry_semantic_verifier_failure") || reasons.includes("bridge_retry_dependency_interpreter_mismatch")) {
    return "warning";
  }
  if (reasons.includes("private_probe_verification_gap")) {
    return "warning";
  }
  if (reasons.includes("local_verifier_overfit")) {
    return "warning";
  }
  if (reasons.includes("bridge_process_failed")) {
    return "warning";
  }
  if (reasons.includes("unresolved_official_trial") || reasons.includes("bridge_verification_failed") || reasons.includes("bridge_executed_command_failed")) {
    return "warning";
  }
  if (reasons.includes("future_intent_final_answer")) {
    return "warning";
  }
  if (reasons.includes("asset_grounding_gap")) {
    return "warning";
  }
  if (reasons.includes("generated_artifact_stub")) {
    return "warning";
  }
  if (reasons.includes("task_constraint_violation")) {
    return "warning";
  }
  return "info";
}

function strategyIdsForSignal(
  category: TerminalBenchFailureCategory,
  reasons: readonly TerminalBenchOfficialFailureFeedbackReason[]
): readonly string[] {
  const strategyIds = [
    ...(reasons.includes("bridge_container_setup_failure") ? ["dependency-scout", "spec-audit", "baseline-repair", "test-first"] : []),
    ...(reasons.includes("bridge_progress_attempt_timeout") ? ["dependency-scout", "baseline-repair", "test-first", "spec-audit"] : []),
    ...(reasons.includes("bridge_process_failed") ? ["dependency-scout", "spec-audit", "baseline-repair", "test-first"] : []),
    ...(reasons.includes("bridge_retry_integrity_blocked") ? ["spec-audit", "adversarial-verifier", "dependency-scout"] : []),
    ...(reasons.includes("bridge_retry_dependency_interpreter_mismatch") ? ["dependency-scout", "test-first", "baseline-repair", "spec-audit"] : []),
    ...(reasons.includes("bridge_retry_last_command_failure") ? ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"] : []),
    ...(reasons.includes("bridge_retry_semantic_verifier_failure") ? ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"] : []),
    ...(reasons.includes("asset_grounding_gap") ? ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"] : []),
    ...(reasons.includes("generated_artifact_stub") ? ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"] : []),
    ...(reasons.includes("task_constraint_violation") ? ["spec-audit", "test-first", "adversarial-verifier", "baseline-repair"] : []),
    ...(reasons.includes("bridge_retry_exhausted") ? ["adversarial-verifier", "spec-audit", "test-first"] : []),
    ...(reasons.includes("bridge_retry_zero_budget") ? ["spec-audit", "baseline-repair", "test-first"] : []),
    ...(reasons.includes("future_intent_final_answer") ? ["test-first", "baseline-repair", "adversarial-verifier", "spec-audit"] : []),
    ...(reasons.includes("bridge_verification_missing") || reasons.includes("bridge_executed_command_missing") ? ["spec-audit", "test-first"] : []),
    ...(reasons.includes("private_probe_verification_gap") ? ["spec-audit", "adversarial-verifier", "test-first"] : []),
    ...(reasons.includes("local_verifier_overfit") ? ["adversarial-verifier", "spec-audit", "test-first", "asset-verifier"] : []),
    ...(reasons.includes("integrity_violation") ? ["spec-audit", "adversarial-verifier"] : []),
    ...(CATEGORY_STRATEGIES[category] ?? []),
    ...DEFAULT_ATTEMPT_STRATEGY_IDS
  ];
  return uniqueKnownStrategyIds(strategyIds);
}

function officialFailureLesson(
  category: TerminalBenchFailureCategory,
  reasons: readonly TerminalBenchOfficialFailureFeedbackReason[]
): string {
  if (reasons.includes("generated_artifact_stub")) {
    return "Next attempt must inspect generated artifacts for placeholder, toy, fake, hardcoded, simplified, fixed-value, or missing real asset-loading behavior before claiming verification.";
  }
  if (reasons.includes("task_constraint_violation")) {
    return "Next attempt must satisfy explicit task constraints such as source size, artifact size, runtime, memory, or performance limits before claiming verification.";
  }
  if (reasons.includes("bridge_container_setup_failure")) {
    return "Next attempt must repair Docker/Compose container and sidecar setup before task proof; verify the main task container, dependency services, health checks, docker exec target, and runner environment without storing raw logs.";
  }
  if (reasons.includes("bridge_progress_attempt_timeout")) {
    return "Next attempt must preserve bridge timeout knobs, avoid repeating the full watchdog, and turn timeout progress into bounded controller recovery before task proof.";
  }
  if (reasons.includes("asset_grounding_gap")) {
    return "Next attempt must inspect discovered supplied assets, load or exercise them through the task-shaped verifier, and prove that expected asset grounding was matched before claiming verification.";
  }
  if (reasons.includes("bridge_process_failed")) {
    return "Next attempt must repair bridge process/runtime setup before task proof; check credentials, container resolution, native code-worker exit status, adapter logs, and runner environment without storing raw logs.";
  }
  if (reasons.includes("bridge_retry_integrity_blocked")) {
    return "Next attempt must repair bridge integrity and read-only asset discipline before allowing bounded verification retries.";
  }
  if (reasons.includes("bridge_retry_zero_budget")) {
    return "Next attempt must keep verification retries bounded but allocate enough retry turn budget for proof repair.";
  }
  if (reasons.includes("bridge_retry_dependency_interpreter_mismatch")) {
    return "Next attempt must bind dependency installation and verification to the same interpreter, then rerun the failed verifier before proof.";
  }
  if (reasons.includes("bridge_retry_last_command_failure")) {
    return "Next attempt must treat the last failed terminal command output as the primary implementation-repair clue, fix behavior, and rerun the task-shaped command before proof.";
  }
  if (reasons.includes("bridge_retry_semantic_verifier_failure")) {
    return "Next attempt must treat the verifier command failure or timeout as a semantic implementation repair, fix runtime behavior, and rerun the exact task-shaped verifier before proof.";
  }
  if (reasons.includes("bridge_retry_exhausted")) {
    return "Next attempt must inspect why adaptive bridge retries exhausted and repair the proof path before broad pass@5 reruns.";
  }
  if (reasons.includes("private_probe_verification_gap")) {
    return "Next attempt must derive private probes from non-implementation task contract sources and adversarially cover official task-shaped behavior before accepting bridge proof.";
  }
  if (reasons.includes("local_verifier_overfit")) {
    return "Next attempt must assume the local verifier was too weak, derive stricter adversarial checks from the task contract, and repair implementation behavior before accepting bridge proof.";
  }
  if (reasons.includes("future_intent_final_answer")) {
    return "Next attempt must execute the next concrete repair or verification step instead of ending with an action plan, TODO, or future-intent final answer.";
  }
  if (reasons.includes("bridge_verification_missing")) {
    return "Next attempt must produce proof-grade bridge verification before the trial is counted as useful benchmark evidence.";
  }
  if (reasons.includes("bridge_executed_command_missing")) {
    return "Next attempt must bind verification claims to an actually executed terminal command, not only assistant-written proof text.";
  }
  if (reasons.includes("integrity_violation")) {
    return "Repair work must start from anti-leak and read-only asset discipline before optimizing task success.";
  }
  if (category === "dependency_missing" || category === "permission" || category === "timeout") {
    return "Next attempt should inspect environment, permissions, dependencies, and narrow checks before broad edits.";
  }
  if (category === "test_assertion" || category === "syntax_or_compile_error") {
    return "Next attempt should let concrete verifier output drive the first repair and then run adversarial verification.";
  }
  return "Next attempt should audit the task specification, inspect supplied artifacts, and avoid stopping at generic progress signals.";
}

function bridgeExecutedCommandStatus(
  trial: TerminalBenchOfficialTrialEvidence
): TerminalBenchOfficialFailureFeedbackExecutedCommandStatus {
  const bridge = trial.bridgeVerification;
  if (bridge === undefined || bridge.status !== "passed") {
    return "unknown";
  }
  const executed = bridge.executedCommand;
  if (executed === undefined) {
    return "missing";
  }
  if (executed.timedOut || (executed.exitCode !== undefined && executed.exitCode !== 0)) {
    return "failed";
  }
  return "matched";
}

function localVerifierOverfit(trial: TerminalBenchOfficialTrialEvidence): boolean {
  if (trial.isResolved !== false || bridgeExecutedCommandStatus(trial) !== "matched") {
    return false;
  }
  const retryPolicy = trial.bridgeVerificationRetryPolicy;
  if (retryPolicy?.retryExhausted || retryPolicy?.retryIntegrityBlocked || retryPolicy?.retryZeroBudgetBlocked) {
    return false;
  }
  return !privateProbeVerificationGap(trial);
}

function officialFailureFeedbackSummary(
  evidence: TerminalBenchOfficialRunEvidence,
  signals: readonly TerminalBenchOfficialFailureFeedbackTrialSignal[]
): TerminalBenchOfficialFailureFeedbackSummary {
  const assetGrounding = bridgeAssetGroundingCounts(signals);
  const assetGroundingPreflight = bridgeAssetGroundingPreflightCounts(evidence);
  const categoryCounts = Object.fromEntries(
    TERMINAL_BENCH_FAILURE_CATEGORIES.map((category) => [
      category,
      signals.filter((signal) => signal.category === category).length
    ])
  ) as Record<TerminalBenchFailureCategory, number>;
  return {
    officialRuns: 1,
    totalTrials: evidence.trials.length,
    signalTrials: signals.length,
    unresolvedOfficialTrials: evidence.trials.filter((trial) => trial.isResolved !== true).length,
    failedOfficialTrials: evidence.trials.filter((trial) => trial.isResolved === false).length,
    unknownResolutionTrials: evidence.trials.filter((trial) => trial.isResolved === null).length,
    bridgeProcessFailures: signals.filter((signal) => signal.reasons.includes("bridge_process_failed")).length,
    bridgeContainerSetupFailures: signals.filter((signal) => signal.reasons.includes("bridge_container_setup_failure")).length,
    bridgeVerificationMissing: signals.filter((signal) => signal.reasons.includes("bridge_verification_missing")).length,
    bridgeVerificationFailed: signals.filter((signal) => signal.reasons.includes("bridge_verification_failed")).length,
    bridgeExecutedCommandMissing: signals.filter((signal) => signal.reasons.includes("bridge_executed_command_missing")).length,
    bridgeExecutedCommandFailed: signals.filter((signal) => signal.reasons.includes("bridge_executed_command_failed")).length,
    bridgePrivateProbeVerificationGaps: signals.filter((signal) => signal.reasons.includes("private_probe_verification_gap")).length,
    localVerifierOverfitTrials: signals.filter((signal) => signal.reasons.includes("local_verifier_overfit")).length,
    futureIntentFinalAnswers: signals.filter((signal) => signal.reasons.includes("future_intent_final_answer")).length,
    bridgeAssetGroundingExpectedTrials: assetGrounding.expectedTrials,
    bridgeAssetGroundingMatchedTrials: assetGrounding.matchedTrials,
    bridgeAssetGroundingMissingTrials: assetGrounding.missingTrials,
    bridgeAssetGroundingExpectedTokens: assetGrounding.expectedTokens,
    bridgeAssetGroundingMatchedTokens: assetGrounding.matchedTokens,
    bridgeAssetGroundingMissingTokens: assetGrounding.missingTokens,
    generatedArtifactStubs: signals.filter((signal) => signal.reasons.includes("generated_artifact_stub")).length,
    taskConstraintViolations: signals.filter((signal) => signal.reasons.includes("task_constraint_violation")).length,
    bridgeRetryPolicyTrials: signals.filter((signal) => signal.bridgeRetryPolicy !== undefined).length,
    bridgeRetryPolicyRetriesUsed: sum(signals.map((signal) => signal.bridgeRetryPolicy?.retriesUsed ?? 0)),
    bridgeRetryPolicyExhausted: signals.filter((signal) => signal.reasons.includes("bridge_retry_exhausted")).length,
    bridgeRetryPolicyIntegrityBlocked: signals.filter((signal) => signal.reasons.includes("bridge_retry_integrity_blocked")).length,
    bridgeRetryPolicyZeroBudgetBlocked: signals.filter((signal) => signal.reasons.includes("bridge_retry_zero_budget")).length,
    bridgeRetryLastCommandFailures: signals.filter((signal) => signal.reasons.includes("bridge_retry_last_command_failure")).length,
    bridgeRetrySemanticVerifierFailures: signals.filter((signal) => signal.reasons.includes("bridge_retry_semantic_verifier_failure")).length,
    bridgeRetryDependencyInterpreterMismatches: signals.filter((signal) => signal.reasons.includes("bridge_retry_dependency_interpreter_mismatch")).length,
    bridgeProgressTrials: evidence.summary.bridgeProgressTrials ?? 0,
    bridgeProgressProcessRetries: evidence.summary.bridgeProgressProcessRetries ?? 0,
    bridgeProgressAttemptTimeouts: evidence.summary.bridgeProgressAttemptTimeouts ?? 0,
    bridgeProgressBridgeRetries: evidence.summary.bridgeProgressBridgeRetries ?? 0,
    bridgeProgressDone: evidence.summary.bridgeProgressDone ?? 0,
    bridgeProgressFailed: evidence.summary.bridgeProgressFailed ?? 0,
    bridgeAssetGroundingPreflightTrials: assetGroundingPreflight.trials,
    bridgeAssetGroundingPreflightCount: assetGroundingPreflight.count,
    bridgeAssetGroundingPreflightSucceeded: assetGroundingPreflight.succeeded,
    bridgeAssetGroundingPreflightFailed: assetGroundingPreflight.failed,
    integrityViolations: evidence.summary.integrityViolations,
    failureCategoryCounts: categoryCounts
  };
}

function normalizedOfficialFailureFeedbackSummary(
  summary: TerminalBenchOfficialFailureFeedbackSummary,
  signals: readonly TerminalBenchOfficialFailureFeedbackTrialSignal[]
): TerminalBenchOfficialFailureFeedbackSummary {
  const assetGrounding = bridgeAssetGroundingCounts(signals);
  const categoryCounts = Object.fromEntries(
    TERMINAL_BENCH_FAILURE_CATEGORIES.map((category) => [
      category,
      signals.filter((signal) => signal.category === category).length
    ])
  ) as Record<TerminalBenchFailureCategory, number>;
  return cleanObject<TerminalBenchOfficialFailureFeedbackSummary>({
    ...summary,
    signalTrials: signals.length,
    unresolvedOfficialTrials: signals.filter((signal) => signal.isResolved !== true).length,
    failedOfficialTrials: signals.filter((signal) => signal.isResolved === false).length,
    unknownResolutionTrials: signals.filter((signal) => signal.isResolved === null).length,
    bridgeProcessFailures: signals.filter((signal) => signal.reasons.includes("bridge_process_failed")).length,
    bridgeContainerSetupFailures: signals.filter((signal) => signal.reasons.includes("bridge_container_setup_failure")).length,
    bridgeVerificationMissing: signals.filter((signal) => signal.reasons.includes("bridge_verification_missing")).length,
    bridgeVerificationFailed: signals.filter((signal) => signal.reasons.includes("bridge_verification_failed")).length,
    bridgeExecutedCommandMissing: signals.filter((signal) => signal.reasons.includes("bridge_executed_command_missing")).length,
    bridgeExecutedCommandFailed: signals.filter((signal) => signal.reasons.includes("bridge_executed_command_failed")).length,
    bridgePrivateProbeVerificationGaps: signals.filter((signal) => signal.reasons.includes("private_probe_verification_gap")).length,
    localVerifierOverfitTrials: signals.filter((signal) => signal.reasons.includes("local_verifier_overfit")).length,
    futureIntentFinalAnswers: signals.filter((signal) => signal.reasons.includes("future_intent_final_answer")).length,
    bridgeAssetGroundingExpectedTrials: assetGrounding.expectedTrials,
    bridgeAssetGroundingMatchedTrials: assetGrounding.matchedTrials,
    bridgeAssetGroundingMissingTrials: assetGrounding.missingTrials,
    bridgeAssetGroundingExpectedTokens: assetGrounding.expectedTokens,
    bridgeAssetGroundingMatchedTokens: assetGrounding.matchedTokens,
    bridgeAssetGroundingMissingTokens: assetGrounding.missingTokens,
    generatedArtifactStubs: signals.filter((signal) => signal.reasons.includes("generated_artifact_stub")).length,
    taskConstraintViolations: signals.filter((signal) => signal.reasons.includes("task_constraint_violation")).length,
    bridgeRetryPolicyTrials: signals.filter((signal) => signal.bridgeRetryPolicy !== undefined).length,
    bridgeRetryPolicyRetriesUsed: sum(signals.map((signal) => signal.bridgeRetryPolicy?.retriesUsed ?? 0)),
    bridgeRetryPolicyExhausted: signals.filter((signal) => signal.reasons.includes("bridge_retry_exhausted")).length,
    bridgeRetryPolicyIntegrityBlocked: signals.filter((signal) => signal.reasons.includes("bridge_retry_integrity_blocked")).length,
    bridgeRetryPolicyZeroBudgetBlocked: signals.filter((signal) => signal.reasons.includes("bridge_retry_zero_budget")).length,
    bridgeRetryLastCommandFailures: signals.filter((signal) => signal.reasons.includes("bridge_retry_last_command_failure")).length,
    bridgeRetrySemanticVerifierFailures: signals.filter((signal) => signal.reasons.includes("bridge_retry_semantic_verifier_failure")).length,
    bridgeRetryDependencyInterpreterMismatches: signals.filter((signal) => signal.reasons.includes("bridge_retry_dependency_interpreter_mismatch")).length,
    failureCategoryCounts: categoryCounts
  });
}

function bridgeAssetGroundingCounts(signals: readonly TerminalBenchOfficialFailureFeedbackTrialSignal[]): {
  readonly expectedTrials: number;
  readonly matchedTrials: number;
  readonly missingTrials: number;
  readonly expectedTokens: number;
  readonly matchedTokens: number;
  readonly missingTokens: number;
} {
  const assetSignals = signals
    .map((signal) => signal.bridgeAssetGrounding)
    .filter((signal): signal is TerminalBenchOfficialFailureFeedbackAssetGroundingSignal => signal !== undefined);
  const expectedTrials = assetSignals.filter((signal) => signal.expectedTokens > 0).length;
  const matchedTrials = assetSignals.filter((signal) => signal.matchedTokens > 0).length;
  const missingTrials = assetSignals.filter((signal) => signal.missingTokens > 0).length;
  const expectedTokens = sum(assetSignals.map((signal) => signal.expectedTokens));
  const matchedTokens = sum(assetSignals.map((signal) => signal.matchedTokens));
  const missingTokens = sum(assetSignals.map((signal) => signal.missingTokens));
  return {
    expectedTrials,
    matchedTrials,
    missingTrials,
    expectedTokens,
    matchedTokens,
    missingTokens
  };
}

function bridgeAssetGroundingPreflightCounts(evidence: TerminalBenchOfficialRunEvidence): {
  readonly trials: number;
  readonly count: number;
  readonly succeeded: number;
  readonly failed: number;
} {
  const summary = evidence.summary;
  if (
    summary.bridgeAssetGroundingPreflightTrials !== undefined &&
    summary.bridgeAssetGroundingPreflightCount !== undefined &&
    summary.bridgeAssetGroundingPreflightSucceeded !== undefined &&
    summary.bridgeAssetGroundingPreflightFailed !== undefined
  ) {
    return {
      trials: summary.bridgeAssetGroundingPreflightTrials,
      count: summary.bridgeAssetGroundingPreflightCount,
      succeeded: summary.bridgeAssetGroundingPreflightSucceeded,
      failed: summary.bridgeAssetGroundingPreflightFailed
    };
  }
  let trials = 0;
  let count = 0;
  let succeeded = 0;
  let failed = 0;
  for (const trial of evidence.trials) {
    const preflight = assetGroundingPreflightCountsForTrial(trial);
    if (preflight.count > 0) {
      trials += 1;
      count += preflight.count;
      succeeded += preflight.succeeded;
      failed += preflight.failed;
    }
  }
  return { trials, count, succeeded, failed };
}

function officialFailureFeedbackCommands(
  options: TerminalBenchOfficialFailureFeedbackOptions,
  signals: readonly TerminalBenchOfficialFailureFeedbackTrialSignal[]
): TerminalBenchOfficialFailureFeedbackCommands {
  const evidencePath = options.evidencePath ?? "<official-evidence.json>";
  const repairStorePath = options.repairStorePath ?? ".omega/bench-repairs.json";
  const feedbackOut = options.feedbackOut ?? ".omega/tbench-attempt-feedback.json";
  const checkpointStorePath = options.checkpointStorePath ?? ".omega/bench-repair-checkpoints.json";
  const snapshotStorePath = options.snapshotStorePath ?? ".omega/bench-workspace-snapshots.json";
  const repairs = uniqueTaskSignals(signals)
    .filter((signal) => officialFailureSignalNeedsRepairCommand(signal))
    .map((signal) => {
      const repairRunId = `tb_repair_${safePathPart(signal.taskId)}`;
      const taskDir = options.taskDirById?.[signal.taskId] ?? `<task-dir-for-${signal.taskId}>`;
      return {
        taskId: signal.taskId,
        trialName: signal.trialName,
        repairRunId,
        repair: [
          "omega",
          "bench",
          "repair",
          taskDir,
          "--safe-integrity",
          "--repair-store",
          repairStorePath,
          "--repair-run-id",
          repairRunId,
          "--checkpoint-store",
          checkpointStorePath,
          "--snapshot-store",
          snapshotStorePath,
          "--capture-patch",
          "--json"
        ],
        harborRepairProof: [
          "omega",
          "bench",
          "harbor-repair-proof",
          evidencePath,
          "--task-id",
          signal.taskId,
          "--repair-store",
          repairStorePath,
          "--repair-run-id",
          repairRunId,
          "--out",
          `.omega/harbor-repair-proof-${safePathPart(signal.taskId)}.json`,
          "--check",
          "--json"
        ]
      };
    });
  return {
    attemptFeedback: [
      "omega",
      "bench",
      "attempt-feedback",
      "--official-evidence",
      evidencePath,
      "--out",
      feedbackOut,
      "--json"
    ],
    repairs
  };
}

function officialFailureSignalNeedsRepairCommand(
  signal: TerminalBenchOfficialFailureFeedbackTrialSignal
): boolean {
  const actionableReasons: readonly TerminalBenchOfficialFailureFeedbackReason[] = [
    "unresolved_official_trial",
    "unknown_resolution_trial",
    "bridge_process_failed",
    "bridge_progress_attempt_timeout",
    "bridge_container_setup_failure",
    "bridge_verification_missing",
    "bridge_verification_failed",
    "bridge_executed_command_missing",
    "bridge_executed_command_failed",
    "private_probe_verification_gap",
    "local_verifier_overfit",
    "future_intent_final_answer",
    "asset_grounding_gap",
    "generated_artifact_stub",
    "integrity_violation",
    "bridge_retry_exhausted",
    "bridge_retry_integrity_blocked",
    "bridge_retry_zero_budget",
    "bridge_retry_last_command_failure",
    "bridge_retry_semantic_verifier_failure"
  ];
  return signal.reasons.some((reason) => actionableReasons.includes(reason));
}

function uniqueTaskSignals(
  signals: readonly TerminalBenchOfficialFailureFeedbackTrialSignal[]
): readonly TerminalBenchOfficialFailureFeedbackTrialSignal[] {
  const seen = new Set<string>();
  const unique: TerminalBenchOfficialFailureFeedbackTrialSignal[] = [];
  for (const signal of signals) {
    if (seen.has(signal.taskId)) {
      continue;
    }
    seen.add(signal.taskId);
    unique.push(signal);
  }
  return unique;
}

function bridgeHasFutureIntentFinalAnswer(
  bridge: TerminalBenchOfficialTrialEvidence["bridgeVerification"] | undefined
): boolean {
  return (bridge?.missingFields ?? []).includes("futureIntentFinalAnswer");
}

function privateProbeVerificationGap(
  trial: TerminalBenchOfficialTrialEvidence
): boolean {
  const bridge = trial.bridgeVerification;
  if (trial.isResolved === true || bridge === undefined || bridge.status !== "passed" || bridge.passed !== true) {
    return false;
  }
  if (bridgeExecutedCommandStatus(trial) !== "matched") {
    return false;
  }
  return isPrivateOmegaProbeVerificationCommand(bridge.verificationCommand ?? "") ||
    isPrivateOmegaProbeVerificationCommand(bridge.executedCommand?.commandPreview ?? "");
}

function rankedStrategyIds(strategyIds: readonly string[]): readonly string[] {
  return uniqueKnownStrategyIds([...strategyIds, ...DEFAULT_ATTEMPT_STRATEGY_IDS]);
}

function uniqueKnownStrategyIds(strategyIds: readonly string[]): readonly string[] {
  const allowed = new Set<string>(SUPPORTED_ATTEMPT_STRATEGY_IDS);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const strategyId of strategyIds) {
    if (!allowed.has(strategyId) || seen.has(strategyId)) {
      continue;
    }
    seen.add(strategyId);
    ids.push(strategyId);
  }
  return ids;
}

function uniqueStrings<T extends string>(values: readonly T[]): T[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))) as T[];
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function boundedText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function safePathPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "task";
}

function safeRefPart(value: string): string {
  return encodeURIComponent(value).replace(/%/g, "~");
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonObjectArrayValue(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringArrayValue(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : [];
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (value === null || typeof value !== "object") {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const TERMINAL_BENCH_FAILURE_CATEGORIES: readonly TerminalBenchFailureCategory[] = [
  "missing_artifact",
  "dependency_missing",
  "syntax_or_compile_error",
  "test_assertion",
  "timeout",
  "permission",
  "tool_error",
  "sandbox_error",
  "controller_error",
  "insufficient_action",
  "unknown"
];
