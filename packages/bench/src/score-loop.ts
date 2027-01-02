import { createHash, pbkdf2Sync } from "node:crypto";
import { nowIso, type JsonObject, type JsonValue } from "@omega/core";
import {
  TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
  TERMINAL_BENCH_SUPPORTED_ATTEMPT_STRATEGY_IDS,
  terminalBenchAttemptFeedbackBridgeHint,
  terminalBenchAttemptFeedbackMatchesOfficialEvidence,
  type TerminalBenchAttemptStrategyFeedback
} from "./attempt-strategies.js";
import {
  normalizeTerminalBenchOfficialFailureFeedback,
  type TerminalBenchOfficialFailureFeedback,
  type TerminalBenchOfficialFailureFeedbackReason,
  type TerminalBenchOfficialFailureFeedbackSeverity
} from "./official-failure-feedback.js";
import type {
  TerminalBenchBridgeGeneratedArtifactStubSignal,
  TerminalBenchBridgeVerificationRetryPolicyEvidence,
  TerminalBenchFailureCategory,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialTrialEvidence
} from "./types.js";
import {
  createTerminalBenchScoreLoopStrategyContext,
  type TerminalBenchScoreLoopStrategyContext
} from "./score-loop-strategy-rationale.js";
import {
  isPrivateOmegaProbeVerificationCommand,
  terminalBenchBridgeVerificationAssetGroundingCounts,
  terminalBenchTrialNeedsBridgeDiagnosticRepair
} from "./bridge-verification.js";

export const OMEGA_TERMINAL_BENCH_SCORE_LOOP_PROTOCOL = "omega-terminal-bench-score-loop/v0" as const;
export const OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_NEXT_RECEIPT_PROTOCOL = "omega-terminal-bench-score-loop-run-next/v0" as const;
export const OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_CHAIN_RECEIPT_PROTOCOL = "omega-terminal-bench-score-loop-run-chain/v0" as const;

const TERMINAL_BENCH_PROOF_GRADE_REPAIR_FLAGS = [
  "--safe-integrity",
  "--repair-store",
  "--repair-run-id",
  "--checkpoint-store",
  "--snapshot-store",
  "--capture-patch"
] as const;

const TERMINAL_BENCH_PROOF_GRADE_HARBOR_PROOF_FLAGS = [
  "--repair-store",
  "--repair-run-id",
  "--check"
] as const;

export interface TerminalBenchScoreLoopCommandSet {
  readonly attemptFeedback?: string;
  readonly officialPlan?: string;
  readonly officialPreflight?: string;
  readonly officialRunPreview?: string;
  readonly officialRun?: string;
  readonly officialImport?: string;
  readonly officialGate?: string;
  readonly dashboard?: string;
  readonly submissionPackage?: string;
  readonly submissionTransport?: string;
  readonly submissionRemote?: string;
  readonly scoreLoopRunNext?: string;
  readonly scoreLoopRunChain?: string;
  readonly scoreLoopCycle?: string;
  readonly scoreLoopCycleRun?: string;
  readonly scoreLoopDispatch?: string;
  readonly decisionCommand?: string;
  readonly repairCommands: readonly string[];
}

export interface TerminalBenchScoreLoopTaskFocus {
  readonly unresolvedTaskIds: readonly string[];
  readonly recurrentUnresolvedTaskIds: readonly string[];
  readonly newlyResolvedTaskIds: readonly string[];
  readonly regressedTaskIds: readonly string[];
  readonly bridgeContainerSetupFailureTaskIds?: readonly string[];
  readonly bridgeTimeoutRecoveryTaskIds?: readonly string[];
  readonly bridgeProcessFailureTaskIds: readonly string[];
  readonly unfinishedTrajectoryTaskIds: readonly string[];
  readonly proofGapTaskIds: readonly string[];
  readonly assetGroundingGapTaskIds?: readonly string[];
  readonly localVerifierOverfitTaskIds?: readonly string[];
  readonly generatedArtifactStubTaskIds: readonly string[];
  readonly integrityViolationTaskIds: readonly string[];
  readonly retryLastCommandFailureTaskIds: readonly string[];
  readonly retrySemanticVerifierFailureTaskIds?: readonly string[];
  readonly retryExhaustedTaskIds: readonly string[];
  readonly retryIntegrityBlockedTaskIds: readonly string[];
  readonly retryZeroBudgetBlockedTaskIds: readonly string[];
  readonly retryFailClosedTaskIds: readonly string[];
}

export type TerminalBenchScoreLoopRunTrend = "first" | "improved" | "flat" | "regressed";
export type TerminalBenchScoreLoopProofPosture = "clean" | "attention" | "blocked";

export interface TerminalBenchScoreLoopRunHistoryItem {
  readonly evidenceId: string;
  readonly runId: string;
  readonly importedAt?: string;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly runDir?: string;
  readonly runKind?: string;
  readonly metric: string;
  readonly score: number;
  readonly metricAvailable: boolean;
  readonly deltaFromPrevious?: number;
  readonly deltaFromBestBefore?: number;
  readonly bestScoreSoFar: number;
  readonly newBest: boolean;
  readonly trend: TerminalBenchScoreLoopRunTrend;
  readonly proofPosture: TerminalBenchScoreLoopProofPosture;
  readonly totalTrials: number;
  readonly resolvedTrials: number;
  readonly unresolvedTrials: number;
  readonly accuracy: number;
  readonly passAtK: Readonly<Record<string, number | null>>;
  readonly bridgeVerificationPassed: number;
  readonly bridgeVerificationFailed: number;
  readonly bridgeVerificationMissing: number;
  readonly bridgeExecutedCommandMissing: number;
  readonly bridgeExecutedCommandFailed: number;
  readonly futureIntentFinalAnswers: number;
  readonly generatedArtifactStubs: number;
  readonly bridgeRetryPolicyTrials: number;
  readonly bridgeRetryPolicyPlanCount: number;
  readonly bridgeRetryPolicyRetriesUsed: number;
  readonly bridgeRetryPolicyExhausted: number;
  readonly bridgeRetryPolicyIntegrityBlocked: number;
  readonly bridgeRetryPolicyZeroBudgetBlocked: number;
  readonly bridgeRetryFocusCounts: Readonly<Record<string, number>>;
  readonly bridgeRetryStoppedReasonCounts: Readonly<Record<string, number>>;
  readonly bridgeAssetGroundingExpectedTrials: number;
  readonly bridgeAssetGroundingMatchedTrials: number;
  readonly bridgeAssetGroundingMissingTrials: number;
  readonly bridgeAssetGroundingExpectedTokens: number;
  readonly bridgeAssetGroundingMatchedTokens: number;
  readonly bridgeAssetGroundingMissingTokens: number;
  readonly bridgeProgressTrials: number;
  readonly bridgeProgressProcessRetries: number;
  readonly bridgeProgressAttemptTimeouts: number;
  readonly bridgeProgressBridgeRetries: number;
  readonly bridgeProgressDone: number;
  readonly bridgeProgressFailed: number;
  readonly integrityViolations: number;
  readonly attemptStrategyCounts: Readonly<Record<string, number>>;
  readonly attemptStrategyDistinctCount: number;
  readonly attemptStrategyMissingTrials: number;
  readonly attemptStrategyPassAt5Tasks: number;
  readonly attemptStrategyDiversePassAt5Tasks: number;
  readonly attemptStrategyCollapsedPassAt5Tasks: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
}

export interface TerminalBenchScoreLoopRunHistory {
  readonly metric: string;
  readonly count: number;
  readonly bestRunId?: string;
  readonly bestScore: number;
  readonly latestTrend?: TerminalBenchScoreLoopRunTrend;
  readonly latestDeltaFromBestBefore?: number;
  readonly cleanRuns: number;
  readonly attentionRuns: number;
  readonly blockedRuns: number;
  readonly runs: readonly TerminalBenchScoreLoopRunHistoryItem[];
}

export type TerminalBenchScoreLoopDecisionAction =
  | "start-official-run"
  | "repair"
  | "rerun-feedback"
  | "broaden-public-subset"
  | "submission-dry-run";

export interface TerminalBenchScoreLoopDecision {
  readonly action: TerminalBenchScoreLoopDecisionAction;
  readonly readyForBroaderRun: boolean;
  readonly readyForSubmissionDryRun: boolean;
  readonly latestProofPosture?: TerminalBenchScoreLoopProofPosture;
  readonly latestRunKind?: string;
  readonly latestLeaderboardCompatible?: boolean;
  readonly latestScoreMeetsTarget: boolean;
  readonly bestCleanRunId?: string;
  readonly bestCleanScore: number;
  readonly bestCleanScoreMeetsTarget: boolean;
  readonly latestScoreNewBest: boolean;
  readonly latestCleanScoreNewBest: boolean;
  readonly blockers: readonly string[];
  readonly recommendations: readonly string[];
}

export type TerminalBenchScoreLoopRepairQueueIssueKind =
  | "integrity-violation"
  | "regression"
  | "bridge-container-setup-failure"
  | "timeout-recovery"
  | "bridge-process-failure"
  | "unfinished-trajectory"
  | "asset-grounding-gap"
  | "local-verifier-overfit"
  | "generated-artifact-stub"
  | "last-command-failure"
  | "semantic-verifier-failure"
  | "retry-exhausted"
  | "retry-integrity-blocked"
  | "retry-zero-budget"
  | "recurrent-unresolved"
  | "unresolved"
  | "proof-gap";

export type TerminalBenchScoreLoopRepairQueueWorkerHint =
  | "integrity-review"
  | "regression-repair"
  | "controller-repair"
  | "continue-execution-repair"
  | "asset-grounded-implementation"
  | "artifact-verification-repair"
  | "task-repair"
  | "proof-repair";

export interface TerminalBenchScoreLoopRepairProofContract {
  readonly safeIntegrityRequired: true;
  readonly pristineValidationRequired: true;
  readonly harborRepairProofRequired: true;
  readonly harborRepairProofCheckRequired: true;
  readonly capturePatchRequired: true;
  readonly zeroIntegrityViolationsRequired: true;
  readonly promotionAllowed: false;
  readonly requiredRepairCommandFlags: readonly string[];
  readonly requiredProofCommandFlags: readonly string[];
  readonly commandGaps: readonly string[];
  readonly satisfied: boolean;
}

export interface TerminalBenchScoreLoopRepairRetryPolicySignal {
  readonly retriesUsed: number;
  readonly planCount: number;
  readonly retryExhausted: boolean;
  readonly retryIntegrityBlocked: boolean;
  readonly retryZeroBudgetBlocked: boolean;
  readonly focusCounts: Readonly<Record<string, number>>;
  readonly stoppedReasonCounts: Readonly<Record<string, number>>;
  readonly maxRetries?: number;
  readonly retryMaxTurns?: number;
  readonly retryAttempted?: boolean;
}

export interface TerminalBenchScoreLoopRepairQueueItem {
  readonly priority: number;
  readonly taskId: string;
  readonly trialNames: readonly string[];
  readonly issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[];
  readonly severity: TerminalBenchOfficialFailureFeedbackSeverity;
  readonly category?: TerminalBenchFailureCategory;
  readonly recurrent: boolean;
  readonly regressed: boolean;
  readonly resolvedInLatest: boolean;
  readonly recommendedStrategyIds: readonly string[];
  readonly reasons: readonly TerminalBenchOfficialFailureFeedbackReason[];
  readonly generatedArtifactStubSignals?: readonly TerminalBenchBridgeGeneratedArtifactStubSignal[];
  readonly bridgeRetryPolicySignals?: readonly TerminalBenchScoreLoopRepairRetryPolicySignal[];
  readonly evidenceRefs: readonly string[];
  readonly repairCommandArgs?: readonly string[];
  readonly repairCommand?: string;
  readonly harborRepairProofCommandArgs?: readonly string[];
  readonly harborRepairProofCommand?: string;
  readonly proofContract: TerminalBenchScoreLoopRepairProofContract;
  readonly workerHint: TerminalBenchScoreLoopRepairQueueWorkerHint;
  readonly lesson: string;
}

export interface TerminalBenchScoreLoopPlan {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_SCORE_LOOP_PROTOCOL;
  readonly planId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly target: {
    readonly presetId: string;
    readonly metric: string;
    readonly requiredScore?: number;
  };
  readonly runs: {
    readonly count: number;
    readonly latestRunId?: string;
    readonly previousRunId?: string;
    readonly bestRunId?: string;
  };
  readonly scoring: {
    readonly latestScore: number;
    readonly previousScore?: number;
    readonly bestScore: number;
    readonly deltaFromPrevious?: number;
    readonly gapToRequired?: number;
    readonly metricAvailable: boolean;
  };
  readonly latest: {
    readonly evidenceId?: string;
    readonly runDir?: string;
    readonly runKind?: string;
    readonly totalTrials: number;
    readonly resolvedTrials: number;
    readonly unresolvedTrials: number;
    readonly accuracy: number;
    readonly passAtK: Readonly<Record<string, number | null>>;
    readonly bridgeVerificationPassed: number;
    readonly bridgeVerificationFailed: number;
    readonly bridgeVerificationMissing: number;
    readonly bridgeExecutedCommandMissing: number;
    readonly bridgeExecutedCommandFailed: number;
    readonly generatedArtifactStubs: number;
    readonly bridgeRetryPolicyTrials: number;
    readonly bridgeRetryPolicyPlanCount: number;
    readonly bridgeRetryPolicyRetriesUsed: number;
    readonly bridgeRetryPolicyExhausted: number;
    readonly bridgeRetryPolicyIntegrityBlocked: number;
    readonly bridgeRetryPolicyZeroBudgetBlocked: number;
    readonly bridgeRetryFocusCounts: Readonly<Record<string, number>>;
    readonly bridgeRetryStoppedReasonCounts: Readonly<Record<string, number>>;
    readonly bridgeAssetGroundingExpectedTrials: number;
    readonly bridgeAssetGroundingMatchedTrials: number;
    readonly bridgeAssetGroundingMissingTrials: number;
    readonly bridgeAssetGroundingExpectedTokens: number;
    readonly bridgeAssetGroundingMatchedTokens: number;
    readonly bridgeAssetGroundingMissingTokens: number;
    readonly bridgeProgressTrials: number;
    readonly bridgeProgressProcessRetries: number;
    readonly bridgeProgressAttemptTimeouts: number;
    readonly bridgeProgressBridgeRetries: number;
    readonly bridgeProgressDone: number;
    readonly bridgeProgressFailed: number;
    readonly integrityViolations: number;
    readonly attemptStrategyCounts: Readonly<Record<string, number>>;
    readonly attemptStrategyDistinctCount: number;
    readonly attemptStrategyMissingTrials: number;
    readonly attemptStrategyPassAt5Tasks: number;
    readonly attemptStrategyDiversePassAt5Tasks: number;
    readonly attemptStrategyCollapsedPassAt5Tasks: number;
  };
  readonly history: TerminalBenchScoreLoopRunHistory;
  readonly decision: TerminalBenchScoreLoopDecision;
  readonly taskFocus: TerminalBenchScoreLoopTaskFocus;
  readonly repairQueue?: readonly TerminalBenchScoreLoopRepairQueueItem[];
  readonly strategy: TerminalBenchScoreLoopStrategyContext;
  readonly commands: TerminalBenchScoreLoopCommandSet;
  readonly nextActions: readonly string[];
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly instructionsRedacted: true;
    readonly rawTrialInstructionImported: false;
    readonly promotionAllowed: false;
    readonly antiLeakNotes: readonly string[];
  };
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export type TerminalBenchScoreLoopRunNextExecutionMode = "dry-run" | "execute";
export type TerminalBenchScoreLoopRunNextStatus = "ready" | "blocked" | "passed" | "failed";

export interface TerminalBenchScoreLoopRunNextOutputDigest {
  readonly byteCount: number;
  readonly sha256: string;
  readonly stored: false;
}

export interface TerminalBenchScoreLoopRunNextStrategySnapshot {
  readonly source: string;
  readonly recommendedStrategyIds: readonly string[];
  readonly strategyEnv: string;
  readonly attemptFeedbackBridgeHint?: string;
  readonly attemptFeedbackBridgeHintEnv?: string;
  readonly rationaleSummary?: string;
  readonly findingKinds?: readonly string[];
  readonly findingCount?: number;
  readonly causeCounts?: Readonly<Record<string, number>>;
  readonly strategyRationales?: readonly JsonObject[];
  readonly evidenceRefs?: readonly string[];
  readonly sourceRefs?: JsonObject;
}

export interface TerminalBenchScoreLoopRunNextReceipt {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_NEXT_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly scoreLoop: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
  };
  readonly decision: {
    readonly action: TerminalBenchScoreLoopDecisionAction;
    readonly requiredAction?: string;
    readonly requiredActionPassed: boolean;
    readonly commandAvailable: boolean;
    readonly command?: string;
  };
  readonly command: {
    readonly executable?: string;
    readonly argv?: readonly string[];
    readonly argc: number;
  };
  readonly strategy?: TerminalBenchScoreLoopRunNextStrategySnapshot;
  readonly execution: {
    readonly mode: TerminalBenchScoreLoopRunNextExecutionMode;
    readonly executed: boolean;
    readonly status: TerminalBenchScoreLoopRunNextStatus;
    readonly cwd?: string;
    readonly startedAt?: string;
    readonly endedAt?: string;
    readonly durationMs?: number;
    readonly exitCode?: number;
    readonly signal?: string;
    readonly stdout?: TerminalBenchScoreLoopRunNextOutputDigest;
    readonly stderr?: TerminalBenchScoreLoopRunNextOutputDigest;
  };
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly rawOutputStored: false;
    readonly promotionAllowed: false;
    readonly antiLeakNotes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export interface CreateTerminalBenchScoreLoopRunNextReceiptOptions {
  readonly scoreLoopPlan: TerminalBenchScoreLoopPlan;
  readonly scoreLoopPath?: string;
  readonly requiredAction?: string;
  readonly requiredActionPassed: boolean;
  readonly commandAvailable: boolean;
  readonly decisionCommand?: string;
  readonly executable?: string;
  readonly argv?: readonly string[];
  readonly executionMode: TerminalBenchScoreLoopRunNextExecutionMode;
  readonly executed: boolean;
  readonly cwd?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly createdAt?: string;
  readonly receiptId?: string;
  readonly metadata?: JsonObject;
}

export type TerminalBenchScoreLoopRunChainStepStatus =
  | "ready"
  | "blocked"
  | "passed"
  | "failed"
  | "skipped"
  | "continued";

export interface TerminalBenchScoreLoopRunChainStep {
  readonly id: string;
  readonly command: string;
  readonly executable?: string;
  readonly argv?: readonly string[];
  readonly argc: number;
  readonly required: boolean;
  readonly status: TerminalBenchScoreLoopRunChainStepStatus;
  readonly executed: boolean;
  readonly cwd?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly stdout?: TerminalBenchScoreLoopRunNextOutputDigest;
  readonly stderr?: TerminalBenchScoreLoopRunNextOutputDigest;
}

export interface TerminalBenchScoreLoopRunChainReceipt {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_CHAIN_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly scoreLoop: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
  };
  readonly decision: {
    readonly action: TerminalBenchScoreLoopDecisionAction;
    readonly requiredAction?: string;
    readonly requiredActionPassed: boolean;
  };
  readonly strategy?: TerminalBenchScoreLoopRunNextStrategySnapshot;
  readonly chain: {
    readonly mode: TerminalBenchScoreLoopRunNextExecutionMode;
    readonly executed: boolean;
    readonly status: TerminalBenchScoreLoopRunNextStatus;
    readonly steps: readonly TerminalBenchScoreLoopRunChainStep[];
    readonly failedStepId?: string;
    readonly continuedAfterFailureStepIds?: readonly string[];
    readonly durationMs?: number;
  };
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly rawOutputStored: false;
    readonly promotionAllowed: false;
    readonly antiLeakNotes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScoreLoopRunChainStepInput {
  readonly id: string;
  readonly command: string;
  readonly executable?: string;
  readonly argv?: readonly string[];
  readonly required?: boolean;
  readonly status: TerminalBenchScoreLoopRunChainStepStatus;
  readonly executed: boolean;
  readonly cwd?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface CreateTerminalBenchScoreLoopRunChainReceiptOptions {
  readonly scoreLoopPlan: TerminalBenchScoreLoopPlan;
  readonly scoreLoopPath?: string;
  readonly requiredAction?: string;
  readonly requiredActionPassed: boolean;
  readonly executionMode: TerminalBenchScoreLoopRunNextExecutionMode;
  readonly executed: boolean;
  readonly steps: readonly TerminalBenchScoreLoopRunChainStepInput[];
  readonly createdAt?: string;
  readonly receiptId?: string;
  readonly metadata?: JsonObject;
}

export interface CreateTerminalBenchScoreLoopPlanOptions {
  readonly officialEvidence: readonly TerminalBenchOfficialRunEvidence[];
  readonly attemptFeedback?: TerminalBenchAttemptStrategyFeedback;
  readonly officialFailureFeedbacks?: readonly TerminalBenchOfficialFailureFeedback[];
  readonly presetId?: string;
  readonly metric?: string;
  readonly requiredScore?: number;
  readonly commands?: Partial<TerminalBenchScoreLoopCommandSet>;
  readonly createdAt?: string;
  readonly planId?: string;
  readonly metadata?: JsonObject;
}

export function createTerminalBenchScoreLoopPlan(
  options: CreateTerminalBenchScoreLoopPlanOptions
): TerminalBenchScoreLoopPlan {
  const createdAt = options.createdAt ?? nowIso();
  const evidence = sortEvidence(options.officialEvidence);
  const latest = evidence[evidence.length - 1];
  const previous = evidence.length > 1 ? evidence[evidence.length - 2] : undefined;
  const metric = options.metric ?? "pass@5";
  const target = {
    presetId: options.presetId ?? "leaderboard-top5",
    metric,
    ...(options.requiredScore !== undefined ? { requiredScore: options.requiredScore } : {})
  };
  const latestScoreRead = latest !== undefined ? scoreForMetric(latest, metric) : { score: 0, available: false };
  const previousScoreRead = previous !== undefined ? scoreForMetric(previous, metric) : undefined;
  const best = bestEvidence(evidence, metric);
  const bestScoreRead = best !== undefined ? scoreForMetric(best, metric) : { score: 0, available: false };
  const history = scoreLoopRunHistory(evidence, metric);
  const officialFailureFeedbacks = (options.officialFailureFeedbacks ?? [])
    .map((feedback) => normalizeTerminalBenchOfficialFailureFeedback(feedback));
  const relevantFailureFeedbacks = relevantOfficialFailureFeedbacks(latest, officialFailureFeedbacks);
  const taskFocus = taskFocusForRuns(latest, previous, evidence, relevantFailureFeedbacks);
  const relevantAttemptFeedback = relevantAttemptFeedbackForEvidence(options.attemptFeedback, latest);
  const attemptFeedbackBridgeHint = relevantAttemptFeedback !== undefined
    ? terminalBenchAttemptFeedbackBridgeHint(relevantAttemptFeedback)
    : undefined;
  const repairQueue = repairQueueForScoreLoop(taskFocus, latest, relevantFailureFeedbacks);
  const decision = scoreLoopDecision({
    latest,
    latestScoreRead,
    history,
    repairQueue,
    requiredScore: options.requiredScore
  });
  const strategy = createTerminalBenchScoreLoopStrategyContext({
    attemptFeedback: relevantAttemptFeedback,
    officialFailureFeedbacks: relevantFailureFeedbacks,
    latest,
    taskFocus
  });
  const commands = cleanObject({
    repairCommands: repairCommands(relevantFailureFeedbacks),
    ...options.commands
  }) as unknown as TerminalBenchScoreLoopCommandSet;
  const decisionCommands = scoreLoopCommandsWithDecision(commands, decision);
  const latestSummary = latestSummaryForEvidence(latest);
  const nextActions = scoreLoopNextActions({
    latest,
    taskFocus,
    latestScoreRead,
    metric,
    requiredScore: options.requiredScore,
    decision
  });
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_SCORE_LOOP_PROTOCOL,
    createdAt,
    target,
    runs: {
      count: evidence.length,
      latestRunId: latest?.metadata.runId,
      previousRunId: previous?.metadata.runId,
      bestRunId: best?.metadata.runId
    },
    scoring: {
      latestScore: latestScoreRead.score,
      previousScore: previousScoreRead?.score,
      bestScore: bestScoreRead.score,
      deltaFromPrevious: previousScoreRead !== undefined ? latestScoreRead.score - previousScoreRead.score : undefined,
      gapToRequired: options.requiredScore !== undefined ? Math.max(0, options.requiredScore - latestScoreRead.score) : undefined,
      metricAvailable: latestScoreRead.available
    },
    latest: latestSummary,
    history,
    decision,
    taskFocus,
    repairQueue,
    strategy,
    commands: decisionCommands,
    nextActions,
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop plans use redacted official evidence summaries and task ids only.",
        "Exact task instructions, raw terminal logs, and solution files must remain private to the task.",
        "Use score-loop findings for scoped repair and attempt-strategy selection, not global memory promotion."
      ]
    },
    summary: scoreLoopSummary(latest, latestScoreRead.score, metric, taskFocus, strategy.recommendedStrategyIds),
    metadata: scoreLoopPlanMetadata(options.metadata, attemptFeedbackBridgeHint)
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    planId: options.planId ?? `tb-score-loop-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchScoreLoopPlan;
}

export function terminalBenchScoreLoopPlanToJson(plan: TerminalBenchScoreLoopPlan): JsonObject {
  return cleanObject(plan) as unknown as JsonObject;
}

function scoreLoopPlanMetadata(
  metadata: JsonObject | undefined,
  attemptFeedbackBridgeHint: string | undefined
): JsonObject | undefined {
  const base = metadata !== undefined
    ? cleanObject(metadata) as Record<string, JsonValue>
    : {};
  delete base.attemptFeedbackBridgeHint;
  delete base.attemptFeedbackBridgeHintEnv;

  const sanitizedHint = attemptFeedbackBridgeHint !== undefined
    ? boundedText(redactBenchmarkPrivateText(attemptFeedbackBridgeHint), 700)
    : undefined;
  const output = cleanObject({
    ...base,
    attemptFeedbackBridgeHint: sanitizedHint,
    attemptFeedbackBridgeHintEnv: sanitizedHint !== undefined
      ? `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${sanitizedHint}`
      : undefined
  }) as JsonObject;
  return Object.keys(output).length > 0 ? output : undefined;
}

export function createTerminalBenchScoreLoopRunNextReceipt(
  options: CreateTerminalBenchScoreLoopRunNextReceiptOptions
): TerminalBenchScoreLoopRunNextReceipt {
  const createdAt = options.createdAt ?? nowIso();
  const status = scoreLoopRunNextStatus(options);
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_NEXT_RECEIPT_PROTOCOL,
    createdAt,
    scoreLoop: cleanObject({
      planId: options.scoreLoopPlan.planId,
      fingerprint: options.scoreLoopPlan.fingerprint,
      path: options.scoreLoopPath
    }),
    decision: cleanObject({
      action: options.scoreLoopPlan.decision.action,
      requiredAction: options.requiredAction,
      requiredActionPassed: options.requiredActionPassed,
      commandAvailable: options.commandAvailable,
      command: options.decisionCommand
    }),
    command: cleanObject({
      executable: options.executable,
      argv: options.argv,
      argc: options.argv?.length ?? 0
    }),
    strategy: terminalBenchScoreLoopRunNextStrategySnapshot(options.scoreLoopPlan),
    execution: cleanObject({
      mode: options.executionMode,
      executed: options.executed,
      status,
      cwd: options.cwd,
      startedAt: options.startedAt,
      endedAt: options.endedAt,
      durationMs: options.durationMs,
      exitCode: options.exitCode,
      signal: options.signal,
      stdout: options.stdout !== undefined ? scoreLoopRunNextOutputDigest(options.stdout) : undefined,
      stderr: options.stderr !== undefined ? scoreLoopRunNextOutputDigest(options.stderr) : undefined
    }),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop run-next receipts store command argv and output hashes, not raw child stdout or stderr.",
        "Controller execution authority comes from the score-loop artifact's selected decisionCommand.",
        "Use this receipt for benchmark-private audit and loop control, not global memory promotion."
      ]
    },
    metadata: scoreLoopReceiptMetadata(options.metadata)
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    receiptId: options.receiptId ?? `tb-score-loop-run-next-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchScoreLoopRunNextReceipt;
}

export function createTerminalBenchScoreLoopRunChainReceipt(
  options: CreateTerminalBenchScoreLoopRunChainReceiptOptions
): TerminalBenchScoreLoopRunChainReceipt {
  const createdAt = options.createdAt ?? nowIso();
  const steps = options.steps.map((step) => cleanObject({
    id: step.id,
    command: step.command,
    executable: step.executable,
    argv: step.argv,
    argc: step.argv?.length ?? 0,
    required: step.required ?? true,
    status: step.status,
    executed: step.executed,
    cwd: step.cwd,
    startedAt: step.startedAt,
    endedAt: step.endedAt,
    durationMs: step.durationMs,
    exitCode: step.exitCode,
    signal: step.signal,
    stdout: step.stdout !== undefined ? scoreLoopRunNextOutputDigest(step.stdout) : undefined,
    stderr: step.stderr !== undefined ? scoreLoopRunNextOutputDigest(step.stderr) : undefined
  })) as unknown as TerminalBenchScoreLoopRunChainStep[];
  const durationMs = scoreLoopRunChainDurationMs(steps);
  const status = scoreLoopRunChainStatus({
    requiredActionPassed: options.requiredActionPassed,
    executionMode: options.executionMode,
    executed: options.executed,
    steps
  });
  const failedStepId = steps.find((step) => step.status === "failed" || step.status === "blocked")?.id;
  const continuedAfterFailureStepIds = steps
    .filter((step) => step.status === "continued")
    .map((step) => step.id);
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_SCORE_LOOP_RUN_CHAIN_RECEIPT_PROTOCOL,
    createdAt,
    scoreLoop: cleanObject({
      planId: options.scoreLoopPlan.planId,
      fingerprint: options.scoreLoopPlan.fingerprint,
      path: options.scoreLoopPath
    }),
    decision: cleanObject({
      action: options.scoreLoopPlan.decision.action,
      requiredAction: options.requiredAction,
      requiredActionPassed: options.requiredActionPassed
    }),
    strategy: terminalBenchScoreLoopRunNextStrategySnapshot(options.scoreLoopPlan),
    chain: cleanObject({
      mode: options.executionMode,
      executed: options.executed,
      status,
      steps,
      failedStepId,
      ...(continuedAfterFailureStepIds.length > 0 ? { continuedAfterFailureStepIds } : {}),
      durationMs
    }),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop run-chain receipts store command argv and output hashes, not raw child stdout or stderr.",
        "Chain execution follows the score-loop artifact's controller-selected action and command set.",
        "Use this receipt for benchmark-private audit and loop control, not global memory promotion."
      ]
    },
    metadata: scoreLoopReceiptMetadata(options.metadata)
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    receiptId: options.receiptId ?? `tb-score-loop-run-chain-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchScoreLoopRunChainReceipt;
}

function scoreLoopRunChainDurationMs(
  steps: readonly TerminalBenchScoreLoopRunChainStep[]
): number | undefined {
  const durations = steps
    .map((step) => step.durationMs)
    .filter((duration): duration is number => typeof duration === "number" && Number.isFinite(duration) && duration >= 0);
  return durations.length > 0
    ? durations.reduce((total, duration) => total + duration, 0)
    : undefined;
}

function scoreLoopReceiptMetadata(metadata: JsonObject | undefined): JsonObject | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const sanitized = cleanObject(metadata) as Record<string, JsonValue>;
  delete sanitized.attemptFeedbackBridgeHint;
  delete sanitized.attemptFeedbackBridgeHintEnv;
  return Object.keys(sanitized).length > 0 ? sanitized as JsonObject : undefined;
}

export function terminalBenchScoreLoopRunNextStrategySnapshot(
  plan: TerminalBenchScoreLoopPlan
): TerminalBenchScoreLoopRunNextStrategySnapshot {
  const rationale = plan.strategy.rationale;
  const attemptFeedbackBridgeHint = terminalBenchScoreLoopAttemptFeedbackBridgeHint(plan);
  return cleanObject({
    source: redactBenchmarkPrivateText(plan.strategy.source),
    recommendedStrategyIds: plan.strategy.recommendedStrategyIds.map(redactBenchmarkPrivateText),
    strategyEnv: redactBenchmarkPrivateText(plan.strategy.strategyEnv),
    attemptFeedbackBridgeHint,
    attemptFeedbackBridgeHintEnv: attemptFeedbackBridgeHint !== undefined
      ? `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`
      : undefined,
    rationaleSummary: rationale?.summary !== undefined ? redactBenchmarkPrivateText(rationale.summary) : undefined,
    findingKinds: rationale?.findingKinds !== undefined ? rationale.findingKinds.map(redactBenchmarkPrivateText) : undefined,
    findingCount: rationale?.findings.length,
    causeCounts: rationale?.causeCounts !== undefined ? redactBenchmarkPrivateCountMap(rationale.causeCounts) : undefined,
    strategyRationales: rationale?.strategyRationales.map((item) => redactBenchmarkPrivateJsonObject(cleanObject(item) as unknown as JsonObject)),
    evidenceRefs: rationale?.evidenceRefs !== undefined ? rationale.evidenceRefs.map(redactBenchmarkPrivateText) : undefined,
    sourceRefs: rationale?.sourceRefs !== undefined
      ? redactBenchmarkPrivateJsonObject(cleanObject(rationale.sourceRefs) as unknown as JsonObject)
      : undefined
  }) as TerminalBenchScoreLoopRunNextStrategySnapshot;
}

export function terminalBenchScoreLoopRunNextReceiptToJson(
  receipt: TerminalBenchScoreLoopRunNextReceipt
): JsonObject {
  return cleanObject(receipt) as unknown as JsonObject;
}

export function terminalBenchScoreLoopRunChainReceiptToJson(
  receipt: TerminalBenchScoreLoopRunChainReceipt
): JsonObject {
  return cleanObject(receipt) as unknown as JsonObject;
}

export function parseTerminalBenchScoreLoopPlan(
  value: unknown,
  source = "Terminal-Bench score-loop plan"
): TerminalBenchScoreLoopPlan {
  const candidate = isJsonObject(value) && isJsonObject(value.plan) ? value.plan : value;
  if (!isJsonObject(candidate) || candidate.protocol !== OMEGA_TERMINAL_BENCH_SCORE_LOOP_PROTOCOL) {
    throw new Error(`${source} is not an ${OMEGA_TERMINAL_BENCH_SCORE_LOOP_PROTOCOL} artifact.`);
  }
  return candidate as unknown as TerminalBenchScoreLoopPlan;
}

export function summarizeTerminalBenchScoreLoopPlan(plan: TerminalBenchScoreLoopPlan): JsonObject {
  const strategyRationale = plan.strategy.rationale;
  const strategySnapshot = terminalBenchScoreLoopRunNextStrategySnapshot(plan);
  return cleanObject({
    protocol: plan.protocol,
    planId: plan.planId,
    target: plan.target,
    latestRunId: plan.runs.latestRunId,
    latestScore: plan.scoring.latestScore,
    deltaFromPrevious: plan.scoring.deltaFromPrevious,
    gapToRequired: plan.scoring.gapToRequired,
    bestRunId: plan.history.bestRunId,
    bestScore: plan.history.bestScore,
    latestTrend: plan.history.latestTrend,
    latestDeltaFromBestBefore: plan.history.latestDeltaFromBestBefore,
    cleanRuns: plan.history.cleanRuns,
    attentionRuns: plan.history.attentionRuns,
    blockedRuns: plan.history.blockedRuns,
    decisionAction: plan.decision.action,
    decisionCommandAvailable: plan.commands.decisionCommand !== undefined,
    decisionCommand: plan.commands.decisionCommand,
    readyForBroaderRun: plan.decision.readyForBroaderRun,
    readyForSubmissionDryRun: plan.decision.readyForSubmissionDryRun,
    latestProofPosture: plan.decision.latestProofPosture,
    bestCleanRunId: plan.decision.bestCleanRunId,
    bestCleanScore: plan.decision.bestCleanScore,
    latestScoreMeetsTarget: plan.decision.latestScoreMeetsTarget,
    bestCleanScoreMeetsTarget: plan.decision.bestCleanScoreMeetsTarget,
    blockers: plan.decision.blockers.length,
    repairQueueTasks: (plan.repairQueue ?? []).length,
    nextRepairTaskId: plan.repairQueue?.[0]?.taskId,
    unresolvedTasks: plan.taskFocus.unresolvedTaskIds?.length ?? 0,
    recurrentUnresolvedTasks: plan.taskFocus.recurrentUnresolvedTaskIds?.length ?? 0,
    bridgeContainerSetupFailureTasks: plan.taskFocus.bridgeContainerSetupFailureTaskIds?.length ?? 0,
    bridgeProcessFailureTasks: plan.taskFocus.bridgeProcessFailureTaskIds?.length ?? 0,
    unfinishedTrajectoryTasks: plan.taskFocus.unfinishedTrajectoryTaskIds?.length ?? 0,
    proofGapTasks: plan.taskFocus.proofGapTaskIds?.length ?? 0,
    assetGroundingGapTasks: plan.taskFocus.assetGroundingGapTaskIds?.length ?? 0,
    localVerifierOverfitTasks: plan.taskFocus.localVerifierOverfitTaskIds?.length ?? 0,
    generatedArtifactStubTasks: plan.taskFocus.generatedArtifactStubTaskIds?.length ?? 0,
    integrityViolationTasks: plan.taskFocus.integrityViolationTaskIds?.length ?? 0,
    retryLastCommandFailureTasks: plan.taskFocus.retryLastCommandFailureTaskIds?.length ?? 0,
    retrySemanticVerifierFailureTasks: plan.taskFocus.retrySemanticVerifierFailureTaskIds?.length ?? 0,
    retryExhaustedTasks: plan.taskFocus.retryExhaustedTaskIds?.length ?? 0,
    retryIntegrityBlockedTasks: plan.taskFocus.retryIntegrityBlockedTaskIds?.length ?? 0,
    retryZeroBudgetBlockedTasks: plan.taskFocus.retryZeroBudgetBlockedTaskIds?.length ?? 0,
    retryFailClosedTasks: plan.taskFocus.retryFailClosedTaskIds?.length ?? 0,
    bridgeRetryPolicyTrials: plan.latest.bridgeRetryPolicyTrials,
    bridgeRetryPolicyPlanCount: plan.latest.bridgeRetryPolicyPlanCount,
    bridgeRetryPolicyRetriesUsed: plan.latest.bridgeRetryPolicyRetriesUsed,
    bridgeRetryPolicyExhausted: plan.latest.bridgeRetryPolicyExhausted,
    bridgeRetryPolicyIntegrityBlocked: plan.latest.bridgeRetryPolicyIntegrityBlocked,
    bridgeRetryPolicyZeroBudgetBlocked: plan.latest.bridgeRetryPolicyZeroBudgetBlocked,
    bridgeRetryFocusCounts: plan.latest.bridgeRetryFocusCounts,
    bridgeRetryStoppedReasonCounts: plan.latest.bridgeRetryStoppedReasonCounts,
    bridgeAssetGroundingExpectedTrials: plan.latest.bridgeAssetGroundingExpectedTrials,
    bridgeAssetGroundingMatchedTrials: plan.latest.bridgeAssetGroundingMatchedTrials,
    bridgeAssetGroundingMissingTrials: plan.latest.bridgeAssetGroundingMissingTrials,
    bridgeAssetGroundingExpectedTokens: plan.latest.bridgeAssetGroundingExpectedTokens,
    bridgeAssetGroundingMatchedTokens: plan.latest.bridgeAssetGroundingMatchedTokens,
    bridgeAssetGroundingMissingTokens: plan.latest.bridgeAssetGroundingMissingTokens,
    attemptStrategyCounts: plan.latest.attemptStrategyCounts,
    attemptStrategyDistinctCount: plan.latest.attemptStrategyDistinctCount,
    attemptStrategyMissingTrials: plan.latest.attemptStrategyMissingTrials,
    attemptStrategyPassAt5Tasks: plan.latest.attemptStrategyPassAt5Tasks,
    attemptStrategyDiversePassAt5Tasks: plan.latest.attemptStrategyDiversePassAt5Tasks,
    attemptStrategyCollapsedPassAt5Tasks: plan.latest.attemptStrategyCollapsedPassAt5Tasks,
    strategySource: strategySnapshot.source,
    recommendedStrategyIds: strategySnapshot.recommendedStrategyIds,
    strategyRationaleSource: strategyRationale !== undefined ? strategySnapshot.source : undefined,
    strategyRationaleSummary: strategySnapshot.rationaleSummary,
    strategyFindings: strategyRationale?.findings.length,
    strategyFindingKinds: strategySnapshot.findingKinds,
    strategyCauseCounts: strategySnapshot.causeCounts,
    strategyRationales: strategySnapshot.strategyRationales,
    strategyEvidenceRefs: strategySnapshot.evidenceRefs,
    strategySourceRefs: strategySnapshot.sourceRefs,
    attemptFeedbackBridgeHint: strategySnapshot.attemptFeedbackBridgeHint,
    attemptFeedbackBridgeHintEnv: strategySnapshot.attemptFeedbackBridgeHintEnv,
    nextActions: plan.nextActions
  }) as unknown as JsonObject;
}

export function terminalBenchScoreLoopAttemptFeedbackBridgeHint(
  plan: TerminalBenchScoreLoopPlan
): string | undefined {
  const value = plan.metadata?.attemptFeedbackBridgeHint;
  if (typeof value !== "string") {
    return undefined;
  }
  const sanitized = boundedText(redactBenchmarkPrivateText(value), 700);
  return sanitized.length > 0 ? sanitized : undefined;
}

function scoreLoopRunNextStatus(
  options: CreateTerminalBenchScoreLoopRunNextReceiptOptions
): TerminalBenchScoreLoopRunNextStatus {
  if (!options.requiredActionPassed || !options.commandAvailable) {
    return "blocked";
  }
  if (!options.executed || options.executionMode === "dry-run") {
    return "ready";
  }
  return options.exitCode === 0 ? "passed" : "failed";
}

function scoreLoopRunChainStatus(options: {
  readonly requiredActionPassed: boolean;
  readonly executionMode: TerminalBenchScoreLoopRunNextExecutionMode;
  readonly executed: boolean;
  readonly steps: readonly TerminalBenchScoreLoopRunChainStep[];
}): TerminalBenchScoreLoopRunNextStatus {
  if (!options.requiredActionPassed || options.steps.length === 0 || options.steps.some((step) => step.status === "blocked")) {
    return "blocked";
  }
  if (!options.executed || options.executionMode === "dry-run") {
    return "ready";
  }
  return options.steps.some((step) => step.status === "failed" || step.status === "skipped") ? "failed" : "passed";
}

function scoreLoopRunNextOutputDigest(value: string): TerminalBenchScoreLoopRunNextOutputDigest {
  return {
    byteCount: Buffer.byteLength(value, "utf8"),
    sha256: createHash("sha256").update(value).digest("hex"),
    stored: false
  };
}

function redactBenchmarkPrivateText(value: string): string {
  return boundedText(value, 1200)
    .replace(/omega-secret[^\s]*/gi, "[redacted-benchmark-private]")
    .replace(/\bprivate\s+[^\n.;]*instruction\b/gi, "[redacted-private-instruction]")
    .replace(/\bsolution\.(?:sh|py|txt|json|yaml|yml)\b/gi, "[redacted-solution-file]")
    .replace(/raw terminal log/gi, "[redacted-raw-log]");
}

function redactBenchmarkPrivateJsonObject(value: JsonObject): JsonObject {
  return redactBenchmarkPrivateJsonValue(value) as JsonObject;
}

function redactBenchmarkPrivateJsonValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return redactBenchmarkPrivateText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactBenchmarkPrivateJsonValue(item as JsonValue));
  }
  if (isJsonObject(value)) {
    const output: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      output[redactBenchmarkPrivateText(key)] = redactBenchmarkPrivateJsonValue(item as JsonValue);
    }
    return cleanObject(output) as unknown as JsonObject;
  }
  return value;
}

function redactBenchmarkPrivateCountMap(values: Readonly<Record<string, number>>): Readonly<Record<string, number>> {
  const output: Record<string, number> = {};
  for (const [key, count] of Object.entries(values)) {
    const redactedKey = redactBenchmarkPrivateText(key);
    if (redactedKey.length === 0) {
      continue;
    }
    output[redactedKey] = (output[redactedKey] ?? 0) + nonNegativeInteger(count);
  }
  return Object.fromEntries(Object.entries(output).sort(([left], [right]) => left.localeCompare(right)));
}

function sortEvidence<T extends TerminalBenchOfficialRunEvidence>(evidence: readonly T[]): T[] {
  return [...evidence].sort((left, right) => evidenceTime(left).localeCompare(evidenceTime(right)));
}

function evidenceTime(evidence: TerminalBenchOfficialRunEvidence): string {
  return evidence.metadata.endTime ?? evidence.importedAt ?? evidence.metadata.startTime ?? evidence.metadata.runId;
}

function bestEvidence(
  evidence: readonly TerminalBenchOfficialRunEvidence[],
  metric: string
): TerminalBenchOfficialRunEvidence | undefined {
  let best: TerminalBenchOfficialRunEvidence | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const item of evidence) {
    const score = scoreForMetric(item, metric).score;
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

function scoreForMetric(
  evidence: TerminalBenchOfficialRunEvidence,
  metric: string
): { readonly score: number; readonly available: boolean } {
  const normalized = metric.trim().toLowerCase();
  if (normalized === "accuracy") {
    return { score: evidence.summary.accuracy, available: true };
  }
  if (normalized.startsWith("pass@")) {
    const key = normalized.slice("pass@".length);
    const value = evidence.summary.passAtK[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return { score: value, available: true };
    }
    const fallback = evidence.summary.passAtK["1"];
    if (typeof fallback === "number" && Number.isFinite(fallback)) {
      return { score: fallback, available: false };
    }
  }
  return { score: evidence.summary.accuracy, available: false };
}

function latestSummaryForEvidence(evidence: TerminalBenchOfficialRunEvidence | undefined): TerminalBenchScoreLoopPlan["latest"] {
  if (evidence === undefined) {
    return {
      totalTrials: 0,
      resolvedTrials: 0,
      unresolvedTrials: 0,
      accuracy: 0,
      passAtK: {},
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeExecutedCommandMissing: 0,
      bridgeExecutedCommandFailed: 0,
      generatedArtifactStubs: 0,
      bridgeRetryPolicyTrials: 0,
      bridgeRetryPolicyPlanCount: 0,
      bridgeRetryPolicyRetriesUsed: 0,
      bridgeRetryPolicyExhausted: 0,
      bridgeRetryPolicyIntegrityBlocked: 0,
      bridgeRetryPolicyZeroBudgetBlocked: 0,
      bridgeRetryFocusCounts: {},
      bridgeRetryStoppedReasonCounts: {},
      bridgeAssetGroundingExpectedTrials: 0,
      bridgeAssetGroundingMatchedTrials: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingExpectedTokens: 0,
      bridgeAssetGroundingMatchedTokens: 0,
      bridgeAssetGroundingMissingTokens: 0,
      bridgeProgressTrials: 0,
      bridgeProgressProcessRetries: 0,
      bridgeProgressAttemptTimeouts: 0,
      bridgeProgressBridgeRetries: 0,
      bridgeProgressDone: 0,
      bridgeProgressFailed: 0,
      integrityViolations: 0,
      attemptStrategyCounts: {},
      attemptStrategyDistinctCount: 0,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 0,
      attemptStrategyDiversePassAt5Tasks: 0,
      attemptStrategyCollapsedPassAt5Tasks: 0
    };
  }
  const retryCounts = bridgeRetryPolicyCounts(evidence.trials);
  const proofBlockingRetryCounts = bridgeRetryPolicyProofBlockingCounts(evidence.trials);
  const progressCounts = bridgeProgressCounts(evidence.trials);
  const assetGroundingCounts = bridgeAssetGroundingCounts(evidence.trials);
  const useTrialRetryPolicyCounts = evidence.trials.some((trial) => trial.bridgeVerificationRetryPolicy !== undefined);
  const useTrialAssetGroundingCounts = evidence.trials.some((trial) => trial.bridgeVerification !== undefined);
  return cleanObject({
    evidenceId: evidence.id,
    runDir: evidence.runDir,
    runKind: evidence.integrity.runKind,
    totalTrials: evidence.summary.totalTrials,
    resolvedTrials: evidence.summary.resolvedTrials,
    unresolvedTrials: evidence.summary.unresolvedTrials,
    accuracy: evidence.summary.accuracy,
    passAtK: evidence.summary.passAtK,
    bridgeVerificationPassed: evidence.summary.bridgeVerificationPassed ?? bridgeVerificationPassedCount(evidence.trials),
    bridgeVerificationFailed: evidence.summary.bridgeVerificationFailed ?? bridgeVerificationFailedCount(evidence.trials),
    bridgeVerificationMissing: evidence.summary.bridgeVerificationMissing ?? bridgeVerificationMissingCount(evidence.trials),
    bridgeExecutedCommandMissing: evidence.summary.bridgeVerificationExecutedCommandMissing ?? bridgeExecutedCommandMissingCount(evidence.trials),
    bridgeExecutedCommandFailed: evidence.summary.bridgeVerificationExecutedCommandFailed ?? bridgeExecutedCommandFailedCount(evidence.trials),
    generatedArtifactStubs: evidence.summary.bridgeVerificationGeneratedArtifactStubs ?? generatedArtifactStubCount(evidence.trials),
    bridgeRetryPolicyTrials: evidence.summary.bridgeVerificationRetryPolicyTrials ?? retryCounts.policyTrials,
    bridgeRetryPolicyPlanCount: evidence.summary.bridgeVerificationRetryPolicyPlanCount ?? retryCounts.planCount,
    bridgeRetryPolicyRetriesUsed: evidence.summary.bridgeVerificationRetryPolicyRetriesUsed ?? retryCounts.retriesUsed,
    bridgeRetryPolicyExhausted: useTrialRetryPolicyCounts
      ? proofBlockingRetryCounts.exhausted
      : evidence.summary.bridgeVerificationRetryPolicyExhausted ?? retryCounts.exhausted,
    bridgeRetryPolicyIntegrityBlocked: useTrialRetryPolicyCounts
      ? proofBlockingRetryCounts.integrityBlocked
      : evidence.summary.bridgeVerificationRetryPolicyIntegrityBlocked ?? retryCounts.integrityBlocked,
    bridgeRetryPolicyZeroBudgetBlocked: useTrialRetryPolicyCounts
      ? proofBlockingRetryCounts.zeroBudgetBlocked
      : evidence.summary.bridgeVerificationRetryPolicyZeroBudgetBlocked ?? retryCounts.zeroBudgetBlocked,
    bridgeRetryFocusCounts: evidence.summary.bridgeVerificationRetryFocusCounts ?? retryCounts.focusCounts,
    bridgeRetryStoppedReasonCounts: evidence.summary.bridgeVerificationRetryStoppedReasonCounts ?? retryCounts.stoppedReasonCounts,
    bridgeAssetGroundingExpectedTrials: useTrialAssetGroundingCounts
      ? assetGroundingCounts.expectedTrials
      : evidence.summary.bridgeVerificationAssetGroundingExpectedTrials ?? assetGroundingCounts.expectedTrials,
    bridgeAssetGroundingMatchedTrials: useTrialAssetGroundingCounts
      ? assetGroundingCounts.matchedTrials
      : evidence.summary.bridgeVerificationAssetGroundingMatchedTrials ?? assetGroundingCounts.matchedTrials,
    bridgeAssetGroundingMissingTrials: useTrialAssetGroundingCounts
      ? assetGroundingCounts.missingTrials
      : evidence.summary.bridgeVerificationAssetGroundingMissingTrials ?? assetGroundingCounts.missingTrials,
    bridgeAssetGroundingExpectedTokens: useTrialAssetGroundingCounts
      ? assetGroundingCounts.expectedTokens
      : evidence.summary.bridgeVerificationAssetGroundingExpectedTokens ?? assetGroundingCounts.expectedTokens,
    bridgeAssetGroundingMatchedTokens: useTrialAssetGroundingCounts
      ? assetGroundingCounts.matchedTokens
      : evidence.summary.bridgeVerificationAssetGroundingMatchedTokens ?? assetGroundingCounts.matchedTokens,
    bridgeAssetGroundingMissingTokens: useTrialAssetGroundingCounts
      ? assetGroundingCounts.missingTokens
      : evidence.summary.bridgeVerificationAssetGroundingMissingTokens ?? assetGroundingCounts.missingTokens,
    bridgeProgressTrials: evidence.summary.bridgeProgressTrials ?? progressCounts.trials,
    bridgeProgressProcessRetries: evidence.summary.bridgeProgressProcessRetries ?? progressCounts.processRetries,
    bridgeProgressAttemptTimeouts: evidence.summary.bridgeProgressAttemptTimeouts ?? progressCounts.attemptTimeouts,
    bridgeProgressBridgeRetries: evidence.summary.bridgeProgressBridgeRetries ?? progressCounts.bridgeRetries,
    bridgeProgressDone: evidence.summary.bridgeProgressDone ?? progressCounts.done,
    bridgeProgressFailed: evidence.summary.bridgeProgressFailed ?? progressCounts.failed,
    integrityViolations: evidence.summary.integrityViolations,
    attemptStrategyCounts: evidence.summary.attemptStrategyCounts ?? {},
    attemptStrategyDistinctCount: evidence.summary.attemptStrategyDistinctCount ?? 0,
    attemptStrategyMissingTrials: evidence.summary.attemptStrategyMissingTrials ?? 0,
    attemptStrategyPassAt5Tasks: evidence.summary.attemptStrategyPassAt5Tasks ?? 0,
    attemptStrategyDiversePassAt5Tasks: evidence.summary.attemptStrategyDiversePassAt5Tasks ?? 0,
    attemptStrategyCollapsedPassAt5Tasks: evidence.summary.attemptStrategyCollapsedPassAt5Tasks ?? 0
  }) as unknown as TerminalBenchScoreLoopPlan["latest"];
}

function scoreLoopRunHistory(
  evidence: readonly TerminalBenchOfficialRunEvidence[],
  metric: string
): TerminalBenchScoreLoopRunHistory {
  const runs: TerminalBenchScoreLoopRunHistoryItem[] = [];
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestRunId: string | undefined;
  for (const item of evidence) {
    const scoreRead = scoreForMetric(item, metric);
    const previous = runs[runs.length - 1];
    const previousScore = previous?.score;
    const bestBefore = Number.isFinite(bestScore) ? bestScore : undefined;
    const newBest = bestBefore === undefined || scoreRead.score > bestBefore;
    const bestScoreSoFar = newBest ? scoreRead.score : bestScore;
    if (newBest) {
      bestScore = scoreRead.score;
      bestRunId = item.metadata.runId;
    }
    const summary = latestSummaryForEvidence(item);
    const futureIntentFinalAnswers =
      item.summary.bridgeVerificationFutureIntentFinalAnswers ?? futureIntentFinalAnswerTaskIds(item.trials).length;
    runs.push(cleanObject({
      evidenceId: item.id,
      runId: item.metadata.runId,
      importedAt: item.importedAt,
      startTime: item.metadata.startTime,
      endTime: item.metadata.endTime,
      runDir: item.runDir,
      runKind: item.integrity.runKind,
      metric,
      score: scoreRead.score,
      metricAvailable: scoreRead.available,
      deltaFromPrevious: previousScore !== undefined ? scoreRead.score - previousScore : undefined,
      deltaFromBestBefore: bestBefore !== undefined ? scoreRead.score - bestBefore : undefined,
      bestScoreSoFar,
      newBest,
      trend: scoreLoopRunTrend(scoreRead.score, previousScore),
      proofPosture: scoreLoopProofPosture(summary, futureIntentFinalAnswers, item.trials),
      totalTrials: summary.totalTrials,
      resolvedTrials: summary.resolvedTrials,
      unresolvedTrials: summary.unresolvedTrials,
      accuracy: summary.accuracy,
      passAtK: summary.passAtK,
      bridgeVerificationPassed: summary.bridgeVerificationPassed,
      bridgeVerificationFailed: summary.bridgeVerificationFailed,
      bridgeVerificationMissing: summary.bridgeVerificationMissing,
      bridgeExecutedCommandMissing: summary.bridgeExecutedCommandMissing,
      bridgeExecutedCommandFailed: summary.bridgeExecutedCommandFailed,
      futureIntentFinalAnswers,
      generatedArtifactStubs: summary.generatedArtifactStubs,
      bridgeRetryPolicyTrials: summary.bridgeRetryPolicyTrials,
      bridgeRetryPolicyPlanCount: summary.bridgeRetryPolicyPlanCount,
      bridgeRetryPolicyRetriesUsed: summary.bridgeRetryPolicyRetriesUsed,
      bridgeRetryPolicyExhausted: summary.bridgeRetryPolicyExhausted,
      bridgeRetryPolicyIntegrityBlocked: summary.bridgeRetryPolicyIntegrityBlocked,
      bridgeRetryPolicyZeroBudgetBlocked: summary.bridgeRetryPolicyZeroBudgetBlocked,
      bridgeRetryFocusCounts: summary.bridgeRetryFocusCounts,
      bridgeRetryStoppedReasonCounts: summary.bridgeRetryStoppedReasonCounts,
      bridgeAssetGroundingExpectedTrials: summary.bridgeAssetGroundingExpectedTrials,
      bridgeAssetGroundingMatchedTrials: summary.bridgeAssetGroundingMatchedTrials,
      bridgeAssetGroundingMissingTrials: summary.bridgeAssetGroundingMissingTrials,
      bridgeAssetGroundingExpectedTokens: summary.bridgeAssetGroundingExpectedTokens,
      bridgeAssetGroundingMatchedTokens: summary.bridgeAssetGroundingMatchedTokens,
      bridgeAssetGroundingMissingTokens: summary.bridgeAssetGroundingMissingTokens,
      bridgeProgressTrials: summary.bridgeProgressTrials,
      bridgeProgressProcessRetries: summary.bridgeProgressProcessRetries,
      bridgeProgressAttemptTimeouts: summary.bridgeProgressAttemptTimeouts,
      bridgeProgressBridgeRetries: summary.bridgeProgressBridgeRetries,
      bridgeProgressDone: summary.bridgeProgressDone,
      bridgeProgressFailed: summary.bridgeProgressFailed,
      integrityViolations: summary.integrityViolations,
      attemptStrategyCounts: summary.attemptStrategyCounts,
      attemptStrategyDistinctCount: summary.attemptStrategyDistinctCount,
      attemptStrategyMissingTrials: summary.attemptStrategyMissingTrials,
      attemptStrategyPassAt5Tasks: summary.attemptStrategyPassAt5Tasks,
      attemptStrategyDiversePassAt5Tasks: summary.attemptStrategyDiversePassAt5Tasks,
      attemptStrategyCollapsedPassAt5Tasks: summary.attemptStrategyCollapsedPassAt5Tasks,
      totalInputTokens: item.summary.totalInputTokens,
      totalOutputTokens: item.summary.totalOutputTokens
    }) as TerminalBenchScoreLoopRunHistoryItem);
  }
  const cleanRuns = runs.filter((run) => run.proofPosture === "clean").length;
  const attentionRuns = runs.filter((run) => run.proofPosture === "attention").length;
  const blockedRuns = runs.filter((run) => run.proofPosture === "blocked").length;
  const latest = runs[runs.length - 1];
  return cleanObject({
    metric,
    count: runs.length,
    bestRunId,
    bestScore: Number.isFinite(bestScore) ? bestScore : 0,
    latestTrend: latest?.trend,
    latestDeltaFromBestBefore: latest?.deltaFromBestBefore,
    cleanRuns,
    attentionRuns,
    blockedRuns,
    runs
  }) as TerminalBenchScoreLoopRunHistory;
}

function scoreLoopRunTrend(score: number, previousScore: number | undefined): TerminalBenchScoreLoopRunTrend {
  if (previousScore === undefined) {
    return "first";
  }
  if (score > previousScore) {
    return "improved";
  }
  if (score < previousScore) {
    return "regressed";
  }
  return "flat";
}

function scoreLoopProofPosture(
  summary: TerminalBenchScoreLoopPlan["latest"],
  futureIntentFinalAnswers = 0,
  trials?: readonly TerminalBenchOfficialTrialEvidence[]
): TerminalBenchScoreLoopProofPosture {
  const assetGroundingMissingTrials = trials !== undefined
    ? trials.filter(proofBlockingAssetGroundingGap).length
    : summary.bridgeAssetGroundingMissingTrials;
  const retryPolicyExhausted = trials !== undefined
    ? trials.filter((trial) => proofBlockingRetryPolicy(trial, (policy) => policy.retryExhausted)).length
    : summary.bridgeRetryPolicyExhausted;
  const retryPolicyIntegrityBlocked = trials !== undefined
    ? trials.filter((trial) => proofBlockingRetryPolicy(trial, (policy) => policy.retryIntegrityBlocked)).length
    : summary.bridgeRetryPolicyIntegrityBlocked;
  const retryPolicyZeroBudgetBlocked = trials !== undefined
    ? trials.filter((trial) => proofBlockingRetryPolicy(trial, (policy) => policy.retryZeroBudgetBlocked)).length
    : summary.bridgeRetryPolicyZeroBudgetBlocked;
  if (
    summary.integrityViolations > 0 ||
    summary.generatedArtifactStubs > 0 ||
    summary.bridgeVerificationFailed > 0 ||
    summary.bridgeExecutedCommandFailed > 0 ||
    assetGroundingMissingTrials > 0 ||
    retryPolicyExhausted > 0 ||
    retryPolicyIntegrityBlocked > 0 ||
    retryPolicyZeroBudgetBlocked > 0 ||
    futureIntentFinalAnswers > 0
  ) {
    return "blocked";
  }
  if (
    summary.bridgeVerificationMissing > 0 ||
    summary.bridgeExecutedCommandMissing > 0
  ) {
    return "attention";
  }
  return "clean";
}

function scoreLoopCommandsWithDecision(
  commands: TerminalBenchScoreLoopCommandSet,
  decision: TerminalBenchScoreLoopDecision
): TerminalBenchScoreLoopCommandSet {
  const decisionCommand = commands.decisionCommand ?? scoreLoopDecisionCommand(commands, decision.action);
  return cleanObject({
    ...commands,
    ...(decisionCommand !== undefined ? { decisionCommand } : {})
  }) as TerminalBenchScoreLoopCommandSet;
}

function scoreLoopDecisionCommand(
  commands: TerminalBenchScoreLoopCommandSet,
  action: TerminalBenchScoreLoopDecisionAction
): string | undefined {
  if (action === "repair") {
    return commands.scoreLoopDispatch ?? commands.repairCommands[0];
  }
  if (action === "rerun-feedback") {
    return scoreLoopExecutableCycleCommand(commands, action) ?? commands.attemptFeedback ?? commands.officialPlan;
  }
  if (action === "start-official-run" || action === "broaden-public-subset") {
    return scoreLoopExecutableCycleCommand(commands, action) ?? commands.officialPreflight ?? commands.officialPlan;
  }
  return commands.submissionPackage ?? commands.dashboard ?? commands.officialGate;
}

function scoreLoopExecutableCycleCommand(
  commands: TerminalBenchScoreLoopCommandSet,
  action: TerminalBenchScoreLoopDecisionAction
): string | undefined {
  if (!scoreLoopHasExecutableOfficialChain(commands, action)) {
    return undefined;
  }
  return commands.scoreLoopCycleRun ?? commands.scoreLoopRunChain;
}

function scoreLoopHasExecutableOfficialChain(
  commands: TerminalBenchScoreLoopCommandSet,
  action: TerminalBenchScoreLoopDecisionAction
): boolean {
  if (action === "rerun-feedback" && commands.attemptFeedback === undefined) {
    return false;
  }
  if (
    action !== "rerun-feedback" &&
    action !== "start-official-run" &&
    action !== "broaden-public-subset"
  ) {
    return false;
  }
  return commands.officialPlan !== undefined &&
    commands.officialPreflight !== undefined &&
    commands.officialRun !== undefined &&
    commands.officialImport !== undefined &&
    commands.officialGate !== undefined &&
    commands.dashboard !== undefined;
}

function scoreLoopDecision(input: {
  readonly latest: TerminalBenchOfficialRunEvidence | undefined;
  readonly latestScoreRead: { readonly score: number; readonly available: boolean };
  readonly history: TerminalBenchScoreLoopRunHistory;
  readonly repairQueue: readonly TerminalBenchScoreLoopRepairQueueItem[];
  readonly requiredScore: number | undefined;
}): TerminalBenchScoreLoopDecision {
  const latestRun = input.history.runs[input.history.runs.length - 1];
  const cleanRuns = input.history.runs.filter((run) => run.proofPosture === "clean");
  const bestCleanRun = cleanRuns.reduce<TerminalBenchScoreLoopRunHistoryItem | undefined>((best, run) => {
    if (best === undefined || run.score > best.score) {
      return run;
    }
    return best;
  }, undefined);
  const previousBestCleanBeforeLatest = latestRun === undefined
    ? undefined
    : cleanRuns
      .filter((run) => run.runId !== latestRun.runId)
      .reduce<TerminalBenchScoreLoopRunHistoryItem | undefined>((best, run) => {
        if (best === undefined || run.score > best.score) {
          return run;
        }
        return best;
      }, undefined);
  const latestClean = latestRun?.proofPosture === "clean";
  const targetRequired = input.requiredScore !== undefined;
  const latestScoreMeetsTarget = input.latest !== undefined &&
    (!targetRequired || input.latestScoreRead.score >= input.requiredScore!);
  const bestCleanScoreMeetsTarget = bestCleanRun !== undefined &&
    (!targetRequired || bestCleanRun.score >= input.requiredScore!);
  const latestLeaderboardCompatible =
    input.latest?.integrity.leaderboardCompatible === true && input.latest.integrity.runKind === "leaderboard";
  const passAt5PortfolioBlockers = scoreLoopPassAt5PortfolioBlockers(latestRun, input.history.metric);
  const passAt5PortfolioReady = passAt5PortfolioBlockers.length === 0;
  const blockers: string[] = [];
  if (input.latest === undefined) {
    blockers.push("no official Terminal-Bench evidence has been imported");
  }
  if (input.latest !== undefined && !input.latestScoreRead.available) {
    blockers.push(`latest run does not expose the requested metric ${input.history.metric}`);
  }
  blockers.push(...passAt5PortfolioBlockers);
  if (latestRun?.proofPosture === "blocked") {
    blockers.push("latest run has blocked proof posture from integrity, generated-stub, failed bridge, or unfinished-trajectory evidence");
  } else if (latestRun?.proofPosture === "attention") {
    blockers.push("latest run has attention proof posture from missing bridge or executed-command proof");
  }
  if (
    latestRun?.proofPosture === "blocked" &&
    (
      (latestRun?.bridgeRetryPolicyExhausted ?? 0) > 0 ||
      (latestRun?.bridgeRetryPolicyIntegrityBlocked ?? 0) > 0 ||
      (latestRun?.bridgeRetryPolicyZeroBudgetBlocked ?? 0) > 0
    )
  ) {
    blockers.push("latest run has fail-closed bridge retry-policy evidence");
  }
  if (latestRun?.proofPosture === "blocked" && (latestRun?.bridgeAssetGroundingMissingTrials ?? 0) > 0) {
    blockers.push("latest run has missing discovered-asset grounding proof");
  }
  if (input.repairQueue.length > 0) {
    blockers.push(`${input.repairQueue.length} score-loop repair task(s) remain`);
  }
  if (input.latest !== undefined && targetRequired && input.latestScoreRead.score < input.requiredScore!) {
    blockers.push(`latest ${input.history.metric} ${input.latestScoreRead.score.toFixed(4)} is below target ${input.requiredScore!.toFixed(4)}`);
  }
  if (input.latest !== undefined && bestCleanRun === undefined) {
    blockers.push("no clean proof-grade score run exists yet");
  }

  const readyForBroaderRun =
    input.latest !== undefined &&
    input.latestScoreRead.available &&
    latestClean &&
    latestScoreMeetsTarget &&
    passAt5PortfolioReady &&
    input.repairQueue.length === 0;
  const readyForSubmissionDryRun = readyForBroaderRun && latestLeaderboardCompatible;
  const action: TerminalBenchScoreLoopDecisionAction = input.latest === undefined
    ? "start-official-run"
    : !latestClean || input.repairQueue.length > 0
      ? "repair"
      : !input.latestScoreRead.available || !latestScoreMeetsTarget || !passAt5PortfolioReady
        ? "rerun-feedback"
        : readyForSubmissionDryRun
          ? "submission-dry-run"
          : "broaden-public-subset";

  return cleanObject({
    action,
    readyForBroaderRun,
    readyForSubmissionDryRun,
    latestProofPosture: latestRun?.proofPosture,
    latestRunKind: input.latest?.integrity.runKind,
    latestLeaderboardCompatible,
    latestScoreMeetsTarget,
    bestCleanRunId: bestCleanRun?.runId,
    bestCleanScore: bestCleanRun?.score ?? 0,
    bestCleanScoreMeetsTarget,
    latestScoreNewBest: latestRun?.newBest === true,
    latestCleanScoreNewBest: latestClean && (
      previousBestCleanBeforeLatest === undefined || latestRun.score > previousBestCleanBeforeLatest.score
    ),
    blockers,
    recommendations: scoreLoopDecisionRecommendations(action, input.latest, input.history.metric)
  }) as TerminalBenchScoreLoopDecision;
}

function scoreLoopDecisionRecommendations(
  action: TerminalBenchScoreLoopDecisionAction,
  latest: TerminalBenchOfficialRunEvidence | undefined,
  metric: string
): readonly string[] {
  if (action === "start-official-run") {
    return ["Run an official-compatible Harbor public-subset baseline through the Omega adapter, then import evidence."];
  }
  if (action === "repair") {
    return ["Dispatch the score-loop repair queue before spending more broad public-subset or leaderboard budget."];
  }
  if (action === "rerun-feedback") {
    return [`Create attempt feedback and rerun pass@5 strategies until clean ${metric} reaches the target.`];
  }
  if (action === "submission-dry-run") {
    return ["Materialize a submission package dry run and attach dashboard, gate, and official evidence to release proof."];
  }
  const runKind = latest?.integrity.runKind ?? "unknown";
  return [
    `Promote the clean ${runKind} result into a broader public-subset or leaderboard-compatible official run before submission packaging.`
  ];
}

function scoreLoopPassAt5PortfolioBlockers(
  latestRun: TerminalBenchScoreLoopRunHistoryItem | undefined,
  metric: string
): readonly string[] {
  if (latestRun === undefined || metric !== "pass@5" || latestRun.totalTrials < 5 || !latestRun.metricAvailable) {
    return [];
  }
  const blockers: string[] = [];
  if (latestRun.attemptStrategyPassAt5Tasks < 1) {
    blockers.push("latest pass@5 run is missing attempt-strategy diversity proof");
  }
  if (latestRun.attemptStrategyCollapsedPassAt5Tasks > 0) {
    blockers.push(`latest pass@5 attempt-strategy diversity collapsed for ${latestRun.attemptStrategyCollapsedPassAt5Tasks} task${latestRun.attemptStrategyCollapsedPassAt5Tasks === 1 ? "" : "s"}`);
  }
  if (latestRun.attemptStrategyPassAt5Tasks > 0 && latestRun.attemptStrategyMissingTrials > 0) {
    blockers.push(`latest pass@5 attempt-strategy metadata is missing for ${latestRun.attemptStrategyMissingTrials} trial${latestRun.attemptStrategyMissingTrials === 1 ? "" : "s"}`);
  }
  return blockers;
}

function taskFocusForRuns(
  latest: TerminalBenchOfficialRunEvidence | undefined,
  previous: TerminalBenchOfficialRunEvidence | undefined,
  allEvidence: readonly TerminalBenchOfficialRunEvidence[],
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[] = []
): TerminalBenchScoreLoopTaskFocus {
  const latestUnresolved = new Set(latest?.summary.unresolvedTaskIds ?? []);
  const latestResolved = new Set(latest?.summary.resolvedTaskIds ?? []);
  const previousUnresolved = new Set(previous?.summary.unresolvedTaskIds ?? []);
  const previousResolved = new Set(previous?.summary.resolvedTaskIds ?? []);
  const unresolvedCounts = new Map<string, number>();
  for (const evidence of allEvidence) {
    for (const taskId of evidence.summary.unresolvedTaskIds) {
      unresolvedCounts.set(taskId, (unresolvedCounts.get(taskId) ?? 0) + 1);
    }
  }
  const retryExhaustedTaskIds = retryPolicyTaskIds(latest?.trials ?? [], (policy, trial) =>
    policy.retryExhausted && trialNeedsBridgeDiagnosticRepair(trial)
  );
  const retryIntegrityBlockedTaskIds = retryPolicyTaskIds(latest?.trials ?? [], (policy, trial) =>
    policy.retryIntegrityBlocked && trialNeedsBridgeDiagnosticRepair(trial)
  );
  const retryZeroBudgetBlockedTaskIds = retryPolicyTaskIds(latest?.trials ?? [], (policy, trial) =>
    policy.retryZeroBudgetBlocked && trialNeedsBridgeDiagnosticRepair(trial)
  );
  const retryLastCommandFailureTaskIds = retryPolicyTaskIds(latest?.trials ?? [], (policy, trial) =>
    (policy.focusCounts["last-command-failure"] ?? 0) > 0 &&
    trialNeedsLastCommandRepair(trial)
  );
  const retrySemanticVerifierFailureTaskIds = retryPolicyTaskIds(latest?.trials ?? [], (policy, trial) =>
    (policy.focusCounts["semantic-verifier-failure"] ?? 0) > 0 &&
    trialNeedsBridgeDiagnosticRepair(trial)
  );
  return {
    unresolvedTaskIds: sortedSet(latestUnresolved),
    recurrentUnresolvedTaskIds: [...unresolvedCounts.entries()]
      .filter(([taskId, count]) => count > 1 && latestUnresolved.has(taskId))
      .map(([taskId]) => taskId)
      .sort(),
    newlyResolvedTaskIds: sortedStrings([...latestResolved].filter((taskId) => previousUnresolved.has(taskId))),
    regressedTaskIds: sortedStrings([...latestUnresolved].filter((taskId) => previousResolved.has(taskId))),
    bridgeContainerSetupFailureTaskIds: uniqueSorted([
      ...bridgeContainerSetupFailureTaskIds(latest?.trials ?? []),
      ...officialFailureFeedbackTaskIdsWithReason(officialFailureFeedbacks, "bridge_container_setup_failure")
    ]),
    bridgeTimeoutRecoveryTaskIds: uniqueSorted([
      ...bridgeTimeoutRecoveryTaskIds(latest?.trials ?? []),
      ...officialFailureFeedbackTaskIdsWithReason(officialFailureFeedbacks, "bridge_progress_attempt_timeout")
    ]),
    bridgeProcessFailureTaskIds: uniqueSorted([
      ...bridgeProcessFailureTaskIds(latest?.trials ?? []),
      ...officialFailureFeedbackTaskIdsWithReason(officialFailureFeedbacks, "bridge_process_failed")
    ]),
    unfinishedTrajectoryTaskIds: futureIntentFinalAnswerTaskIds(latest?.trials ?? []),
    proofGapTaskIds: proofGapTaskIds(latest?.trials ?? []),
    assetGroundingGapTaskIds: assetGroundingGapTaskIds(latest?.trials ?? []),
    localVerifierOverfitTaskIds: uniqueSorted([
      ...localVerifierOverfitTaskIds(latest?.trials ?? []),
      ...officialFailureFeedbackTaskIdsWithReason(officialFailureFeedbacks, "local_verifier_overfit")
    ]),
    generatedArtifactStubTaskIds: generatedArtifactStubTaskIds(latest?.trials ?? []),
    integrityViolationTaskIds: integrityViolationTaskIds(latest?.trials ?? []),
    retryLastCommandFailureTaskIds,
    retrySemanticVerifierFailureTaskIds,
    retryExhaustedTaskIds,
    retryIntegrityBlockedTaskIds,
    retryZeroBudgetBlockedTaskIds,
    retryFailClosedTaskIds: uniqueSorted([
      ...retryExhaustedTaskIds,
      ...retryIntegrityBlockedTaskIds,
      ...retryZeroBudgetBlockedTaskIds
    ])
  };
}

function relevantOfficialFailureFeedbacks(
  latest: TerminalBenchOfficialRunEvidence | undefined,
  feedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly TerminalBenchOfficialFailureFeedback[] {
  if (latest === undefined) {
    return [];
  }
  return feedbacks.filter((feedback) =>
    feedback.trialSignals.length > 0 &&
    (feedback.evidenceId === latest.id || feedback.runId === latest.metadata.runId)
  );
}

function officialFailureFeedbackTaskIdsWithReason(
  feedbacks: readonly TerminalBenchOfficialFailureFeedback[],
  reason: TerminalBenchOfficialFailureFeedbackReason
): readonly string[] {
  return uniqueSorted(feedbacks.flatMap((feedback) =>
    feedback.trialSignals
      .filter((signal) => signal.reasons.includes(reason))
      .map((signal) => signal.taskId)
  ));
}

function relevantAttemptFeedbackForEvidence(
  attemptFeedback: TerminalBenchAttemptStrategyFeedback | undefined,
  latest: TerminalBenchOfficialRunEvidence | undefined
): TerminalBenchAttemptStrategyFeedback | undefined {
  if (attemptFeedback === undefined || latest === undefined) {
    return attemptFeedback;
  }
  return terminalBenchAttemptFeedbackMatchesOfficialEvidence(attemptFeedback, latest)
    ? attemptFeedback
    : undefined;
}

function repairQueueForScoreLoop(
  taskFocus: TerminalBenchScoreLoopTaskFocus,
  latest: TerminalBenchOfficialRunEvidence | undefined,
  officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly TerminalBenchScoreLoopRepairQueueItem[] {
  const signalsByTask = new Map<string, TerminalBenchOfficialFailureFeedback["trialSignals"][number][]>();
  const repairCommandsByTask = new Map<string, TerminalBenchOfficialFailureFeedback["commands"]["repairs"][number]>();
  const latestTrialsByTask = new Map<string, TerminalBenchOfficialTrialEvidence[]>();
  for (const trial of latest?.trials ?? []) {
    const trials = latestTrialsByTask.get(trial.taskId) ?? [];
    trials.push(trial);
    latestTrialsByTask.set(trial.taskId, trials);
  }
  for (const feedback of officialFailureFeedbacks) {
    for (const signal of feedback.trialSignals) {
      const signals = signalsByTask.get(signal.taskId) ?? [];
      signals.push(signal);
      signalsByTask.set(signal.taskId, signals);
    }
    for (const command of feedback.commands.repairs) {
      if (!repairCommandsByTask.has(command.taskId)) {
        repairCommandsByTask.set(command.taskId, command);
      }
    }
  }

  const taskIds = uniqueSorted([
    ...taskFocus.integrityViolationTaskIds,
    ...taskFocus.regressedTaskIds,
    ...(taskFocus.bridgeContainerSetupFailureTaskIds ?? []),
    ...(taskFocus.bridgeTimeoutRecoveryTaskIds ?? []),
    ...taskFocus.bridgeProcessFailureTaskIds,
    ...taskFocus.unfinishedTrajectoryTaskIds,
    ...(taskFocus.assetGroundingGapTaskIds ?? []),
    ...(taskFocus.localVerifierOverfitTaskIds ?? []),
    ...taskFocus.generatedArtifactStubTaskIds,
    ...taskFocus.retryLastCommandFailureTaskIds,
    ...(taskFocus.retrySemanticVerifierFailureTaskIds ?? []),
    ...taskFocus.retryFailClosedTaskIds,
    ...taskFocus.recurrentUnresolvedTaskIds,
    ...taskFocus.unresolvedTaskIds,
    ...taskFocus.proofGapTaskIds,
    ...signalsByTask.keys(),
    ...repairCommandsByTask.keys()
  ]);
  const scored = taskIds
    .map((taskId) => {
      const latestTrials = latestTrialsByTask.get(taskId) ?? [];
      const signals = signalsByTask.get(taskId) ?? [];
      const command = repairCommandsByTask.get(taskId);
      const issueKinds = repairQueueIssueKinds(taskId, taskFocus);
      if (issueKinds.length === 0) {
        return undefined;
      }
      const proofContract = repairProofContractForCommand(command);
      const reasons = uniqueSorted([
        ...signals.flatMap((signal) => signal.reasons),
        ...repairQueueInferredReasons(issueKinds, latestTrials)
      ]) as TerminalBenchOfficialFailureFeedbackReason[];
      const severity = repairQueueSeverity(issueKinds, signals);
      const strategyIds = uniqueKnownStrategyIds(signals.flatMap((signal) => signal.strategyIds));
      const generatedArtifactStubSignals = generatedArtifactStubSignalsForRepairItem(signals, latestTrials);
      const bridgeRetryPolicySignals = bridgeRetryPolicySignalsForRepairItem(signals, latestTrials);
      const item = cleanObject({
        taskId,
        trialNames: uniqueSorted([
          ...latestTrials.map((trial) => trial.trialName),
          ...signals.map((signal) => signal.trialName)
        ]),
        issueKinds,
        severity,
        category: signals[0]?.category ?? repairQueueCategory(issueKinds),
        recurrent: taskFocus.recurrentUnresolvedTaskIds.includes(taskId),
        regressed: taskFocus.regressedTaskIds.includes(taskId),
        resolvedInLatest: !taskFocus.unresolvedTaskIds.includes(taskId) && latestTrials.some((trial) => trial.isResolved === true),
        recommendedStrategyIds: strategyIds.length > 0 ? strategyIds : repairQueueStrategyIds(issueKinds),
        reasons,
        ...(generatedArtifactStubSignals.length > 0 ? { generatedArtifactStubSignals } : {}),
        ...(bridgeRetryPolicySignals.length > 0 ? { bridgeRetryPolicySignals } : {}),
        evidenceRefs: uniqueSorted(signals.flatMap((signal) => signal.evidenceRefs)),
        ...(command !== undefined
          ? {
              repairCommandArgs: command.repair,
              repairCommand: command.repair.join(" "),
              harborRepairProofCommandArgs: command.harborRepairProof,
              harborRepairProofCommand: command.harborRepairProof.join(" ")
            }
          : {}),
        proofContract,
        workerHint: repairQueueWorkerHint(issueKinds),
        lesson: repairQueueLesson(issueKinds, signals)
      }) as Omit<TerminalBenchScoreLoopRepairQueueItem, "priority">;
      return {
        score: repairQueuePriorityScore(issueKinds, severity),
        item
      };
    })
    .filter((item): item is {
      readonly score: number;
      readonly item: Omit<TerminalBenchScoreLoopRepairQueueItem, "priority">;
    } => item !== undefined)
    .sort((left, right) => {
      if (left.score !== right.score) {
        return right.score - left.score;
      }
      return left.item.taskId.localeCompare(right.item.taskId);
    });
  return scored.map(({ item }, index) => cleanObject({
    priority: index + 1,
    ...item
  }) as TerminalBenchScoreLoopRepairQueueItem);
}

function repairQueueIssueKinds(
  taskId: string,
  taskFocus: TerminalBenchScoreLoopTaskFocus
): readonly TerminalBenchScoreLoopRepairQueueIssueKind[] {
  const issueKinds: TerminalBenchScoreLoopRepairQueueIssueKind[] = [];
  if (taskFocus.integrityViolationTaskIds.includes(taskId)) {
    issueKinds.push("integrity-violation");
  }
  if (taskFocus.regressedTaskIds.includes(taskId)) {
    issueKinds.push("regression");
  }
  if ((taskFocus.bridgeContainerSetupFailureTaskIds ?? []).includes(taskId)) {
    issueKinds.push("bridge-container-setup-failure");
  }
  if ((taskFocus.bridgeTimeoutRecoveryTaskIds ?? []).includes(taskId)) {
    issueKinds.push("timeout-recovery");
  }
  if (taskFocus.bridgeProcessFailureTaskIds.includes(taskId)) {
    issueKinds.push("bridge-process-failure");
  }
  if (taskFocus.unfinishedTrajectoryTaskIds.includes(taskId)) {
    issueKinds.push("unfinished-trajectory");
  }
  if ((taskFocus.assetGroundingGapTaskIds ?? []).includes(taskId)) {
    issueKinds.push("asset-grounding-gap");
  }
  if ((taskFocus.localVerifierOverfitTaskIds ?? []).includes(taskId)) {
    issueKinds.push("local-verifier-overfit");
  }
  if (taskFocus.generatedArtifactStubTaskIds.includes(taskId)) {
    issueKinds.push("generated-artifact-stub");
  }
  if (taskFocus.retryLastCommandFailureTaskIds.includes(taskId)) {
    issueKinds.push("last-command-failure");
  }
  if ((taskFocus.retrySemanticVerifierFailureTaskIds ?? []).includes(taskId)) {
    issueKinds.push("semantic-verifier-failure");
  }
  if (taskFocus.retryIntegrityBlockedTaskIds.includes(taskId)) {
    issueKinds.push("retry-integrity-blocked");
  }
  if (taskFocus.retryExhaustedTaskIds.includes(taskId)) {
    issueKinds.push("retry-exhausted");
  }
  if (taskFocus.retryZeroBudgetBlockedTaskIds.includes(taskId)) {
    issueKinds.push("retry-zero-budget");
  }
  if (taskFocus.recurrentUnresolvedTaskIds.includes(taskId)) {
    issueKinds.push("recurrent-unresolved");
  }
  if (taskFocus.unresolvedTaskIds.includes(taskId)) {
    issueKinds.push("unresolved");
  }
  if (taskFocus.proofGapTaskIds.includes(taskId)) {
    issueKinds.push("proof-gap");
  }
  return issueKinds;
}

function repairQueueCategory(
  issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[]
): TerminalBenchFailureCategory | undefined {
  if (issueKinds.includes("integrity-violation")) {
    return "sandbox_error";
  }
  if (issueKinds.includes("bridge-container-setup-failure")) {
    return "controller_error";
  }
  if (issueKinds.includes("timeout-recovery")) {
    return "controller_error";
  }
  if (issueKinds.includes("bridge-process-failure")) {
    return "controller_error";
  }
  if (issueKinds.includes("asset-grounding-gap") || issueKinds.includes("generated-artifact-stub")) {
    return "insufficient_action";
  }
  if (issueKinds.includes("local-verifier-overfit") || issueKinds.includes("last-command-failure") || issueKinds.includes("semantic-verifier-failure")) {
    return "test_assertion";
  }
  if (
    issueKinds.includes("retry-integrity-blocked") ||
    issueKinds.includes("retry-exhausted") ||
    issueKinds.includes("retry-zero-budget") ||
    issueKinds.includes("proof-gap")
  ) {
    return "missing_artifact";
  }
  if (
    issueKinds.includes("regression") ||
    issueKinds.includes("recurrent-unresolved") ||
    issueKinds.includes("unresolved")
  ) {
    return "test_assertion";
  }
  return undefined;
}

function repairQueueStrategyIds(
  issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[]
): readonly string[] {
  if (issueKinds.includes("integrity-violation") || issueKinds.includes("retry-integrity-blocked")) {
    return ["spec-audit", "adversarial-verifier", "dependency-scout"];
  }
  if (issueKinds.includes("bridge-container-setup-failure")) {
    return ["dependency-scout", "spec-audit", "baseline-repair", "test-first"];
  }
  if (issueKinds.includes("timeout-recovery")) {
    return ["dependency-scout", "baseline-repair", "test-first", "spec-audit"];
  }
  if (issueKinds.includes("bridge-process-failure")) {
    return ["dependency-scout", "spec-audit", "baseline-repair", "test-first"];
  }
  if (issueKinds.includes("asset-grounding-gap") || issueKinds.includes("generated-artifact-stub")) {
    return ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first", "baseline-repair", "dependency-scout"];
  }
  if (issueKinds.includes("local-verifier-overfit")) {
    return ["adversarial-verifier", "spec-audit", "test-first", "asset-verifier", "baseline-repair", "dependency-scout"];
  }
  if (issueKinds.includes("last-command-failure") || issueKinds.includes("semantic-verifier-failure")) {
    return ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"];
  }
  if (issueKinds.includes("retry-exhausted") || issueKinds.includes("retry-zero-budget")) {
    return ["adversarial-verifier", "spec-audit", "test-first", "baseline-repair", "dependency-scout"];
  }
  if (issueKinds.includes("proof-gap")) {
    return ["spec-audit", "adversarial-verifier", "test-first", "baseline-repair"];
  }
  if (issueKinds.includes("regression") || issueKinds.includes("unresolved") || issueKinds.includes("recurrent-unresolved")) {
    return ["test-first", "adversarial-verifier", "spec-audit", "baseline-repair", "dependency-scout"];
  }
  return TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS;
}

function repairProofContractForCommand(
  command: TerminalBenchOfficialFailureFeedback["commands"]["repairs"][number] | undefined
): TerminalBenchScoreLoopRepairProofContract {
  const commandGaps = command === undefined
    ? [
        "repair command not attached",
        "harbor repair proof command not attached"
      ]
    : [
        ...requiredCommandPrefixGaps(command.repair, ["omega", "bench", "repair"], "repair command"),
        ...missingCommandFlagGaps(command.repair, TERMINAL_BENCH_PROOF_GRADE_REPAIR_FLAGS, "repair command"),
        ...requiredCommandPrefixGaps(command.harborRepairProof, ["omega", "bench", "harbor-repair-proof"], "harbor repair proof command"),
        ...missingCommandFlagGaps(command.harborRepairProof, TERMINAL_BENCH_PROOF_GRADE_HARBOR_PROOF_FLAGS, "harbor repair proof command")
      ];
  return cleanObject({
    safeIntegrityRequired: true,
    pristineValidationRequired: true,
    harborRepairProofRequired: true,
    harborRepairProofCheckRequired: true,
    capturePatchRequired: true,
    zeroIntegrityViolationsRequired: true,
    promotionAllowed: false,
    requiredRepairCommandFlags: [...TERMINAL_BENCH_PROOF_GRADE_REPAIR_FLAGS],
    requiredProofCommandFlags: [...TERMINAL_BENCH_PROOF_GRADE_HARBOR_PROOF_FLAGS],
    commandGaps: uniqueSorted(commandGaps),
    satisfied: commandGaps.length === 0
  }) as TerminalBenchScoreLoopRepairProofContract;
}

function requiredCommandPrefixGaps(
  argv: readonly string[],
  requiredPrefix: readonly string[],
  label: string
): readonly string[] {
  return requiredPrefix.every((value, index) => argv[index] === value)
    ? []
    : [`${label} must start with ${requiredPrefix.join(" ")}`];
}

function missingCommandFlagGaps(
  argv: readonly string[],
  requiredFlags: readonly string[],
  label: string
): readonly string[] {
  return requiredFlags
    .filter((flag) => !argv.includes(flag))
    .map((flag) => `${label} missing ${flag}`);
}

function repairQueueInferredReasons(
  issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[],
  trials: readonly TerminalBenchOfficialTrialEvidence[]
): readonly TerminalBenchOfficialFailureFeedbackReason[] {
  const reasons: TerminalBenchOfficialFailureFeedbackReason[] = [];
  if (issueKinds.includes("unresolved") || issueKinds.includes("recurrent-unresolved") || issueKinds.includes("regression")) {
    reasons.push(trials.some((trial) => trial.isResolved === null) ? "unknown_resolution_trial" : "unresolved_official_trial");
  }
  if (issueKinds.includes("proof-gap")) {
    const bridges = trials.map((trial) => trial.bridgeVerification);
    if (bridges.length === 0 || bridges.some((bridge) => bridge === undefined || bridge.status === "missing" || bridge.missingFields.length > 0)) {
      reasons.push("bridge_verification_missing");
    }
    if (bridges.some((bridge) => bridge !== undefined && bridge.status === "passed" && bridge.executedCommand === undefined)) {
      reasons.push("bridge_executed_command_missing");
    }
    if (bridges.some((bridge) => bridge !== undefined && (bridge.status !== "passed" || bridge.passed !== true))) {
      reasons.push("bridge_verification_failed");
    }
    if (trials.some(privateProbeVerificationGap)) {
      reasons.push("private_probe_verification_gap");
    }
  }
  if (issueKinds.includes("bridge-container-setup-failure")) {
    reasons.push("bridge_container_setup_failure");
  }
  if (issueKinds.includes("timeout-recovery")) {
    reasons.push("bridge_progress_attempt_timeout");
  }
  if (issueKinds.includes("bridge-process-failure")) {
    reasons.push("bridge_process_failed");
  }
  if (issueKinds.includes("unfinished-trajectory")) {
    reasons.push("future_intent_final_answer");
  }
  if (
    issueKinds.includes("asset-grounding-gap") ||
    trials.some(assetGroundingGap)
  ) {
    reasons.push("asset_grounding_gap");
  }
  if (issueKinds.includes("local-verifier-overfit") || trials.some(localVerifierOverfit)) {
    reasons.push("local_verifier_overfit");
  }
  if (issueKinds.includes("last-command-failure")) {
    reasons.push("bridge_retry_last_command_failure");
  }
  if (issueKinds.includes("semantic-verifier-failure")) {
    reasons.push("bridge_retry_semantic_verifier_failure");
  }
  if (
    issueKinds.includes("generated-artifact-stub") ||
    trials.some((trial) => (trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0) > 0)
  ) {
    reasons.push("generated_artifact_stub");
  }
  if (issueKinds.includes("integrity-violation")) {
    reasons.push("integrity_violation");
  }
  if (issueKinds.includes("retry-integrity-blocked")) {
    reasons.push("bridge_retry_integrity_blocked");
  }
  if (issueKinds.includes("retry-exhausted")) {
    reasons.push("bridge_retry_exhausted");
  }
  if (issueKinds.includes("retry-zero-budget")) {
    reasons.push("bridge_retry_zero_budget");
  }
  return uniqueSorted(reasons) as TerminalBenchOfficialFailureFeedbackReason[];
}

function repairQueueSeverity(
  issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[],
  signals: readonly TerminalBenchOfficialFailureFeedback["trialSignals"][number][]
): TerminalBenchOfficialFailureFeedbackSeverity {
  if (
    issueKinds.includes("integrity-violation") ||
    issueKinds.includes("retry-integrity-blocked") ||
    signals.some((signal) => signal.severity === "critical")
  ) {
    return "critical";
  }
  if (
    issueKinds.includes("regression") ||
    issueKinds.includes("bridge-container-setup-failure") ||
    issueKinds.includes("timeout-recovery") ||
    issueKinds.includes("bridge-process-failure") ||
    issueKinds.includes("unfinished-trajectory") ||
    issueKinds.includes("asset-grounding-gap") ||
    issueKinds.includes("local-verifier-overfit") ||
    issueKinds.includes("last-command-failure") ||
    issueKinds.includes("semantic-verifier-failure") ||
    issueKinds.includes("retry-exhausted") ||
    issueKinds.includes("retry-zero-budget") ||
    issueKinds.includes("recurrent-unresolved") ||
    issueKinds.includes("unresolved") ||
    issueKinds.includes("proof-gap") ||
    signals.some((signal) => signal.severity === "warning")
  ) {
    return "warning";
  }
  return "info";
}

function repairQueueWorkerHint(
  issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[]
): TerminalBenchScoreLoopRepairQueueWorkerHint {
  if (issueKinds.includes("integrity-violation") || issueKinds.includes("retry-integrity-blocked")) {
    return "integrity-review";
  }
  if (issueKinds.includes("regression")) {
    return "regression-repair";
  }
  if (issueKinds.includes("bridge-container-setup-failure")) {
    return "controller-repair";
  }
  if (issueKinds.includes("timeout-recovery")) {
    return "controller-repair";
  }
  if (issueKinds.includes("bridge-process-failure")) {
    return "controller-repair";
  }
  if (issueKinds.includes("unfinished-trajectory")) {
    return "continue-execution-repair";
  }
  if (issueKinds.includes("asset-grounding-gap")) {
    return "asset-grounded-implementation";
  }
  if (issueKinds.includes("local-verifier-overfit")) {
    return "task-repair";
  }
  if (issueKinds.includes("last-command-failure")) {
    return "task-repair";
  }
  if (issueKinds.includes("semantic-verifier-failure")) {
    return "task-repair";
  }
  if (issueKinds.includes("generated-artifact-stub")) {
    return "artifact-verification-repair";
  }
  if (issueKinds.includes("retry-exhausted") || issueKinds.includes("retry-zero-budget")) {
    return "proof-repair";
  }
  if (issueKinds.includes("unresolved") || issueKinds.includes("recurrent-unresolved")) {
    return "task-repair";
  }
  return "proof-repair";
}

function repairQueueLesson(
  issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[],
  signals: readonly TerminalBenchOfficialFailureFeedback["trialSignals"][number][]
): string {
  if (issueKinds.includes("integrity-violation")) {
    return "Pause score climbing for this task until anti-leak, read-only asset, and bridge integrity violations are repaired.";
  }
  if (issueKinds.includes("regression")) {
    return "Restore the previous passing behavior before broadening the next public-subset run.";
  }
  if (issueKinds.includes("bridge-container-setup-failure")) {
    return "Repair Docker/Compose container setup before task patch work: validate sidecar services, health checks, main-container naming, docker exec targets, and Omega container resolution.";
  }
  if (issueKinds.includes("timeout-recovery")) {
    return "Repair bridge timeout recovery before task patch work: preserve timeout knobs, shorten recovery attempts, avoid repeating the full watchdog, and turn timeout progress into bounded verifier/proof steps.";
  }
  if (issueKinds.includes("bridge-process-failure")) {
    return "Repair the Omega bridge process/runtime setup before task patch work: validate credentials, container resolution, native code-worker startup, adapter environment, and sanitized runner logs.";
  }
  if (issueKinds.includes("unfinished-trajectory")) {
    return "Resume execution from the last concrete blocker, run a real verifier command, and emit bridge proof only after the command has completed.";
  }
  if (issueKinds.includes("asset-grounding-gap")) {
    return "Inspect discovered supplied assets, load or exercise them through the task-shaped verifier, and prove expected asset grounding before accepting the trial.";
  }
  if (issueKinds.includes("local-verifier-overfit")) {
    return "Assume the local verifier was too weak; derive stricter adversarial task checks, repair behavior, and rerun proof-grade verification before accepting the trial.";
  }
  if (issueKinds.includes("last-command-failure")) {
    return "Repair implementation behavior from the last failed terminal output, rerun the failing task-shaped command, and only then emit bridge proof.";
  }
  if (issueKinds.includes("semantic-verifier-failure")) {
    return "Repair the implementation behavior that made the verifier command fail or time out, rerun that task-shaped verifier, and only then emit bridge proof.";
  }
  if (issueKinds.includes("generated-artifact-stub")) {
    return "Replace placeholder, fake, simplified, fixed-value, or missing asset-loading generated artifacts before treating this trial as leaderboard-ready.";
  }
  if (issueKinds.includes("retry-integrity-blocked")) {
    return "Repair bridge integrity violations before allowing adaptive retries or broad pass@5 reruns.";
  }
  if (issueKinds.includes("retry-zero-budget")) {
    return "Increase or reallocate the bridge retry turn budget only after proof-grade verification remains bounded and auditable.";
  }
  if (issueKinds.includes("retry-exhausted")) {
    return "Inspect why adaptive bridge retries exhausted; repair the proof path before rerunning broad pass@5 attempts.";
  }
  const signalLesson = signals.find((signal) => signal.lesson.trim().length > 0)?.lesson;
  if (signalLesson !== undefined) {
    return signalLesson;
  }
  if (issueKinds.includes("proof-gap")) {
    return "Produce proof-grade bridge verification with an executed command and concrete verifier output before using this trial for leaderboard readiness.";
  }
  return "Run a scoped repair with the recommended attempt strategies, then attach Harbor repair proof before rerunning the official subset.";
}

function repairQueuePriorityScore(
  issueKinds: readonly TerminalBenchScoreLoopRepairQueueIssueKind[],
  severity: TerminalBenchOfficialFailureFeedbackSeverity
): number {
  const base = issueKinds.includes("integrity-violation")
    ? 1000
    : issueKinds.includes("regression")
      ? 900
      : issueKinds.includes("bridge-container-setup-failure")
        ? 898
        : issueKinds.includes("timeout-recovery")
          ? 897
          : issueKinds.includes("bridge-process-failure")
            ? 895
            : issueKinds.includes("unfinished-trajectory")
              ? 890
              : issueKinds.includes("asset-grounding-gap")
                ? 889
                : issueKinds.includes("local-verifier-overfit")
                  ? 888
                  : issueKinds.includes("last-command-failure")
                    ? 887
                    : issueKinds.includes("semantic-verifier-failure")
                      ? 886
                      : issueKinds.includes("generated-artifact-stub")
                        ? 875
                        : issueKinds.includes("retry-integrity-blocked")
                          ? 860
                          : issueKinds.includes("retry-exhausted") || issueKinds.includes("retry-zero-budget")
                            ? 855
                            : issueKinds.includes("recurrent-unresolved")
                              ? 850
                              : issueKinds.includes("unresolved")
                                ? 800
                                : 700;
  return base + (severity === "critical" ? 50 : severity === "warning" ? 10 : 0);
}

function bridgeTimeoutRecoveryTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials
    .filter((trial) => trial.isResolved !== true && (trial.bridgeProgress?.attemptTimeouts ?? 0) > 0)
    .map((trial) => trial.taskId));
}

function proofGapTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials
    .filter((trial) => {
      const verification = trial.bridgeVerification;
      return verification === undefined ||
        verification.passed !== true ||
        verification.executedCommand === undefined ||
        privateProbeVerificationGap(trial);
    })
    .map((trial) => trial.taskId));
}

function localVerifierOverfitTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials.filter(localVerifierOverfit).map((trial) => trial.taskId));
}

function localVerifierOverfit(trial: TerminalBenchOfficialTrialEvidence): boolean {
  if (trial.isResolved !== false) {
    return false;
  }
  const retryPolicy = trial.bridgeVerificationRetryPolicy;
  if (retryPolicy?.retryExhausted || retryPolicy?.retryIntegrityBlocked || retryPolicy?.retryZeroBudgetBlocked) {
    return false;
  }
  if (privateProbeVerificationGap(trial)) {
    return false;
  }
  const verification = trial.bridgeVerification;
  if (verification === undefined || verification.status !== "passed" || verification.passed !== true) {
    return false;
  }
  const executed = verification.executedCommand;
  return executed !== undefined && !executed.timedOut && (executed.exitCode === undefined || executed.exitCode === 0);
}

function privateProbeVerificationGap(trial: TerminalBenchOfficialTrialEvidence): boolean {
  const verification = trial.bridgeVerification;
  if (trial.isResolved === true || verification === undefined || verification.status !== "passed" || verification.passed !== true) {
    return false;
  }
  const executed = verification.executedCommand;
  if (executed === undefined || executed.timedOut || (executed.exitCode !== undefined && executed.exitCode !== 0)) {
    return false;
  }
  return isPrivateOmegaProbeVerificationCommand(verification.verificationCommand ?? "") ||
    isPrivateOmegaProbeVerificationCommand(executed.commandPreview ?? "");
}

function bridgeProcessFailureTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials
    .filter(bridgeProcessFailed)
    .map((trial) => trial.taskId));
}

function bridgeContainerSetupFailureTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials
    .filter(bridgeContainerSetupFailed)
    .map((trial) => trial.taskId));
}

function bridgeProcessFailed(trial: TerminalBenchOfficialTrialEvidence): boolean {
  return bridgeFailureReasonIsProcessFailure(trial.bridgeVerification?.failureReason) ||
    bridgeRetryPolicyStoppedForProcessFailure(trial.bridgeVerificationRetryPolicy);
}

function bridgeContainerSetupFailed(trial: TerminalBenchOfficialTrialEvidence): boolean {
  if (!bridgeProcessFailed(trial)) {
    return false;
  }
  return bridgeContainerSetupFailureText([
    trial.failureMode,
    trial.bridgeVerification?.failureReason,
    ...bridgeRetryPolicyTextSignals(trial.bridgeVerificationRetryPolicy)
  ]);
}

function bridgeFailureReasonIsProcessFailure(reason: string | undefined): boolean {
  return reason?.trim().toLowerCase().startsWith("omega bridge failed before verification proof:") === true;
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
  return (retryPolicy.stoppedReasonCounts["bridge process failed before verification retry"] ?? 0) > 0 ||
    retryPolicy.plans.some((plan) => plan.stoppedReason === "bridge process failed before verification retry");
}

function futureIntentFinalAnswerTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials
    .filter((trial) => (trial.bridgeVerification?.missingFields ?? []).includes("futureIntentFinalAnswer"))
    .map((trial) => trial.taskId));
}

function generatedArtifactStubTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials
    .filter((trial) => {
      const signals = trial.bridgeVerification?.generatedArtifactStubSignals ?? [];
      return signals.length > 0;
    })
    .map((trial) => trial.taskId));
}

function assetGroundingGapTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials
    .filter(proofBlockingAssetGroundingGap)
    .map((trial) => trial.taskId));
}

function proofBlockingAssetGroundingGap(trial: TerminalBenchOfficialTrialEvidence): boolean {
  return assetGroundingGap(trial) && trialNeedsBridgeDiagnosticRepair(trial);
}

function assetGroundingGap(trial: TerminalBenchOfficialTrialEvidence): boolean {
  const bridge = trial.bridgeVerification;
  if (bridge === undefined) {
    return false;
  }
  if (terminalBenchBridgeVerificationAssetGroundingCounts(bridge).missingTokens > 0) {
    return true;
  }
  return bridge.missingFields.includes("assetGroundingDiscoveredAsset");
}

function generatedArtifactStubCount(trials: readonly TerminalBenchOfficialTrialEvidence[]): number {
  return trials.reduce((total, trial) => total + (trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0), 0);
}

function retryPolicyTaskIds(
  trials: readonly TerminalBenchOfficialTrialEvidence[],
  predicate: (policy: TerminalBenchBridgeVerificationRetryPolicyEvidence, trial: TerminalBenchOfficialTrialEvidence) => boolean
): readonly string[] {
  return uniqueSorted(trials
    .filter((trial) => trial.bridgeVerificationRetryPolicy !== undefined && predicate(trial.bridgeVerificationRetryPolicy, trial))
    .map((trial) => trial.taskId));
}

function proofBlockingRetryPolicy(
  trial: TerminalBenchOfficialTrialEvidence,
  predicate: (policy: TerminalBenchBridgeVerificationRetryPolicyEvidence) => boolean
): boolean {
  const retryPolicy = trial.bridgeVerificationRetryPolicy;
  return retryPolicy !== undefined && predicate(retryPolicy) && trialNeedsBridgeDiagnosticRepair(trial);
}

function trialNeedsBridgeDiagnosticRepair(trial: TerminalBenchOfficialTrialEvidence): boolean {
  return terminalBenchTrialNeedsBridgeDiagnosticRepair(trial);
}

function trialNeedsLastCommandRepair(trial: TerminalBenchOfficialTrialEvidence): boolean {
  const verification = trial.bridgeVerification;
  return trial.isResolved !== true ||
    verification === undefined ||
    verification.passed !== true ||
    verification.executedCommand === undefined ||
    privateProbeVerificationGap(trial);
}

function bridgeRetryPolicyCounts(trials: readonly TerminalBenchOfficialTrialEvidence[]): {
  readonly policyTrials: number;
  readonly planCount: number;
  readonly retriesUsed: number;
  readonly exhausted: number;
  readonly integrityBlocked: number;
  readonly zeroBudgetBlocked: number;
  readonly focusCounts: Readonly<Record<string, number>>;
  readonly stoppedReasonCounts: Readonly<Record<string, number>>;
} {
  const policies = trials
    .map((trial) => trial.bridgeVerificationRetryPolicy)
    .filter((policy): policy is TerminalBenchBridgeVerificationRetryPolicyEvidence => policy !== undefined);
  return {
    policyTrials: policies.length,
    planCount: sum(policies.map((policy) => policy.planCount)),
    retriesUsed: sum(policies.map((policy) => policy.retriesUsed)),
    exhausted: policies.filter((policy) => policy.retryExhausted).length,
    integrityBlocked: policies.filter((policy) => policy.retryIntegrityBlocked).length,
    zeroBudgetBlocked: policies.filter((policy) => policy.retryZeroBudgetBlocked).length,
    focusCounts: mergeCountMaps(policies.map((policy) => policy.focusCounts)),
    stoppedReasonCounts: mergeCountMaps(policies.map((policy) => policy.stoppedReasonCounts))
  };
}

function bridgeRetryPolicyProofBlockingCounts(trials: readonly TerminalBenchOfficialTrialEvidence[]): {
  readonly exhausted: number;
  readonly integrityBlocked: number;
  readonly zeroBudgetBlocked: number;
} {
  return {
    exhausted: trials.filter((trial) => proofBlockingRetryPolicy(trial, (policy) => policy.retryExhausted)).length,
    integrityBlocked: trials.filter((trial) => proofBlockingRetryPolicy(trial, (policy) => policy.retryIntegrityBlocked)).length,
    zeroBudgetBlocked: trials.filter((trial) => proofBlockingRetryPolicy(trial, (policy) => policy.retryZeroBudgetBlocked)).length
  };
}

function bridgeProgressCounts(trials: readonly TerminalBenchOfficialTrialEvidence[]): {
  readonly trials: number;
  readonly processRetries: number;
  readonly attemptTimeouts: number;
  readonly bridgeRetries: number;
  readonly done: number;
  readonly failed: number;
} {
  const progress = trials
    .map((trial) => trial.bridgeProgress)
    .filter((item): item is NonNullable<TerminalBenchOfficialTrialEvidence["bridgeProgress"]> => item !== undefined);
  return {
    trials: progress.length,
    processRetries: sum(progress.map((item) => item.processRetries)),
    attemptTimeouts: sum(progress.map((item) => item.attemptTimeouts)),
    bridgeRetries: sum(progress.map((item) => item.bridgeRetries)),
    done: progress.filter((item) => item.bridgeDone).length,
    failed: progress.filter((item) => item.bridgeFailed).length
  };
}

function bridgeAssetGroundingCounts(trials: readonly TerminalBenchOfficialTrialEvidence[]): {
  readonly expectedTrials: number;
  readonly matchedTrials: number;
  readonly missingTrials: number;
  readonly expectedTokens: number;
  readonly matchedTokens: number;
  readonly missingTokens: number;
} {
  let expectedTrials = 0;
  let matchedTrials = 0;
  let missingTrials = 0;
  let expectedTokens = 0;
  let matchedTokens = 0;
  let missingTokens = 0;
  for (const trial of trials) {
    const {
      expectedTokens: expectedCount,
      matchedTokens: matchedCount,
      missingTokens: missingCount
    } = terminalBenchBridgeVerificationAssetGroundingCounts(trial.bridgeVerification);
    if (expectedCount > 0) {
      expectedTrials += 1;
      expectedTokens += expectedCount;
      if (matchedCount > 0) {
        matchedTrials += 1;
      }
      if (missingCount > 0) {
        missingTrials += 1;
        missingTokens += missingCount;
      }
    } else if (matchedCount > 0) {
      matchedTrials += 1;
    }
    matchedTokens += matchedCount;
  }
  return {
    expectedTrials,
    matchedTrials,
    missingTrials,
    expectedTokens,
    matchedTokens,
    missingTokens
  };
}

function mergeCountMaps(values: readonly Readonly<Record<string, number>>[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    for (const [key, count] of Object.entries(value)) {
      counts[key] = (counts[key] ?? 0) + Math.max(0, Math.floor(count));
    }
  }
  return counts;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function bridgeVerificationPassedCount(trials: readonly TerminalBenchOfficialTrialEvidence[]): number {
  return trials.filter((trial) =>
    trial.bridgeVerification?.status === "passed" && trial.bridgeVerification.passed === true
  ).length;
}

function bridgeVerificationMissingCount(trials: readonly TerminalBenchOfficialTrialEvidence[]): number {
  return trials.filter((trial) => {
    const verification = trial.bridgeVerification;
    return verification === undefined || verification.status === "missing" || verification.missingFields.length > 0;
  }).length;
}

function bridgeVerificationFailedCount(trials: readonly TerminalBenchOfficialTrialEvidence[]): number {
  return Math.max(0, trials.length - bridgeVerificationPassedCount(trials) - bridgeVerificationMissingCount(trials));
}

function bridgeExecutedCommandMissingCount(trials: readonly TerminalBenchOfficialTrialEvidence[]): number {
  return trials.filter((trial) => trial.bridgeVerification?.passed === true && trial.bridgeVerification.executedCommand === undefined).length;
}

function bridgeExecutedCommandFailedCount(trials: readonly TerminalBenchOfficialTrialEvidence[]): number {
  return trials.filter((trial) => {
    const command = trial.bridgeVerification?.executedCommand;
    return trial.bridgeVerification?.status === "failed" || (command !== undefined && command.exitCode !== 0);
  }).length;
}

function generatedArtifactStubSignalsForRepairItem(
  signals: readonly TerminalBenchOfficialFailureFeedback["trialSignals"][number][],
  trials: readonly TerminalBenchOfficialTrialEvidence[]
): readonly TerminalBenchBridgeGeneratedArtifactStubSignal[] {
  return uniqueGeneratedArtifactStubSignals([
    ...signals.flatMap((signal) => signal.generatedArtifactStubSignals ?? []),
    ...trials.flatMap((trial) => trial.bridgeVerification?.generatedArtifactStubSignals ?? [])
  ]);
}

function bridgeRetryPolicySignalsForRepairItem(
  signals: readonly TerminalBenchOfficialFailureFeedback["trialSignals"][number][],
  trials: readonly TerminalBenchOfficialTrialEvidence[]
): readonly TerminalBenchScoreLoopRepairRetryPolicySignal[] {
  const feedbackSignals = signals.flatMap((signal) => signal.bridgeRetryPolicy !== undefined ? [signal.bridgeRetryPolicy] : []);
  return uniqueBridgeRetryPolicySignals([
    ...feedbackSignals,
    ...(feedbackSignals.length > 0 ? [] : trials.flatMap((trial) => trial.bridgeVerificationRetryPolicy !== undefined ? [trial.bridgeVerificationRetryPolicy] : []))
  ]);
}

function uniqueBridgeRetryPolicySignals(
  signals: readonly {
    readonly retriesUsed: number;
    readonly planCount: number;
    readonly retryExhausted: boolean;
    readonly retryIntegrityBlocked: boolean;
    readonly retryZeroBudgetBlocked: boolean;
    readonly focusCounts: Readonly<Record<string, number>>;
    readonly stoppedReasonCounts: Readonly<Record<string, number>>;
    readonly maxRetries?: number;
    readonly retryMaxTurns?: number;
    readonly retryAttempted?: boolean;
  }[]
): readonly TerminalBenchScoreLoopRepairRetryPolicySignal[] {
  const seen = new Set<string>();
  const unique: TerminalBenchScoreLoopRepairRetryPolicySignal[] = [];
  for (const signal of signals) {
    const normalized = normalizeBridgeRetryPolicySignal(signal);
    const key = stableStringify(normalized as unknown as JsonValue);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(normalized);
  }
  return unique;
}

function normalizeBridgeRetryPolicySignal(signal: {
  readonly retriesUsed: number;
  readonly planCount: number;
  readonly retryExhausted: boolean;
  readonly retryIntegrityBlocked: boolean;
  readonly retryZeroBudgetBlocked: boolean;
  readonly focusCounts: Readonly<Record<string, number>>;
  readonly stoppedReasonCounts: Readonly<Record<string, number>>;
  readonly maxRetries?: number;
  readonly retryMaxTurns?: number;
  readonly retryAttempted?: boolean;
}): TerminalBenchScoreLoopRepairRetryPolicySignal {
  return cleanObject({
    retriesUsed: nonNegativeInteger(signal.retriesUsed),
    planCount: nonNegativeInteger(signal.planCount),
    retryExhausted: signal.retryExhausted === true,
    retryIntegrityBlocked: signal.retryIntegrityBlocked === true,
    retryZeroBudgetBlocked: signal.retryZeroBudgetBlocked === true,
    focusCounts: normalizeCountMap(signal.focusCounts),
    stoppedReasonCounts: normalizeCountMap(signal.stoppedReasonCounts),
    ...(signal.maxRetries !== undefined ? { maxRetries: nonNegativeInteger(signal.maxRetries) } : {}),
    ...(signal.retryMaxTurns !== undefined ? { retryMaxTurns: nonNegativeInteger(signal.retryMaxTurns) } : {}),
    ...(signal.retryAttempted !== undefined ? { retryAttempted: signal.retryAttempted === true } : {})
  }) as TerminalBenchScoreLoopRepairRetryPolicySignal;
}

function uniqueGeneratedArtifactStubSignals(
  signals: readonly TerminalBenchBridgeGeneratedArtifactStubSignal[]
): readonly TerminalBenchBridgeGeneratedArtifactStubSignal[] {
  const seen = new Set<string>();
  const unique: TerminalBenchBridgeGeneratedArtifactStubSignal[] = [];
  for (const signal of signals) {
    const normalized = normalizeGeneratedArtifactStubSignal(signal);
    if (normalized === undefined) {
      continue;
    }
    const key = `${normalized.path}\u0000${normalized.contentSha256 ?? ""}\u0000${normalized.reason}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(normalized);
  }
  return unique.sort((left, right) =>
    left.path.localeCompare(right.path) ||
    (left.contentSha256 ?? "").localeCompare(right.contentSha256 ?? "") ||
    left.reason.localeCompare(right.reason)
  );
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

function normalizeCountMap(value: Readonly<Record<string, number>>): Readonly<Record<string, number>> {
  return Object.fromEntries(Object.entries(value)
    .map(([key, count]) => [key.trim(), nonNegativeInteger(count)] as const)
    .filter(([key, count]) => key.length > 0 && count > 0)
    .sort(([left], [right]) => left.localeCompare(right)));
}

function nonNegativeInteger(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function integrityViolationTaskIds(trials: readonly TerminalBenchOfficialTrialEvidence[]): readonly string[] {
  return uniqueSorted(trials.filter((trial) => trial.integrityViolations > 0).map((trial) => trial.taskId));
}

function repairCommands(feedbacks: readonly TerminalBenchOfficialFailureFeedback[]): readonly string[] {
  const commands = feedbacks.flatMap((feedback) =>
    feedback.commands.repairs.flatMap((command) => [
      command.repair.join(" "),
      command.harborRepairProof.join(" ")
    ])
  );
  return uniqueSorted(commands);
}

function scoreLoopNextActions(input: {
  readonly latest: TerminalBenchOfficialRunEvidence | undefined;
  readonly taskFocus: TerminalBenchScoreLoopTaskFocus;
  readonly latestScoreRead: { readonly score: number; readonly available: boolean };
  readonly metric: string;
  readonly requiredScore: number | undefined;
  readonly decision: TerminalBenchScoreLoopDecision;
}): readonly string[] {
  const actions: string[] = [];
  const { latest, taskFocus } = input;
  if (latest === undefined) {
    actions.push("Run an official Terminal-Bench public subset through the Omega Harbor adapter and import evidence.");
    return actions;
  }
  appendDecisionRecommendations(actions, input.decision, "before-repair-details");
  if (taskFocus.integrityViolationTaskIds.length > 0) {
    actions.push("Stop broad runs until bridge integrity violations are repaired and re-imported.");
  }
  if ((taskFocus.bridgeContainerSetupFailureTaskIds ?? []).length > 0) {
    actions.push("Repair Docker/Compose container, main-service, and sidecar setup failures before task repair or broad pass@5 reruns.");
  }
  if (taskFocus.bridgeProcessFailureTaskIds.length > 0) {
    actions.push("Repair Omega bridge process/runtime failures before task repair or broad pass@5 reruns.");
  }
  if (taskFocus.proofGapTaskIds.length > 0) {
    actions.push("Repair missing or failed bridge-verification proof before using the run for leaderboard readiness.");
  }
  if ((taskFocus.assetGroundingGapTaskIds ?? []).length > 0) {
    actions.push("Repair discovered-asset grounding gaps before broad pass@5 reruns; expected supplied assets must be loaded or exercised in proof.");
  }
  if ((taskFocus.localVerifierOverfitTaskIds ?? []).length > 0) {
    actions.push("Repair bridge-passed but reward-failed tasks with stricter adversarial verifiers before broad pass@5 reruns.");
  }
  if (taskFocus.unfinishedTrajectoryTaskIds.length > 0) {
    actions.push("Resume unfinished trajectories that ended with future-intent final answers; execute the next repair or verifier step before claiming proof.");
  }
  if (taskFocus.generatedArtifactStubTaskIds.length > 0) {
    actions.push("Repair generated-artifact stub signals before treating resolved trials as leaderboard-ready proof.");
  }
  if (taskFocus.retryLastCommandFailureTaskIds.length > 0) {
    actions.push("Repair last-command failure retries from captured stdout/stderr before broad pass@5 reruns.");
  }
  if ((taskFocus.retrySemanticVerifierFailureTaskIds ?? []).length > 0) {
    actions.push("Repair semantic verifier failure retries by fixing implementation/runtime behavior and rerunning the task-shaped verifier before broad pass@5 reruns.");
  }
  if (taskFocus.retryFailClosedTaskIds.length > 0) {
    actions.push("Repair adaptive bridge retry blockers before broad pass@5 reruns; exhausted, integrity-blocked, or zero-budget retries are fail-closed proof signals.");
  }
  if (taskFocus.unresolvedTaskIds.length > 0) {
    actions.push("Create attempt feedback, rerun with feedback-ranked pass@5 strategies, and attach Harbor repair proofs for unresolved trials.");
  }
  if (taskFocus.regressedTaskIds.length > 0) {
    actions.push("Inspect regressed tasks before broadening the subset; preserve the previous passing behavior as a regression seed.");
  }
  if (!input.latestScoreRead.available) {
    actions.push(`Rerun with enough official attempts to expose ${input.metric}, or explicitly choose an available metric before promotion.`);
  }
  if (input.decision.blockers.some((blocker) => /attempt-strategy/.test(blocker))) {
    actions.push("Regenerate the pass@5 run through distinct Omega attempt strategies before broadening or submission dry-run.");
  }
  if (input.requiredScore !== undefined && input.latestScoreRead.score < input.requiredScore) {
    actions.push("Keep the run in public-subset score-climbing mode until the target score is reached with clean proof.");
  }
  appendDecisionRecommendations(actions, input.decision, "after-repair-details");
  if (actions.length === 0) {
    if (latest.integrity.leaderboardCompatible === true && latest.integrity.runKind === "leaderboard") {
      actions.push("Materialize a submission package dry run and attach the dashboard, gate, and official evidence to release proof.");
    } else {
      actions.push("Broaden the clean public-subset result into a larger public-subset or leaderboard-compatible official run before submission packaging.");
    }
  }
  return actions;
}

function appendDecisionRecommendations(
  actions: string[],
  decision: TerminalBenchScoreLoopDecision,
  phase: "before-repair-details" | "after-repair-details"
): void {
  const shouldAppend = decision.action === "repair"
    ? phase === "before-repair-details"
    : phase === "after-repair-details";
  if (!shouldAppend) {
    return;
  }
  for (const recommendation of decision.recommendations) {
    if (!actions.includes(recommendation)) {
      actions.push(recommendation);
    }
  }
}

function scoreLoopSummary(
  latest: TerminalBenchOfficialRunEvidence | undefined,
  latestScore: number,
  metric: string,
  taskFocus: TerminalBenchScoreLoopTaskFocus,
  strategyIds: readonly string[]
): string {
  if (latest === undefined) {
    return `no official evidence yet; start with an Omega Harbor public-subset run using ${strategyIds.join(", ")}.`;
  }
  return `latest ${metric}=${latestScore.toFixed(4)} across ${latest.summary.totalTrials} trials; ${taskFocus.unresolvedTaskIds.length} unresolved, ${(taskFocus.bridgeContainerSetupFailureTaskIds ?? []).length} container-setup, ${(taskFocus.bridgeTimeoutRecoveryTaskIds ?? []).length} timeout-recovery, ${taskFocus.bridgeProcessFailureTaskIds.length} bridge-process, ${taskFocus.unfinishedTrajectoryTaskIds.length} unfinished-trajectory, ${taskFocus.proofGapTaskIds.length} proof-gap, ${(taskFocus.assetGroundingGapTaskIds ?? []).length} asset-grounding-gap, ${(taskFocus.localVerifierOverfitTaskIds ?? []).length} local-verifier-overfit, ${taskFocus.generatedArtifactStubTaskIds.length} generated-stub, ${taskFocus.retryLastCommandFailureTaskIds.length} last-command-failure, ${(taskFocus.retrySemanticVerifierFailureTaskIds ?? []).length} semantic-verifier-failure, ${taskFocus.retryFailClosedTaskIds.length} retry-fail-closed, ${taskFocus.integrityViolationTaskIds.length} integrity-risk task(s); next strategies ${strategyIds.join(" -> ")}.`;
}

function uniqueKnownStrategyIds(strategyIds: readonly string[]): readonly string[] {
  const known = new Set(TERMINAL_BENCH_SUPPORTED_ATTEMPT_STRATEGY_IDS);
  const selected: string[] = [];
  for (const id of strategyIds) {
    if (known.has(id) && !selected.includes(id)) {
      selected.push(id);
    }
  }
  return selected;
}

function sortedSet(values: ReadonlySet<string>): readonly string[] {
  return [...values].sort();
}

function sortedStrings(values: readonly string[]): readonly string[] {
  return [...values].sort();
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

function boundedText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function stableFingerprint(value: JsonValue): string {
  return pbkdf2Sync(
    stableStringify(value),
    "omega:score-loop-fingerprint:v1",
    4_096,
    32,
    "sha256"
  ).toString("hex");
}

function stableStringify(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item as JsonValue)).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item as JsonValue)}`).join(",")}}`;
}

function cleanObject<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
