import { createHash } from "node:crypto";
import {
  nowIso,
  type JsonObject,
  type JsonValue,
  type OmegaWorkerPatchCapture,
  type OmegaWorkerPatchPolicyEval,
  type OmegaWorkerPatchRiskLevel
} from "@omega/core";
import type { TerminalBenchFailureCategory, TerminalBenchRepairRunRecord } from "./types.js";
import type { TerminalBenchOfficialRunEvidence } from "./types.js";
import {
  normalizeTerminalBenchOfficialFailureFeedback,
  type TerminalBenchOfficialFailureFeedback
} from "./official-failure-feedback.js";

export const OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_PROTOCOL = "omega-terminal-bench-attempt-strategy/v0" as const;
export const OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL = "omega-terminal-bench-attempt-strategy-feedback/v0" as const;

export interface TerminalBenchAttemptStrategy {
  readonly id: string;
  readonly title: string;
  readonly focus: string;
  readonly instructions: readonly string[];
}

export interface TerminalBenchAttemptStrategySelection {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_PROTOCOL;
  readonly attemptIndex: number;
  readonly profileIndex: number;
  readonly strategy: TerminalBenchAttemptStrategy;
  readonly availableStrategyIds: readonly string[];
}

export type TerminalBenchAttemptStrategyFeedbackFindingKind =
  | "official_unresolved_trial"
  | "official_unfinished_trajectory"
  | "official_bridge_process_failure"
  | "official_bridge_timeout_recovery"
  | "official_bridge_container_setup_failure"
  | "official_bridge_verification_gap"
  | "official_local_verifier_overfit"
  | "official_last_command_failure"
  | "official_semantic_verifier_failure"
  | "official_dependency_interpreter_mismatch"
  | "official_bridge_retry_fail_closed"
  | "official_asset_grounding_gap"
  | "official_generated_artifact_stub"
  | "official_integrity_violation"
  | "dependency_or_environment_failure"
  | "test_or_compile_failure"
  | "spec_or_missing_artifact_failure"
  | "timeout_or_controller_failure"
  | "no_effective_patch"
  | "large_patch"
  | "risky_patch_policy"
  | "warning_patch_policy"
  | "successful_low_risk_patch";

export interface TerminalBenchAttemptStrategyFeedbackFinding {
  readonly findingId: string;
  readonly kind: TerminalBenchAttemptStrategyFeedbackFindingKind;
  readonly summary: string;
  readonly strategyIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface TerminalBenchAttemptStrategyFeedbackMetrics {
  readonly officialFailureFeedbacks: number;
  readonly officialRuns: number;
  readonly unresolvedOfficialTrials: number;
  readonly failedOfficialTrials: number;
  readonly unknownResolutionTrials: number;
  readonly officialBridgeProcessFailures: number;
  readonly officialBridgeProgressAttemptTimeouts: number;
  readonly officialBridgeContainerSetupFailures: number;
  readonly officialBridgeVerificationMissing: number;
  readonly officialBridgeVerificationFailed: number;
  readonly officialBridgeExecutedCommandMissing: number;
  readonly officialBridgeExecutedCommandFailed: number;
  readonly officialBridgePrivateProbeVerificationGaps: number;
  readonly officialLocalVerifierOverfitTrials: number;
  readonly officialFutureIntentFinalAnswers: number;
  readonly officialBridgeAssetGroundingExpectedTrials: number;
  readonly officialBridgeAssetGroundingMatchedTrials: number;
  readonly officialBridgeAssetGroundingMissingTrials: number;
  readonly officialBridgeAssetGroundingExpectedTokens: number;
  readonly officialBridgeAssetGroundingMatchedTokens: number;
  readonly officialBridgeAssetGroundingMissingTokens: number;
  readonly officialGeneratedArtifactStubs: number;
  readonly officialBridgeRetryPolicyTrials: number;
  readonly officialBridgeRetryPolicyRetriesUsed: number;
  readonly officialBridgeRetryPolicyExhausted: number;
  readonly officialBridgeRetryPolicyIntegrityBlocked: number;
  readonly officialBridgeRetryPolicyZeroBudgetBlocked: number;
  readonly officialBridgeRetryLastCommandFailures: number;
  readonly officialBridgeRetrySemanticVerifierFailures: number;
  readonly officialBridgeRetryDependencyInterpreterMismatches: number;
  readonly officialIntegrityViolations: number;
  readonly repairRuns: number;
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly errorRuns: number;
  readonly patchCaptures: number;
  readonly emptyPatchCaptures: number;
  readonly maxFilesChanged: number;
  readonly averageFilesChanged: number;
  readonly maxPatchRiskLevel: OmegaWorkerPatchRiskLevel;
  readonly patchPolicyEvals: number;
  readonly blockedPatchPolicyEvals: number;
  readonly warningPatchPolicyEvals: number;
}

export interface TerminalBenchAttemptStrategyFeedback {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL;
  readonly feedbackId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly taskId?: string;
  readonly recommendedStrategyIds: readonly string[];
  readonly metrics: TerminalBenchAttemptStrategyFeedbackMetrics;
  readonly findings: readonly TerminalBenchAttemptStrategyFeedbackFinding[];
  readonly sourceRepairRunIds: readonly string[];
  readonly sourceOfficialFailureFeedbackIds: readonly string[];
  readonly sourceOfficialEvidenceIds?: readonly string[];
  readonly sourceOfficialRunIds?: readonly string[];
  readonly sourcePatchCaptureIds: readonly string[];
  readonly sourcePatchPolicyEvalIds: readonly string[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface CreateTerminalBenchAttemptStrategyFeedbackInput {
  readonly taskId?: string;
  readonly officialFailureFeedbacks?: readonly TerminalBenchOfficialFailureFeedback[];
  readonly repairRecords?: readonly TerminalBenchRepairRunRecord[];
  readonly patchCaptures?: readonly OmegaWorkerPatchCapture[];
  readonly patchPolicyEvals?: readonly OmegaWorkerPatchPolicyEval[];
  readonly createdAt?: string;
  readonly feedbackId?: string;
  readonly metadata?: JsonObject;
}

const supportedStrategies = [
  {
    id: "baseline-repair",
    title: "Baseline Repair Loop",
    focus: "balanced inspect, implement, and verify behavior",
    instructions: [
      "Run the normal disciplined inspect -> hypothesize -> implement -> verify loop.",
      "Prefer the smallest correct change that satisfies the task's explicit success criterion."
    ]
  },
  {
    id: "test-first",
    title: "Test-First Diagnosis",
    focus: "run available checks early and let failures drive the plan",
    instructions: [
      "Before editing, run the narrowest available test or verifier to capture the current failure.",
      "Use the exact failing output as the main guide for the first fix, then re-run the same check."
    ]
  },
  {
    id: "spec-audit",
    title: "Specification Audit",
    focus: "extract exact output, file, schema, and edge-case requirements before changing code",
    instructions: [
      "Spend extra effort reading instructions, configs, fixtures, and tests for exact formats and edge cases.",
      "Create or run small local probes that confirm the required shape before doing broad implementation."
    ]
  },
  {
    id: "dependency-scout",
    title: "Dependency And Environment Scout",
    focus: "resolve missing tools, services, package state, permissions, and runtime assumptions",
    instructions: [
      "Inspect installed tools, package managers, environment variables, services, and permissions relevant to the task.",
      "If a required dependency is missing, install or configure it non-interactively instead of abandoning the task."
    ]
  },
  {
    id: "adversarial-verifier",
    title: "Adversarial Verification",
    focus: "stress hidden-test behavior, boundary cases, idempotence, and artifact correctness",
    instructions: [
      "After the first fix, try to break it with edge cases, repeated runs, path/permission checks, and exact-output checks.",
      "Do not stop at a green narrow check if a hidden grader is likely to test broader or malformed inputs."
    ]
  },
  {
    id: "asset-verifier",
    title: "Asset Verifier",
    focus: "prove real supplied-asset behavior and reject fake generated artifacts",
    instructions: [
      "Inspect supplied checkpoints, vocabularies, fixtures, data files, and public verifier inputs before implementing generated artifacts.",
      "Verify with a task-shaped command that loads the real assets; placeholder, fixed-value, toy, canned, partial-vocabulary, or simplified asset behavior is a failure even when compile or smoke output succeeds."
    ]
  }
] as const satisfies readonly TerminalBenchAttemptStrategy[];

export const TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS: readonly string[] = [
  "baseline-repair",
  "test-first",
  "spec-audit",
  "dependency-scout",
  "adversarial-verifier"
];
export const TERMINAL_BENCH_SUPPORTED_ATTEMPT_STRATEGY_IDS: readonly string[] = supportedStrategies.map((strategy) => strategy.id);
export const TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGIES: readonly TerminalBenchAttemptStrategy[] =
  TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS.map((id) => strategyById(id));

export function selectTerminalBenchAttemptStrategy(input: {
  readonly attemptIndex?: number | string | null;
  readonly strategyId?: string | null;
  readonly strategyIds?: readonly string[] | string | null;
} = {}): TerminalBenchAttemptStrategySelection {
  const strategyIds = normalizeStrategyIds(input.strategyIds);
  const strategies = strategyIds.map((id) => strategyById(id));
  const explicitStrategy = input.strategyId !== undefined && input.strategyId !== null && input.strategyId.trim().length > 0
    ? strategyById(input.strategyId)
    : undefined;
  const attemptIndex = normalizeAttemptIndex(input.attemptIndex);
  const availableStrategies = explicitStrategy !== undefined ? [explicitStrategy] : strategies;
  const profileIndex = availableStrategies.length === 0 ? 0 : attemptIndex % availableStrategies.length;
  const strategy = availableStrategies[profileIndex] ?? strategyById("baseline-repair");
  return {
    protocol: OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_PROTOCOL,
    attemptIndex,
    profileIndex,
    strategy,
    availableStrategyIds: availableStrategies.map((item) => item.id)
  };
}

export function terminalBenchAttemptStrategyPrompt(selection: TerminalBenchAttemptStrategySelection | TerminalBenchAttemptStrategy): string {
  const strategy = isSelection(selection) ? selection.strategy : selection;
  const header = `Attempt strategy: ${strategy.title} (${strategy.id}). Focus: ${strategy.focus}.`;
  return [
    header,
    ...strategy.instructions.map((instruction) => `- ${instruction}`)
  ].join("\n");
}

export function terminalBenchAttemptStrategyIdsEnv(strategyIds: readonly string[] = TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS): string {
  const ids = normalizeStrategyIds(strategyIds);
  return ids.join(",");
}

export function createTerminalBenchAttemptStrategyFeedback(
  input: CreateTerminalBenchAttemptStrategyFeedbackInput = {}
): TerminalBenchAttemptStrategyFeedback {
  const createdAt = input.createdAt ?? nowIso();
  const officialFailureFeedbacks = (input.officialFailureFeedbacks ?? [])
    .map((feedback) => normalizeTerminalBenchOfficialFailureFeedback(feedback));
  const repairRecords = input.repairRecords ?? [];
  const patchCaptures = input.patchCaptures ?? [];
  const patchPolicyEvals = input.patchPolicyEvals ?? [];
  const findings = attemptStrategyFeedbackFindings(officialFailureFeedbacks, repairRecords, patchCaptures, patchPolicyEvals);
  const recommendedStrategyIds = findings.length > 0 ? rankedAttemptStrategyIds(findings) : [];
  const metrics = attemptStrategyFeedbackMetrics(officialFailureFeedbacks, repairRecords, patchCaptures, patchPolicyEvals);
  const sourceOfficialFailureFeedbackIds = uniqueStrings(officialFailureFeedbacks.map((feedback) => feedback.feedbackId));
  const sourceOfficialEvidenceIds = uniqueStrings(officialFailureFeedbacks.map((feedback) => feedback.evidenceId));
  const sourceOfficialRunIds = uniqueStrings(officialFailureFeedbacks.map((feedback) => feedback.runId));
  const sourceRepairRunIds = uniqueStrings(repairRecords.map((record) => record.id));
  const sourcePatchCaptureIds = uniqueStrings(patchCaptures.map((capture) => capture.captureId));
  const sourcePatchPolicyEvalIds = uniqueStrings(patchPolicyEvals.map((evalResult) => evalResult.evalId));
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_ATTEMPT_STRATEGY_FEEDBACK_PROTOCOL,
    createdAt,
    taskId: input.taskId,
    recommendedStrategyIds,
    metrics,
    findings,
    sourceOfficialFailureFeedbackIds,
    sourceOfficialEvidenceIds,
    sourceOfficialRunIds,
    sourceRepairRunIds,
    sourcePatchCaptureIds,
    sourcePatchPolicyEvalIds,
    summary: defaultFeedbackSummary(recommendedStrategyIds, metrics, findings),
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    ...shape,
    feedbackId: input.feedbackId ?? `tb-attempt-feedback-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchAttemptStrategyFeedback;
}

export function terminalBenchAttemptStrategyIdsFromFeedback(
  feedback: TerminalBenchAttemptStrategyFeedback
): readonly string[] {
  return feedback.recommendedStrategyIds.length > 0
    ? normalizeStrategyIds(feedback.recommendedStrategyIds)
    : [];
}

export function terminalBenchAttemptFeedbackBridgeHint(
  feedback: TerminalBenchAttemptStrategyFeedback
): string | undefined {
  const strategies = feedback.recommendedStrategyIds.length > 0
    ? normalizeStrategyIds(feedback.recommendedStrategyIds).slice(0, 6)
    : [];
  const findingKinds = uniqueStrings((feedback.findings ?? []).map((finding) => finding.kind)).slice(0, 8);
  const metrics = [
    metricHint("unresolved", feedback.metrics?.unresolvedOfficialTrials),
    metricHint("bridge_process", feedback.metrics?.officialBridgeProcessFailures),
    metricHint("bridge_timeout", feedback.metrics?.officialBridgeProgressAttemptTimeouts),
    metricHint("bridge_container_setup", feedback.metrics?.officialBridgeContainerSetupFailures),
    metricHint("bridge_missing", feedback.metrics?.officialBridgeVerificationMissing),
    metricHint("bridge_failed", feedback.metrics?.officialBridgeVerificationFailed),
    metricHint("executed_missing", feedback.metrics?.officialBridgeExecutedCommandMissing),
    metricHint("executed_failed", feedback.metrics?.officialBridgeExecutedCommandFailed),
    metricHint("private_probe_gap", feedback.metrics?.officialBridgePrivateProbeVerificationGaps),
    metricHint("local_verifier_overfit", feedback.metrics?.officialLocalVerifierOverfitTrials),
    metricHint("future_intent", feedback.metrics?.officialFutureIntentFinalAnswers),
    metricHint("asset_grounding_missing", feedback.metrics?.officialBridgeAssetGroundingMissingTrials),
    metricHint("asset_grounding_missing_tokens", feedback.metrics?.officialBridgeAssetGroundingMissingTokens),
    metricHint("generated_stub", feedback.metrics?.officialGeneratedArtifactStubs),
    metricHint("retry_exhausted", feedback.metrics?.officialBridgeRetryPolicyExhausted),
    metricHint("retry_integrity", feedback.metrics?.officialBridgeRetryPolicyIntegrityBlocked),
    metricHint("retry_zero_budget", feedback.metrics?.officialBridgeRetryPolicyZeroBudgetBlocked),
    metricHint("last_command", feedback.metrics?.officialBridgeRetryLastCommandFailures),
    metricHint("semantic_verifier", feedback.metrics?.officialBridgeRetrySemanticVerifierFailures),
    metricHint("dependency_interpreter", feedback.metrics?.officialBridgeRetryDependencyInterpreterMismatches),
    metricHint("integrity", feedback.metrics?.officialIntegrityViolations)
  ].filter((item): item is string => item !== undefined);
  const parts = [
    strategies.length > 0 ? `strategies=${strategies.join(",")}` : undefined,
    findingKinds.length > 0 ? `findings=${findingKinds.join(",")}` : undefined,
    metrics.length > 0 ? `metrics=${metrics.join(",")}` : undefined
  ].filter((item): item is string => item !== undefined);
  if (parts.length === 0) {
    return undefined;
  }
  return boundedBridgeHint(parts.join(";"));
}

export function terminalBenchAttemptFeedbackMatchesOfficialEvidence(
  feedback: TerminalBenchAttemptStrategyFeedback,
  evidence: TerminalBenchOfficialRunEvidence
): boolean {
  const sourceEvidenceIds = feedback.sourceOfficialEvidenceIds ?? [];
  if (sourceEvidenceIds.length > 0) {
    return sourceEvidenceIds.includes(evidence.id);
  }
  const sourceRunIds = feedback.sourceOfficialRunIds ?? [];
  if (sourceRunIds.length > 0) {
    return sourceRunIds.includes(evidence.metadata.runId);
  }
  return true;
}

export function terminalBenchAttemptStrategyFeedbackToJson(
  feedback: TerminalBenchAttemptStrategyFeedback
): JsonObject {
  return cleanObject(feedback);
}

export function summarizeTerminalBenchAttemptStrategyFeedback(
  feedback: TerminalBenchAttemptStrategyFeedback
): JsonObject {
  return cleanObject({
    protocol: feedback.protocol,
    feedbackId: feedback.feedbackId,
    taskId: feedback.taskId,
    recommendedStrategyIds: feedback.recommendedStrategyIds,
    sourceOfficialEvidenceIds: feedback.sourceOfficialEvidenceIds,
    sourceOfficialRunIds: feedback.sourceOfficialRunIds,
    officialFailureFeedbacks: feedback.metrics.officialFailureFeedbacks,
    unresolvedOfficialTrials: feedback.metrics.unresolvedOfficialTrials,
    officialBridgeProcessFailures: feedback.metrics.officialBridgeProcessFailures,
    officialBridgeProgressAttemptTimeouts: feedback.metrics.officialBridgeProgressAttemptTimeouts,
    officialBridgeContainerSetupFailures: feedback.metrics.officialBridgeContainerSetupFailures,
    officialBridgeVerificationMissing: feedback.metrics.officialBridgeVerificationMissing,
    officialBridgeVerificationFailed: feedback.metrics.officialBridgeVerificationFailed,
    officialBridgePrivateProbeVerificationGaps: feedback.metrics.officialBridgePrivateProbeVerificationGaps,
    officialLocalVerifierOverfitTrials: feedback.metrics.officialLocalVerifierOverfitTrials,
    officialFutureIntentFinalAnswers: feedback.metrics.officialFutureIntentFinalAnswers,
    officialBridgeAssetGroundingMissingTrials: feedback.metrics.officialBridgeAssetGroundingMissingTrials,
    officialBridgeAssetGroundingMissingTokens: feedback.metrics.officialBridgeAssetGroundingMissingTokens,
    officialGeneratedArtifactStubs: feedback.metrics.officialGeneratedArtifactStubs,
    officialBridgeRetryPolicyTrials: feedback.metrics.officialBridgeRetryPolicyTrials,
    officialBridgeRetryPolicyRetriesUsed: feedback.metrics.officialBridgeRetryPolicyRetriesUsed,
    officialBridgeRetryPolicyExhausted: feedback.metrics.officialBridgeRetryPolicyExhausted,
    officialBridgeRetryPolicyIntegrityBlocked: feedback.metrics.officialBridgeRetryPolicyIntegrityBlocked,
    officialBridgeRetryPolicyZeroBudgetBlocked: feedback.metrics.officialBridgeRetryPolicyZeroBudgetBlocked,
    officialBridgeRetryLastCommandFailures: feedback.metrics.officialBridgeRetryLastCommandFailures,
    officialBridgeRetrySemanticVerifierFailures: feedback.metrics.officialBridgeRetrySemanticVerifierFailures,
    officialBridgeRetryDependencyInterpreterMismatches: feedback.metrics.officialBridgeRetryDependencyInterpreterMismatches,
    repairRuns: feedback.metrics.repairRuns,
    patchCaptures: feedback.metrics.patchCaptures,
    maxPatchRiskLevel: feedback.metrics.maxPatchRiskLevel,
    blockedPatchPolicyEvals: feedback.metrics.blockedPatchPolicyEvals,
    findings: feedback.findings.length
  });
}

function normalizeAttemptIndex(value: number | string | null | undefined): number {
  if (value === undefined || value === null || value === "") {
    return 0;
  }
  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.floor(parsed);
}

function attemptStrategyFeedbackFindings(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[],
  repairRecords: readonly TerminalBenchRepairRunRecord[],
  patchCaptures: readonly OmegaWorkerPatchCapture[],
  patchPolicyEvals: readonly OmegaWorkerPatchPolicyEval[]
): TerminalBenchAttemptStrategyFeedbackFinding[] {
  const findings: TerminalBenchAttemptStrategyFeedbackFinding[] = [];
  if (officialFailureFeedbacks.some((feedback) => feedback.summary.unresolvedOfficialTrials > 0 || feedback.summary.unknownResolutionTrials > 0)) {
    findings.push(feedbackFinding({
      kind: "official_unresolved_trial",
      summary: "Official benchmark evidence has unresolved or unknown-resolution trials, so the next attempt should use failure-specific repair discipline.",
      strategyIds: officialFailureStrategyIds(officialFailureFeedbacks),
      evidenceRefs: officialFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        unresolvedOfficialTrials: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.unresolvedOfficialTrials)),
        failedOfficialTrials: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.failedOfficialTrials)),
        unknownResolutionTrials: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.unknownResolutionTrials))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => feedback.summary.generatedArtifactStubs > 0)) {
    findings.push(feedbackFinding({
      kind: "official_generated_artifact_stub",
      summary: "Official benchmark evidence found generated artifacts with placeholder, toy, fake, hardcoded, simplified, fixed-value, or missing real asset-loading behavior.",
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      evidenceRefs: officialGeneratedArtifactStubEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        generatedArtifactStubs: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.generatedArtifactStubs))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => bridgeAssetGroundingMissingTrials(feedback) > 0 || bridgeAssetGroundingMissingTokens(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_asset_grounding_gap",
      summary: "Official benchmark evidence discovered supplied assets that were not grounded in bridge proof; the next attempt should load or exercise real assets before accepting verification.",
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      evidenceRefs: officialAssetGroundingGapEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeAssetGroundingExpectedTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingExpectedTrials(feedback))),
        bridgeAssetGroundingMatchedTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMatchedTrials(feedback))),
        bridgeAssetGroundingMissingTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMissingTrials(feedback))),
        bridgeAssetGroundingExpectedTokens: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingExpectedTokens(feedback))),
        bridgeAssetGroundingMatchedTokens: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMatchedTokens(feedback))),
        bridgeAssetGroundingMissingTokens: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMissingTokens(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => localVerifierOverfitTrials(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_local_verifier_overfit",
      summary: "Official benchmark evidence failed despite passed, matched bridge verification; the local verifier was too weak or overfit to non-hidden behavior.",
      strategyIds: ["adversarial-verifier", "spec-audit", "test-first", "asset-verifier"],
      evidenceRefs: officialFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        localVerifierOverfitTrials: sum(officialFailureFeedbacks.map((feedback) => localVerifierOverfitTrials(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => futureIntentFinalAnswers(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_unfinished_trajectory",
      summary: "Official benchmark evidence found final answers that described future action instead of executing the next repair or verifier step.",
      strategyIds: ["test-first", "baseline-repair", "adversarial-verifier", "spec-audit"],
      evidenceRefs: officialFutureIntentFinalAnswerEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        futureIntentFinalAnswers: sum(officialFailureFeedbacks.map((feedback) => futureIntentFinalAnswers(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => bridgeProcessFailures(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_bridge_process_failure",
      summary: "Official benchmark evidence has bridge process or runtime failures before verification proof.",
      strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      evidenceRefs: officialBridgeProcessFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeProcessFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeProcessFailures(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => bridgeProgressAttemptTimeouts(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_bridge_timeout_recovery",
      summary: "Official benchmark evidence has bridge progress attempt timeouts; bounded controller timeout recovery should lead before broad watchdog reruns.",
      strategyIds: ["dependency-scout", "baseline-repair", "test-first", "spec-audit"],
      evidenceRefs: officialBridgeProgressAttemptTimeoutEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeProgressAttemptTimeouts: sum(officialFailureFeedbacks.map((feedback) => bridgeProgressAttemptTimeouts(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => bridgeContainerSetupFailures(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_bridge_container_setup_failure",
      summary: "Official benchmark evidence has Docker/Compose container, main-service, or sidecar setup failures before verification proof.",
      strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      evidenceRefs: officialBridgeContainerSetupFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeContainerSetupFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeContainerSetupFailures(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => bridgeRetryDependencyInterpreterMismatches(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_dependency_interpreter_mismatch",
      summary: "Official benchmark evidence has bridge retries focused on dependency/interpreter mismatch; the next attempt should bind installs and verification to the same interpreter.",
      strategyIds: ["dependency-scout", "test-first", "baseline-repair", "spec-audit"],
      evidenceRefs: officialBridgeRetryDependencyInterpreterMismatchEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeRetryDependencyInterpreterMismatches: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryDependencyInterpreterMismatches(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => bridgeRetryLastCommandFailures(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_last_command_failure",
      summary: "Official benchmark evidence has bridge retries focused on a failed terminal command; the next attempt should repair implementation behavior from that output.",
      strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      evidenceRefs: officialBridgeRetryLastCommandFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeRetryLastCommandFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryLastCommandFailures(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => bridgeRetrySemanticVerifierFailures(feedback) > 0)) {
    findings.push(feedbackFinding({
      kind: "official_semantic_verifier_failure",
      summary: "Official benchmark evidence has bridge retries focused on semantic verifier failure or timeout; the next attempt should repair implementation behavior and rerun the task-shaped verifier before proof.",
      strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      evidenceRefs: officialBridgeRetrySemanticVerifierFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeRetrySemanticVerifierFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeRetrySemanticVerifierFailures(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) =>
    feedback.summary.bridgeVerificationMissing > 0 ||
    feedback.summary.bridgeVerificationFailed > 0 ||
    feedback.summary.bridgeExecutedCommandMissing > 0 ||
    feedback.summary.bridgeExecutedCommandFailed > 0 ||
    bridgePrivateProbeVerificationGaps(feedback) > 0
  )) {
    findings.push(feedbackFinding({
      kind: "official_bridge_verification_gap",
      summary: "Official benchmark evidence has missing, failed, unexecuted, or private-probe-only bridge-verification proof.",
      strategyIds: ["spec-audit", "adversarial-verifier", "test-first"],
      evidenceRefs: officialFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeVerificationMissing: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeVerificationMissing)),
        bridgeVerificationFailed: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeVerificationFailed)),
        bridgeExecutedCommandMissing: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeExecutedCommandMissing)),
        bridgeExecutedCommandFailed: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeExecutedCommandFailed)),
        bridgePrivateProbeVerificationGaps: sum(officialFailureFeedbacks.map((feedback) => bridgePrivateProbeVerificationGaps(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) =>
    bridgeRetryPolicyExhausted(feedback) > 0 ||
    bridgeRetryPolicyIntegrityBlocked(feedback) > 0 ||
    bridgeRetryPolicyZeroBudgetBlocked(feedback) > 0
  )) {
    findings.push(feedbackFinding({
      kind: "official_bridge_retry_fail_closed",
      summary: "Official benchmark evidence has adaptive bridge retry policies that exhausted, integrity-blocked, or had zero retry budget.",
      strategyIds: ["adversarial-verifier", "spec-audit", "test-first"],
      evidenceRefs: officialBridgeRetryPolicyEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        bridgeRetryPolicyTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyTrials(feedback))),
        bridgeRetryPolicyRetriesUsed: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyRetriesUsed(feedback))),
        bridgeRetryPolicyExhausted: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyExhausted(feedback))),
        bridgeRetryPolicyIntegrityBlocked: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyIntegrityBlocked(feedback))),
        bridgeRetryPolicyZeroBudgetBlocked: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyZeroBudgetBlocked(feedback)))
      })
    }));
  }
  if (officialFailureFeedbacks.some((feedback) => feedback.summary.integrityViolations > 0)) {
    findings.push(feedbackFinding({
      kind: "official_integrity_violation",
      summary: "Official benchmark evidence has integrity violations, so anti-leak and read-only asset discipline must lead.",
      strategyIds: ["spec-audit", "adversarial-verifier", "dependency-scout"],
      evidenceRefs: officialFailureEvidenceRefs(officialFailureFeedbacks),
      metadata: cleanObject({
        integrityViolations: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.integrityViolations))
      })
    }));
  }

  const categories = repairRecords
    .map((record) => record.failureAnalysis?.primaryCategory)
    .filter((category): category is TerminalBenchFailureCategory => category !== undefined);
  if (categories.some((category) => category === "dependency_missing" || category === "permission" || category === "tool_error" || category === "sandbox_error")) {
    findings.push(feedbackFinding({
      kind: "dependency_or_environment_failure",
      summary: "Prior repairs failed on dependency, permission, tool, or sandbox setup signals.",
      strategyIds: ["dependency-scout", "test-first"],
      evidenceRefs: repairRecordsWithCategories(repairRecords, ["dependency_missing", "permission", "tool_error", "sandbox_error"]).map((record) => `omega://terminal-bench-repairs/${record.id}`)
    }));
  }
  if (categories.some((category) => category === "syntax_or_compile_error" || category === "test_assertion")) {
    findings.push(feedbackFinding({
      kind: "test_or_compile_failure",
      summary: "Prior repairs failed on compile or test assertions, so earlier verifier feedback should drive the attempt.",
      strategyIds: ["test-first", "adversarial-verifier"],
      evidenceRefs: repairRecordsWithCategories(repairRecords, ["syntax_or_compile_error", "test_assertion"]).map((record) => `omega://terminal-bench-repairs/${record.id}`)
    }));
  }
  if (categories.some((category) => category === "missing_artifact" || category === "insufficient_action" || category === "unknown")) {
    findings.push(feedbackFinding({
      kind: "spec_or_missing_artifact_failure",
      summary: "Prior repairs missed required artifacts or failed without a specific error, so specification audit should lead.",
      strategyIds: ["spec-audit", "baseline-repair"],
      evidenceRefs: repairRecordsWithCategories(repairRecords, ["missing_artifact", "insufficient_action", "unknown"]).map((record) => `omega://terminal-bench-repairs/${record.id}`)
    }));
  }
  if (categories.some((category) => category === "timeout" || category === "controller_error")) {
    findings.push(feedbackFinding({
      kind: "timeout_or_controller_failure",
      summary: "Prior repairs hit timeout or controller failure signals, so environment and narrow-test discipline should come earlier.",
      strategyIds: ["dependency-scout", "test-first"],
      evidenceRefs: repairRecordsWithCategories(repairRecords, ["timeout", "controller_error"]).map((record) => `omega://terminal-bench-repairs/${record.id}`)
    }));
  }

  const failedRuns = repairRecords.filter((record) => record.status !== "passed");
  const emptyPatches = patchCaptures.filter((capture) => capture.stats.filesChanged === 0);
  if ((failedRuns.length > 0 && patchCaptures.length === 0) || emptyPatches.length > 0) {
    findings.push(feedbackFinding({
      kind: "no_effective_patch",
      summary: "Prior failed repairs produced no captured patch or an empty captured patch.",
      strategyIds: ["baseline-repair", "test-first"],
      evidenceRefs: [
        ...failedRuns.map((record) => `omega://terminal-bench-repairs/${record.id}`),
        ...emptyPatches.map((capture) => `omega://worker-patch-captures/${capture.captureId}`)
      ]
    }));
  }
  const largePatches = patchCaptures.filter((capture) =>
    capture.stats.filesChanged > 25 || capture.stats.insertions > 1_000 || capture.stats.deletions > 500 || capture.omittedFiles > 0 || capture.diffTruncated
  );
  if (largePatches.length > 0) {
    findings.push(feedbackFinding({
      kind: "large_patch",
      summary: "Prior patches exceeded review-size or completeness thresholds.",
      strategyIds: ["spec-audit", "adversarial-verifier"],
      evidenceRefs: largePatches.map((capture) => `omega://worker-patch-captures/${capture.captureId}`)
    }));
  }
  const blockedPolicy = patchPolicyEvals.filter((evalResult) => evalResult.status === "blocked" || evalResult.riskLevel === "critical" || evalResult.riskLevel === "high");
  if (blockedPolicy.length > 0) {
    findings.push(feedbackFinding({
      kind: "risky_patch_policy",
      summary: "Prior patch policy evals blocked or marked high-risk mutations.",
      strategyIds: ["spec-audit", "adversarial-verifier", "test-first"],
      evidenceRefs: blockedPolicy.map((evalResult) => `omega://worker-patch-policy-evals/${evalResult.evalId}`)
    }));
  }
  const warningPolicy = patchPolicyEvals.filter((evalResult) => evalResult.status === "warning" || evalResult.riskLevel === "medium");
  if (warningPolicy.length > 0) {
    findings.push(feedbackFinding({
      kind: "warning_patch_policy",
      summary: "Prior patch policy evals warned on review-sensitive mutations.",
      strategyIds: ["adversarial-verifier", "spec-audit"],
      evidenceRefs: warningPolicy.map((evalResult) => `omega://worker-patch-policy-evals/${evalResult.evalId}`)
    }));
  }
  if (repairRecords.some((record) => record.status === "passed") && patchPolicyEvals.some((evalResult) => evalResult.status === "passed" && evalResult.riskLevel === "low")) {
    findings.push(feedbackFinding({
      kind: "successful_low_risk_patch",
      summary: "Prior repairs passed with low-risk patch policy evidence; keep a balanced repair profile available.",
      strategyIds: ["baseline-repair", "test-first"],
      evidenceRefs: [
        ...repairRecords.filter((record) => record.status === "passed").map((record) => `omega://terminal-bench-repairs/${record.id}`),
        ...patchPolicyEvals.filter((evalResult) => evalResult.status === "passed" && evalResult.riskLevel === "low").map((evalResult) => `omega://worker-patch-policy-evals/${evalResult.evalId}`)
      ]
    }));
  }
  return findings;
}

function attemptStrategyFeedbackMetrics(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[],
  repairRecords: readonly TerminalBenchRepairRunRecord[],
  patchCaptures: readonly OmegaWorkerPatchCapture[],
  patchPolicyEvals: readonly OmegaWorkerPatchPolicyEval[]
): TerminalBenchAttemptStrategyFeedbackMetrics {
  const filesChanged = patchCaptures.map((capture) => capture.stats.filesChanged);
  return {
    officialFailureFeedbacks: officialFailureFeedbacks.length,
    officialRuns: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.officialRuns)),
    unresolvedOfficialTrials: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.unresolvedOfficialTrials)),
    failedOfficialTrials: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.failedOfficialTrials)),
    unknownResolutionTrials: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.unknownResolutionTrials)),
    officialBridgeProcessFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeProcessFailures(feedback))),
    officialBridgeProgressAttemptTimeouts: sum(officialFailureFeedbacks.map((feedback) => bridgeProgressAttemptTimeouts(feedback))),
    officialBridgeContainerSetupFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeContainerSetupFailures(feedback))),
    officialBridgeVerificationMissing: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeVerificationMissing)),
    officialBridgeVerificationFailed: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeVerificationFailed)),
    officialBridgeExecutedCommandMissing: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeExecutedCommandMissing)),
    officialBridgeExecutedCommandFailed: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.bridgeExecutedCommandFailed)),
    officialBridgePrivateProbeVerificationGaps: sum(officialFailureFeedbacks.map((feedback) => bridgePrivateProbeVerificationGaps(feedback))),
    officialLocalVerifierOverfitTrials: sum(officialFailureFeedbacks.map((feedback) => localVerifierOverfitTrials(feedback))),
    officialFutureIntentFinalAnswers: sum(officialFailureFeedbacks.map((feedback) => futureIntentFinalAnswers(feedback))),
    officialBridgeAssetGroundingExpectedTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingExpectedTrials(feedback))),
    officialBridgeAssetGroundingMatchedTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMatchedTrials(feedback))),
    officialBridgeAssetGroundingMissingTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMissingTrials(feedback))),
    officialBridgeAssetGroundingExpectedTokens: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingExpectedTokens(feedback))),
    officialBridgeAssetGroundingMatchedTokens: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMatchedTokens(feedback))),
    officialBridgeAssetGroundingMissingTokens: sum(officialFailureFeedbacks.map((feedback) => bridgeAssetGroundingMissingTokens(feedback))),
    officialGeneratedArtifactStubs: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.generatedArtifactStubs)),
    officialBridgeRetryPolicyTrials: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyTrials(feedback))),
    officialBridgeRetryPolicyRetriesUsed: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyRetriesUsed(feedback))),
    officialBridgeRetryPolicyExhausted: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyExhausted(feedback))),
    officialBridgeRetryPolicyIntegrityBlocked: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyIntegrityBlocked(feedback))),
    officialBridgeRetryPolicyZeroBudgetBlocked: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryPolicyZeroBudgetBlocked(feedback))),
    officialBridgeRetryLastCommandFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryLastCommandFailures(feedback))),
    officialBridgeRetrySemanticVerifierFailures: sum(officialFailureFeedbacks.map((feedback) => bridgeRetrySemanticVerifierFailures(feedback))),
    officialBridgeRetryDependencyInterpreterMismatches: sum(officialFailureFeedbacks.map((feedback) => bridgeRetryDependencyInterpreterMismatches(feedback))),
    officialIntegrityViolations: sum(officialFailureFeedbacks.map((feedback) => feedback.summary.integrityViolations)),
    repairRuns: repairRecords.length,
    passedRuns: repairRecords.filter((record) => record.status === "passed").length,
    failedRuns: repairRecords.filter((record) => record.status === "failed").length,
    errorRuns: repairRecords.filter((record) => record.status === "error").length,
    patchCaptures: patchCaptures.length,
    emptyPatchCaptures: patchCaptures.filter((capture) => capture.stats.filesChanged === 0).length,
    maxFilesChanged: filesChanged.length > 0 ? Math.max(...filesChanged) : 0,
    averageFilesChanged: filesChanged.length > 0 ? round(filesChanged.reduce((sum, value) => sum + value, 0) / filesChanged.length) : 0,
    maxPatchRiskLevel: patchPolicyEvals.reduce<OmegaWorkerPatchRiskLevel>((max, evalResult) =>
      RISK_ORDER[evalResult.riskLevel] > RISK_ORDER[max] ? evalResult.riskLevel : max, "low"),
    patchPolicyEvals: patchPolicyEvals.length,
    blockedPatchPolicyEvals: patchPolicyEvals.filter((evalResult) => evalResult.status === "blocked").length,
    warningPatchPolicyEvals: patchPolicyEvals.filter((evalResult) => evalResult.status === "warning").length
  };
}

function officialFailureStrategyIds(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return normalizeStrategyIds(officialFailureFeedbacks.flatMap((feedback) => feedback.recommendedStrategyIds));
}

function officialFailureEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals.flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialGeneratedArtifactStubEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("generated_artifact_stub"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialAssetGroundingGapEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("asset_grounding_gap"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialFutureIntentFinalAnswerEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("future_intent_final_answer"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialBridgeProcessFailureEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("bridge_process_failed"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialBridgeProgressAttemptTimeoutEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("bridge_progress_attempt_timeout"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialBridgeContainerSetupFailureEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("bridge_container_setup_failure"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialBridgeRetryPolicyEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) =>
        signal.reasons.includes("bridge_retry_exhausted") ||
        signal.reasons.includes("bridge_retry_integrity_blocked") ||
        signal.reasons.includes("bridge_retry_zero_budget")
      )
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialBridgeRetryLastCommandFailureEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("bridge_retry_last_command_failure"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialBridgeRetrySemanticVerifierFailureEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("bridge_retry_semantic_verifier_failure"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function officialBridgeRetryDependencyInterpreterMismatchEvidenceRefs(
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly string[] {
  return uniqueStrings(officialFailureFeedbacks.flatMap((feedback) => [
    `omega://terminal-bench-official-failure-feedback/${feedback.feedbackId}`,
    ...feedback.trialSignals
      .filter((signal) => signal.reasons.includes("bridge_retry_dependency_interpreter_mismatch"))
      .flatMap((signal) => signal.evidenceRefs)
  ]));
}

function futureIntentFinalAnswers(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.futureIntentFinalAnswers ?? 0;
}

function bridgeAssetGroundingExpectedTrials(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeAssetGroundingExpectedTrials ?? 0;
}

function bridgeAssetGroundingMatchedTrials(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeAssetGroundingMatchedTrials ?? 0;
}

function bridgeAssetGroundingMissingTrials(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeAssetGroundingMissingTrials ?? 0;
}

function bridgeAssetGroundingExpectedTokens(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeAssetGroundingExpectedTokens ?? 0;
}

function bridgeAssetGroundingMatchedTokens(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeAssetGroundingMatchedTokens ?? 0;
}

function bridgeAssetGroundingMissingTokens(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeAssetGroundingMissingTokens ?? 0;
}

function bridgeProcessFailures(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeProcessFailures ?? 0;
}

function bridgeProgressAttemptTimeouts(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeProgressAttemptTimeouts ?? 0;
}

function bridgeContainerSetupFailures(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeContainerSetupFailures ?? 0;
}

function bridgeRetryPolicyTrials(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetryPolicyTrials ?? 0;
}

function bridgeRetryPolicyRetriesUsed(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetryPolicyRetriesUsed ?? 0;
}

function bridgeRetryPolicyExhausted(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetryPolicyExhausted ?? 0;
}

function bridgeRetryPolicyIntegrityBlocked(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetryPolicyIntegrityBlocked ?? 0;
}

function bridgeRetryPolicyZeroBudgetBlocked(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetryPolicyZeroBudgetBlocked ?? 0;
}

function bridgeRetryLastCommandFailures(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetryLastCommandFailures ?? 0;
}

function bridgeRetrySemanticVerifierFailures(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetrySemanticVerifierFailures ?? 0;
}

function bridgeRetryDependencyInterpreterMismatches(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgeRetryDependencyInterpreterMismatches ?? 0;
}

function bridgePrivateProbeVerificationGaps(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.bridgePrivateProbeVerificationGaps ?? 0;
}

function localVerifierOverfitTrials(feedback: TerminalBenchOfficialFailureFeedback): number {
  return feedback.summary.localVerifierOverfitTrials ?? 0;
}

function metricHint(name: string, value: number | undefined): string | undefined {
  const count = typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  return count > 0 ? `${name}=${count}` : undefined;
}

function boundedBridgeHint(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_,.;:=@|+-]+/g, "_").replace(/^_+|_+$/g, "");
  return safe.length <= 700 ? safe : safe.slice(0, 700);
}

function repairRecordsWithCategories(
  records: readonly TerminalBenchRepairRunRecord[],
  categories: readonly TerminalBenchFailureCategory[]
): TerminalBenchRepairRunRecord[] {
  return records.filter((record) => record.failureAnalysis?.primaryCategory !== undefined && categories.includes(record.failureAnalysis.primaryCategory));
}

function rankedAttemptStrategyIds(findings: readonly TerminalBenchAttemptStrategyFeedbackFinding[]): readonly string[] {
  const priorities = findings.flatMap((finding) => finding.strategyIds);
  return normalizeStrategyIds([...priorities, ...TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS]);
}

function feedbackFinding(
  input: Omit<TerminalBenchAttemptStrategyFeedbackFinding, "findingId">
): TerminalBenchAttemptStrategyFeedbackFinding {
  const shape = cleanObject({
    ...input,
    strategyIds: normalizeStrategyIds(input.strategyIds),
    evidenceRefs: uniqueStrings(input.evidenceRefs)
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject({
    findingId: `tb-attempt-feedback-finding-${fingerprint.slice(0, 12)}`,
    ...shape
  }) as unknown as TerminalBenchAttemptStrategyFeedbackFinding;
}

function defaultFeedbackSummary(
  recommendedStrategyIds: readonly string[],
  metrics: TerminalBenchAttemptStrategyFeedbackMetrics,
  findings: readonly TerminalBenchAttemptStrategyFeedbackFinding[]
): string {
  const sourceSummary = `${metrics.officialFailureFeedbacks} official failure feedback${metrics.officialFailureFeedbacks === 1 ? "" : "s"}, ${metrics.repairRuns} repair run${metrics.repairRuns === 1 ? "" : "s"}, ${metrics.patchCaptures} patch capture${metrics.patchCaptures === 1 ? "" : "s"}, ${metrics.patchPolicyEvals} patch policy eval${metrics.patchPolicyEvals === 1 ? "" : "s"}, and ${findings.length} finding${findings.length === 1 ? "" : "s"}`;
  if (recommendedStrategyIds.length === 0) {
    return `no targeted attempt strategies; default pass@5 portfolio remains active from ${sourceSummary}.`;
  }
  return `recommended ${recommendedStrategyIds.join(" -> ")} from ${sourceSummary}.`;
}

function normalizeStrategyIds(value: readonly string[] | string | null | undefined): readonly string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    for (const part of item.split(",")) {
      const id = part.trim();
      if (id.length === 0 || seen.has(id)) {
        continue;
      }
      strategyById(id);
      seen.add(id);
      ids.push(id);
    }
  }
  return ids.length > 0 ? ids : TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS;
}

function strategyById(id: string): TerminalBenchAttemptStrategy {
  const strategy = supportedStrategies.find((candidate) => candidate.id === id);
  if (strategy === undefined) {
    throw new Error(`Unsupported Terminal-Bench attempt strategy: ${id}`);
  }
  return strategy;
}

function isSelection(input: TerminalBenchAttemptStrategySelection | TerminalBenchAttemptStrategy): input is TerminalBenchAttemptStrategySelection {
  return "strategy" in input && "attemptIndex" in input;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

const RISK_ORDER: Record<OmegaWorkerPatchRiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };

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
