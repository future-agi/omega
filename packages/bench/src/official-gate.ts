import type { EvalSuiteResult, JsonObject } from "@omega/core";
import { terminalBenchTrialNeedsBridgeDiagnosticRepair } from "./bridge-verification.js";
import type {
  TerminalBenchOfficialGateOptions,
  TerminalBenchOfficialGateResult,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchOfficialRunKind,
  TerminalBenchOfficialTrialEvidence
} from "./types.js";

export function createTerminalBenchOfficialGateResult(
  evidence: TerminalBenchOfficialRunEvidence,
  options: TerminalBenchOfficialGateOptions = {}
): TerminalBenchOfficialGateResult {
  const bridgeCounts = bridgeVerificationCounts(evidence);
  const attemptStrategyDiversity = attemptStrategyDiversityCounts(evidence);
  const minAccuracy = boundedNumber(options.minAccuracy ?? 1, "minAccuracy", 0, 1);
  const minPassAtK = boundedPassAtK(options.minPassAtK ?? {});
  const minResolvedTrials = positiveInteger(options.minResolvedTrials, "minResolvedTrials");
  const maxUnresolvedTrials = nonNegativeInteger(options.maxUnresolvedTrials, "maxUnresolvedTrials");
  const requireLeaderboardCompatible = options.requireLeaderboardCompatible === true;
  const requireDatasetPinned = options.requireDatasetPinned === true;
  const requireBridgeVerification = options.requireBridgeVerification === true;
  const requireBridgeExecutedCommand = options.requireBridgeExecutedCommand === true;
  const allowedRunKinds = [...(options.allowedRunKinds ?? [])];
  const maxFailureModeCounts = options.maxFailureModeCounts ?? {};
  const maxIntegrityViolations = nonNegativeInteger(options.maxIntegrityViolations ?? 0, "maxIntegrityViolations")!;
  const reasons = gateReasons(evidence, {
    minAccuracy,
    minPassAtK,
    ...(minResolvedTrials !== undefined ? { minResolvedTrials } : {}),
    ...(maxUnresolvedTrials !== undefined ? { maxUnresolvedTrials } : {}),
    requireLeaderboardCompatible,
    requireDatasetPinned,
    requireBridgeVerification,
    requireBridgeExecutedCommand,
    allowedRunKinds,
    maxFailureModeCounts,
    maxIntegrityViolations
  });
  const passed = reasons.length === 0;
  const evalResult: EvalSuiteResult = {
    id: options.id ?? `terminal-bench-official-${evidence.metadata.runId}`,
    name: options.name ?? `Terminal-Bench official gate: ${evidence.metadata.runId}`,
    passed,
    score: evidence.summary.accuracy,
    passedCases: evidence.summary.resolvedTrials,
    failedCases: evidence.summary.unresolvedTrials,
    caseResults: [],
    metadata: compactJson({
      ...(options.metadata ?? {}),
      source: "terminal-bench-official",
      evidenceId: evidence.id,
      runId: evidence.metadata.runId,
      runDir: evidence.runDir,
      datasetName: evidence.metadata.datasetName,
      datasetVersion: evidence.metadata.datasetVersion,
      runKind: evidence.integrity.runKind,
      leaderboardCompatible: evidence.integrity.leaderboardCompatible,
      benchmarkPrivate: evidence.summary.benchmarkPrivate,
      instructionsRedacted: evidence.integrity.instructionsRedacted,
      totalTrials: evidence.summary.totalTrials,
      resolvedTrials: evidence.summary.resolvedTrials,
      unresolvedTrials: evidence.summary.unresolvedTrials,
      passAtK: evidence.summary.passAtK,
      // All-runs reliability + cost + accuracy CI (what the leaderboard hides) — carried on the gate
      // artifact so a release/leadership decision sees pass^k, wall-clock, tokens, and whether a rank
      // claim is statistically supported, not just the headline rate. Dropped when absent (additive).
      reliabilityAndCost: evidence.summary.reliabilityAndCost,
      failureModeCounts: evidence.summary.failureModeCounts,
      integrityViolations: evidence.summary.integrityViolations ?? evidence.integrity.bridgeIntegrityViolations ?? 0,
      bridgeVerification: {
        passed: bridgeCounts.passed,
        failed: bridgeCounts.failed,
        missing: bridgeCounts.missing,
        executedCommandMatched: bridgeCounts.executedCommandMatched,
        executedCommandMissing: bridgeCounts.executedCommandMissing,
        executedCommandFailed: bridgeCounts.executedCommandFailed,
        futureIntentFinalAnswers: bridgeCounts.futureIntentFinalAnswers,
        generatedArtifactStubs: bridgeCounts.generatedArtifactStubs,
        generatedArtifactStubTrials: bridgeCounts.generatedArtifactStubTrials,
        attemptCount: bridgeCounts.attemptCount,
        retriedTrials: bridgeCounts.retriedTrials,
        repairSucceeded: bridgeCounts.repairSucceeded,
        repairFailed: bridgeCounts.repairFailed,
        retryPolicyTrials: bridgeCounts.retryPolicyTrials,
        retryPolicyPlanCount: bridgeCounts.retryPolicyPlanCount,
        retryPolicyRetriesUsed: bridgeCounts.retryPolicyRetriesUsed,
        retryPolicyExhausted: bridgeCounts.retryPolicyExhausted,
        retryPolicyIntegrityBlocked: bridgeCounts.retryPolicyIntegrityBlocked,
        retryPolicyZeroBudgetBlocked: bridgeCounts.retryPolicyZeroBudgetBlocked,
        retryFocusCounts: bridgeCounts.retryFocusCounts,
        retryStoppedReasonCounts: bridgeCounts.retryStoppedReasonCounts
      },
      attemptStrategy: {
        counts: attemptStrategyDiversity.counts,
        distinctCount: attemptStrategyDiversity.distinctCount,
        missingTrials: attemptStrategyDiversity.missingTrials,
        passAt5Tasks: attemptStrategyDiversity.passAt5Tasks,
        diversePassAt5Tasks: attemptStrategyDiversity.diversePassAt5Tasks,
        collapsedPassAt5Tasks: attemptStrategyDiversity.collapsedPassAt5Tasks
      },
      totalInputTokens: evidence.summary.totalInputTokens,
      totalOutputTokens: evidence.summary.totalOutputTokens,
      minAccuracy,
      minPassAtK,
      minResolvedTrials,
      maxUnresolvedTrials,
      requireLeaderboardCompatible,
      requireDatasetPinned,
      requireBridgeVerification,
      requireBridgeExecutedCommand,
      allowedRunKinds,
      maxFailureModeCounts,
      maxIntegrityViolations,
      failureReasons: reasons
    })
  };

  return {
    evalResult,
    evidenceId: evidence.id,
    passed,
    reasons,
    thresholds: {
      minAccuracy,
      minPassAtK,
      ...(minResolvedTrials !== undefined ? { minResolvedTrials } : {}),
      ...(maxUnresolvedTrials !== undefined ? { maxUnresolvedTrials } : {}),
      requireLeaderboardCompatible,
      requireDatasetPinned,
      requireBridgeVerification,
      requireBridgeExecutedCommand,
      allowedRunKinds,
      maxFailureModeCounts,
      maxIntegrityViolations
    }
  };
}

export function parseTerminalBenchOfficialGateOrEvalResultArtifact(
  raw: unknown,
  label = "Terminal-Bench official gate"
): { readonly kind: "gate"; readonly gate: TerminalBenchOfficialGateResult } | { readonly kind: "eval"; readonly evalResult: EvalSuiteResult } {
  const envelope = isJsonObject(raw) ? raw : undefined;
  const gate = isJsonObject(envelope?.gate) ? envelope.gate : envelope;
  if (isJsonObject(gate) && isJsonObject(gate.evalResult) && typeof gate.passed === "boolean" && Array.isArray(gate.reasons)) {
    return { kind: "gate", gate: gate as unknown as TerminalBenchOfficialGateResult };
  }
  const evalResult = isJsonObject(envelope?.evalResult) ? envelope.evalResult : envelope;
  if (isJsonObject(evalResult) && typeof evalResult.id === "string" && typeof evalResult.passed === "boolean") {
    return { kind: "eval", evalResult: evalResult as unknown as EvalSuiteResult };
  }
  throw new Error(`Benchmark gate file must contain a gate or EvalSuiteResult: ${label}`);
}

function gateReasons(
  evidence: TerminalBenchOfficialRunEvidence,
  thresholds: {
    readonly minAccuracy: number;
    readonly minPassAtK: Readonly<Record<string, number>>;
    readonly minResolvedTrials?: number;
    readonly maxUnresolvedTrials?: number;
    readonly requireLeaderboardCompatible: boolean;
    readonly requireDatasetPinned: boolean;
    readonly requireBridgeVerification: boolean;
    readonly requireBridgeExecutedCommand: boolean;
    readonly allowedRunKinds: readonly TerminalBenchOfficialRunKind[];
    readonly maxFailureModeCounts: Readonly<Record<string, number>>;
    readonly maxIntegrityViolations: number;
  }
): string[] {
  const reasons: string[] = [];
  const bridgeCounts = bridgeVerificationCounts(evidence);
  if (evidence.summary.accuracy < thresholds.minAccuracy) {
    reasons.push(`accuracy ${evidence.summary.accuracy.toFixed(4)} is below required ${thresholds.minAccuracy.toFixed(4)}`);
  }
  for (const [k, minimum] of Object.entries(thresholds.minPassAtK)) {
    const value = evidence.summary.passAtK[k];
    if (value === undefined || value === null) {
      reasons.push(`pass@${k} is missing`);
    } else if (value < minimum) {
      reasons.push(`pass@${k} ${value.toFixed(4)} is below required ${minimum.toFixed(4)}`);
    }
  }
  if (thresholds.minResolvedTrials !== undefined && evidence.summary.resolvedTrials < thresholds.minResolvedTrials) {
    reasons.push(`resolved trials ${evidence.summary.resolvedTrials} is below required ${thresholds.minResolvedTrials}`);
  }
  if (thresholds.maxUnresolvedTrials !== undefined && evidence.summary.unresolvedTrials > thresholds.maxUnresolvedTrials) {
    reasons.push(`unresolved trials ${evidence.summary.unresolvedTrials} exceeds allowed ${thresholds.maxUnresolvedTrials}`);
  }
  if (thresholds.requireLeaderboardCompatible && evidence.integrity.leaderboardCompatible !== true) {
    reasons.push("official evidence is not marked leaderboard-compatible");
  }
  if (thresholds.requireDatasetPinned && evidence.metadata.datasetVersion === undefined) {
    reasons.push("official evidence does not include a pinned dataset version");
  }
  if (thresholds.requireBridgeVerification) {
    if (bridgeCounts.passed < bridgeCounts.totalTrials) {
      reasons.push(`bridge verification proof passed ${bridgeCounts.passed}/${bridgeCounts.totalTrials} trials; failed ${bridgeCounts.failed}, missing ${bridgeCounts.missing}`);
    }
    if (bridgeCounts.generatedArtifactStubTrials > 0) {
      reasons.push(`generated artifact stub signals found in ${bridgeCounts.generatedArtifactStubTrials} bridge-verification trial${bridgeCounts.generatedArtifactStubTrials === 1 ? "" : "s"} (${bridgeCounts.generatedArtifactStubs} signal${bridgeCounts.generatedArtifactStubs === 1 ? "" : "s"})`);
    }
    if (bridgeCounts.futureIntentFinalAnswers > 0) {
      reasons.push(`future-intent final answers found in ${bridgeCounts.futureIntentFinalAnswers} bridge-verification trial${bridgeCounts.futureIntentFinalAnswers === 1 ? "" : "s"}`);
    }
  }
  if (retryPolicyFailClosedCount(bridgeCounts) > 0) {
    reasons.push(`bridge retry policy failed closed: exhausted=${bridgeCounts.retryPolicyExhausted} integrity_blocked=${bridgeCounts.retryPolicyIntegrityBlocked} zero_budget=${bridgeCounts.retryPolicyZeroBudgetBlocked}`);
  }
  if (requiresPassAt5AttemptStrategyDiversity(evidence, thresholds)) {
    const attemptStrategyDiversity = attemptStrategyDiversityCounts(evidence);
    if (attemptStrategyDiversity.passAt5Tasks === 0) {
      reasons.push("pass@5 attempt-strategy diversity proof is missing");
    } else if (attemptStrategyDiversity.collapsedPassAt5Tasks > 0) {
      reasons.push(`pass@5 attempt-strategy diversity collapsed for ${attemptStrategyDiversity.collapsedPassAt5Tasks} task${attemptStrategyDiversity.collapsedPassAt5Tasks === 1 ? "" : "s"}`);
    }
  }
  if (thresholds.requireBridgeExecutedCommand) {
    if (bridgeCounts.executedCommandMatched < bridgeCounts.totalTrials) {
      const executedCommandMissing = Math.max(0, bridgeCounts.totalTrials - bridgeCounts.executedCommandMatched - bridgeCounts.executedCommandFailed);
      reasons.push(`bridge executed-command proof matched ${bridgeCounts.executedCommandMatched}/${bridgeCounts.totalTrials} trials; failed ${bridgeCounts.executedCommandFailed}, missing ${executedCommandMissing}`);
    }
  }
  if (thresholds.allowedRunKinds.length > 0) {
    const runKind = evidence.integrity.runKind;
    if (runKind === undefined || !thresholds.allowedRunKinds.includes(runKind)) {
      reasons.push(`run kind ${runKind ?? "unknown"} is not allowed`);
    }
  }
  for (const [mode, maxCount] of Object.entries(thresholds.maxFailureModeCounts)) {
    const count = evidence.summary.failureModeCounts[mode] ?? 0;
    if (count > maxCount) {
      reasons.push(`failure mode ${mode} count ${count} exceeds allowed ${maxCount}`);
    }
  }
  const integrityViolations = evidence.summary.integrityViolations ?? evidence.integrity.bridgeIntegrityViolations ?? 0;
  if (integrityViolations > thresholds.maxIntegrityViolations) {
    reasons.push(`integrity violations ${integrityViolations} exceeds allowed ${thresholds.maxIntegrityViolations}`);
  }
  return reasons;
}

function attemptStrategyDiversityCounts(evidence: TerminalBenchOfficialRunEvidence): {
  readonly counts: Readonly<Record<string, number>>;
  readonly distinctCount: number;
  readonly missingTrials: number;
  readonly passAt5Tasks: number;
  readonly diversePassAt5Tasks: number;
  readonly collapsedPassAt5Tasks: number;
} {
  const trialStrategies = evidence.trials
    .map((trial) => trial.attemptStrategy)
    .filter((strategy): strategy is string => strategy !== undefined);
  const groups = new Map<string, typeof evidence.trials>();
  for (const trial of evidence.trials) {
    groups.set(trial.taskId, [...(groups.get(trial.taskId) ?? []), trial]);
  }
  let passAt5Tasks = 0;
  let diversePassAt5Tasks = 0;
  let collapsedPassAt5Tasks = 0;
  for (const trials of groups.values()) {
    if (trials.length < 5) {
      continue;
    }
    passAt5Tasks += 1;
    const strategies = trials.map((trial) => trial.attemptStrategy).filter((strategy): strategy is string => strategy !== undefined);
    if (strategies.length === trials.length && new Set(strategies).size >= 5) {
      diversePassAt5Tasks += 1;
    } else {
      collapsedPassAt5Tasks += 1;
    }
  }
  return {
    counts: evidence.summary.attemptStrategyCounts ?? countBy(trialStrategies),
    distinctCount: Math.max(evidence.summary.attemptStrategyDistinctCount ?? 0, new Set(trialStrategies).size),
    missingTrials: Math.max(evidence.summary.attemptStrategyMissingTrials ?? 0, evidence.trials.length - trialStrategies.length),
    passAt5Tasks: Math.max(evidence.summary.attemptStrategyPassAt5Tasks ?? 0, passAt5Tasks),
    diversePassAt5Tasks: Math.max(evidence.summary.attemptStrategyDiversePassAt5Tasks ?? 0, diversePassAt5Tasks),
    collapsedPassAt5Tasks: Math.max(evidence.summary.attemptStrategyCollapsedPassAt5Tasks ?? 0, collapsedPassAt5Tasks)
  };
}

function requiresPassAt5AttemptStrategyDiversity(
  evidence: TerminalBenchOfficialRunEvidence,
  thresholds: {
    readonly minPassAtK: Readonly<Record<string, number>>;
    readonly requireLeaderboardCompatible: boolean;
  }
): boolean {
  if (!thresholds.requireLeaderboardCompatible) {
    return false;
  }
  return thresholds.minPassAtK["5"] !== undefined ||
    Math.max(0, Math.floor(evidence.manifest?.nAttempts ?? evidence.metadata.nAttempts ?? 0)) >= 5;
}

function bridgeVerificationCounts(evidence: TerminalBenchOfficialRunEvidence): {
  readonly totalTrials: number;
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
} {
  type BridgeRetryPolicy = NonNullable<TerminalBenchOfficialRunEvidence["trials"][number]["bridgeVerificationRetryPolicy"]>;
  const totalTrials = Math.max(0, Math.floor(evidence.summary.totalTrials));
  const passed = Math.max(0, Math.floor(evidence.summary.bridgeVerificationPassed ?? 0));
  const failed = Math.max(0, Math.floor(evidence.summary.bridgeVerificationFailed ?? 0));
  const missing = Math.max(0, Math.floor(evidence.summary.bridgeVerificationMissing ?? totalTrials - passed - failed));
  const retryPolicies = evidence.trials
    .map((trial) => trial.bridgeVerificationRetryPolicy)
    .filter((policy): policy is BridgeRetryPolicy => policy !== undefined);
  const executedCommandMatched = Math.max(0, Math.floor(evidence.summary.bridgeVerificationExecutedCommandMatched ?? 0));
  const executedCommandFailed = Math.max(0, Math.floor(evidence.summary.bridgeVerificationExecutedCommandFailed ?? 0));
  const executedCommandMissing = Math.max(
    0,
    Math.floor(evidence.summary.bridgeVerificationExecutedCommandMissing ?? totalTrials - executedCommandMatched - executedCommandFailed)
  );
  const futureIntentFinalAnswers = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationFutureIntentFinalAnswers
      ?? evidence.trials.filter((trial) => (trial.bridgeVerification?.missingFields ?? []).includes("futureIntentFinalAnswer")).length
  ));
  const attemptCount = Math.max(0, Math.floor(evidence.summary.bridgeVerificationAttemptCount ?? 0));
  const retriedTrials = Math.max(0, Math.floor(evidence.summary.bridgeVerificationRetriedTrials ?? 0));
  const repairSucceeded = Math.max(0, Math.floor(evidence.summary.bridgeVerificationRepairSucceeded ?? 0));
  const repairFailed = Math.max(0, Math.floor(evidence.summary.bridgeVerificationRepairFailed ?? 0));
  const retryPolicyTrials = Math.max(0, Math.floor(evidence.summary.bridgeVerificationRetryPolicyTrials ?? retryPolicies.length));
  const retryPolicyPlanCount = Math.max(
    0,
    Math.floor(evidence.summary.bridgeVerificationRetryPolicyPlanCount ?? retryPolicies.reduce((total, policy) => total + policy.planCount, 0))
  );
  const retryPolicyRetriesUsed = Math.max(
    0,
    Math.floor(evidence.summary.bridgeVerificationRetryPolicyRetriesUsed ?? retryPolicies.reduce((total, policy) => total + policy.retriesUsed, 0))
  );
  const proofBlockingRetryPolicyCounts = bridgeRetryPolicyProofBlockingCounts(evidence.trials);
  const useTrialRetryPolicyFailClosedCounts = retryPolicies.length > 0;
  const retryPolicyExhausted = Math.max(
    0,
    useTrialRetryPolicyFailClosedCounts
      ? proofBlockingRetryPolicyCounts.exhausted
      : Math.floor(evidence.summary.bridgeVerificationRetryPolicyExhausted ?? retryPolicies.filter((policy) => policy.retryExhausted).length)
  );
  const retryPolicyIntegrityBlocked = Math.max(
    0,
    useTrialRetryPolicyFailClosedCounts
      ? proofBlockingRetryPolicyCounts.integrityBlocked
      : Math.floor(evidence.summary.bridgeVerificationRetryPolicyIntegrityBlocked ?? retryPolicies.filter((policy) => policy.retryIntegrityBlocked).length)
  );
  const retryPolicyZeroBudgetBlocked = Math.max(
    0,
    useTrialRetryPolicyFailClosedCounts
      ? proofBlockingRetryPolicyCounts.zeroBudgetBlocked
      : Math.floor(evidence.summary.bridgeVerificationRetryPolicyZeroBudgetBlocked ?? retryPolicies.filter((policy) => policy.retryZeroBudgetBlocked).length)
  );
  const retryFocusCounts = evidence.summary.bridgeVerificationRetryFocusCounts ??
    mergeCountMaps(retryPolicies.map((policy) => policy.focusCounts));
  const retryStoppedReasonCounts = evidence.summary.bridgeVerificationRetryStoppedReasonCounts ??
    mergeCountMaps(retryPolicies.map((policy) => policy.stoppedReasonCounts));
  const generatedArtifactStubTrials = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationGeneratedArtifactStubTrials
      ?? evidence.trials.filter((trial) => (trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0) > 0).length
  ));
  const generatedArtifactStubs = Math.max(0, Math.floor(
    evidence.summary.bridgeVerificationGeneratedArtifactStubs
      ?? evidence.trials.reduce(
        (total, trial) => total + (trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0),
        0
      )
  ));
  return {
    totalTrials,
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
    retryFocusCounts,
    retryStoppedReasonCounts
  };
}

function retryPolicyFailClosedCount(counts: {
  readonly retryPolicyExhausted: number;
  readonly retryPolicyIntegrityBlocked: number;
  readonly retryPolicyZeroBudgetBlocked: number;
}): number {
  return counts.retryPolicyExhausted + counts.retryPolicyIntegrityBlocked + counts.retryPolicyZeroBudgetBlocked;
}

function bridgeRetryPolicyProofBlockingCounts(trials: readonly TerminalBenchOfficialTrialEvidence[]): {
  readonly exhausted: number;
  readonly integrityBlocked: number;
  readonly zeroBudgetBlocked: number;
} {
  return {
    exhausted: trials.filter((trial) =>
      trial.bridgeVerificationRetryPolicy !== undefined &&
      trial.bridgeVerificationRetryPolicy.retryExhausted &&
      terminalBenchTrialNeedsBridgeDiagnosticRepair(trial)
    ).length,
    integrityBlocked: trials.filter((trial) =>
      trial.bridgeVerificationRetryPolicy !== undefined &&
      trial.bridgeVerificationRetryPolicy.retryIntegrityBlocked &&
      terminalBenchTrialNeedsBridgeDiagnosticRepair(trial)
    ).length,
    zeroBudgetBlocked: trials.filter((trial) =>
      trial.bridgeVerificationRetryPolicy !== undefined &&
      trial.bridgeVerificationRetryPolicy.retryZeroBudgetBlocked &&
      terminalBenchTrialNeedsBridgeDiagnosticRepair(trial)
    ).length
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

function countBy(values: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function boundedPassAtK(value: Readonly<Record<string, number>>): Readonly<Record<string, number>> {
  const entries: Array<[string, number]> = [];
  for (const [key, minimum] of Object.entries(value)) {
    if (!/^[1-9]\d*$/.test(key)) {
      throw new Error(`minPassAtK key must be a positive integer string: ${key}`);
    }
    entries.push([key, boundedNumber(minimum, `minPassAtK.${key}`, 0, 1)]);
  }
  return Object.fromEntries(entries);
}

function boundedNumber(value: number, label: string, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}.`);
  }
  return value;
}

function positiveInteger(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

function nonNegativeInteger(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value;
}

function compactJson(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
