import { createId, nowIso, type EvalSuiteResult, type JsonObject } from "@omega/core";
import { summarizeTerminalBenchRepairFailureReport } from "./failure-taxonomy.js";
import {
  terminalBenchBridgeVerificationAssetGroundingCounts,
  terminalBenchTrialNeedsBridgeDiagnosticRepair
} from "./bridge-verification.js";
import type {
  TerminalBenchDashboard,
  TerminalBenchDashboardInput,
  TerminalBenchDashboardStatus,
  TerminalBenchOfficialTrialEvidence,
  TerminalBenchOfficialGateResult,
  TerminalBenchOfficialRunEvidence,
  TerminalBenchPolicyPreset,
  TerminalBenchHarborRepairProof,
  TerminalBenchRepairCheckpoint,
  TerminalBenchRepairRunRecord,
  TerminalBenchScheduledRunRecord,
  TerminalBenchWorkspaceSnapshot
} from "./types.js";

export function createTerminalBenchDashboard(input: TerminalBenchDashboardInput = {}): TerminalBenchDashboard {
  const officialEvidence = [...(input.officialEvidence ?? [])];
  const officialGates = [...(input.officialGates ?? [])];
  const officialEvalResults = [...(input.officialEvalResults ?? [])];
  const repairRecords = [...(input.repairRecords ?? [])];
  const repairCheckpoints = [...(input.repairCheckpoints ?? [])];
  const workspaceSnapshots = [...(input.workspaceSnapshots ?? [])];
  const scheduledRuns = [...(input.scheduledRuns ?? [])];
  const harborRepairProofs = [...(input.harborRepairProofs ?? [])];
  const policyPresets = [...(input.policyPresets ?? [])];
  const official = officialSummary(officialEvidence);
  const gates = gateSummary(officialGates, officialEvalResults);
  const repairs = repairSummary(repairRecords);
  const checkpoints = checkpointSummary(repairCheckpoints);
  const snapshots = snapshotSummary(workspaceSnapshots);
  const scheduled = scheduledRunSummary(scheduledRuns);
  const harborProofs = harborRepairProofSummary(harborRepairProofs);
  const reasons = dashboardReasons({ officialEvidence, gates, scheduled, harborProofs, policyPresets });
  const status = dashboardStatus(reasons, officialEvidence, gates);
  const scoring = dashboardScoring({ officialEvidence, officialGates, officialEvalResults, gates, policyPresets });

  return {
    id: createId("tb_dashboard"),
    generatedAt: nowIso(),
    status,
    reasons,
    recommendations: dashboardRecommendations({
      status,
      officialEvidence,
      gates,
      repairs,
      checkpoints,
      snapshots,
      scheduledRuns: scheduled,
      harborProofs,
      policyPresets
    }),
    official,
    gates,
    repairs,
    checkpoints,
    snapshots,
    scheduledRuns: scheduled,
    harborRepairProofs: harborProofs,
    scoring,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  };
}

export function terminalBenchDashboardToJson(dashboard: TerminalBenchDashboard): JsonObject {
  return JSON.parse(JSON.stringify(dashboard)) as JsonObject;
}

export function parseTerminalBenchDashboard(value: unknown, source = "Terminal-Bench dashboard"): TerminalBenchDashboard {
  const candidate = isJsonObject(value) && isJsonObject(value.dashboard) ? value.dashboard : value;
  if (!isJsonObject(candidate) || typeof candidate.id !== "string" || !isDashboardStatus(candidate.status)) {
    throw new Error(`${source} is not a Terminal-Bench dashboard artifact.`);
  }
  return candidate as unknown as TerminalBenchDashboard;
}

function officialSummary(evidence: readonly TerminalBenchOfficialRunEvidence[]): TerminalBenchDashboard["official"] {
  const totalTrials = sum(evidence.map((item) => item.summary.totalTrials));
  const resolvedTrials = sum(evidence.map((item) => item.summary.resolvedTrials));
  const unresolvedTrials = sum(evidence.map((item) => item.summary.unresolvedTrials));
  const latest = sortOfficialEvidence(evidence).at(-1);
  const runKinds = countBy(evidence.map((item) => item.integrity.runKind ?? "unknown"));
  const bridgeVerification = bridgeVerificationSummary(evidence);
  return {
    evidenceCount: evidence.length,
    totalTrials,
    resolvedTrials,
    unresolvedTrials,
    bestAccuracy: evidence.length === 0 ? 0 : Math.max(...evidence.map((item) => item.summary.accuracy)),
    ...(latest !== undefined ? { latestAccuracy: latest.summary.accuracy } : {}),
    bestPassAtK: bestPassAtK(evidence),
    latestPassAtK: passAtKNumbers(latest?.summary.passAtK ?? {}),
    leaderboardCompatibleRuns: evidence.filter((item) => item.integrity.leaderboardCompatible === true).length,
    publicSubsetRuns: evidence.filter((item) => item.integrity.runKind === "public-subset").length,
    datasets: uniqueSorted(evidence.map((item) => datasetLabel(item))),
    runKinds,
    bridgeVerification
  };
}

function gateSummary(
  officialGates: readonly TerminalBenchOfficialGateResult[],
  officialEvalResults: readonly EvalSuiteResult[]
): TerminalBenchDashboard["gates"] {
  const gateLike = [
    ...officialGates.map((gate) => ({
      passed: gate.passed,
      preset: stringMetadata(gate.evalResult.metadata, "preset"),
      reasons: [...gate.reasons]
    })),
    ...officialEvalResults.map((result) => ({
      passed: result.passed,
      preset: stringMetadata(result.metadata, "preset"),
      reasons: stringArrayMetadata(result.metadata, "failureReasons")
    }))
  ];
  return {
    total: gateLike.length,
    passed: gateLike.filter((gate) => gate.passed).length,
    failed: gateLike.filter((gate) => !gate.passed).length,
    presetCounts: countBy(gateLike.map((gate) => gate.preset ?? "manual")),
    failedReasons: uniqueSorted(gateLike.flatMap((gate) => gate.passed ? [] : gate.reasons))
  };
}

function repairSummary(records: readonly TerminalBenchRepairRunRecord[]): TerminalBenchDashboard["repairs"] {
  const report = summarizeTerminalBenchRepairFailureReport(records);
  return {
    total: report.totalRuns,
    passed: report.statusCounts.passed,
    failed: report.statusCounts.failed,
    error: report.statusCounts.error,
    failureCategoryCounts: report.categoryCounts
  };
}

function checkpointSummary(checkpoints: readonly TerminalBenchRepairCheckpoint[]): TerminalBenchDashboard["checkpoints"] {
  const latest = sortCheckpoints(checkpoints).at(-1);
  return {
    total: checkpoints.length,
    resumable: checkpoints.filter((checkpoint) => checkpoint.resumableSteps > 0).length,
    withWorkspaceSnapshots: checkpoints.filter((checkpoint) => checkpoint.workspaceSnapshot !== undefined).length,
    ...(latest !== undefined ? { latestStatus: latest.status } : {})
  };
}

function snapshotSummary(snapshots: readonly TerminalBenchWorkspaceSnapshot[]): TerminalBenchDashboard["snapshots"] {
  const latest = sortSnapshots(snapshots).at(-1);
  return {
    total: snapshots.length,
    fileCount: sum(snapshots.map((snapshot) => snapshot.fileCount)),
    skippedCount: sum(snapshots.map((snapshot) => snapshot.skippedCount)),
    totalBytes: sum(snapshots.map((snapshot) => snapshot.totalBytes)),
    ...(latest !== undefined ? { latestFingerprint: latest.fingerprint } : {})
  };
}

function scheduledRunSummary(records: readonly TerminalBenchScheduledRunRecord[]): TerminalBenchDashboard["scheduledRuns"] {
  const latest = sortScheduledRuns(records).at(-1);
  return {
    total: records.length,
    skipped: records.filter((record) => record.status === "skipped").length,
    planned: records.filter((record) => record.status === "planned").length,
    started: records.filter((record) => record.status === "started").length,
    completed: records.filter((record) => record.status === "completed").length,
    failed: records.filter((record) => record.status === "failed").length,
    due: records.filter((record) => record.due).length,
    ...(latest !== undefined ? { latestStatus: latest.status, latestRunId: latest.runId } : {}),
    ...(latest?.endedAt !== undefined ? { latestEndedAt: latest.endedAt } : {}),
    presetCounts: countBy(records.map((record) => record.presetId)),
    dueReasonCounts: countBy(records.map((record) => record.dueReason))
  };
}

function harborRepairProofSummary(proofs: readonly TerminalBenchHarborRepairProof[]): TerminalBenchDashboard["harborRepairProofs"] {
  const latest = sortHarborRepairProofs(proofs).at(-1);
  return {
    total: proofs.length,
    passed: proofs.filter((proof) => proof.status === "passed").length,
    ready: proofs.filter((proof) => proof.status === "ready").length,
    failed: proofs.filter((proof) => proof.status === "failed").length,
    blocked: proofs.filter((proof) => proof.status === "blocked").length,
    ...(latest !== undefined ? {
      latestStatus: latest.status,
      latestProofId: latest.id,
      latestTaskId: latest.trial.taskId
    } : {}),
    failedReasons: uniqueSorted(proofs.flatMap((proof) => proof.status === "passed" ? [] : proof.gates.reasons)),
    safeRuntimeRequired: proofs.filter((proof) => proof.gates.requireSafeRepairRuntime).length,
    missingSafeRuntime: proofs.filter((proof) => proof.gates.reasons.some((reason) => reason.includes("safe repair runtime provenance"))).length
  };
}

function dashboardReasons(input: {
  readonly officialEvidence: readonly TerminalBenchOfficialRunEvidence[];
  readonly gates: TerminalBenchDashboard["gates"];
  readonly scheduled: TerminalBenchDashboard["scheduledRuns"];
  readonly harborProofs: TerminalBenchDashboard["harborRepairProofs"];
  readonly policyPresets: readonly TerminalBenchPolicyPreset[];
}): string[] {
  const reasons: string[] = [];
  if (input.officialEvidence.length === 0) {
    reasons.push("No official benchmark evidence has been imported.");
  }
  if (input.gates.total === 0) {
    reasons.push("No benchmark gate result is attached.");
  }
  if (input.gates.failed > 0) {
    reasons.push(`${input.gates.failed} benchmark gate result${input.gates.failed === 1 ? "" : "s"} failed.`);
  }
  const bridgeVerification = bridgeVerificationSummary(input.officialEvidence);
  if (bridgeVerification.failed + bridgeVerification.missing > 0) {
    reasons.push(`Bridge verification proof is incomplete: passed=${bridgeVerification.passed} failed=${bridgeVerification.failed} missing=${bridgeVerification.missing}.`);
  }
  if (bridgeVerification.generatedArtifactStubTrials > 0) {
    reasons.push(`Generated-artifact stub signals remain in ${bridgeVerification.generatedArtifactStubTrials} bridge-verification trial${bridgeVerification.generatedArtifactStubTrials === 1 ? "" : "s"}.`);
  }
  if (bridgeVerification.futureIntentFinalAnswers > 0) {
    reasons.push(`Future-intent final answers remain in ${bridgeVerification.futureIntentFinalAnswers} bridge-verification trial${bridgeVerification.futureIntentFinalAnswers === 1 ? "" : "s"}.`);
  }
  if (retryPolicyFailClosedCount(bridgeVerification) > 0) {
    reasons.push(`Bridge retry policy failed closed: exhausted=${bridgeVerification.retryPolicyExhausted} integrity_blocked=${bridgeVerification.retryPolicyIntegrityBlocked} zero_budget=${bridgeVerification.retryPolicyZeroBudgetBlocked}.`);
  }
  if (input.scheduled.latestStatus === "failed") {
    reasons.push("Latest scheduled benchmark run failed.");
  }
  const unresolvedTrials = sum(input.officialEvidence.map((evidence) => evidence.summary.unresolvedTrials));
  if (unresolvedTrials > 0 && input.harborProofs.total === 0) {
    reasons.push(`${unresolvedTrials} unresolved official trial${unresolvedTrials === 1 ? "" : "s"} ${unresolvedTrials === 1 ? "has" : "have"} no Harbor repair proof attached.`);
  }
  if (input.harborProofs.ready + input.harborProofs.failed + input.harborProofs.blocked > 0) {
    reasons.push(`${input.harborProofs.ready + input.harborProofs.failed + input.harborProofs.blocked} Harbor repair proof${input.harborProofs.ready + input.harborProofs.failed + input.harborProofs.blocked === 1 ? "" : "s"} are not passed.`);
  }
  const releasePresetIds = new Set(input.policyPresets.filter((preset) => preset.releaseGateRecommended).map((preset) => preset.id));
  if (releasePresetIds.size > 0 && !Object.keys(input.gates.presetCounts).some((preset) => releasePresetIds.has(preset as never))) {
    reasons.push("No release-recommended benchmark policy preset gate is attached.");
  }
  return reasons;
}

function dashboardStatus(
  reasons: readonly string[],
  officialEvidence: readonly TerminalBenchOfficialRunEvidence[],
  gates: TerminalBenchDashboard["gates"]
): TerminalBenchDashboardStatus {
  if (officialEvidence.length === 0 || gates.total === 0) {
    return "insufficient_evidence";
  }
  return reasons.length === 0 ? "ready" : "attention_required";
}

function dashboardScoring(input: {
  readonly officialEvidence: readonly TerminalBenchOfficialRunEvidence[];
  readonly officialGates: readonly TerminalBenchOfficialGateResult[];
  readonly officialEvalResults: readonly EvalSuiteResult[];
  readonly gates: TerminalBenchDashboard["gates"];
  readonly policyPresets: readonly TerminalBenchPolicyPreset[];
}): TerminalBenchDashboard["scoring"] {
  const selectedGate = selectScoringGate(input.officialGates, input.officialEvalResults, input.policyPresets);
  const target = targetScoringPreset(input.policyPresets, selectedGate?.preset);
  const metric = targetMetric(target, selectedGate);
  const requiredScore = requiredScoreForMetric(target, metric, selectedGate);
  const latest = sortOfficialEvidence(input.officialEvidence).at(-1);
  const currentScore = metric === "accuracy"
    ? latest?.summary.accuracy ?? 0
    : passAtKNumbers(latest?.summary.passAtK ?? {})[metric.slice("pass@".length)] ?? 0;
  const bestScore = metric === "accuracy"
    ? input.officialEvidence.length === 0 ? 0 : Math.max(...input.officialEvidence.map((item) => item.summary.accuracy))
    : bestPassAtK(input.officialEvidence)[metric.slice("pass@".length)] ?? 0;
  const bridgeVerification = bridgeVerificationSummary(input.officialEvidence);
  const bridgeVerificationComplete = input.officialEvidence.length > 0 &&
    bridgeVerification.failed === 0 &&
    bridgeVerification.missing === 0 &&
    bridgeVerification.passed === sum(input.officialEvidence.map((item) => item.summary.totalTrials));
  const bridgeExecutedCommandComplete = input.officialEvidence.length > 0 &&
    bridgeVerification.executedCommandMatched === sum(input.officialEvidence.map((item) => item.summary.totalTrials));
  const datasetPinned = input.officialEvidence.some((item) => item.metadata.datasetVersion !== undefined);
  const leaderboardCompatible = input.officialEvidence.some((item) => item.integrity.leaderboardCompatible === true);
  const unresolvedTrials = sum(input.officialEvidence.map((item) => item.summary.unresolvedTrials));
  const gateAttached = selectedGate !== undefined;
  const gatePassed = selectedGate?.passed === true;
  const blockers = uniqueSorted([
    ...(input.officialEvidence.length > 0 ? [] : ["No official benchmark evidence has been imported."]),
    ...(gateAttached ? [] : [`No ${target?.id ?? "benchmark"} gate is attached.`]),
    ...(gateAttached && !gatePassed ? ["Attached benchmark gate is failing."] : []),
    ...(bestScore >= requiredScore ? [] : [`${metric} ${bestScore.toFixed(4)} is below required ${requiredScore.toFixed(4)}.`]),
    ...(requiresLeaderboardCompatible(target, selectedGate) && !leaderboardCompatible ? ["No leaderboard-compatible official run is attached."] : []),
    ...(requiresDatasetPinned(target, selectedGate) && !datasetPinned ? ["No pinned dataset version is attached."] : []),
    ...(requiresBridgeVerification(target, selectedGate) && !bridgeVerificationComplete ? ["Bridge verification proof is incomplete."] : []),
    ...(requiresBridgeVerification(target, selectedGate) && bridgeVerification.generatedArtifactStubTrials > 0
      ? [`Generated-artifact stub signals remain in ${bridgeVerification.generatedArtifactStubTrials} bridge-verification trial${bridgeVerification.generatedArtifactStubTrials === 1 ? "" : "s"}.`]
      : []),
    ...(requiresBridgeVerification(target, selectedGate) && bridgeVerification.futureIntentFinalAnswers > 0
      ? [`Future-intent final answers remain in ${bridgeVerification.futureIntentFinalAnswers} bridge-verification trial${bridgeVerification.futureIntentFinalAnswers === 1 ? "" : "s"}.`]
      : []),
    ...(retryPolicyFailClosedCount(bridgeVerification) > 0
      ? [`Bridge retry policy failed closed: exhausted=${bridgeVerification.retryPolicyExhausted} integrity_blocked=${bridgeVerification.retryPolicyIntegrityBlocked} zero_budget=${bridgeVerification.retryPolicyZeroBudgetBlocked}.`]
      : []),
    ...(requiresBridgeExecutedCommand(target, selectedGate) && !bridgeExecutedCommandComplete ? ["Bridge executed-command proof is incomplete."] : []),
    ...(maxUnresolvedTrials(target, selectedGate) !== undefined && unresolvedTrials > maxUnresolvedTrials(target, selectedGate)!
      ? [`Unresolved trials ${unresolvedTrials} exceeds allowed ${maxUnresolvedTrials(target, selectedGate)!}.`]
      : [])
  ]);
  const status = input.officialEvidence.length === 0 || !gateAttached
    ? "insufficient_evidence"
    : blockers.length === 0
      ? "ready"
      : "attention_required";
  return {
    ...(target !== undefined ? { targetPresetId: target.id, targetScope: target.scope } : {}),
    metric,
    currentScore,
    bestScore,
    requiredScore,
    gapToRequired: Math.max(0, requiredScore - bestScore),
    status,
    gateAttached,
    gatePassed,
    leaderboardCompatible,
    datasetPinned,
    bridgeVerificationComplete,
    bridgeExecutedCommandComplete,
    futureIntentFinalAnswers: bridgeVerification.futureIntentFinalAnswers,
    unresolvedTrials,
    blockers,
    nextAction: scoringNextAction({
      status,
      target,
      selectedGate,
      gateAttached,
      gatePassed,
      bridgeVerificationComplete,
      bridgeExecutedCommandComplete,
      futureIntentFinalAnswers: bridgeVerification.futureIntentFinalAnswers,
      generatedArtifactStubTrials: bridgeVerification.generatedArtifactStubTrials,
      retryPolicyExhausted: bridgeVerification.retryPolicyExhausted,
      retryPolicyIntegrityBlocked: bridgeVerification.retryPolicyIntegrityBlocked,
      retryPolicyZeroBudgetBlocked: bridgeVerification.retryPolicyZeroBudgetBlocked,
      leaderboardCompatible,
      datasetPinned,
      bestScore,
      requiredScore,
      unresolvedTrials
    })
  };
}

interface DashboardScoringGateRef {
  readonly preset?: string;
  readonly passed: boolean;
  readonly minAccuracy?: number;
  readonly minPassAtK: Readonly<Record<string, number>>;
  readonly requireLeaderboardCompatible?: boolean;
  readonly requireDatasetPinned?: boolean;
  readonly requireBridgeVerification?: boolean;
  readonly requireBridgeExecutedCommand?: boolean;
  readonly maxUnresolvedTrials?: number;
}

function selectScoringGate(
  officialGates: readonly TerminalBenchOfficialGateResult[],
  officialEvalResults: readonly EvalSuiteResult[],
  policyPresets: readonly TerminalBenchPolicyPreset[]
): DashboardScoringGateRef | undefined {
  const refs: DashboardScoringGateRef[] = [
    ...officialGates.map((gate) => dashboardScoringGateRef({
      preset: stringMetadata(gate.evalResult.metadata, "preset"),
      passed: gate.passed,
      minAccuracy: gate.thresholds.minAccuracy,
      minPassAtK: gate.thresholds.minPassAtK,
      requireLeaderboardCompatible: gate.thresholds.requireLeaderboardCompatible,
      requireDatasetPinned: gate.thresholds.requireDatasetPinned,
      requireBridgeVerification: gate.thresholds.requireBridgeVerification,
      requireBridgeExecutedCommand: gate.thresholds.requireBridgeExecutedCommand,
      maxUnresolvedTrials: gate.thresholds.maxUnresolvedTrials
    })),
    ...officialEvalResults.map((result) => dashboardScoringGateRef({
      preset: stringMetadata(result.metadata, "preset"),
      passed: result.passed,
      minAccuracy: numberMetadata(result.metadata, "minAccuracy"),
      minPassAtK: numberRecordMetadata(result.metadata, "minPassAtK"),
      requireLeaderboardCompatible: booleanMetadata(result.metadata, "requireLeaderboardCompatible"),
      requireDatasetPinned: booleanMetadata(result.metadata, "requireDatasetPinned"),
      requireBridgeVerification: booleanMetadata(result.metadata, "requireBridgeVerification"),
      requireBridgeExecutedCommand: booleanMetadata(result.metadata, "requireBridgeExecutedCommand"),
      maxUnresolvedTrials: numberMetadata(result.metadata, "maxUnresolvedTrials")
    }))
  ];
  if (refs.length === 0) {
    return undefined;
  }
  const presetRank = new Map(policyPresets.map((preset, index) => [preset.id, index]));
  return refs.sort((left, right) => scoringGateRank(left, presetRank) - scoringGateRank(right, presetRank))[0];
}

function dashboardScoringGateRef(input: {
  readonly preset?: string | undefined;
  readonly passed: boolean;
  readonly minAccuracy?: number | undefined;
  readonly minPassAtK?: Readonly<Record<string, number>> | undefined;
  readonly requireLeaderboardCompatible?: boolean | undefined;
  readonly requireDatasetPinned?: boolean | undefined;
  readonly requireBridgeVerification?: boolean | undefined;
  readonly requireBridgeExecutedCommand?: boolean | undefined;
  readonly maxUnresolvedTrials?: number | undefined;
}): DashboardScoringGateRef {
  return {
    ...(input.preset !== undefined ? { preset: input.preset } : {}),
    passed: input.passed,
    ...(input.minAccuracy !== undefined ? { minAccuracy: input.minAccuracy } : {}),
    minPassAtK: input.minPassAtK ?? {},
    ...(input.requireLeaderboardCompatible !== undefined ? { requireLeaderboardCompatible: input.requireLeaderboardCompatible } : {}),
    ...(input.requireDatasetPinned !== undefined ? { requireDatasetPinned: input.requireDatasetPinned } : {}),
    ...(input.requireBridgeVerification !== undefined ? { requireBridgeVerification: input.requireBridgeVerification } : {}),
    ...(input.requireBridgeExecutedCommand !== undefined ? { requireBridgeExecutedCommand: input.requireBridgeExecutedCommand } : {}),
    ...(input.maxUnresolvedTrials !== undefined ? { maxUnresolvedTrials: input.maxUnresolvedTrials } : {})
  };
}

function scoringGateRank(ref: DashboardScoringGateRef, presetRank: ReadonlyMap<string, number>): number {
  if (ref.preset === "leaderboard-top5") return 0;
  if (ref.preset === "leaderboard-strict") return 1;
  if (ref.preset !== undefined && presetRank.has(ref.preset)) return 10 + presetRank.get(ref.preset)!;
  return 100;
}

function targetScoringPreset(policyPresets: readonly TerminalBenchPolicyPreset[], selectedPreset: string | undefined): TerminalBenchPolicyPreset | undefined {
  return selectedPreset !== undefined
    ? policyPresets.find((preset) => preset.id === selectedPreset) ?? policyPresets.find((preset) => preset.id === "leaderboard-top5")
    : policyPresets.find((preset) => preset.id === "leaderboard-top5")
      ?? policyPresets.find((preset) => preset.scope === "leaderboard" && preset.releaseGateRecommended)
      ?? policyPresets.find((preset) => preset.releaseGateRecommended)
      ?? policyPresets[0];
}

function targetMetric(target: TerminalBenchPolicyPreset | undefined, selectedGate: DashboardScoringGateRef | undefined): TerminalBenchDashboard["scoring"]["metric"] {
  const passAtK = Object.keys(selectedGate?.minPassAtK ?? target?.officialGate.minPassAtK ?? {}).sort((left, right) => Number(right) - Number(left))[0];
  return passAtK !== undefined ? `pass@${Number(passAtK)}` : "accuracy";
}

function requiredScoreForMetric(
  target: TerminalBenchPolicyPreset | undefined,
  metric: TerminalBenchDashboard["scoring"]["metric"],
  selectedGate: DashboardScoringGateRef | undefined
): number {
  if (target === undefined && selectedGate === undefined) {
    return 1;
  }
  if (metric === "accuracy") {
    return selectedGate?.minAccuracy ?? target?.officialGate.minAccuracy ?? 1;
  }
  return selectedGate?.minPassAtK[metric.slice("pass@".length)] ?? target?.officialGate.minPassAtK?.[metric.slice("pass@".length)] ?? 1;
}

function scoringNextAction(input: {
  readonly status: TerminalBenchDashboard["scoring"]["status"];
  readonly target: TerminalBenchPolicyPreset | undefined;
  readonly selectedGate: DashboardScoringGateRef | undefined;
  readonly gateAttached: boolean;
  readonly gatePassed: boolean;
  readonly bridgeVerificationComplete: boolean;
  readonly bridgeExecutedCommandComplete: boolean;
  readonly futureIntentFinalAnswers: number;
  readonly generatedArtifactStubTrials: number;
  readonly retryPolicyExhausted: number;
  readonly retryPolicyIntegrityBlocked: number;
  readonly retryPolicyZeroBudgetBlocked: number;
  readonly leaderboardCompatible: boolean;
  readonly datasetPinned: boolean;
  readonly bestScore: number;
  readonly requiredScore: number;
  readonly unresolvedTrials: number;
}): string {
  if (input.status === "ready") {
    return "Attach this dashboard, official evidence, and benchmark gate to release proof.";
  }
  if (!input.gateAttached) {
    return `Create and attach an omega bench official-gate result${input.target !== undefined ? ` with --preset ${input.target.id}` : ""}.`;
  }
  if (requiresBridgeVerification(input.target, input.selectedGate) && input.generatedArtifactStubTrials > 0) {
    return "Dispatch artifact-verification repair for generated stubs, then regenerate bridge proof from real asset-grounded artifacts.";
  }
  if (requiresBridgeVerification(input.target, input.selectedGate) && input.futureIntentFinalAnswers > 0) {
    return "Resume unfinished trajectories, execute the next repair or verifier step, then regenerate bridge proof.";
  }
  if (retryPolicyFailClosedCount(input) > 0) {
    return "Dispatch bridge-retry repair, re-import clean official evidence, then regenerate dashboard and gate proof.";
  }
  if (!input.gatePassed) {
    return "Inspect the attached benchmark gate failure reasons, then repair unresolved tasks before rerunning the gate.";
  }
  if (requiresBridgeVerification(input.target, input.selectedGate) && !input.bridgeVerificationComplete) {
    return "Rerun official evidence through the Omega bridge so every trial has passed bridge-verification proof.";
  }
  if (requiresBridgeExecutedCommand(input.target, input.selectedGate) && !input.bridgeExecutedCommandComplete) {
    return "Rerun bridge verification from code-worker terminal.exec results so every trial has matched executed-command proof.";
  }
  if (requiresLeaderboardCompatible(input.target, input.selectedGate) && !input.leaderboardCompatible) {
    return "Run a leaderboard-compatible official harness attempt before making top-5 claims.";
  }
  if (requiresDatasetPinned(input.target, input.selectedGate) && !input.datasetPinned) {
    return "Import official evidence with a pinned dataset version before release or leaderboard proof.";
  }
  if (input.unresolvedTrials > 0) {
    return "Create Harbor repair proofs for unresolved trials, then rerun the official gate.";
  }
  if (input.bestScore < input.requiredScore) {
    return "Use attempt feedback, repair proofs, and strategy diversification before broadening the next official run.";
  }
  return "Attach missing benchmark evidence and rerun dashboard scoring.";
}

function requiresLeaderboardCompatible(target: TerminalBenchPolicyPreset | undefined, selectedGate: DashboardScoringGateRef | undefined): boolean {
  return selectedGate?.requireLeaderboardCompatible ?? target?.officialGate.requireLeaderboardCompatible === true;
}

function requiresDatasetPinned(target: TerminalBenchPolicyPreset | undefined, selectedGate: DashboardScoringGateRef | undefined): boolean {
  return selectedGate?.requireDatasetPinned ?? target?.officialGate.requireDatasetPinned === true;
}

function requiresBridgeVerification(target: TerminalBenchPolicyPreset | undefined, selectedGate: DashboardScoringGateRef | undefined): boolean {
  return selectedGate?.requireBridgeVerification ?? target?.officialGate.requireBridgeVerification === true;
}

function requiresBridgeExecutedCommand(target: TerminalBenchPolicyPreset | undefined, selectedGate: DashboardScoringGateRef | undefined): boolean {
  return selectedGate?.requireBridgeExecutedCommand ?? target?.officialGate.requireBridgeExecutedCommand === true;
}

function maxUnresolvedTrials(target: TerminalBenchPolicyPreset | undefined, selectedGate: DashboardScoringGateRef | undefined): number | undefined {
  return selectedGate?.maxUnresolvedTrials ?? target?.officialGate.maxUnresolvedTrials;
}

function dashboardRecommendations(input: {
  readonly status: TerminalBenchDashboardStatus;
  readonly officialEvidence: readonly TerminalBenchOfficialRunEvidence[];
  readonly gates: TerminalBenchDashboard["gates"];
  readonly repairs: TerminalBenchDashboard["repairs"];
  readonly checkpoints: TerminalBenchDashboard["checkpoints"];
  readonly snapshots: TerminalBenchDashboard["snapshots"];
  readonly scheduledRuns: TerminalBenchDashboard["scheduledRuns"];
  readonly harborProofs: TerminalBenchDashboard["harborRepairProofs"];
  readonly policyPresets: readonly TerminalBenchPolicyPreset[];
}): string[] {
  const recommendations: string[] = [];
  if (input.officialEvidence.length === 0) {
    recommendations.push("Run or import official benchmark evidence before using this dashboard as release proof.");
  }
  if (input.gates.total === 0) {
    recommendations.push("Create a benchmark gate with a named policy preset and attach its EvalSuiteResult to release evidence.");
  }
  if (input.gates.failed > 0) {
    recommendations.push("Review failed gate reasons, then route unresolved tasks into repair records and benchmark-private regression packs.");
  }
  const bridgeVerification = bridgeVerificationSummary(input.officialEvidence);
  if (bridgeVerification.failed + bridgeVerification.missing > 0) {
    recommendations.push("Regenerate official runs through the Omega bridge proof contract so every trial has passed bridge-verification evidence.");
  }
  if (bridgeVerification.generatedArtifactStubTrials > 0) {
    recommendations.push("Dispatch artifact-verification repair for generated stubs before treating resolved trials as leaderboard-ready proof.");
  }
  if (bridgeVerification.futureIntentFinalAnswers > 0) {
    recommendations.push("Resume unfinished trajectories that ended with future-intent final answers before broadening pass@5 runs.");
  }
  if (retryPolicyFailClosedCount(bridgeVerification) > 0) {
    recommendations.push("Dispatch bridge-retry repair for exhausted, integrity-blocked, or zero-budget retry policies before treating the run as release-ready proof.");
  }
  if (input.repairs.failed + input.repairs.error > 0 && input.checkpoints.total === 0) {
    recommendations.push("Enable repair checkpoints so failed benchmark loops can resume from safe phase evidence.");
  }
  if (input.checkpoints.total > 0 && input.snapshots.total === 0) {
    recommendations.push("Enable workspace snapshots for checkpointed repair runs so branch/resume can compare workspace state.");
  }
  if (input.scheduledRuns.total === 0) {
    recommendations.push("Create a scheduled benchmark run cycle so release evidence is refreshed on a repeatable cadence.");
  }
  if (input.scheduledRuns.latestStatus === "failed") {
    recommendations.push("Inspect the latest failed scheduled benchmark run before promoting another terminal-agent release.");
  }
  if (input.officialEvidence.some((evidence) => evidence.summary.unresolvedTrials > 0) && input.harborProofs.total === 0) {
    recommendations.push("Build and attach a Harbor repair proof for unresolved official trials before broad public-subset or leaderboard-oriented runs.");
  }
  if (input.harborProofs.ready > 0) {
    recommendations.push("Run the Harbor proof's generated omega bench repair --safe-integrity command, then regenerate the proof with --check.");
  }
  if (input.harborProofs.failed + input.harborProofs.blocked > 0) {
    recommendations.push("Resolve failed Harbor repair-proof reasons before scaling Terminal-Bench attempts.");
  }
  if (input.harborProofs.missingSafeRuntime > 0) {
    recommendations.push("Regenerate repair evidence through omega bench repair --safe-integrity so the proof has safe-runtime provenance.");
  }
  if (input.status === "ready") {
    recommendations.push("Attach this dashboard, official evidence, and gate EvalSuiteResult to the release record before promotion.");
  }
  if (recommendations.length === 0 && input.policyPresets.length === 0) {
    recommendations.push("Load policy presets so dashboard readiness can distinguish local smoke from release-grade benchmark proof.");
  }
  return recommendations;
}

function datasetLabel(evidence: TerminalBenchOfficialRunEvidence): string {
  const name = evidence.metadata.datasetName ?? evidence.manifest?.datasetName ?? "unknown";
  const version = evidence.metadata.datasetVersion ?? evidence.manifest?.datasetVersion;
  return version !== undefined ? `${name}==${version}` : name;
}

function bridgeVerificationSummary(evidence: readonly TerminalBenchOfficialRunEvidence[]): {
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
} {
  type BridgeRetryPolicy = NonNullable<TerminalBenchOfficialRunEvidence["trials"][number]["bridgeVerificationRetryPolicy"]>;
  type BridgeVerification = NonNullable<TerminalBenchOfficialRunEvidence["trials"][number]["bridgeVerification"]>;
  type BridgeProgress = NonNullable<TerminalBenchOfficialRunEvidence["trials"][number]["bridgeProgress"]>;
  const trials = evidence.flatMap((item) => item.trials);
  const retryPolicies = trials
    .map((trial) => trial.bridgeVerificationRetryPolicy)
    .filter((policy): policy is BridgeRetryPolicy => policy !== undefined);
  const bridgeVerifications = trials
    .map((trial) => trial.bridgeVerification)
    .filter((verification): verification is BridgeVerification => verification !== undefined);
  const progressSignals = trials
    .map((trial) => trial.bridgeProgress)
    .filter((progress): progress is BridgeProgress => progress !== undefined);
  const totalTrials = sum(evidence.map((item) => item.summary.totalTrials));
  const passed = sum(evidence.map((item) => item.summary.bridgeVerificationPassed ?? 0));
  const failed = sum(evidence.map((item) => item.summary.bridgeVerificationFailed ?? 0));
  const explicitMissing = sum(evidence.map((item) => item.summary.bridgeVerificationMissing ?? 0));
  const evidenceWithMissingCounts = evidence.every((item) => item.summary.bridgeVerificationMissing !== undefined);
  const missing = evidenceWithMissingCounts
    ? explicitMissing
    : Math.max(0, totalTrials - passed - failed);
  const executedCommandMatched = sum(evidence.map((item) => item.summary.bridgeVerificationExecutedCommandMatched ?? 0));
  const executedCommandFailed = sum(evidence.map((item) => item.summary.bridgeVerificationExecutedCommandFailed ?? 0));
  const explicitExecutedCommandMissing = sum(evidence.map((item) => item.summary.bridgeVerificationExecutedCommandMissing ?? 0));
  const evidenceWithExecutedCommandMissingCounts = evidence.every((item) => item.summary.bridgeVerificationExecutedCommandMissing !== undefined);
  const executedCommandMissing = evidenceWithExecutedCommandMissingCounts
    ? explicitExecutedCommandMissing
    : Math.max(0, passed - executedCommandMatched);
  const futureIntentFinalAnswers = sum(evidence.map((item) =>
    item.summary.bridgeVerificationFutureIntentFinalAnswers
      ?? item.trials.filter((trial) => (trial.bridgeVerification?.missingFields ?? []).includes("futureIntentFinalAnswer")).length
  ));
  const attemptCount = sum(evidence.map((item) => item.summary.bridgeVerificationAttemptCount ?? 0));
  const retriedTrials = sum(evidence.map((item) => item.summary.bridgeVerificationRetriedTrials ?? 0));
  const repairSucceeded = sum(evidence.map((item) => item.summary.bridgeVerificationRepairSucceeded ?? 0));
  const repairFailed = sum(evidence.map((item) => item.summary.bridgeVerificationRepairFailed ?? 0));
  const evidenceWithRetryPolicyTrialCounts = evidence.every((item) => item.summary.bridgeVerificationRetryPolicyTrials !== undefined);
  const evidenceWithRetryPolicyPlanCounts = evidence.every((item) => item.summary.bridgeVerificationRetryPolicyPlanCount !== undefined);
  const evidenceWithRetryPolicyRetriesUsed = evidence.every((item) => item.summary.bridgeVerificationRetryPolicyRetriesUsed !== undefined);
  const evidenceWithRetryPolicyExhausted = evidence.every((item) => item.summary.bridgeVerificationRetryPolicyExhausted !== undefined);
  const evidenceWithRetryPolicyIntegrityBlocked = evidence.every((item) => item.summary.bridgeVerificationRetryPolicyIntegrityBlocked !== undefined);
  const evidenceWithRetryPolicyZeroBudgetBlocked = evidence.every((item) => item.summary.bridgeVerificationRetryPolicyZeroBudgetBlocked !== undefined);
  const evidenceWithRetryFocusCounts = evidence.every((item) => item.summary.bridgeVerificationRetryFocusCounts !== undefined);
  const evidenceWithRetryStoppedReasonCounts = evidence.every((item) => item.summary.bridgeVerificationRetryStoppedReasonCounts !== undefined);
  const evidenceWithProgressTrialCounts = evidence.every((item) => item.summary.bridgeProgressTrials !== undefined);
  const evidenceWithProgressProcessRetries = evidence.every((item) => item.summary.bridgeProgressProcessRetries !== undefined);
  const evidenceWithProgressAttemptTimeouts = evidence.every((item) => item.summary.bridgeProgressAttemptTimeouts !== undefined);
  const evidenceWithProgressBridgeRetries = evidence.every((item) => item.summary.bridgeProgressBridgeRetries !== undefined);
  const evidenceWithProgressDone = evidence.every((item) => item.summary.bridgeProgressDone !== undefined);
  const evidenceWithProgressFailed = evidence.every((item) => item.summary.bridgeProgressFailed !== undefined);
  const retryPolicyTrials = evidenceWithRetryPolicyTrialCounts
    ? sum(evidence.map((item) => item.summary.bridgeVerificationRetryPolicyTrials ?? 0))
    : retryPolicies.length;
  const retryPolicyPlanCount = evidenceWithRetryPolicyPlanCounts
    ? sum(evidence.map((item) => item.summary.bridgeVerificationRetryPolicyPlanCount ?? 0))
    : sum(retryPolicies.map((policy) => policy.planCount));
  const retryPolicyRetriesUsed = evidenceWithRetryPolicyRetriesUsed
    ? sum(evidence.map((item) => item.summary.bridgeVerificationRetryPolicyRetriesUsed ?? 0))
    : sum(retryPolicies.map((policy) => policy.retriesUsed));
  const proofBlockingRetryPolicyCounts = bridgeRetryPolicyProofBlockingCounts(trials);
  const useTrialRetryPolicyFailClosedCounts = retryPolicies.length > 0;
  const retryPolicyExhausted = useTrialRetryPolicyFailClosedCounts
    ? proofBlockingRetryPolicyCounts.exhausted
    : evidenceWithRetryPolicyExhausted
      ? sum(evidence.map((item) => item.summary.bridgeVerificationRetryPolicyExhausted ?? 0))
      : retryPolicies.filter((policy) => policy.retryExhausted).length;
  const retryPolicyIntegrityBlocked = useTrialRetryPolicyFailClosedCounts
    ? proofBlockingRetryPolicyCounts.integrityBlocked
    : evidenceWithRetryPolicyIntegrityBlocked
      ? sum(evidence.map((item) => item.summary.bridgeVerificationRetryPolicyIntegrityBlocked ?? 0))
      : retryPolicies.filter((policy) => policy.retryIntegrityBlocked).length;
  const retryPolicyZeroBudgetBlocked = useTrialRetryPolicyFailClosedCounts
    ? proofBlockingRetryPolicyCounts.zeroBudgetBlocked
    : evidenceWithRetryPolicyZeroBudgetBlocked
      ? sum(evidence.map((item) => item.summary.bridgeVerificationRetryPolicyZeroBudgetBlocked ?? 0))
      : retryPolicies.filter((policy) => policy.retryZeroBudgetBlocked).length;
  const retryFocusCounts = evidenceWithRetryFocusCounts
    ? mergeCountMaps(evidence.map((item) => item.summary.bridgeVerificationRetryFocusCounts ?? {}))
    : mergeCountMaps(retryPolicies.map((policy) => policy.focusCounts));
  const retryStoppedReasonCounts = evidenceWithRetryStoppedReasonCounts
    ? mergeCountMaps(evidence.map((item) => item.summary.bridgeVerificationRetryStoppedReasonCounts ?? {}))
    : mergeCountMaps(retryPolicies.map((policy) => policy.stoppedReasonCounts));
  const assetGroundingCounts = bridgeAssetGroundingCounts(bridgeVerifications);
  const useTrialAssetGroundingCounts = bridgeVerifications.length > 0;
  const assetGroundingExpectedTrials = useTrialAssetGroundingCounts
    ? assetGroundingCounts.expectedTrials
    : sum(evidence.map((item) => item.summary.bridgeVerificationAssetGroundingExpectedTrials ?? 0));
  const assetGroundingMatchedTrials = useTrialAssetGroundingCounts
    ? assetGroundingCounts.matchedTrials
    : sum(evidence.map((item) => item.summary.bridgeVerificationAssetGroundingMatchedTrials ?? 0));
  const assetGroundingMissingTrials = useTrialAssetGroundingCounts
    ? assetGroundingCounts.missingTrials
    : sum(evidence.map((item) => item.summary.bridgeVerificationAssetGroundingMissingTrials ?? 0));
  const assetGroundingExpectedTokens = useTrialAssetGroundingCounts
    ? assetGroundingCounts.expectedTokens
    : sum(evidence.map((item) => item.summary.bridgeVerificationAssetGroundingExpectedTokens ?? 0));
  const assetGroundingMatchedTokens = useTrialAssetGroundingCounts
    ? assetGroundingCounts.matchedTokens
    : sum(evidence.map((item) => item.summary.bridgeVerificationAssetGroundingMatchedTokens ?? 0));
  const assetGroundingMissingTokens = useTrialAssetGroundingCounts
    ? assetGroundingCounts.missingTokens
    : sum(evidence.map((item) => item.summary.bridgeVerificationAssetGroundingMissingTokens ?? 0));
  const progressTrials = evidenceWithProgressTrialCounts
    ? sum(evidence.map((item) => item.summary.bridgeProgressTrials ?? 0))
    : progressSignals.length;
  const progressProcessRetries = evidenceWithProgressProcessRetries
    ? sum(evidence.map((item) => item.summary.bridgeProgressProcessRetries ?? 0))
    : sum(progressSignals.map((progress) => progress.processRetries));
  const progressAttemptTimeouts = evidenceWithProgressAttemptTimeouts
    ? sum(evidence.map((item) => item.summary.bridgeProgressAttemptTimeouts ?? 0))
    : sum(progressSignals.map((progress) => progress.attemptTimeouts));
  const progressBridgeRetries = evidenceWithProgressBridgeRetries
    ? sum(evidence.map((item) => item.summary.bridgeProgressBridgeRetries ?? 0))
    : sum(progressSignals.map((progress) => progress.bridgeRetries));
  const progressDone = evidenceWithProgressDone
    ? sum(evidence.map((item) => item.summary.bridgeProgressDone ?? 0))
    : progressSignals.filter((progress) => progress.bridgeDone).length;
  const progressFailed = evidenceWithProgressFailed
    ? sum(evidence.map((item) => item.summary.bridgeProgressFailed ?? 0))
    : progressSignals.filter((progress) => progress.bridgeFailed).length;
  const generatedArtifactStubTrials = sum(evidence.map((item) =>
    item.summary.bridgeVerificationGeneratedArtifactStubTrials
      ?? item.trials.filter((trial) => (trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0) > 0).length
  ));
  const generatedArtifactStubs = sum(evidence.map((item) =>
    item.summary.bridgeVerificationGeneratedArtifactStubs
      ?? sum(item.trials.map((trial) => trial.bridgeVerification?.generatedArtifactStubSignals?.length ?? 0))
  ));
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
    retryFocusCounts,
    retryStoppedReasonCounts,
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
    progressFailed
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

function bridgeAssetGroundingCounts(
  verifications: readonly NonNullable<TerminalBenchOfficialRunEvidence["trials"][number]["bridgeVerification"]>[]
): {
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
  for (const verification of verifications) {
    const {
      expectedTokens: expectedCount,
      matchedTokens: matchedCount,
      missingTokens: missingCount
    } = terminalBenchBridgeVerificationAssetGroundingCounts(verification);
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

function bestPassAtK(evidence: readonly TerminalBenchOfficialRunEvidence[]): Readonly<Record<string, number>> {
  const output: Record<string, number> = {};
  for (const item of evidence) {
    for (const [key, value] of Object.entries(passAtKNumbers(item.summary.passAtK))) {
      output[key] = Math.max(output[key] ?? 0, value);
    }
  }
  return output;
}

function passAtKNumbers(value: Readonly<Record<string, number | null>>): Readonly<Record<string, number>> {
  const output: Record<string, number> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "number" && Number.isFinite(item)) {
      output[key] = item;
    }
  }
  return output;
}

function sortOfficialEvidence<T extends TerminalBenchOfficialRunEvidence>(evidence: readonly T[]): T[] {
  return [...evidence].sort((left, right) => left.importedAt.localeCompare(right.importedAt) || left.id.localeCompare(right.id));
}

function sortCheckpoints<T extends TerminalBenchRepairCheckpoint>(checkpoints: readonly T[]): T[] {
  return [...checkpoints].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
}

function sortSnapshots<T extends TerminalBenchWorkspaceSnapshot>(snapshots: readonly T[]): T[] {
  return [...snapshots].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
}

function sortScheduledRuns<T extends TerminalBenchScheduledRunRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) =>
    (left.endedAt ?? left.startedAt ?? left.updatedAt ?? left.generatedAt).localeCompare(
      right.endedAt ?? right.startedAt ?? right.updatedAt ?? right.generatedAt
    ) || left.id.localeCompare(right.id)
  );
}

function sortHarborRepairProofs<T extends TerminalBenchHarborRepairProof>(proofs: readonly T[]): T[] {
  return [...proofs].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
}

function stringMetadata(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function numberMetadata(metadata: JsonObject | undefined, key: string): number | undefined {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanMetadata(metadata: JsonObject | undefined, key: string): boolean | undefined {
  const value = metadata?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function numberRecordMetadata(metadata: JsonObject | undefined, key: string): Readonly<Record<string, number>> {
  const value = metadata?.[key];
  if (!isJsonObject(value)) {
    return {};
  }
  const output: Record<string, number> = {};
  for (const [itemKey, itemValue] of Object.entries(value)) {
    if (typeof itemValue === "number" && Number.isFinite(itemValue)) {
      output[itemKey] = itemValue;
    }
  }
  return output;
}

function isDashboardStatus(value: unknown): value is TerminalBenchDashboardStatus {
  return value === "ready" || value === "attention_required" || value === "insufficient_evidence";
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArrayMetadata(metadata: JsonObject | undefined, key: string): string[] {
  const value = metadata?.[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function countBy(values: readonly string[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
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

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean))).sort();
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
