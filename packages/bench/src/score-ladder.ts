import { createHash } from "node:crypto";
import path from "node:path";
import { nowIso, type JsonObject, type JsonValue } from "@omega/core";
import type {
  TerminalBenchScoreLoopDecisionAction,
  TerminalBenchScoreLoopPlan,
  TerminalBenchScoreLoopRunNextStrategySnapshot,
  TerminalBenchScoreLoopRunNextExecutionMode,
  TerminalBenchScoreLoopRunNextOutputDigest,
  TerminalBenchScoreLoopRunNextStatus
} from "./score-loop.js";
import { terminalBenchScoreLoopRunNextStrategySnapshot } from "./score-loop.js";

export const OMEGA_TERMINAL_BENCH_SCORE_LADDER_PLAN_PROTOCOL =
  "omega-terminal-bench-score-ladder-plan/v0" as const;
export const OMEGA_TERMINAL_BENCH_SCORE_LADDER_RUN_CHAIN_RECEIPT_PROTOCOL =
  "omega-terminal-bench-score-ladder-run-chain/v0" as const;

export type TerminalBenchScoreLadderRungId =
  | "smoke-1"
  | "public-5"
  | "public-20"
  | "public-40"
  | "full-pass5";

export type TerminalBenchScoreLadderAction =
  | "run-ladder-rung"
  | "repair-before-broadening"
  | "submission-dry-run"
  | "complete";

export type TerminalBenchScoreLadderStatus = "ready" | "blocked" | "complete";
export type TerminalBenchScoreLadderRunChainStepStatus =
  | "ready"
  | "blocked"
  | "passed"
  | "failed"
  | "skipped"
  | "continued";

export interface TerminalBenchScoreLadderRung {
  readonly id: TerminalBenchScoreLadderRungId;
  readonly rank: number;
  readonly title: string;
  readonly runPresetId: "public-subset" | "leaderboard-top5";
  readonly gatePresetId: "local-smoke" | "public-subset" | "leaderboard-top5";
  readonly expectedRunKind: "public-subset" | "leaderboard";
  readonly nTasks?: number;
  readonly nAttempts: number;
  readonly nConcurrent: number;
  readonly expectedTrials?: number;
  readonly leaderboardCompatible: boolean;
  readonly passAt5Required: boolean;
  readonly broadeningGate: readonly string[];
}

export interface TerminalBenchScoreLadderCommandSet {
  readonly attemptFeedback?: string;
  readonly officialPlan?: string;
  readonly officialPreflight?: string;
  readonly officialRun?: string;
  readonly officialGate?: string;
  readonly dashboard?: string;
  readonly scoreLoop?: string;
  readonly scoreLoopNext?: string;
  readonly scoreLoopRunChain?: string;
  readonly repairDispatch?: string;
  readonly repairCommands: readonly string[];
}

export interface TerminalBenchScoreLadderPlan {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_SCORE_LADDER_PLAN_PROTOCOL;
  readonly planId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly scoreLoop: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
    readonly decisionAction: TerminalBenchScoreLoopDecisionAction;
    readonly latestRunId?: string;
    readonly latestEvidenceId?: string;
    readonly strategy?: TerminalBenchScoreLoopRunNextStrategySnapshot;
  };
  readonly firstMilestone: {
    readonly id: "terminal-bench-top5-no-ui";
    readonly summary: string;
    readonly uiDeferred: true;
  };
  readonly ladder: readonly TerminalBenchScoreLadderRung[];
  readonly current: {
    readonly observedRunKind?: string;
    readonly observedTrialCount: number;
    readonly observedResolvedTrials: number;
    readonly observedAccuracy: number;
    readonly metric: string;
    readonly metricAvailable: boolean;
    readonly latestScore: number;
    readonly latestPassAt5?: number | null;
    readonly attemptStrategyDistinctCount: number;
    readonly attemptStrategyMissingTrials: number;
    readonly attemptStrategyPassAt5Tasks: number;
    readonly attemptStrategyDiversePassAt5Tasks: number;
    readonly attemptStrategyCollapsedPassAt5Tasks: number;
    readonly proofPosture?: string;
    readonly inferredCompletedRungId?: TerminalBenchScoreLadderRungId;
  };
  readonly decision: {
    readonly action: TerminalBenchScoreLadderAction;
    readonly status: TerminalBenchScoreLadderStatus;
    readonly selectedRungId?: TerminalBenchScoreLadderRungId;
    readonly inferredCompletedRungId?: TerminalBenchScoreLadderRungId;
    readonly broadenAllowed: boolean;
    readonly reason: string;
    readonly blockers: readonly string[];
    readonly promotionBlockers: readonly string[];
    readonly recommendations: readonly string[];
  };
  readonly commands: TerminalBenchScoreLadderCommandSet;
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

export interface TerminalBenchScoreLadderRunChainStep {
  readonly id: string;
  readonly command: string;
  readonly executable?: string;
  readonly argv?: readonly string[];
  readonly argc: number;
  readonly required: boolean;
  readonly status: TerminalBenchScoreLadderRunChainStepStatus;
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

export interface TerminalBenchScoreLadderRunChainReceipt {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_SCORE_LADDER_RUN_CHAIN_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly ladderPlan: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
  };
  readonly scoreLoop: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
    readonly decisionAction: TerminalBenchScoreLoopDecisionAction;
    readonly strategy?: TerminalBenchScoreLoopRunNextStrategySnapshot;
  };
  readonly decision: {
    readonly action: TerminalBenchScoreLadderAction;
    readonly status: TerminalBenchScoreLadderStatus;
    readonly selectedRungId?: TerminalBenchScoreLadderRungId;
    readonly inferredCompletedRungId?: TerminalBenchScoreLadderRungId;
    readonly requiredAction?: string;
    readonly requiredActionPassed: boolean;
    readonly blockers: readonly string[];
  };
  readonly chain: {
    readonly mode: TerminalBenchScoreLoopRunNextExecutionMode;
    readonly executed: boolean;
    readonly status: TerminalBenchScoreLoopRunNextStatus;
    readonly steps: readonly TerminalBenchScoreLadderRunChainStep[];
    readonly failedStepId?: string;
    readonly continuedAfterFailureStepIds?: readonly string[];
    readonly durationMs?: number;
  };
  readonly feedbackHandoff?: {
    readonly required: boolean;
    readonly attemptFeedbackStepId?: string;
    readonly attemptFeedbackStepIndex?: number;
    readonly attemptFeedbackStepStatus?: TerminalBenchScoreLadderRunChainStepStatus;
    readonly attemptFeedbackStepExecuted?: boolean;
    readonly attemptFeedbackCommandMatched: boolean;
    readonly attemptFeedbackOutputPath?: string;
    readonly officialPlanStepId?: string;
    readonly officialPlanStepIndex?: number;
    readonly officialPlanAttemptFeedbackPath?: string;
    readonly beforeOfficialPlan: boolean;
    readonly officialPlanConsumesAttemptFeedback: boolean;
    readonly bridgeHint?: string;
    readonly bridgeHintEnv?: string;
  };
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly rawOutputStored: false;
    readonly promotionAllowed: false;
    readonly antiLeakNotes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScoreLadderRunChainStepInput {
  readonly id: string;
  readonly command: string;
  readonly executable?: string;
  readonly argv?: readonly string[];
  readonly required?: boolean;
  readonly status: TerminalBenchScoreLadderRunChainStepStatus;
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

export interface CreateTerminalBenchScoreLadderPlanOptions {
  readonly scoreLoopPlan: TerminalBenchScoreLoopPlan;
  readonly scoreLoopPath?: string;
  readonly model?: string;
  readonly apiKeyEnv?: string;
  readonly envFile?: string;
  readonly omegaCliPath?: string;
  readonly outputRoot?: string;
  readonly runIdPrefix?: string;
  readonly targetScore?: number;
  readonly runnerLauncher?: string;
  readonly harborPackage?: string;
  readonly bridgeControlAgentKwargs?: readonly string[];
  readonly harborExecutable?: string;
  readonly createdAt?: string;
  readonly planId?: string;
  readonly metadata?: JsonObject;
}

export interface CreateTerminalBenchScoreLadderRunChainReceiptOptions {
  readonly ladderPlan: TerminalBenchScoreLadderPlan;
  readonly ladderPlanPath?: string;
  readonly requiredAction?: string;
  readonly requiredActionPassed: boolean;
  readonly executionMode: TerminalBenchScoreLoopRunNextExecutionMode;
  readonly executed: boolean;
  readonly steps: readonly TerminalBenchScoreLadderRunChainStepInput[];
  readonly createdAt?: string;
  readonly receiptId?: string;
  readonly metadata?: JsonObject;
}

export function createTerminalBenchScoreLadderPlan(
  options: CreateTerminalBenchScoreLadderPlanOptions
): TerminalBenchScoreLadderPlan {
  const createdAt = options.createdAt ?? nowIso();
  const scoreLoop = options.scoreLoopPlan;
  const ladder = terminalBenchScoreLadderRungs();
  const blockers = broadeningBlockers(scoreLoop);
  const inferredCompletedRung = inferCompletedRung(scoreLoop, ladder, blockers);
  const selectedRung = blockers.length > 0 ? undefined : nextRung(scoreLoop, inferredCompletedRung, ladder);
  const promotionBlockers = selectedRung !== undefined && scoreLoop.runs.count > 0
    ? rungCompletionBlockers(scoreLoop, selectedRung, blockers)
    : [];
  const action = scoreLadderAction(scoreLoop, blockers, selectedRung);
  const status = scoreLadderStatus(action);
  const runnerLauncher = options.runnerLauncher ?? scoreLadderRunnerLauncher(scoreLoop);
  const harborPackage = options.harborPackage ?? scoreLadderHarborPackage(scoreLoop);
  const bridgeControlAgentKwargs = options.bridgeControlAgentKwargs ?? scoreLadderBridgeControlAgentKwargs(scoreLoop);
  const commands = scoreLadderCommands({
    action,
    scoreLoop,
    model: options.model ?? "futureagi/omega-terminal",
    apiKeyEnv: options.apiKeyEnv ?? "OMEGA_MODEL_API_KEY",
    ...(selectedRung !== undefined ? { selectedRung } : {}),
    ...(options.scoreLoopPath !== undefined ? { scoreLoopPath: options.scoreLoopPath } : {}),
    ...(options.envFile !== undefined ? { envFile: options.envFile } : {}),
    ...(options.omegaCliPath !== undefined ? { omegaCliPath: options.omegaCliPath } : {}),
    outputRoot: options.outputRoot ?? path.join(".omega", "tbench-score-ladder"),
    runIdPrefix: options.runIdPrefix ?? "omega-tbench-ladder",
    targetScore: options.targetScore ?? scoreLoop.target.requiredScore ?? 0.85,
    ...(runnerLauncher !== undefined ? { runnerLauncher } : {}),
    ...(harborPackage !== undefined ? { harborPackage } : {}),
    ...(bridgeControlAgentKwargs.length > 0 ? { bridgeControlAgentKwargs } : {}),
    ...(options.harborExecutable !== undefined ? { harborExecutable: options.harborExecutable } : {})
  });
  const reason = decisionReason(scoreLoop, action, blockers, selectedRung);
  const latestPassAt5 = scoreLoop.latest.passAtK["5"];
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_SCORE_LADDER_PLAN_PROTOCOL,
    createdAt,
    scoreLoop: cleanObject({
      planId: scoreLoop.planId,
      fingerprint: scoreLoop.fingerprint,
      path: options.scoreLoopPath,
      decisionAction: scoreLoop.decision.action,
      latestRunId: scoreLoop.runs.latestRunId,
      latestEvidenceId: scoreLoop.latest.evidenceId,
      strategy: terminalBenchScoreLoopRunNextStrategySnapshot(scoreLoop)
    }),
    firstMilestone: {
      id: "terminal-bench-top5-no-ui",
      summary: "Reach Terminal-Bench 2.0 top-5 with the no-UI Omega architecture before spending effort on UI.",
      uiDeferred: true
    },
    ladder,
    current: cleanObject({
      observedRunKind: scoreLoop.latest.runKind,
      observedTrialCount: scoreLoop.latest.totalTrials,
      observedResolvedTrials: scoreLoop.latest.resolvedTrials,
      observedAccuracy: scoreLoop.latest.accuracy,
      metric: scoreLoop.target.metric,
      metricAvailable: scoreLoop.scoring.metricAvailable,
      latestScore: scoreLoop.scoring.latestScore,
      latestPassAt5,
      attemptStrategyDistinctCount: scoreLoop.latest.attemptStrategyDistinctCount ?? 0,
      attemptStrategyMissingTrials: scoreLoop.latest.attemptStrategyMissingTrials ?? 0,
      attemptStrategyPassAt5Tasks: scoreLoop.latest.attemptStrategyPassAt5Tasks ?? 0,
      attemptStrategyDiversePassAt5Tasks: scoreLoop.latest.attemptStrategyDiversePassAt5Tasks ?? 0,
      attemptStrategyCollapsedPassAt5Tasks: scoreLoop.latest.attemptStrategyCollapsedPassAt5Tasks ?? 0,
      proofPosture: scoreLoop.decision.latestProofPosture,
      inferredCompletedRungId: inferredCompletedRung?.id
    }),
    decision: cleanObject({
      action,
      status,
      selectedRungId: selectedRung?.id,
      inferredCompletedRungId: inferredCompletedRung?.id,
      broadenAllowed: action === "run-ladder-rung",
      reason,
      blockers,
      promotionBlockers,
      recommendations: scoreLadderRecommendations(scoreLoop, action, selectedRung, blockers)
    }),
    commands,
    nextActions: scoreLadderNextActions(scoreLoop, action, selectedRung, blockers),
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-ladder plans derive from redacted score-loop counts and task ids only.",
        "Do not promote task-specific benchmark memories globally from ladder failures.",
        "UI work remains deferred until this no-UI ladder can repeatedly run, import, gate, dashboard, and score-loop official evidence."
      ]
    },
    summary: scoreLadderSummary(action, status, selectedRung, blockers, scoreLoop),
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    planId: options.planId ?? `tb-score-ladder-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchScoreLadderPlan;
}

export function terminalBenchScoreLadderPlanToJson(plan: TerminalBenchScoreLadderPlan): JsonObject {
  return cleanObject(plan) as unknown as JsonObject;
}

export function createTerminalBenchScoreLadderRunChainReceipt(
  options: CreateTerminalBenchScoreLadderRunChainReceiptOptions
): TerminalBenchScoreLadderRunChainReceipt {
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
    stdout: step.stdout !== undefined ? scoreLadderRunChainOutputDigest(step.stdout) : undefined,
    stderr: step.stderr !== undefined ? scoreLadderRunChainOutputDigest(step.stderr) : undefined
  })) as unknown as TerminalBenchScoreLadderRunChainStep[];
  const durationMs = scoreLadderRunChainDurationMs(steps);
  const status = scoreLadderRunChainStatus({
    requiredActionPassed: options.requiredActionPassed,
    executionMode: options.executionMode,
    executed: options.executed,
    steps
  });
  const failedStepId = steps.find((step) =>
    step.required && (step.status === "failed" || step.status === "blocked")
  )?.id ?? steps.find((step) => step.status === "failed")?.id;
  const continuedAfterFailureStepIds = steps
    .filter((step) => step.status === "continued")
    .map((step) => step.id);
  const feedbackHandoff = scoreLadderRunChainFeedbackHandoff(options.ladderPlan, steps);
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_SCORE_LADDER_RUN_CHAIN_RECEIPT_PROTOCOL,
    createdAt,
    ladderPlan: cleanObject({
      planId: options.ladderPlan.planId,
      fingerprint: options.ladderPlan.fingerprint,
      path: options.ladderPlanPath
    }),
    scoreLoop: cleanObject({
      planId: options.ladderPlan.scoreLoop.planId,
      fingerprint: options.ladderPlan.scoreLoop.fingerprint,
      path: options.ladderPlan.scoreLoop.path,
      decisionAction: options.ladderPlan.scoreLoop.decisionAction,
      strategy: options.ladderPlan.scoreLoop.strategy
    }),
    decision: cleanObject({
      action: options.ladderPlan.decision.action,
      status: options.ladderPlan.decision.status,
      selectedRungId: options.ladderPlan.decision.selectedRungId,
      inferredCompletedRungId: options.ladderPlan.decision.inferredCompletedRungId,
      requiredAction: options.requiredAction,
      requiredActionPassed: options.requiredActionPassed,
      blockers: options.ladderPlan.decision.blockers
    }),
    chain: cleanObject({
      mode: options.executionMode,
      executed: options.executed,
      status,
      steps,
      failedStepId,
      ...(continuedAfterFailureStepIds.length > 0 ? { continuedAfterFailureStepIds } : {}),
      durationMs
    }),
    feedbackHandoff,
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-ladder run-chain receipts store command argv and output hashes, not raw child stdout or stderr.",
        "Ladder execution authority comes from the score-ladder plan's selected rung or blocked repair lane.",
        "Use this receipt for no-UI Terminal-Bench top-5 audit and loop control, not global memory promotion."
      ]
    },
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    receiptId: options.receiptId ?? `tb-score-ladder-run-chain-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchScoreLadderRunChainReceipt;
}

function scoreLadderRunChainDurationMs(
  steps: readonly TerminalBenchScoreLadderRunChainStep[]
): number | undefined {
  const durations = steps
    .map((step) => step.durationMs)
    .filter((duration): duration is number => typeof duration === "number" && Number.isFinite(duration) && duration >= 0);
  return durations.length > 0
    ? durations.reduce((total, duration) => total + duration, 0)
    : undefined;
}

function scoreLadderRunChainFeedbackHandoff(
  plan: TerminalBenchScoreLadderPlan,
  steps: readonly TerminalBenchScoreLadderRunChainStep[]
): TerminalBenchScoreLadderRunChainReceipt["feedbackHandoff"] | undefined {
  if (plan.decision.action !== "run-ladder-rung") {
    return undefined;
  }
  const attemptFeedbackStepIndex = steps.findIndex((step) => step.id === "attempt-feedback");
  const officialPlanStepIndex = steps.findIndex((step) => step.id === "official-plan");
  const attemptFeedbackStep = attemptFeedbackStepIndex >= 0 ? steps[attemptFeedbackStepIndex] : undefined;
  const officialPlanStep = officialPlanStepIndex >= 0 ? steps[officialPlanStepIndex] : undefined;
  const attemptFeedbackOutputPath = commandValue(attemptFeedbackStep?.command, "--out");
  const officialPlanAttemptFeedbackPath =
    commandValue(officialPlanStep?.command, "--omega-attempt-feedback") ??
    commandValue(officialPlanStep?.command, "--attempt-feedback");
  const attemptFeedbackCommandMatched = attemptFeedbackStep !== undefined &&
    (attemptFeedbackStep.command.includes("attempt-feedback") || (attemptFeedbackStep.argv ?? []).includes("attempt-feedback"));
  const beforeOfficialPlan = attemptFeedbackStepIndex >= 0 &&
    officialPlanStepIndex >= 0 &&
    attemptFeedbackStepIndex < officialPlanStepIndex;
  const officialPlanConsumesAttemptFeedback = attemptFeedbackOutputPath !== undefined &&
    officialPlanAttemptFeedbackPath !== undefined &&
    attemptFeedbackOutputPath === officialPlanAttemptFeedbackPath;
  return cleanObject({
    required: true,
    attemptFeedbackStepId: attemptFeedbackStep?.id,
    attemptFeedbackStepIndex: attemptFeedbackStepIndex >= 0 ? attemptFeedbackStepIndex : undefined,
    attemptFeedbackStepStatus: attemptFeedbackStep?.status,
    attemptFeedbackStepExecuted: attemptFeedbackStep?.executed,
    attemptFeedbackCommandMatched,
    attemptFeedbackOutputPath,
    officialPlanStepId: officialPlanStep?.id,
    officialPlanStepIndex: officialPlanStepIndex >= 0 ? officialPlanStepIndex : undefined,
    officialPlanAttemptFeedbackPath,
    beforeOfficialPlan,
    officialPlanConsumesAttemptFeedback,
    bridgeHint: plan.scoreLoop.strategy?.attemptFeedbackBridgeHint,
    bridgeHintEnv: plan.scoreLoop.strategy?.attemptFeedbackBridgeHintEnv
  }) as TerminalBenchScoreLadderRunChainReceipt["feedbackHandoff"];
}

export function terminalBenchScoreLadderRunChainReceiptToJson(
  receipt: TerminalBenchScoreLadderRunChainReceipt
): JsonObject {
  return cleanObject(receipt) as unknown as JsonObject;
}

export function parseTerminalBenchScoreLadderPlan(
  value: unknown,
  source = "Terminal-Bench score ladder plan"
): TerminalBenchScoreLadderPlan {
  const candidate = isJsonObject(value) && isJsonObject(value.ladderPlan) ? value.ladderPlan : value;
  if (!isJsonObject(candidate) || candidate.protocol !== OMEGA_TERMINAL_BENCH_SCORE_LADDER_PLAN_PROTOCOL) {
    throw new Error(`${source} is not an ${OMEGA_TERMINAL_BENCH_SCORE_LADDER_PLAN_PROTOCOL} artifact.`);
  }
  return candidate as unknown as TerminalBenchScoreLadderPlan;
}

export function summarizeTerminalBenchScoreLadderPlan(plan: TerminalBenchScoreLadderPlan): JsonObject {
  return cleanObject({
    protocol: plan.protocol,
    planId: plan.planId,
    scoreLoopPlanId: plan.scoreLoop.planId,
    decisionAction: plan.scoreLoop.decisionAction,
    attemptFeedbackBridgeHint: plan.scoreLoop.strategy?.attemptFeedbackBridgeHint,
    attemptFeedbackBridgeHintEnv: plan.scoreLoop.strategy?.attemptFeedbackBridgeHintEnv,
    ladderAction: plan.decision.action,
    status: plan.decision.status,
    selectedRungId: plan.decision.selectedRungId,
    inferredCompletedRungId: plan.decision.inferredCompletedRungId,
    broadenAllowed: plan.decision.broadenAllowed,
    blockers: plan.decision.blockers.length,
    metric: plan.current.metric,
    metricAvailable: plan.current.metricAvailable,
    latestScore: plan.current.latestScore,
    latestPassAt5: plan.current.latestPassAt5,
    attemptStrategyDistinctCount: plan.current.attemptStrategyDistinctCount,
    attemptStrategyMissingTrials: plan.current.attemptStrategyMissingTrials,
    attemptStrategyPassAt5Tasks: plan.current.attemptStrategyPassAt5Tasks,
    attemptStrategyDiversePassAt5Tasks: plan.current.attemptStrategyDiversePassAt5Tasks,
    attemptStrategyCollapsedPassAt5Tasks: plan.current.attemptStrategyCollapsedPassAt5Tasks,
    observedTrialCount: plan.current.observedTrialCount,
    nextCommand: plan.commands.officialPlan ?? plan.commands.repairDispatch ?? plan.commands.scoreLoopNext,
    uiDeferred: plan.firstMilestone.uiDeferred,
    summary: plan.summary
  }) as unknown as JsonObject;
}

export function terminalBenchScoreLadderRungs(): readonly TerminalBenchScoreLadderRung[] {
  return [
    {
      id: "smoke-1",
      rank: 1,
      title: "One-task official Harbor smoke",
      runPresetId: "public-subset",
      gatePresetId: "local-smoke",
      expectedRunKind: "public-subset",
      nTasks: 1,
      nAttempts: 1,
      nConcurrent: 1,
      expectedTrials: 1,
      leaderboardCompatible: false,
      passAt5Required: false,
      broadeningGate: [
        "official-run receipt exists",
        "official import produced redacted evidence",
        "bridge verification passed for every trial",
        "zero integrity violations"
      ]
    },
    {
      id: "public-5",
      rank: 2,
      title: "Five-task public subset pass@5",
      runPresetId: "public-subset",
      gatePresetId: "public-subset",
      expectedRunKind: "public-subset",
      nTasks: 5,
      nAttempts: 5,
      nConcurrent: 1,
      expectedTrials: 25,
      leaderboardCompatible: false,
      passAt5Required: true,
      broadeningGate: [
        "pass@5 is available",
        "bridge verification passed for every trial",
        "no repair queue remains",
        "score-loop recommends broadening"
      ]
    },
    {
      id: "public-20",
      rank: 3,
      title: "Twenty-task public subset pass@5",
      runPresetId: "public-subset",
      gatePresetId: "public-subset",
      expectedRunKind: "public-subset",
      nTasks: 20,
      nAttempts: 5,
      nConcurrent: 2,
      expectedTrials: 100,
      leaderboardCompatible: false,
      passAt5Required: true,
      broadeningGate: [
        "pass@5 trend is non-regressing",
        "controller/runtime failures are zero",
        "retry fail-closed blockers are zero",
        "score-loop recommends broadening"
      ]
    },
    {
      id: "public-40",
      rank: 4,
      title: "Forty-task public subset pass@5",
      runPresetId: "public-subset",
      gatePresetId: "public-subset",
      expectedRunKind: "public-subset",
      nTasks: 40,
      nAttempts: 5,
      nConcurrent: 4,
      expectedTrials: 200,
      leaderboardCompatible: false,
      passAt5Required: true,
      broadeningGate: [
        "pass@5 is near the top-5 threshold",
        "proof and integrity gates are clean",
        "cost/time receipts are acceptable",
        "score-loop recommends full leaderboard run"
      ]
    },
    {
      id: "full-pass5",
      rank: 5,
      title: "Full leaderboard-compatible pass@5",
      runPresetId: "leaderboard-top5",
      gatePresetId: "leaderboard-top5",
      expectedRunKind: "leaderboard",
      nAttempts: 5,
      nConcurrent: 8,
      leaderboardCompatible: true,
      passAt5Required: true,
      broadeningGate: [
        "full run uses no task filters",
        "pass@5 meets the top-5 target",
        "bridge verification and executed-command proof pass for every trial",
        "submission package dry-run is clean"
      ]
    }
  ];
}

interface ScoreLadderCommandInput {
  readonly action: TerminalBenchScoreLadderAction;
  readonly selectedRung?: TerminalBenchScoreLadderRung;
  readonly scoreLoop: TerminalBenchScoreLoopPlan;
  readonly scoreLoopPath?: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly envFile?: string;
  readonly omegaCliPath?: string;
  readonly outputRoot: string;
  readonly runIdPrefix: string;
  readonly targetScore: number;
  readonly runnerLauncher?: string;
  readonly harborPackage?: string;
  readonly bridgeControlAgentKwargs?: readonly string[];
  readonly harborExecutable?: string;
}

function scoreLadderCommands(input: ScoreLadderCommandInput): TerminalBenchScoreLadderCommandSet {
  const repairCommands = input.scoreLoop.commands.repairCommands ?? [];
  const omegaCliArg = input.omegaCliPath !== undefined ? ` --omega-cli ${shellQuote(input.omegaCliPath)}` : "";
  if (input.action === "repair-before-broadening") {
    return cleanObject({
      scoreLoopNext: input.scoreLoopPath !== undefined
        ? `omega bench score-loop-next ${shellQuote(input.scoreLoopPath)} --check --json`
        : undefined,
      scoreLoopRunChain: input.scoreLoopPath !== undefined
        ? `omega bench score-loop-run-chain ${shellQuote(input.scoreLoopPath)} --out ${shellQuote(path.join(input.outputRoot, "score-loop-run-chain.receipt.json"))}${input.envFile !== undefined ? ` --runner-env-file ${shellQuote(input.envFile)}` : ""}${omegaCliArg} --json`
        : undefined,
      repairDispatch: input.scoreLoop.commands.scoreLoopDispatch,
      repairCommands
    }) as unknown as TerminalBenchScoreLadderCommandSet;
  }
  if (input.action === "submission-dry-run" || input.action === "complete") {
    return cleanObject({
      scoreLoopNext: input.scoreLoopPath !== undefined
        ? `omega bench score-loop-next ${shellQuote(input.scoreLoopPath)} --check --json`
        : undefined,
      repairCommands
    }) as unknown as TerminalBenchScoreLadderCommandSet;
  }
  const rung = input.selectedRung;
  if (rung === undefined) {
    return { repairCommands };
  }
  const runId = `${safeId(input.runIdPrefix)}-${rung.id}`;
  const runRoot = path.join(input.outputRoot, rung.id);
  const manifestPath = path.join(runRoot, `${runId}.manifest.json`);
  const preflightPath = path.join(runRoot, `${runId}.official-preflight.json`);
  const runDir = path.join(runRoot, runId);
  const receiptPath = path.join(runRoot, `${runId}.official-run.receipt.json`);
  const evidencePath = path.join(runRoot, `${runId}.official-evidence.json`);
  const feedbackPath = path.join(runRoot, `${runId}.official-failure-feedback.json`);
  const gatePath = path.join(runRoot, `${runId}.official-gate.json`);
  const dashboardPath = path.join(runRoot, `${runId}.dashboard.json`);
  const scoreLoopPath = path.join(runRoot, `${runId}.score-loop.json`);
  const harborArg = input.harborExecutable !== undefined ? ` --harbor ${shellQuote(input.harborExecutable)}` : "";
  const runnerLauncherArg = input.runnerLauncher !== undefined && input.runnerLauncher !== "direct"
    ? ` --runner-launcher ${shellQuote(input.runnerLauncher)}`
    : "";
  const harborPackageArg = input.harborPackage !== undefined && input.harborPackage !== "harbor"
    ? ` --harbor-package ${shellQuote(input.harborPackage)}`
    : "";
  const bridgeControlAgentKwargArgs = (input.bridgeControlAgentKwargs ?? [])
    .filter(isOmegaBridgeControlAgentKwarg)
    .map((entry) => ` --agent-kwarg ${shellQuote(entry)}`)
    .join("");
  const nTasksArg = rung.nTasks !== undefined ? ` --n-tasks ${rung.nTasks}` : "";
  const envFileArg = input.envFile !== undefined ? ` --runner-env-file ${shellQuote(input.envFile)}` : "";
  const attemptFeedbackPath = scoreLadderAttemptFeedbackPath(input.scoreLoop);
  const attemptFeedbackArg = attemptFeedbackPath !== undefined
    ? ` --omega-attempt-feedback ${shellQuote(attemptFeedbackPath)}`
    : "";
  return {
    ...(input.scoreLoop.commands.attemptFeedback !== undefined ? { attemptFeedback: input.scoreLoop.commands.attemptFeedback } : {}),
    officialPlan: `omega bench official-plan --omega-agent --model ${shellQuote(input.model)} --omega-api-key-env ${shellQuote(input.apiKeyEnv)}${attemptFeedbackArg} --preset ${shellQuote(rung.runPresetId)}${runnerLauncherArg}${harborPackageArg}${bridgeControlAgentKwargArgs} --run-id ${shellQuote(runId)} --output-path ${shellQuote(runRoot)}${nTasksArg} --n-attempts ${rung.nAttempts} --n-concurrent ${rung.nConcurrent}${harborArg} --out ${shellQuote(manifestPath)} --json`,
    officialPreflight: `omega bench schedule-preflight --schedule-id ${shellQuote(`${safeId(runId)}-preflight`)} --preset ${shellQuote(rung.runPresetId)} --omega-agent --model ${shellQuote(input.model)} --omega-api-key-env ${shellQuote(input.apiKeyEnv)}${runnerLauncherArg}${harborPackageArg}${bridgeControlAgentKwargArgs} --run-id ${shellQuote(runId)} --output-dir ${shellQuote(runRoot)}${nTasksArg} --n-attempts ${rung.nAttempts} --n-concurrent ${rung.nConcurrent}${harborArg} --force --allow-not-due${envFileArg} --out ${shellQuote(preflightPath)} --json`,
    officialRun: `omega bench official-run --manifest ${shellQuote(manifestPath)} --run-dir ${shellQuote(runDir)} --receipt-out ${shellQuote(receiptPath)} --import --evidence-out ${shellQuote(evidencePath)} --feedback-out ${shellQuote(feedbackPath)}${envFileArg} --json`,
    officialGate: `omega bench official-gate ${shellQuote(evidencePath)} --preset ${shellQuote(rung.gatePresetId)} --require-bridge-verification${rung.leaderboardCompatible ? " --require-bridge-executed-command" : ""} --out ${shellQuote(gatePath)} --json`,
    dashboard: `omega bench dashboard --official-evidence ${shellQuote(evidencePath)} --gate-result ${shellQuote(gatePath)} --out ${shellQuote(dashboardPath)} --json`,
    scoreLoop: `omega bench score-loop --official-evidence ${shellQuote(evidencePath)} --official-feedback ${shellQuote(feedbackPath)} --preset leaderboard-top5 --target-score ${input.targetScore}${envFileArg}${omegaCliArg} --out ${shellQuote(scoreLoopPath)} --json`,
    repairCommands
  };
}

function scoreLadderBridgeControlAgentKwargs(plan: TerminalBenchScoreLoopPlan): readonly string[] {
  return uniqueStrings([
    ...commandValues(plan.commands.officialPlan, "--agent-kwarg"),
    ...commandValues(plan.commands.officialPlan, "--ak"),
    ...commandValues(plan.commands.officialPreflight, "--agent-kwarg"),
    ...commandValues(plan.commands.officialPreflight, "--ak")
  ].filter(isOmegaBridgeControlAgentKwarg));
}

function isOmegaBridgeControlAgentKwarg(entry: string): boolean {
  return [
    "omega_code_worker_attempt_timeout_ms",
    "omega_code_worker_process_retry_count",
    "omega_timeout_recovery_max_turns",
    "omega_timeout_recovery_attempt_timeout_ms",
    "omega_verification_retry_attempt_timeout_ms",
    "omega_max_turns",
    "omega_bridge_timeout_sec",
    "omega_verification_retry_count",
    "omega_verification_retry_max_turns"
  ].includes(agentKwargKey(entry));
}

function agentKwargKey(entry: string): string {
  return entry.split("=", 1)[0]?.trim() ?? "";
}

function scoreLadderRunnerLauncher(plan: TerminalBenchScoreLoopPlan): string | undefined {
  return commandValue(plan.commands.officialPlan, "--runner-launcher") ??
    commandValue(plan.commands.officialPlan, "--launcher") ??
    commandValue(plan.commands.officialPreflight, "--runner-launcher") ??
    commandValue(plan.commands.officialPreflight, "--launcher");
}

function scoreLadderHarborPackage(plan: TerminalBenchScoreLoopPlan): string | undefined {
  return commandValue(plan.commands.officialPlan, "--harbor-package") ??
    commandValue(plan.commands.officialPreflight, "--harbor-package");
}

function scoreLadderAttemptFeedbackPath(plan: TerminalBenchScoreLoopPlan): string | undefined {
  const activeAttemptFeedbackPath = metadataString(plan.metadata, "activeAttemptFeedbackPath");
  if (activeAttemptFeedbackPath !== undefined) {
    return activeAttemptFeedbackPath;
  }
  const metadataAttemptFeedbackPath = metadataString(plan.metadata, "attemptFeedbackPath");
  const ignoredAttemptFeedbackPath = metadataString(plan.metadata, "ignoredAttemptFeedbackPath");
  if (metadataAttemptFeedbackPath !== undefined && metadataAttemptFeedbackPath !== ignoredAttemptFeedbackPath) {
    return metadataAttemptFeedbackPath;
  }
  return commandValue(plan.commands.officialPlan, "--omega-attempt-feedback") ??
    commandValue(plan.commands.officialPlan, "--attempt-feedback") ??
    commandValue(plan.commands.attemptFeedback, "--out");
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function broadeningBlockers(plan: TerminalBenchScoreLoopPlan): string[] {
  if (plan.runs.count === 0) {
    return [];
  }
  const blockers: string[] = [];
  if (plan.latest.integrityViolations > 0 || plan.taskFocus.integrityViolationTaskIds.length > 0) {
    blockers.push("latest evidence has integrity violations");
  }
  if (plan.latest.bridgeVerificationFailed > 0 || plan.latest.bridgeVerificationMissing > 0) {
    blockers.push("latest evidence has failed or missing bridge-verification proof");
  }
  if (plan.latest.bridgeExecutedCommandFailed > 0 || plan.latest.bridgeExecutedCommandMissing > 0) {
    blockers.push("latest evidence has failed or missing executed-command proof");
  }
  if (plan.taskFocus.bridgeProcessFailureTaskIds.length > 0) {
    blockers.push(`${plan.taskFocus.bridgeProcessFailureTaskIds.length} bridge process failure task(s) remain`);
  }
  if (plan.taskFocus.unfinishedTrajectoryTaskIds.length > 0) {
    blockers.push(`${plan.taskFocus.unfinishedTrajectoryTaskIds.length} unfinished trajectory task(s) remain`);
  }
  if (plan.taskFocus.proofGapTaskIds.length > 0) {
    blockers.push(`${plan.taskFocus.proofGapTaskIds.length} proof gap task(s) remain`);
  }
  if (plan.taskFocus.generatedArtifactStubTaskIds.length > 0 || plan.latest.generatedArtifactStubs > 0) {
    blockers.push("latest evidence contains generated artifact stub signals");
  }
  if (plan.taskFocus.retryFailClosedTaskIds.length > 0 ||
    plan.taskFocus.retryExhaustedTaskIds.length > 0 ||
    plan.taskFocus.retryIntegrityBlockedTaskIds.length > 0 ||
    plan.taskFocus.retryZeroBudgetBlockedTaskIds.length > 0) {
    blockers.push("bridge retry policy failed closed");
  }
  if ((plan.repairQueue ?? []).length > 0) {
    blockers.push(`${(plan.repairQueue ?? []).length} score-loop repair task(s) remain`);
  }
  return uniqueStrings([...blockers, ...plan.decision.blockers.filter((blocker) => /integrity|bridge|proof|repair|retry|trajectory|stub/i.test(blocker))]);
}

function scoreLadderAction(
  plan: TerminalBenchScoreLoopPlan,
  blockers: readonly string[],
  selectedRung: TerminalBenchScoreLadderRung | undefined
): TerminalBenchScoreLadderAction {
  if (blockers.length > 0) {
    return "repair-before-broadening";
  }
  if (plan.decision.action === "submission-dry-run") {
    return plan.decision.latestScoreMeetsTarget ? "complete" : "submission-dry-run";
  }
  return selectedRung === undefined ? "complete" : "run-ladder-rung";
}

function scoreLadderStatus(action: TerminalBenchScoreLadderAction): TerminalBenchScoreLadderStatus {
  if (action === "repair-before-broadening") {
    return "blocked";
  }
  if (action === "complete") {
    return "complete";
  }
  return "ready";
}

function inferCompletedRung(
  plan: TerminalBenchScoreLoopPlan,
  ladder: readonly TerminalBenchScoreLadderRung[],
  blockers: readonly string[]
): TerminalBenchScoreLadderRung | undefined {
  if (plan.runs.count === 0 || plan.latest.totalTrials < 1) {
    return undefined;
  }
  return [...ladder]
    .reverse()
    .find((rung) => rungMatchesLatestRunShape(plan, rung) && rungCompletionSatisfied(plan, rung, blockers));
}

function nextRung(
  plan: TerminalBenchScoreLoopPlan,
  inferredCompletedRung: TerminalBenchScoreLadderRung | undefined,
  ladder: readonly TerminalBenchScoreLadderRung[]
): TerminalBenchScoreLadderRung | undefined {
  if (plan.runs.count === 0) {
    return ladder[0];
  }
  if (inferredCompletedRung === undefined) {
    return currentIncompleteRung(plan, ladder);
  }
  return ladder.find((rung) => rung.rank === inferredCompletedRung.rank + 1);
}

function rungMatchesLatestRunShape(
  plan: TerminalBenchScoreLoopPlan,
  rung: TerminalBenchScoreLadderRung
): boolean {
  if (plan.latest.runKind !== rung.expectedRunKind) {
    return false;
  }
  if (rung.expectedTrials !== undefined && plan.latest.totalTrials < rung.expectedTrials) {
    return false;
  }
  return true;
}

function rungCompletionSatisfied(
  plan: TerminalBenchScoreLoopPlan,
  rung: TerminalBenchScoreLadderRung,
  blockers: readonly string[]
): boolean {
  return rungCompletionBlockers(plan, rung, blockers).length === 0;
}

function rungCompletionBlockers(
  plan: TerminalBenchScoreLoopPlan,
  rung: TerminalBenchScoreLadderRung,
  blockers: readonly string[]
): readonly string[] {
  const completionBlockers: string[] = [...blockers];
  if (plan.decision.latestProofPosture !== "clean") {
    completionBlockers.push(`latest proof posture is ${plan.decision.latestProofPosture ?? "unknown"}`);
  }
  if (rung.passAt5Required) {
    if (!passAt5Available(plan)) {
      completionBlockers.push("latest run does not expose pass@5");
    } else {
      completionBlockers.push(...passAt5PortfolioBlockers(plan, rung));
    }
  }
  if (rung.id === "full-pass5") {
    if (!plan.decision.readyForSubmissionDryRun) {
      completionBlockers.push("latest leaderboard run is not ready for submission dry-run");
    }
    if (!plan.decision.latestScoreMeetsTarget) {
      completionBlockers.push("latest leaderboard pass@5 is below the target");
    }
  } else if (rung.passAt5Required && !(plan.decision.readyForBroaderRun || plan.decision.action === "broaden-public-subset")) {
    completionBlockers.push("score-loop has not selected broadening for this pass@5 rung");
  }
  return uniqueStrings(completionBlockers);
}

function currentIncompleteRung(
  plan: TerminalBenchScoreLoopPlan,
  ladder: readonly TerminalBenchScoreLadderRung[]
): TerminalBenchScoreLadderRung | undefined {
  if (plan.runs.count === 0 || plan.latest.totalTrials < 1) {
    return ladder[0];
  }
  if (plan.latest.runKind === "leaderboard") {
    return ladder.find((rung) => rung.id === "full-pass5");
  }
  const shapedRung = [...ladder]
    .reverse()
    .find((rung) => rung.expectedRunKind === plan.latest.runKind && (
      rung.expectedTrials === undefined || plan.latest.totalTrials >= rung.expectedTrials
    ));
  if (shapedRung !== undefined) {
    return shapedRung;
  }
  return ladder.find((rung) =>
    rung.expectedRunKind === (plan.latest.runKind ?? "public-subset") &&
    (rung.expectedTrials ?? Number.POSITIVE_INFINITY) > plan.latest.totalTrials
  ) ?? ladder[0];
}

function passAt5Available(plan: TerminalBenchScoreLoopPlan): boolean {
  const passAt5 = plan.latest.passAtK["5"];
  return plan.scoring.metricAvailable && typeof passAt5 === "number" && Number.isFinite(passAt5);
}

function passAt5PortfolioBlockers(
  plan: TerminalBenchScoreLoopPlan,
  rung: TerminalBenchScoreLadderRung
): readonly string[] {
  if (!passAt5PortfolioShape(plan)) {
    return [];
  }
  const blockers: string[] = [];
  const passAt5Tasks = plan.latest.attemptStrategyPassAt5Tasks ?? 0;
  const collapsedTasks = plan.latest.attemptStrategyCollapsedPassAt5Tasks ?? 0;
  const missingTrials = plan.latest.attemptStrategyMissingTrials ?? 0;
  const expectedTasks = expectedPassAt5TaskCount(plan, rung);
  if (passAt5Tasks < 1) {
    blockers.push("latest pass@5 run is missing attempt-strategy diversity proof");
  }
  if (expectedTasks !== undefined && passAt5Tasks > 0 && passAt5Tasks < expectedTasks) {
    blockers.push(`latest pass@5 attempt-strategy proof covers ${passAt5Tasks} of ${expectedTasks} expected task${expectedTasks === 1 ? "" : "s"}`);
  }
  if (collapsedTasks > 0) {
    blockers.push(`latest pass@5 attempt-strategy diversity collapsed for ${collapsedTasks} task${collapsedTasks === 1 ? "" : "s"}`);
  }
  if (passAt5Tasks > 0 && missingTrials > 0) {
    blockers.push(`latest pass@5 attempt-strategy metadata is missing for ${missingTrials} trial${missingTrials === 1 ? "" : "s"}`);
  }
  return blockers;
}

function passAt5PortfolioShape(plan: TerminalBenchScoreLoopPlan): boolean {
  return passAt5Available(plan) && plan.latest.totalTrials >= 5;
}

function expectedPassAt5TaskCount(
  plan: TerminalBenchScoreLoopPlan,
  rung: TerminalBenchScoreLadderRung
): number | undefined {
  if (!rung.passAt5Required) {
    return undefined;
  }
  if (rung.nTasks !== undefined) {
    return rung.nTasks;
  }
  if (rung.nAttempts > 0 && plan.latest.totalTrials >= rung.nAttempts) {
    return Math.floor(plan.latest.totalTrials / rung.nAttempts);
  }
  return undefined;
}

function decisionReason(
  plan: TerminalBenchScoreLoopPlan,
  action: TerminalBenchScoreLadderAction,
  blockers: readonly string[],
  selectedRung: TerminalBenchScoreLadderRung | undefined
): string {
  if (action === "repair-before-broadening") {
    return `Do not broaden Terminal-Bench budget yet; ${blockers.length} blocker${blockers.length === 1 ? "" : "s"} must clear first.`;
  }
  if (action === "complete") {
    return "The score-loop is at the full pass@5 submission-dry-run stage for the no-UI top-5 milestone.";
  }
  if (action === "submission-dry-run") {
    return "The score-loop selected submission dry-run; materialize and inspect the leaderboard package before claiming the milestone.";
  }
  if (selectedRung !== undefined) {
    return `Run the next earned Terminal-Bench ladder rung: ${selectedRung.id} (${selectedRung.title}).`;
  }
  return `Follow the score-loop decision ${plan.decision.action}.`;
}

function scoreLadderRecommendations(
  plan: TerminalBenchScoreLoopPlan,
  action: TerminalBenchScoreLadderAction,
  selectedRung: TerminalBenchScoreLadderRung | undefined,
  blockers: readonly string[]
): readonly string[] {
  if (action === "repair-before-broadening") {
    return uniqueStrings([
      "Dispatch the score-loop repair queue before spending broader public-subset or leaderboard budget.",
      ...plan.decision.recommendations
    ]);
  }
  if (selectedRung !== undefined) {
    return [
      `Run ${selectedRung.id}, then regenerate official gate, dashboard, and score-loop artifacts before choosing the next rung.`,
      "Keep UI work deferred until the no-UI ladder repeatedly produces clean evidence."
    ];
  }
  return uniqueStrings([
    ...plan.decision.recommendations,
    ...(blockers.length === 0 ? ["Prepare submission dry-run evidence and compare against the current top-5 target."] : [])
  ]);
}

function scoreLadderNextActions(
  plan: TerminalBenchScoreLoopPlan,
  action: TerminalBenchScoreLadderAction,
  selectedRung: TerminalBenchScoreLadderRung | undefined,
  blockers: readonly string[]
): readonly string[] {
  if (action === "repair-before-broadening") {
    return uniqueStrings([
      "Run the repair/dispatch command from this ladder plan.",
      "Regenerate score-loop evidence after repair and rerun score-ladder-plan.",
      ...plan.nextActions
    ]);
  }
  if (selectedRung !== undefined) {
    return [
      `Execute the ${selectedRung.id} official-run command chain.`,
      "Import evidence, run the gate, update the dashboard, and regenerate score-loop.",
      "Only broaden again when the next score-ladder-plan has no blockers."
    ];
  }
  return uniqueStrings([
    "Run the score-loop selected submission dry-run command.",
    ...plan.nextActions,
    ...blockers
  ]);
}

function scoreLadderSummary(
  action: TerminalBenchScoreLadderAction,
  status: TerminalBenchScoreLadderStatus,
  selectedRung: TerminalBenchScoreLadderRung | undefined,
  blockers: readonly string[],
  plan: TerminalBenchScoreLoopPlan
): string {
  if (action === "run-ladder-rung" && selectedRung !== undefined) {
    return `Terminal-Bench top-5 ladder is ${status}: next rung ${selectedRung.id}, ${scoreLadderMetricSummary(plan)}.`;
  }
  if (action === "repair-before-broadening") {
    return `Terminal-Bench top-5 ladder is blocked by ${blockers.length} issue${blockers.length === 1 ? "" : "s"}; repair before broadening.`;
  }
  return `Terminal-Bench top-5 ladder is ${status}; score-loop action is ${plan.decision.action}.`;
}

function scoreLadderMetricSummary(plan: TerminalBenchScoreLoopPlan): string {
  if (!plan.scoring.metricAvailable) {
    return `latest ${plan.target.metric} unavailable`;
  }
  return `latest ${plan.target.metric}=${plan.scoring.latestScore.toFixed(4)}`;
}

function scoreLadderRunChainStatus(options: {
  readonly requiredActionPassed: boolean;
  readonly executionMode: TerminalBenchScoreLoopRunNextExecutionMode;
  readonly executed: boolean;
  readonly steps: readonly TerminalBenchScoreLadderRunChainStep[];
}): TerminalBenchScoreLoopRunNextStatus {
  const requiredSteps = options.steps.filter((step) => step.required);
  if (!options.requiredActionPassed || requiredSteps.length === 0 || requiredSteps.some((step) => step.status === "blocked")) {
    return "blocked";
  }
  if (!options.executed || options.executionMode === "dry-run") {
    return "ready";
  }
  return requiredSteps.some((step) => step.status === "failed" || step.status === "skipped") ? "failed" : "passed";
}

function scoreLadderRunChainOutputDigest(value: string): TerminalBenchScoreLoopRunNextOutputDigest {
  return {
    byteCount: Buffer.byteLength(value, "utf8"),
    sha256: createHash("sha256").update(value).digest("hex"),
    stored: false
  };
}

function commandValue(command: string | undefined, flag: string): string | undefined {
  if (command === undefined) {
    return undefined;
  }
  const tokens = splitShellLikeCommand(command);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === flag) {
      const value = tokens[index + 1];
      return value !== undefined && value.trim().length > 0 ? value : undefined;
    }
    if (token.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1);
      return value.trim().length > 0 ? value : undefined;
    }
  }
  return undefined;
}

function commandValues(command: string | undefined, flag: string): string[] {
  if (command === undefined) {
    return [];
  }
  const tokens = splitShellLikeCommand(command);
  const values: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === flag) {
      const value = tokens[index + 1];
      if (value !== undefined && value.trim().length > 0) {
        values.push(value);
      }
      continue;
    }
    if (token.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1);
      if (value.trim().length > 0) {
        values.push(value);
      }
    }
  }
  return values;
}

function splitShellLikeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
        continue;
      }
      if (char === "\\" && quote === "\"" && index + 1 < command.length) {
        current += command[index + 1]!;
        index += 1;
        continue;
      }
      current += char;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (char === "\\" && index + 1 < command.length) {
      current += command[index + 1]!;
      index += 1;
      continue;
    }
    current += char;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function safeId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "omega-tbench-ladder";
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    output.push(normalized);
  }
  return output;
}

function cleanObject<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as T;
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, cleanObject(item)])
    ) as T;
  }
  return value;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key] as JsonValue)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
