import { type JsonObject, type JsonValue } from "@omega/core";
import {
  TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
  TERMINAL_BENCH_SUPPORTED_ATTEMPT_STRATEGY_IDS,
  terminalBenchAttemptStrategyIdsEnv,
  type TerminalBenchAttemptStrategyFeedback
} from "./attempt-strategies.js";
import type {
  TerminalBenchOfficialFailureFeedback,
  TerminalBenchOfficialFailureFeedbackReason
} from "./official-failure-feedback.js";
import type { TerminalBenchOfficialRunEvidence } from "./types.js";

export type TerminalBenchScoreLoopStrategySource =
  | "attempt-feedback"
  | "official-failure-feedback"
  | "score-loop-task-focus"
  | "default";

export interface TerminalBenchScoreLoopStrategyFinding {
  readonly kind: string;
  readonly summary: string;
  readonly strategyIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScoreLoopStrategyIdRationale {
  readonly rank: number;
  readonly strategyId: string;
  readonly findingKinds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly summary: string;
}

export interface TerminalBenchScoreLoopStrategySourceRefs {
  readonly attemptFeedbackId?: string;
  readonly officialFailureFeedbackIds?: readonly string[];
  readonly officialEvidenceIds?: readonly string[];
  readonly officialRunIds?: readonly string[];
}

export interface TerminalBenchScoreLoopStrategyRationale {
  readonly source: TerminalBenchScoreLoopStrategySource;
  readonly summary: string;
  readonly findingKinds: readonly string[];
  readonly findings: readonly TerminalBenchScoreLoopStrategyFinding[];
  readonly strategyRationales: readonly TerminalBenchScoreLoopStrategyIdRationale[];
  readonly causeCounts: Readonly<Record<string, number>>;
  readonly evidenceRefs: readonly string[];
  readonly sourceRefs?: TerminalBenchScoreLoopStrategySourceRefs;
}

export interface TerminalBenchScoreLoopStrategyContext {
  readonly source: TerminalBenchScoreLoopStrategySource;
  readonly recommendedStrategyIds: readonly string[];
  readonly strategyEnv: string;
  readonly rationale?: TerminalBenchScoreLoopStrategyRationale;
}

export interface TerminalBenchScoreLoopTaskFocusForStrategy {
  readonly unresolvedTaskIds: readonly string[];
  readonly recurrentUnresolvedTaskIds: readonly string[];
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
  readonly retryFailClosedTaskIds: readonly string[];
}

export function createTerminalBenchScoreLoopStrategyContext(input: {
  readonly attemptFeedback: TerminalBenchAttemptStrategyFeedback | undefined;
  readonly officialFailureFeedbacks: readonly TerminalBenchOfficialFailureFeedback[];
  readonly latest: TerminalBenchOfficialRunEvidence | undefined;
  readonly taskFocus: TerminalBenchScoreLoopTaskFocusForStrategy;
}): TerminalBenchScoreLoopStrategyContext {
  if (input.attemptFeedback !== undefined && input.attemptFeedback.recommendedStrategyIds.length > 0) {
    const recommendedStrategyIds = uniqueKnownStrategyIds(input.attemptFeedback.recommendedStrategyIds);
    return strategyContext({
      source: "attempt-feedback",
      recommendedStrategyIds: recommendedStrategyIds.length > 0 ? recommendedStrategyIds : TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
      findings: input.attemptFeedback.findings.map(scoreLoopStrategyFindingFromAttemptFeedback).filter(isDefined),
      sourceRefs: cleanObject({
        attemptFeedbackId: input.attemptFeedback.feedbackId,
        officialFailureFeedbackIds: input.attemptFeedback.sourceOfficialFailureFeedbackIds,
        officialEvidenceIds: input.attemptFeedback.sourceOfficialEvidenceIds,
        officialRunIds: input.attemptFeedback.sourceOfficialRunIds
      }) as TerminalBenchScoreLoopStrategySourceRefs
    });
  }

  if (input.officialFailureFeedbacks.length > 0) {
    const findings = scoreLoopStrategyFindingsFromOfficialFailureFeedback(input.officialFailureFeedbacks);
    const officialIds = uniqueKnownStrategyIds(input.officialFailureFeedbacks.flatMap((feedback) => feedback.recommendedStrategyIds));
    const findingIds = uniqueKnownStrategyIds(findings.flatMap((finding) => finding.strategyIds));
    return strategyContext({
      source: "official-failure-feedback",
      recommendedStrategyIds: officialIds.length > 0
        ? officialIds
        : findingIds.length > 0
          ? findingIds
          : TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
      findings,
      sourceRefs: cleanObject({
        officialFailureFeedbackIds: uniqueSorted(input.officialFailureFeedbacks.map((feedback) => feedback.feedbackId)),
        officialEvidenceIds: uniqueSorted(input.officialFailureFeedbacks.map((feedback) => feedback.evidenceId)),
        officialRunIds: uniqueSorted(input.officialFailureFeedbacks.map((feedback) => feedback.runId))
      }) as TerminalBenchScoreLoopStrategySourceRefs
    });
  }

  const taskFocusFindings = scoreLoopStrategyFindingsFromTaskFocus(input.latest, input.taskFocus);
  const taskFocusIds = uniqueKnownStrategyIds(taskFocusFindings.flatMap((finding) => finding.strategyIds));
  return strategyContext({
    source: taskFocusFindings.length > 0 ? "score-loop-task-focus" : "default",
    recommendedStrategyIds: taskFocusIds.length > 0 ? taskFocusIds : TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
    findings: taskFocusFindings,
    ...(input.latest !== undefined
      ? {
          sourceRefs: cleanObject({
            officialEvidenceIds: [input.latest.id],
            officialRunIds: [input.latest.metadata.runId]
          }) as TerminalBenchScoreLoopStrategySourceRefs
        }
      : {})
  });
}

function strategyContext(input: {
  readonly source: TerminalBenchScoreLoopStrategySource;
  readonly recommendedStrategyIds: readonly string[];
  readonly findings: readonly TerminalBenchScoreLoopStrategyFinding[];
  readonly sourceRefs?: TerminalBenchScoreLoopStrategySourceRefs;
}): TerminalBenchScoreLoopStrategyContext {
  const recommendedStrategyIds = uniqueKnownStrategyIds(input.recommendedStrategyIds);
  const ids = recommendedStrategyIds.length > 0 ? recommendedStrategyIds : TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS;
  const findings = uniqueStrategyFindings(input.findings);
  const rationale = cleanObject({
    source: input.source,
    summary: scoreLoopStrategyRationaleSummary(input.source, ids, findings),
    findingKinds: uniqueSorted(findings.map((finding) => finding.kind)),
    findings,
    strategyRationales: strategyIdRationales(ids, findings),
    causeCounts: strategyCauseCounts(findings),
    evidenceRefs: boundedEvidenceRefs(findings.flatMap((finding) => finding.evidenceRefs)),
    sourceRefs: input.sourceRefs !== undefined ? redactStrategySourceRefs(input.sourceRefs) : undefined
  }) as TerminalBenchScoreLoopStrategyRationale;
  return cleanObject({
    source: input.source,
    recommendedStrategyIds: ids,
    strategyEnv: terminalBenchAttemptStrategyIdsEnv(ids),
    rationale
  }) as TerminalBenchScoreLoopStrategyContext;
}

function scoreLoopStrategyFindingFromAttemptFeedback(
  finding: TerminalBenchAttemptStrategyFeedback["findings"][number]
): TerminalBenchScoreLoopStrategyFinding | undefined {
  return scoreLoopStrategyFinding({
    kind: finding.kind,
    summary: finding.summary,
    strategyIds: finding.strategyIds,
    evidenceRefs: finding.evidenceRefs,
    ...(finding.metadata !== undefined ? { metadata: finding.metadata } : {})
  });
}

function scoreLoopStrategyFindingsFromOfficialFailureFeedback(
  feedbacks: readonly TerminalBenchOfficialFailureFeedback[]
): readonly TerminalBenchScoreLoopStrategyFinding[] {
  return [
    officialFeedbackStrategyFinding({
      kind: "official_bridge_container_setup_failure",
      summary: "Docker/Compose container, main-service, or sidecar setup failures make controller runtime repair lead before task patching.",
      count: sum(feedbacks.map((feedback) => feedback.summary.bridgeContainerSetupFailures ?? 0)),
      fallbackStrategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      signals: officialSignalsWithReasons(feedbacks, ["bridge_container_setup_failure"]),
      metadata: {
        bridgeContainerSetupFailures: sum(feedbacks.map((feedback) => feedback.summary.bridgeContainerSetupFailures ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_bridge_timeout_recovery",
      summary: "Bridge progress timeout telemetry makes bounded controller timeout recovery lead before repeating broad watchdog attempts.",
      count: sum(feedbacks.map((feedback) => feedback.summary.bridgeProgressAttemptTimeouts ?? 0)),
      fallbackStrategyIds: ["dependency-scout", "baseline-repair", "test-first", "spec-audit"],
      signals: officialSignalsWithReasons(feedbacks, ["bridge_progress_attempt_timeout"]),
      metadata: {
        bridgeProgressAttemptTimeouts: sum(feedbacks.map((feedback) => feedback.summary.bridgeProgressAttemptTimeouts ?? 0)),
        bridgeProgressProcessRetries: sum(feedbacks.map((feedback) => feedback.summary.bridgeProgressProcessRetries ?? 0)),
        bridgeProgressBridgeRetries: sum(feedbacks.map((feedback) => feedback.summary.bridgeProgressBridgeRetries ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_bridge_process_failure",
      summary: "Bridge process/runtime failures make controller setup and dependency scouting lead before task patching.",
      count: sum(feedbacks.map((feedback) => feedback.summary.bridgeProcessFailures ?? 0)),
      fallbackStrategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      signals: officialSignalsWithReasons(feedbacks, ["bridge_process_failed"]),
      metadata: {
        bridgeProcessFailures: sum(feedbacks.map((feedback) => feedback.summary.bridgeProcessFailures ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_generated_artifact_stub",
      summary: "Generated-artifact stub evidence makes the next pass@5 portfolio asset-grounded before generic test repair.",
      count: sum(feedbacks.map((feedback) => feedback.summary.generatedArtifactStubs)),
      fallbackStrategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      signals: officialSignalsWithReasons(feedbacks, ["generated_artifact_stub"]),
      metadata: {
        generatedArtifactStubs: sum(feedbacks.map((feedback) => feedback.summary.generatedArtifactStubs))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_asset_grounding_gap",
      summary: "Missing discovered-asset grounding makes the next pass@5 portfolio load or exercise real supplied assets before generic proof repair.",
      count: sum(feedbacks.map((feedback) => feedback.summary.bridgeAssetGroundingMissingTrials ?? 0)),
      fallbackStrategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      signals: officialSignalsWithReasons(feedbacks, ["asset_grounding_gap"]),
      metadata: {
        bridgeAssetGroundingExpectedTrials: sum(feedbacks.map((feedback) => feedback.summary.bridgeAssetGroundingExpectedTrials ?? 0)),
        bridgeAssetGroundingMatchedTrials: sum(feedbacks.map((feedback) => feedback.summary.bridgeAssetGroundingMatchedTrials ?? 0)),
        bridgeAssetGroundingMissingTrials: sum(feedbacks.map((feedback) => feedback.summary.bridgeAssetGroundingMissingTrials ?? 0)),
        bridgeAssetGroundingExpectedTokens: sum(feedbacks.map((feedback) => feedback.summary.bridgeAssetGroundingExpectedTokens ?? 0)),
        bridgeAssetGroundingMatchedTokens: sum(feedbacks.map((feedback) => feedback.summary.bridgeAssetGroundingMatchedTokens ?? 0)),
        bridgeAssetGroundingMissingTokens: sum(feedbacks.map((feedback) => feedback.summary.bridgeAssetGroundingMissingTokens ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_bridge_retry_fail_closed",
      summary: "Fail-closed bridge retry evidence makes proof-path repair and adversarial verification lead before broad pass@5 reruns.",
      count: sum(feedbacks.map((feedback) =>
        (feedback.summary.bridgeRetryPolicyExhausted ?? 0) +
        (feedback.summary.bridgeRetryPolicyIntegrityBlocked ?? 0) +
        (feedback.summary.bridgeRetryPolicyZeroBudgetBlocked ?? 0)
      )),
      fallbackStrategyIds: ["adversarial-verifier", "spec-audit", "test-first"],
      signals: officialSignalsWithReasons(feedbacks, [
        "bridge_retry_exhausted",
        "bridge_retry_integrity_blocked",
        "bridge_retry_zero_budget"
      ]),
      metadata: {
        bridgeRetryPolicyExhausted: sum(feedbacks.map((feedback) => feedback.summary.bridgeRetryPolicyExhausted ?? 0)),
        bridgeRetryPolicyIntegrityBlocked: sum(feedbacks.map((feedback) => feedback.summary.bridgeRetryPolicyIntegrityBlocked ?? 0)),
        bridgeRetryPolicyZeroBudgetBlocked: sum(feedbacks.map((feedback) => feedback.summary.bridgeRetryPolicyZeroBudgetBlocked ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_integrity_violation",
      summary: "Integrity violations make anti-leak and read-only asset discipline lead strategy selection.",
      count: sum(feedbacks.map((feedback) => feedback.summary.integrityViolations)),
      fallbackStrategyIds: ["spec-audit", "adversarial-verifier", "dependency-scout"],
      signals: officialSignalsWithReasons(feedbacks, ["integrity_violation"]),
      metadata: {
        integrityViolations: sum(feedbacks.map((feedback) => feedback.summary.integrityViolations))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_unfinished_trajectory",
      summary: "Future-intent final answers make execution-continuation and verifier-first strategies lead.",
      count: sum(feedbacks.map((feedback) => feedback.summary.futureIntentFinalAnswers ?? 0)),
      fallbackStrategyIds: ["test-first", "baseline-repair", "adversarial-verifier", "spec-audit"],
      signals: officialSignalsWithReasons(feedbacks, ["future_intent_final_answer"]),
      metadata: {
        futureIntentFinalAnswers: sum(feedbacks.map((feedback) => feedback.summary.futureIntentFinalAnswers ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_local_verifier_overfit",
      summary: "Passed, matched local bridge verification still failed official reward; make adversarial task-shaped verification lead before another broad rerun.",
      count: sum(feedbacks.map((feedback) => feedback.summary.localVerifierOverfitTrials ?? 0)),
      fallbackStrategyIds: ["adversarial-verifier", "spec-audit", "test-first", "asset-verifier"],
      signals: officialSignalsWithReasons(feedbacks, ["local_verifier_overfit"]),
      metadata: {
        localVerifierOverfitTrials: sum(feedbacks.map((feedback) => feedback.summary.localVerifierOverfitTrials ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_bridge_verification_gap",
      summary: "Missing, failed, unexecuted, or private-probe-only bridge proof makes specification audit and adversarial verification lead.",
      count: sum(feedbacks.map((feedback) =>
        feedback.summary.bridgeVerificationMissing +
        feedback.summary.bridgeVerificationFailed +
        feedback.summary.bridgeExecutedCommandMissing +
        feedback.summary.bridgeExecutedCommandFailed +
        (feedback.summary.bridgePrivateProbeVerificationGaps ?? 0)
      )),
      fallbackStrategyIds: ["spec-audit", "adversarial-verifier", "test-first"],
      signals: officialSignalsWithReasons(feedbacks, [
        "bridge_verification_missing",
        "bridge_verification_failed",
        "bridge_executed_command_missing",
        "bridge_executed_command_failed",
        "private_probe_verification_gap"
      ]),
      metadata: {
        bridgeVerificationMissing: sum(feedbacks.map((feedback) => feedback.summary.bridgeVerificationMissing)),
        bridgeVerificationFailed: sum(feedbacks.map((feedback) => feedback.summary.bridgeVerificationFailed)),
        bridgeExecutedCommandMissing: sum(feedbacks.map((feedback) => feedback.summary.bridgeExecutedCommandMissing)),
        bridgeExecutedCommandFailed: sum(feedbacks.map((feedback) => feedback.summary.bridgeExecutedCommandFailed)),
        bridgePrivateProbeVerificationGaps: sum(feedbacks.map((feedback) => feedback.summary.bridgePrivateProbeVerificationGaps ?? 0))
      }
    }),
    officialFeedbackStrategyFinding({
      kind: "official_unresolved_trial",
      summary: "Unresolved official trials keep failure-specific repair, test-first diagnosis, and environment scouting in the pass@5 portfolio.",
      count: sum(feedbacks.map((feedback) =>
        feedback.summary.unresolvedOfficialTrials +
        feedback.summary.unknownResolutionTrials
      )),
      fallbackStrategyIds: TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
      signals: officialSignalsWithReasons(feedbacks, [
        "unresolved_official_trial",
        "unknown_resolution_trial"
      ]),
      metadata: {
        unresolvedOfficialTrials: sum(feedbacks.map((feedback) => feedback.summary.unresolvedOfficialTrials)),
        unknownResolutionTrials: sum(feedbacks.map((feedback) => feedback.summary.unknownResolutionTrials))
      }
    })
  ].filter(isDefined);
}

function officialFeedbackStrategyFinding(input: {
  readonly kind: string;
  readonly summary: string;
  readonly count: number;
  readonly fallbackStrategyIds: readonly string[];
  readonly signals: readonly TerminalBenchOfficialFailureFeedback["trialSignals"][number][];
  readonly metadata?: JsonObject;
}): TerminalBenchScoreLoopStrategyFinding | undefined {
  if (input.count <= 0 && input.signals.length === 0) {
    return undefined;
  }
  const signalStrategyIds = uniqueKnownStrategyIds(input.signals.flatMap((signal) => signal.strategyIds));
  return scoreLoopStrategyFinding({
    kind: input.kind,
    summary: input.summary,
    strategyIds: signalStrategyIds.length > 0 ? signalStrategyIds : input.fallbackStrategyIds,
    evidenceRefs: input.signals.flatMap((signal) => signal.evidenceRefs),
    metadata: cleanObject({
      count: input.count,
      ...(input.metadata ?? {})
    }) as JsonObject
  });
}

function officialSignalsWithReasons(
  feedbacks: readonly TerminalBenchOfficialFailureFeedback[],
  reasons: readonly TerminalBenchOfficialFailureFeedbackReason[]
): readonly TerminalBenchOfficialFailureFeedback["trialSignals"][number][] {
  return feedbacks.flatMap((feedback) => feedback.trialSignals.filter((signal) =>
    signal.reasons.some((reason) => reasons.includes(reason))
  ));
}

function scoreLoopStrategyFindingsFromTaskFocus(
  latest: TerminalBenchOfficialRunEvidence | undefined,
  taskFocus: TerminalBenchScoreLoopTaskFocusForStrategy
): readonly TerminalBenchScoreLoopStrategyFinding[] {
  return [
    taskFocusStrategyFinding({
      kind: "official_bridge_container_setup_failure",
      summary: "Latest evidence has Docker/Compose container setup task focus; repair sidecars and main-container resolution before task repair.",
      taskIds: taskFocus.bridgeContainerSetupFailureTaskIds ?? [],
      strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_bridge_timeout_recovery",
      summary: "Latest bridge progress sidecars show timed-out code-worker attempts; preserve timeout knobs and make bounded recovery lead before task repair.",
      taskIds: taskFocus.bridgeTimeoutRecoveryTaskIds ?? [],
      strategyIds: ["dependency-scout", "baseline-repair", "test-first", "spec-audit"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_bridge_process_failure",
      summary: "Latest evidence has bridge process/runtime failure task focus; repair controller setup before task repair.",
      taskIds: taskFocus.bridgeProcessFailureTaskIds,
      strategyIds: ["dependency-scout", "spec-audit", "baseline-repair", "test-first"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_generated_artifact_stub",
      summary: "Latest evidence has generated-artifact stub task focus; use asset-grounded verification before broad pass@5 reruns.",
      taskIds: taskFocus.generatedArtifactStubTaskIds,
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_asset_grounding_gap",
      summary: "Latest evidence has discovered-asset grounding gaps; load or exercise real supplied assets before generic proof repair.",
      taskIds: taskFocus.assetGroundingGapTaskIds ?? [],
      strategyIds: ["asset-verifier", "spec-audit", "adversarial-verifier", "test-first"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_last_command_failure",
      summary: "Latest evidence has bridge retries anchored on a failed terminal command; repair implementation behavior from captured output.",
      taskIds: taskFocus.retryLastCommandFailureTaskIds,
      strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_semantic_verifier_failure",
      summary: "Latest evidence has bridge retries anchored on semantic verifier failure or timeout; repair implementation behavior and rerun the task-shaped verifier before proof.",
      taskIds: taskFocus.retrySemanticVerifierFailureTaskIds ?? [],
      strategyIds: ["baseline-repair", "test-first", "asset-verifier", "adversarial-verifier", "spec-audit"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_bridge_retry_fail_closed",
      summary: "Latest evidence has fail-closed bridge retry task focus; repair proof retries before spending more attempt budget.",
      taskIds: taskFocus.retryFailClosedTaskIds,
      strategyIds: ["adversarial-verifier", "spec-audit", "test-first"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_integrity_violation",
      summary: "Latest evidence has integrity-risk task focus; lead with anti-leak and read-only asset review.",
      taskIds: taskFocus.integrityViolationTaskIds,
      strategyIds: ["spec-audit", "adversarial-verifier", "dependency-scout"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_unfinished_trajectory",
      summary: "Latest evidence has unfinished trajectories; continue execution and verify before final answers.",
      taskIds: taskFocus.unfinishedTrajectoryTaskIds,
      strategyIds: ["test-first", "baseline-repair", "adversarial-verifier", "spec-audit"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_local_verifier_overfit",
      summary: "Latest evidence has bridge-passed but reward-failed tasks; strengthen task-shaped adversarial verifiers before accepting local proof.",
      taskIds: taskFocus.localVerifierOverfitTaskIds ?? [],
      strategyIds: ["adversarial-verifier", "spec-audit", "test-first", "asset-verifier"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_bridge_verification_gap",
      summary: "Latest evidence has bridge proof gaps or private-probe-only proof; require proof-grade commands and adversarial verification.",
      taskIds: taskFocus.proofGapTaskIds,
      strategyIds: ["spec-audit", "test-first", "adversarial-verifier"],
      latest
    }),
    taskFocusStrategyFinding({
      kind: "official_unresolved_trial",
      summary: "Latest evidence has unresolved, recurrent, or regressed tasks; keep repair, test, and environment strategies active.",
      taskIds: uniqueSorted([
        ...taskFocus.unresolvedTaskIds,
        ...taskFocus.recurrentUnresolvedTaskIds,
        ...taskFocus.regressedTaskIds
      ]),
      strategyIds: TERMINAL_BENCH_DEFAULT_ATTEMPT_STRATEGY_IDS,
      latest
    })
  ].filter(isDefined);
}

function taskFocusStrategyFinding(input: {
  readonly kind: string;
  readonly summary: string;
  readonly taskIds: readonly string[];
  readonly strategyIds: readonly string[];
  readonly latest: TerminalBenchOfficialRunEvidence | undefined;
}): TerminalBenchScoreLoopStrategyFinding | undefined {
  if (input.taskIds.length === 0) {
    return undefined;
  }
  return scoreLoopStrategyFinding({
    kind: input.kind,
    summary: input.summary,
    strategyIds: input.strategyIds,
    evidenceRefs: input.latest !== undefined
      ? input.taskIds.map((taskId) => `omega://terminal-bench/official-evidence/${input.latest!.id}/tasks/${taskId}`)
      : [],
    metadata: {
      taskIds: [...input.taskIds],
      count: input.taskIds.length
    } as unknown as JsonObject
  });
}

function scoreLoopStrategyFinding(input: {
  readonly kind: string;
  readonly summary: string;
  readonly strategyIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly metadata?: JsonObject;
}): TerminalBenchScoreLoopStrategyFinding | undefined {
  const kind = redactBenchmarkPrivateText(input.kind, 96);
  const summary = redactBenchmarkPrivateText(input.summary, 600);
  if (kind.length === 0 || summary.length === 0) {
    return undefined;
  }
  return cleanObject({
    kind,
    summary,
    strategyIds: uniqueKnownStrategyIds(input.strategyIds),
    evidenceRefs: boundedEvidenceRefs(input.evidenceRefs),
    metadata: input.metadata !== undefined ? redactBenchmarkPrivateJsonObject(input.metadata) : undefined
  }) as TerminalBenchScoreLoopStrategyFinding;
}

function uniqueStrategyFindings(
  findings: readonly TerminalBenchScoreLoopStrategyFinding[]
): readonly TerminalBenchScoreLoopStrategyFinding[] {
  const seen = new Set<string>();
  const unique: TerminalBenchScoreLoopStrategyFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.kind}\u0000${finding.summary}\u0000${finding.strategyIds.join(",")}\u0000${finding.evidenceRefs.join(",")}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(finding);
  }
  return unique;
}

function strategyIdRationales(
  strategyIds: readonly string[],
  findings: readonly TerminalBenchScoreLoopStrategyFinding[]
): readonly TerminalBenchScoreLoopStrategyIdRationale[] {
  return strategyIds.map((strategyId, index) => {
    const matching = findings.filter((finding) => finding.strategyIds.includes(strategyId));
    return cleanObject({
      rank: index + 1,
      strategyId,
      findingKinds: uniqueSorted(matching.map((finding) => finding.kind)),
      evidenceRefs: boundedEvidenceRefs(matching.flatMap((finding) => finding.evidenceRefs)),
      summary: matching.length > 0
        ? boundedText(`${strategyId} is selected from ${uniqueSorted(matching.map((finding) => finding.kind)).join(", ")}.`, 300)
        : boundedText(`${strategyId} remains in the fallback pass@5 portfolio.`, 300)
    }) as TerminalBenchScoreLoopStrategyIdRationale;
  });
}

function strategyCauseCounts(
  findings: readonly TerminalBenchScoreLoopStrategyFinding[]
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const finding of findings) {
    const metadataCount = finding.metadata !== undefined &&
      typeof finding.metadata.count === "number" &&
      Number.isFinite(finding.metadata.count)
      ? Math.max(0, Math.floor(finding.metadata.count))
      : 1;
    counts[finding.kind] = (counts[finding.kind] ?? 0) + metadataCount;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function scoreLoopStrategyRationaleSummary(
  source: TerminalBenchScoreLoopStrategySource,
  strategyIds: readonly string[],
  findings: readonly TerminalBenchScoreLoopStrategyFinding[]
): string {
  if (findings.length === 0) {
    if (source === "default") {
      return "Default pass@5 portfolio is active because no fresh failure feedback or score-loop blocker selected a narrower strategy.";
    }
    return `${source} selected ${strategyIds.join(", ")} without attached causal findings.`;
  }
  const kinds = uniqueSorted(findings.map((finding) => finding.kind));
  return `${source} selected ${strategyIds.join(", ")} from ${findings.length} finding(s): ${kinds.join(", ")}.`;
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

function boundedEvidenceRefs(values: readonly string[]): readonly string[] {
  return uniqueSorted(values
    .map((value) => redactBenchmarkPrivateText(value, 260))
    .filter((value) => value.length > 0))
    .slice(0, 80);
}

function redactStrategySourceRefs(
  refs: TerminalBenchScoreLoopStrategySourceRefs
): TerminalBenchScoreLoopStrategySourceRefs {
  return cleanObject({
    attemptFeedbackId: refs.attemptFeedbackId !== undefined ? redactBenchmarkPrivateText(refs.attemptFeedbackId, 260) : undefined,
    officialFailureFeedbackIds: refs.officialFailureFeedbackIds?.map((value) => redactBenchmarkPrivateText(value, 260)),
    officialEvidenceIds: refs.officialEvidenceIds?.map((value) => redactBenchmarkPrivateText(value, 260)),
    officialRunIds: refs.officialRunIds?.map((value) => redactBenchmarkPrivateText(value, 260))
  }) as TerminalBenchScoreLoopStrategySourceRefs;
}

function redactBenchmarkPrivateJsonObject(value: JsonObject): JsonObject {
  return redactBenchmarkPrivateJsonValue(value) as JsonObject;
}

function redactBenchmarkPrivateJsonValue(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return redactBenchmarkPrivateText(value, 1200);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactBenchmarkPrivateJsonValue(item as JsonValue));
  }
  if (isJsonObject(value)) {
    const output: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      output[redactBenchmarkPrivateText(key, 260)] = redactBenchmarkPrivateJsonValue(item as JsonValue);
    }
    return cleanObject(output) as unknown as JsonObject;
  }
  return value;
}

function redactBenchmarkPrivateText(value: string, maxChars: number): string {
  const redacted = value
    .replace(/omega-secret[^\s]*/gi, "[redacted-benchmark-private]")
    .replace(/\bprivate\s+[^\n.;]*instruction\b/gi, "[redacted-private-instruction]")
    .replace(/\bsolution\.(?:sh|py|txt|json|yaml|yml)\b/gi, "[redacted-solution-file]")
    .replace(/raw terminal log/gi, "[redacted-raw-log]");
  return boundedText(redacted, maxChars);
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

function boundedText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function cleanObject<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
