import { createHash, pbkdf2Sync } from "node:crypto";
import { nowIso, type JsonObject, type JsonValue } from "@omega/core";
import type {
  TerminalBenchScoreLoopDecisionAction,
  TerminalBenchScoreLoopPlan
} from "./score-loop.js";

export const OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_PLAN_PROTOCOL =
  "omega-terminal-bench-top5-priority-plan/v0" as const;
export const OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_RUN_NEXT_RECEIPT_PROTOCOL =
  "omega-terminal-bench-top5-priority-run-next/v0" as const;

export type TerminalBenchTop5PriorityModule =
  | "official-harness-parity"
  | "bridge-runtime-reliability"
  | "verification-proof-quality"
  | "execution-completion-controller"
  | "asset-grounded-implementation"
  | "repair-lane-throughput"
  | "pass5-strategy-loop"
  | "failure-memory-learning"
  | "submission-readiness";

export type TerminalBenchTop5PriorityUrgency = "critical" | "high" | "medium" | "low";

export interface TerminalBenchTop5PriorityItem {
  readonly rank: number;
  readonly id: string;
  readonly module: TerminalBenchTop5PriorityModule;
  readonly title: string;
  readonly urgency: TerminalBenchTop5PriorityUrgency;
  readonly priorityScore: number;
  readonly reason: string;
  readonly blockerCount: number;
  readonly evidenceRefs: readonly string[];
  readonly recommendedCommands: readonly string[];
  readonly exitEvidence: readonly string[];
  readonly nonGoals: readonly string[];
}

export interface TerminalBenchTop5PriorityPlan {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_PLAN_PROTOCOL;
  readonly planId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly scoreLoop: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
    readonly decisionAction: TerminalBenchScoreLoopDecisionAction;
    readonly decisionCommandAvailable: boolean;
  };
  readonly target: {
    readonly presetId: string;
    readonly metric: string;
    readonly requiredScore?: number;
    readonly latestScore: number;
    readonly bestScore: number;
    readonly gapToRequired?: number;
    readonly metricAvailable: boolean;
  };
  readonly firstMilestone: {
    readonly id: "terminal-bench-top5-no-ui";
    readonly summary: string;
    readonly uiDeferred: true;
  };
  readonly priorities: readonly TerminalBenchTop5PriorityItem[];
  readonly selectedPriority?: TerminalBenchTop5PriorityItem;
  readonly nextCommand?: string;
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

export type TerminalBenchTop5PriorityRunNextExecutionMode = "dry-run" | "execute";
export type TerminalBenchTop5PriorityRunNextStatus = "ready" | "blocked" | "passed" | "failed";

export interface TerminalBenchTop5PriorityRunNextOutputDigest {
  readonly byteCount: number;
  readonly sha256: string;
  readonly stored: false;
}

export interface TerminalBenchTop5PriorityRunNextReceipt {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_RUN_NEXT_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly priorityPlan: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
  };
  readonly scoreLoop: {
    readonly planId: string;
    readonly fingerprint: string;
    readonly path?: string;
    readonly decisionAction: TerminalBenchScoreLoopDecisionAction;
  };
  readonly selectedPriority: {
    readonly id?: string;
    readonly module?: TerminalBenchTop5PriorityModule;
    readonly rank?: number;
    readonly urgency?: TerminalBenchTop5PriorityUrgency;
    readonly priorityScore?: number;
    readonly requiredModule?: string;
    readonly requiredModulePassed: boolean;
    readonly requiredPriorityId?: string;
    readonly requiredPriorityIdPassed: boolean;
  };
  readonly command: {
    readonly command?: string;
    readonly commandAvailable: boolean;
    readonly commandRecommended: boolean;
    readonly executable?: string;
    readonly argv?: readonly string[];
    readonly argc: number;
  };
  readonly execution: {
    readonly mode: TerminalBenchTop5PriorityRunNextExecutionMode;
    readonly executed: boolean;
    readonly status: TerminalBenchTop5PriorityRunNextStatus;
    readonly cwd?: string;
    readonly startedAt?: string;
    readonly endedAt?: string;
    readonly durationMs?: number;
    readonly exitCode?: number;
    readonly signal?: string;
    readonly stdout?: TerminalBenchTop5PriorityRunNextOutputDigest;
    readonly stderr?: TerminalBenchTop5PriorityRunNextOutputDigest;
  };
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly rawOutputStored: false;
    readonly promotionAllowed: false;
    readonly antiLeakNotes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export interface CreateTerminalBenchTop5PriorityPlanOptions {
  readonly scoreLoopPlan: TerminalBenchScoreLoopPlan;
  readonly scoreLoopPath?: string;
  readonly maxItems?: number;
  readonly createdAt?: string;
  readonly planId?: string;
  readonly metadata?: JsonObject;
}

export interface CreateTerminalBenchTop5PriorityRunNextReceiptOptions {
  readonly priorityPlan: TerminalBenchTop5PriorityPlan;
  readonly priorityPlanPath?: string;
  readonly requiredModule?: string;
  readonly requiredModulePassed: boolean;
  readonly requiredPriorityId?: string;
  readonly requiredPriorityIdPassed: boolean;
  readonly commandAvailable: boolean;
  readonly commandRecommended: boolean;
  readonly command?: string;
  readonly executable?: string;
  readonly argv?: readonly string[];
  readonly executionMode: TerminalBenchTop5PriorityRunNextExecutionMode;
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

export function createTerminalBenchTop5PriorityPlan(
  options: CreateTerminalBenchTop5PriorityPlanOptions
): TerminalBenchTop5PriorityPlan {
  const createdAt = options.createdAt ?? nowIso();
  const scoreLoop = options.scoreLoopPlan;
  const priorities = rankTop5PriorityItems(top5PriorityCandidates(scoreLoop), options.maxItems);
  const selectedPriority = priorities[0];
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_PLAN_PROTOCOL,
    createdAt,
    scoreLoop: cleanObject({
      planId: scoreLoop.planId,
      fingerprint: scoreLoop.fingerprint,
      path: options.scoreLoopPath,
      decisionAction: scoreLoop.decision.action,
      decisionCommandAvailable: scoreLoop.commands.decisionCommand !== undefined
    }),
    target: cleanObject({
      presetId: scoreLoop.target.presetId,
      metric: scoreLoop.target.metric,
      requiredScore: scoreLoop.target.requiredScore,
      latestScore: scoreLoop.scoring.latestScore,
      bestScore: scoreLoop.scoring.bestScore,
      gapToRequired: scoreLoop.scoring.gapToRequired,
      metricAvailable: scoreLoop.scoring.metricAvailable
    }),
    firstMilestone: {
      id: "terminal-bench-top5-no-ui",
      summary: "Ship a no-UI Omega Terminal-Bench prototype that repeatedly runs, imports, repairs, reruns, compares, and climbs toward top-5 pass@5 evidence.",
      uiDeferred: true
    },
    priorities,
    selectedPriority,
    nextCommand: selectedPriority?.recommendedCommands[0],
    nextActions: uniqueStrings([
      ...(selectedPriority !== undefined
        ? [`Work ${selectedPriority.module} first: ${selectedPriority.reason}`]
        : []),
      ...scoreLoop.nextActions
    ]),
    integrity: {
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Priority plans derive from redacted score-loop evidence and do not import task instructions, raw terminal logs, or solution files.",
        "Use this plan to rank implementation modules for the no-UI Terminal-Bench milestone, not to promote benchmark-private memories globally.",
        "UI/UX work remains deferred unless it preserves an already-working no-UI benchmark artifact."
      ]
    },
    summary: top5PrioritySummary(scoreLoop, selectedPriority),
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    planId: options.planId ?? `tb-top5-priority-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchTop5PriorityPlan;
}

export function terminalBenchTop5PriorityPlanToJson(plan: TerminalBenchTop5PriorityPlan): JsonObject {
  return cleanObject(plan) as unknown as JsonObject;
}

export function createTerminalBenchTop5PriorityRunNextReceipt(
  options: CreateTerminalBenchTop5PriorityRunNextReceiptOptions
): TerminalBenchTop5PriorityRunNextReceipt {
  const createdAt = options.createdAt ?? nowIso();
  const selected = options.priorityPlan.selectedPriority;
  const status = top5PriorityRunNextStatus(options);
  const shape = cleanObject({
    protocol: OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_RUN_NEXT_RECEIPT_PROTOCOL,
    createdAt,
    priorityPlan: cleanObject({
      planId: options.priorityPlan.planId,
      fingerprint: options.priorityPlan.fingerprint,
      path: options.priorityPlanPath
    }),
    scoreLoop: cleanObject({
      planId: options.priorityPlan.scoreLoop.planId,
      fingerprint: options.priorityPlan.scoreLoop.fingerprint,
      path: options.priorityPlan.scoreLoop.path,
      decisionAction: options.priorityPlan.scoreLoop.decisionAction
    }),
    selectedPriority: cleanObject({
      id: selected?.id,
      module: selected?.module,
      rank: selected?.rank,
      urgency: selected?.urgency,
      priorityScore: selected?.priorityScore,
      requiredModule: options.requiredModule,
      requiredModulePassed: options.requiredModulePassed,
      requiredPriorityId: options.requiredPriorityId,
      requiredPriorityIdPassed: options.requiredPriorityIdPassed
    }),
    command: cleanObject({
      command: options.command,
      commandAvailable: options.commandAvailable,
      commandRecommended: options.commandRecommended,
      executable: options.executable,
      argv: options.argv,
      argc: options.argv?.length ?? 0
    }),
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
      stdout: options.stdout !== undefined ? top5PriorityRunNextOutputDigest(options.stdout) : undefined,
      stderr: options.stderr !== undefined ? top5PriorityRunNextOutputDigest(options.stderr) : undefined
    }),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Top-5 priority run-next receipts store command argv and output hashes, not raw child stdout or stderr.",
        "Controller execution authority comes from the top-5 priority plan's selected nextCommand.",
        "Use this receipt to prove the active no-UI Terminal-Bench module handoff was followed before claiming readiness."
      ]
    },
    metadata: options.metadata
  });
  const fingerprint = stableFingerprint(shape as unknown as JsonValue);
  return cleanObject({
    ...shape,
    receiptId: options.receiptId ?? `tb-top5-priority-run-next-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as TerminalBenchTop5PriorityRunNextReceipt;
}

export function terminalBenchTop5PriorityRunNextReceiptToJson(
  receipt: TerminalBenchTop5PriorityRunNextReceipt
): JsonObject {
  return cleanObject(receipt) as unknown as JsonObject;
}

export function parseTerminalBenchTop5PriorityPlan(
  value: unknown,
  source = "Terminal-Bench top-5 priority plan"
): TerminalBenchTop5PriorityPlan {
  const candidate = isJsonObject(value) && isJsonObject(value.priorityPlan) ? value.priorityPlan : value;
  if (!isJsonObject(candidate) || candidate.protocol !== OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_PLAN_PROTOCOL) {
    throw new Error(`${source} is not an ${OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_PLAN_PROTOCOL} artifact.`);
  }
  return candidate as unknown as TerminalBenchTop5PriorityPlan;
}

export function parseTerminalBenchTop5PriorityRunNextReceipt(
  value: unknown,
  source = "Terminal-Bench top-5 priority run-next receipt"
): TerminalBenchTop5PriorityRunNextReceipt {
  const candidate = isJsonObject(value) && isJsonObject(value.receipt) ? value.receipt : value;
  if (!isJsonObject(candidate) || candidate.protocol !== OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_RUN_NEXT_RECEIPT_PROTOCOL) {
    throw new Error(`${source} is not an ${OMEGA_TERMINAL_BENCH_TOP5_PRIORITY_RUN_NEXT_RECEIPT_PROTOCOL} artifact.`);
  }
  return candidate as unknown as TerminalBenchTop5PriorityRunNextReceipt;
}

export function summarizeTerminalBenchTop5PriorityPlan(plan: TerminalBenchTop5PriorityPlan): JsonObject {
  return cleanObject({
    protocol: plan.protocol,
    planId: plan.planId,
    scoreLoopPlanId: plan.scoreLoop.planId,
    decisionAction: plan.scoreLoop.decisionAction,
    target: plan.target,
    selectedModule: plan.selectedPriority?.module,
    selectedUrgency: plan.selectedPriority?.urgency,
    selectedPriorityScore: plan.selectedPriority?.priorityScore,
    selectedReason: plan.selectedPriority?.reason,
    nextCommand: plan.nextCommand,
    priorityCount: plan.priorities.length,
    priorities: plan.priorities.map((item) => ({
      rank: item.rank,
      module: item.module,
      urgency: item.urgency,
      priorityScore: item.priorityScore,
      blockerCount: item.blockerCount
    })),
    uiDeferred: plan.firstMilestone.uiDeferred,
    summary: plan.summary
  }) as unknown as JsonObject;
}

interface Top5PriorityCandidate {
  readonly module: TerminalBenchTop5PriorityModule;
  readonly title: string;
  readonly score: number;
  readonly blockerCount: number;
  readonly reason: string;
  readonly evidenceRefs: readonly string[];
  readonly recommendedCommands: readonly string[];
  readonly exitEvidence: readonly string[];
  readonly nonGoals: readonly string[];
}

function top5PriorityCandidates(plan: TerminalBenchScoreLoopPlan): readonly Top5PriorityCandidate[] {
  const repairQueueCount = plan.repairQueue?.length ?? 0;
  const metricMissing = !plan.scoring.metricAvailable;
  const bridgeProcessRetries = plan.latest.bridgeProgressProcessRetries ?? 0;
  const bridgeRuntimeHardBlockers = plan.taskFocus.bridgeProcessFailureTaskIds.length +
    plan.latest.bridgeVerificationFailed +
    plan.latest.bridgeVerificationMissing;
  const bridgeRuntimeBlockers = bridgeRuntimeHardBlockers + bridgeProcessRetries;
  const proofBlockers = plan.taskFocus.proofGapTaskIds.length +
    plan.latest.bridgeExecutedCommandMissing +
    plan.latest.bridgeExecutedCommandFailed +
    plan.latest.bridgeVerificationMissing +
    plan.latest.bridgeVerificationFailed;
  const retryFailClosed = plan.taskFocus.retryFailClosedTaskIds.length;
  const completionBlockers = plan.taskFocus.unfinishedTrajectoryTaskIds.length;
  const assetGroundingGapTaskIds = plan.taskFocus.assetGroundingGapTaskIds ?? [];
  const assetGroundingMissingTrials = assetGroundingGapTaskIds.length;
  const assetBlockers = plan.taskFocus.generatedArtifactStubTaskIds.length + assetGroundingMissingTrials;
  const integrityBlockers = plan.taskFocus.integrityViolationTaskIds.length;
  const unresolvedBlockers = plan.taskFocus.unresolvedTaskIds.length + plan.taskFocus.recurrentUnresolvedTaskIds.length + plan.taskFocus.regressedTaskIds.length;
  const scoreGap = plan.scoring.gapToRequired ?? 0;
  const cleanButBelowTarget = plan.decision.latestProofPosture === "clean" &&
    plan.scoring.metricAvailable &&
    (plan.decision.latestScoreMeetsTarget === false || scoreGap > 0);
  const pass5PortfolioBlockers = pass5PortfolioPriorityBlockers(plan);
  const pass5PortfolioBlocked = pass5PortfolioBlockers.length > 0;
  const bridgeRuntimeReason = bridgeRuntimeHardBlockers > 0 && bridgeProcessRetries > 0
    ? `${bridgeRuntimeHardBlockers} bridge runtime/proof failure signal${bridgeRuntimeHardBlockers === 1 ? "" : "s"} and ${bridgeProcessRetries} process retry signal${bridgeProcessRetries === 1 ? "" : "s"} must be fixed before pass@5 strategy tuning is meaningful.`
    : bridgeRuntimeHardBlockers > 0
      ? `${bridgeRuntimeHardBlockers} bridge runtime/proof failure signal${bridgeRuntimeHardBlockers === 1 ? "" : "s"} must be fixed before pass@5 strategy tuning is meaningful.`
      : `${bridgeProcessRetries} bridge process retry signal${bridgeProcessRetries === 1 ? "" : "s"} show provider or native-worker instability; stabilize the controller before wider pass@5 spend.`;
  const scoreLoopRef = `omega://terminal-bench/score-loop/${plan.planId}`;

  return [
    priorityCandidate({
      module: "official-harness-parity",
      title: "Official Harness And Evidence Parity",
      score: highest([
        plan.runs.count === 0 ? 100 : 0,
        plan.decision.action === "start-official-run" ? 96 : 0,
        metricMissing ? 86 : 0,
        plan.decision.action === "broaden-public-subset" ? 78 : 0,
        plan.decision.action === "rerun-feedback" ? 72 : 0
      ]),
      blockerCount: (plan.runs.count === 0 ? 1 : 0) + (metricMissing ? 1 : 0),
      reason: plan.runs.count === 0
        ? "No official evidence exists yet; the first milestone needs a real Harbor-compatible run/import loop before broader modules matter."
        : metricMissing
          ? `The target metric ${plan.target.metric} is missing; rerun with enough official attempts or select an available metric before claiming progress.`
          : "The controller selected another official-harness transition before repair or submission work.",
      evidenceRefs: [scoreLoopRef],
      recommendedCommands: commandList([
        plan.commands.officialPlan,
        plan.commands.officialPreflight,
        plan.commands.officialRun,
        plan.commands.officialImport,
        plan.commands.officialGate,
        plan.commands.dashboard
      ]),
      exitEvidence: [
        "leaderboard-compatible or public-subset official evidence is imported",
        `${plan.target.metric} is available in the score-loop history`,
        "official gate and dashboard artifacts are regenerated"
      ],
      nonGoals: [
        "do not optimize UI before official-run evidence exists",
        "do not claim top-5 from local repair accuracy"
      ]
    }),
    priorityCandidate({
      module: "bridge-runtime-reliability",
      title: "Omega Bridge Runtime Reliability",
      score: bridgeRuntimeBlockers > 0
        ? boundedScore((bridgeRuntimeHardBlockers > 0 ? 76 : 74) + bridgeRuntimeHardBlockers * 6 + bridgeProcessRetries * 4)
        : 0,
      blockerCount: bridgeRuntimeBlockers,
      reason: bridgeRuntimeReason,
      evidenceRefs: taskEvidenceRefs(scoreLoopRef, plan.taskFocus.bridgeProcessFailureTaskIds),
      recommendedCommands: commandList([
        plan.commands.scoreLoopDispatch,
        plan.commands.decisionCommand,
        ...plan.commands.repairCommands
      ]),
      exitEvidence: [
        "bridge process failures are zero in imported official evidence",
        "bridge progress process retry count is zero or explicitly accepted as transient",
        "code-worker sidecar refs and bridge-verification packets are present for every trial",
        "score-loop repair-cycle compare does not regress"
      ],
      nonGoals: [
        "do not rewrite benchmark tasks to mask bridge startup or credential failures",
        "do not store raw runner logs in durable learning memory"
      ]
    }),
    priorityCandidate({
      module: "verification-proof-quality",
      title: "Verifier And Proof Quality",
      score: proofBlockers + retryFailClosed > 0 ? boundedScore(72 + proofBlockers * 5 + retryFailClosed * 8) : 0,
      blockerCount: proofBlockers + retryFailClosed,
      reason: `Proof gaps, executed-command mismatches, or fail-closed retries are blocking release-grade score evidence.`,
      evidenceRefs: taskEvidenceRefs(scoreLoopRef, [
        ...plan.taskFocus.proofGapTaskIds,
        ...plan.taskFocus.retryFailClosedTaskIds
      ]),
      recommendedCommands: commandList([
        plan.commands.scoreLoopDispatch,
        plan.commands.decisionCommand,
        ...plan.commands.repairCommands
      ]),
      exitEvidence: [
        "bridge verification passed count covers every official trial",
        "executed verification command proof matched every trial",
        "retry policy has zero exhausted, integrity-blocked, or zero-budget blocked trials"
      ],
      nonGoals: [
        "do not accept generic proof text such as ok or tests passed",
        "do not broaden benchmark budget while proof gaps remain"
      ]
    }),
    priorityCandidate({
      module: "execution-completion-controller",
      title: "Execution Completion Controller",
      score: completionBlockers > 0 ? boundedScore(88 + completionBlockers * 4) : 0,
      blockerCount: completionBlockers,
      reason: `${completionBlockers} unfinished trajectory signal${completionBlockers === 1 ? "" : "s"} show the agent stopped with future intent instead of executing the verifier path.`,
      evidenceRefs: taskEvidenceRefs(scoreLoopRef, plan.taskFocus.unfinishedTrajectoryTaskIds),
      recommendedCommands: commandList([
        plan.commands.scoreLoopDispatch,
        plan.commands.decisionCommand,
        ...plan.commands.repairCommands
      ]),
      exitEvidence: [
        "future-intent final-answer count is zero",
        "repair workers execute the next concrete command instead of returning action plans",
        "bridge proof is emitted only after an executed verifier command"
      ],
      nonGoals: [
        "do not add planning-only retries",
        "do not end benchmark attempts with TODOs or next-step summaries"
      ]
    }),
    priorityCandidate({
      module: "asset-grounded-implementation",
      title: "Asset-Grounded Implementation",
      score: assetBlockers > 0 ? boundedScore(86 + assetBlockers * 5) : 0,
      blockerCount: assetBlockers,
      reason: assetGroundingMissingTrials > 0 && plan.taskFocus.generatedArtifactStubTaskIds.length > 0
        ? `${plan.taskFocus.generatedArtifactStubTaskIds.length} generated-artifact stub signal${plan.taskFocus.generatedArtifactStubTaskIds.length === 1 ? "" : "s"} and ${assetGroundingMissingTrials} discovered-asset grounding miss${assetGroundingMissingTrials === 1 ? "" : "es"} indicate fake or simplified task behavior that independent verification should reject.`
        : assetGroundingMissingTrials > 0
          ? `${assetGroundingMissingTrials} discovered-asset grounding miss${assetGroundingMissingTrials === 1 ? "" : "es"} show the verifier proof did not name required supplied model/data assets.`
          : `${assetBlockers} generated-artifact stub signal${assetBlockers === 1 ? "" : "s"} indicate fake or simplified task behavior that independent verification should reject.`,
      evidenceRefs: taskEvidenceRefs(scoreLoopRef, [
        ...plan.taskFocus.generatedArtifactStubTaskIds,
        ...assetGroundingGapTaskIds
      ]),
      recommendedCommands: commandList([
        plan.commands.scoreLoopDispatch,
        plan.commands.decisionCommand,
        ...plan.commands.repairCommands
      ]),
      exitEvidence: [
        "generated-artifact stub signals are zero",
        "discovered asset grounding missing trial count is zero",
        "asset-verifier or spec-audit strategy is active when supplied model/data assets exist",
        "verification proves real supplied-asset behavior"
      ],
      nonGoals: [
        "do not replace real model/data behavior with toy fallbacks",
        "do not mutate supplied read-only assets"
      ]
    }),
    priorityCandidate({
      module: "repair-lane-throughput",
      title: "Repair Lane Throughput",
      score: repairQueueCount > 0 || plan.decision.action === "repair"
        ? boundedScore(82 + repairQueueCount * 3 + integrityBlockers * 6 + unresolvedBlockers * 2)
        : 0,
      blockerCount: repairQueueCount + integrityBlockers + unresolvedBlockers,
      reason: `${repairQueueCount} repair item${repairQueueCount === 1 ? "" : "s"} remain; dispatch, evaluate, rerun, and compare before broader benchmark spend.`,
      evidenceRefs: taskEvidenceRefs(scoreLoopRef, (plan.repairQueue ?? []).map((item) => item.taskId)),
      recommendedCommands: commandList([
        plan.commands.scoreLoopDispatch,
        plan.commands.decisionCommand,
        ...plan.commands.repairCommands.slice(0, 3)
      ]),
      exitEvidence: [
        "score-loop dispatch plan is materialized",
        "worker-pool eval and repair-chain receipts exist",
        "post-repair official evidence is imported and compared against the previous score loop"
      ],
      nonGoals: [
        "do not open repair workers when the score-loop decision is not repair",
        "do not promote task-private fixes into global memory"
      ]
    }),
    priorityCandidate({
      module: "pass5-strategy-loop",
      title: "Pass@5 Strategy Loop",
      score: pass5PortfolioBlocked
        ? boundedScore(90 + pass5PortfolioBlockers.length * 3)
        : !metricMissing && (plan.decision.action === "rerun-feedback" || cleanButBelowTarget || plan.decision.action === "broaden-public-subset")
          ? boundedScore(78 + Math.ceil(scoreGap * 100))
          : 0,
      blockerCount: (cleanButBelowTarget ? 1 : 0) + pass5PortfolioBlockers.length,
      reason: pass5PortfolioBlocked
        ? `Pass@5 portfolio proof is blocking promotion: ${pass5PortfolioBlockers.join("; ")}.`
        : cleanButBelowTarget
          ? `Evidence is clean but below the ${plan.target.metric} target; improve attempt diversity and feedback-ranked reruns.`
          : "The controller selected a feedback-ranked or broader run transition.",
      evidenceRefs: [scoreLoopRef],
      recommendedCommands: commandList([
        plan.commands.attemptFeedback,
        plan.commands.decisionCommand,
        plan.commands.officialPlan,
        plan.commands.officialPreflight,
        plan.commands.officialRun,
        plan.commands.officialImport,
        plan.commands.officialGate,
        plan.commands.dashboard
      ]),
      exitEvidence: [
        "attempt-feedback artifact is tied to latest official evidence",
        "five-attempt run uses a diverse strategy portfolio",
        "score-loop attempt-strategy collapsed task count is zero",
        "score-loop attempt-strategy missing trial count is zero",
        "new score loop shows improved pass@5 or explains regression"
      ],
      nonGoals: [
        "do not rerun stale failure feedback against a newer evidence import",
        "do not treat one-attempt smoke accuracy as pass@5 evidence",
        "do not broaden from a scalar pass@5 score when attempt strategies collapsed"
      ]
    }),
    priorityCandidate({
      module: "failure-memory-learning",
      title: "Benchmark-Private Failure Memory",
      score: plan.history.count >= 2 && (repairQueueCount > 0 || plan.taskFocus.recurrentUnresolvedTaskIds.length > 0)
        ? boundedScore(56 + plan.taskFocus.recurrentUnresolvedTaskIds.length * 6 + repairQueueCount)
        : 0,
      blockerCount: plan.taskFocus.recurrentUnresolvedTaskIds.length,
      reason: "Repeated failures should become reviewed procedural lessons and strategy weights without leaking task-private content.",
      evidenceRefs: taskEvidenceRefs(scoreLoopRef, plan.taskFocus.recurrentUnresolvedTaskIds),
      recommendedCommands: commandList([
        plan.commands.attemptFeedback,
        plan.commands.scoreLoopDispatch
      ]),
      exitEvidence: [
        "failure learning stays benchmark-private and review-gated",
        "strategy feedback points to latest evidence ids",
        "memory promotion remains disabled for task-private content"
      ],
      nonGoals: [
        "do not train or promote exact task instructions or solutions",
        "do not start model-weight learning before the benchmark factory is stable"
      ]
    }),
    priorityCandidate({
      module: "submission-readiness",
      title: "Submission Dry Run Readiness",
      score: plan.decision.action === "submission-dry-run" || plan.decision.readyForSubmissionDryRun ? 100 : 0,
      blockerCount: plan.decision.readyForSubmissionDryRun ? 0 : plan.decision.blockers.length,
      reason: "Clean target-hit leaderboard-compatible evidence can move to package validation instead of more repair.",
      evidenceRefs: [scoreLoopRef],
      recommendedCommands: commandList([
        plan.commands.submissionPackage,
        plan.commands.decisionCommand
      ]),
      exitEvidence: [
        "submission package validates required artifacts",
        "bridge verification and executed-command proof are complete",
        "transport plan remains dry-run until the official process is open"
      ],
      nonGoals: [
        "do not submit from public-subset or non-leaderboard-compatible evidence",
        "do not bypass package validation because a score is high"
      ]
    })
  ].filter((item) => item.score > 0);
}

function priorityCandidate(input: Omit<Top5PriorityCandidate, "recommendedCommands" | "evidenceRefs"> & {
  readonly recommendedCommands: readonly (string | undefined)[];
  readonly evidenceRefs: readonly string[];
}): Top5PriorityCandidate {
  return {
    ...input,
    score: boundedScore(input.score),
    evidenceRefs: uniqueStrings(input.evidenceRefs),
    recommendedCommands: commandList(input.recommendedCommands)
  };
}

function rankTop5PriorityItems(
  candidates: readonly Top5PriorityCandidate[],
  maxItems: number | undefined
): readonly TerminalBenchTop5PriorityItem[] {
  const boundedMax = maxItems === undefined ? Number.POSITIVE_INFINITY : positiveInteger(maxItems, "maxItems");
  return candidates
    .slice()
    .sort((left, right) => right.score - left.score || right.blockerCount - left.blockerCount || left.module.localeCompare(right.module))
    .slice(0, boundedMax)
    .map((candidate, index) => ({
      rank: index + 1,
      id: `tb-top5-priority-${index + 1}-${candidate.module}`,
      module: candidate.module,
      title: candidate.title,
      urgency: urgencyForScore(candidate.score),
      priorityScore: candidate.score,
      reason: candidate.reason,
      blockerCount: candidate.blockerCount,
      evidenceRefs: candidate.evidenceRefs,
      recommendedCommands: candidate.recommendedCommands,
      exitEvidence: candidate.exitEvidence,
      nonGoals: candidate.nonGoals
    }));
}

function top5PrioritySummary(
  plan: TerminalBenchScoreLoopPlan,
  selected: TerminalBenchTop5PriorityItem | undefined
): string {
  if (selected === undefined) {
    return `No Terminal-Bench top-5 priority is active for ${plan.planId}; keep monitoring score-loop evidence.`;
  }
  return `First milestone remains no-UI Terminal-Bench top-5. Work ${selected.module} first (${selected.urgency}, score ${selected.priorityScore}) because ${selected.reason}`;
}

function urgencyForScore(score: number): TerminalBenchTop5PriorityUrgency {
  if (score >= 90) {
    return "critical";
  }
  if (score >= 75) {
    return "high";
  }
  if (score >= 50) {
    return "medium";
  }
  return "low";
}

function top5PriorityRunNextStatus(
  options: CreateTerminalBenchTop5PriorityRunNextReceiptOptions
): TerminalBenchTop5PriorityRunNextStatus {
  if (!options.requiredModulePassed || !options.requiredPriorityIdPassed || !options.commandAvailable || !options.commandRecommended) {
    return "blocked";
  }
  if (!options.executed || options.executionMode === "dry-run") {
    return "ready";
  }
  return options.exitCode === 0 ? "passed" : "failed";
}

function top5PriorityRunNextOutputDigest(value: string): TerminalBenchTop5PriorityRunNextOutputDigest {
  return {
    byteCount: Buffer.byteLength(value, "utf8"),
    sha256: createHash("sha256").update(value).digest("hex"),
    stored: false
  };
}

function pass5PortfolioPriorityBlockers(plan: TerminalBenchScoreLoopPlan): readonly string[] {
  const decisionBlockers = plan.decision.blockers.filter((blocker) => /attempt-strategy/.test(blocker));
  const passAt5Tasks = plan.latest.attemptStrategyPassAt5Tasks ?? 0;
  const collapsedTasks = plan.latest.attemptStrategyCollapsedPassAt5Tasks ?? 0;
  const missingTrials = plan.latest.attemptStrategyMissingTrials ?? 0;
  const distinctStrategies = plan.latest.attemptStrategyDistinctCount ?? 0;
  const hasTelemetry = decisionBlockers.length > 0 ||
    passAt5Tasks > 0 ||
    collapsedTasks > 0 ||
    missingTrials > 0 ||
    distinctStrategies > 0;
  if (!hasTelemetry) {
    return [];
  }
  const blockers: string[] = [...decisionBlockers];
  if (plan.target.metric === "pass@5" && plan.scoring.metricAvailable && plan.latest.totalTrials >= 5 && passAt5Tasks < 1) {
    blockers.push("latest pass@5 run is missing attempt-strategy diversity proof");
  }
  if (collapsedTasks > 0) {
    blockers.push(`latest pass@5 attempt-strategy diversity collapsed for ${collapsedTasks} task${collapsedTasks === 1 ? "" : "s"}`);
  }
  if (passAt5Tasks > 0 && missingTrials > 0) {
    blockers.push(`latest pass@5 attempt-strategy metadata is missing for ${missingTrials} trial${missingTrials === 1 ? "" : "s"}`);
  }
  return uniqueStrings(blockers);
}

function taskEvidenceRefs(scoreLoopRef: string, taskIds: readonly string[]): readonly string[] {
  return uniqueStrings([
    scoreLoopRef,
    ...taskIds.slice(0, 20).map((taskId) => `${scoreLoopRef}/tasks/${safeId(taskId)}`)
  ]);
}

function commandList(values: readonly (string | undefined)[]): readonly string[] {
  return uniqueStrings(values.filter((value): value is string => typeof value === "string" && value.trim().length > 0));
}

function highest(values: readonly number[]): number {
  return Math.max(0, ...values);
}

function boundedScore(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Terminal-Bench top-5 priority ${label} must be a positive integer.`);
  }
  return value;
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

function safeId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "item";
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
  return pbkdf2Sync(
    stableStringify(value),
    "omega:top5-priority-fingerprint:v1",
    4_096,
    32,
    "sha256"
  ).toString("hex");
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
