import { spawn } from "./own-programs.js";
import { requestsHelp } from "./cli-command-help.js";
import { createHash, pbkdf2Sync, randomUUID } from "node:crypto";
import { readFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createTerminalBenchAttemptStrategyFeedback,
  createTerminalBenchOfficialFailureFeedback,
  createTerminalBenchScoreLoopRunNextReceipt,
  createTerminalBenchScoreLoopRunChainReceipt,
  createTerminalBenchScoreLoopPlan,
  createTerminalBenchScoreLoopDispatchPlan,
  createTerminalBenchScoreLadderPlan,
  createTerminalBenchScoreLadderRunChainReceipt,
  createTerminalBenchTop5PriorityPlan,
  createTerminalBenchTop5PriorityRunNextReceipt,
  createTerminalBenchDashboard,
  FileTerminalBenchRepairCheckpointStore,
  FileTerminalBenchWorkspaceSnapshotStore,
  listTerminalBenchPolicyPresets,
  parseTerminalBenchOfficialFailureFeedback,
  parseTerminalBenchHarborRepairProof,
  parseTerminalBenchScoreLadderPlan,
  parseTerminalBenchScoreLoopPlan,
  parseTerminalBenchTop5PriorityPlan,
  summarizeTerminalBenchTop5PriorityPlan,
  summarizeTerminalBenchScoreLadderPlan,
  summarizeTerminalBenchScoreLoopPlan,
  summarizeTerminalBenchAttemptStrategyFeedback,
  summarizeTerminalBenchOfficialFailureFeedback,
  terminalBenchAttemptFeedbackMatchesOfficialEvidence,
  terminalBenchScoreLoopRunNextStrategySnapshot,
  terminalBenchScoreLoopRunNextReceiptToJson,
  terminalBenchScoreLoopRunChainReceiptToJson,
  terminalBenchScoreLoopDispatchPlanToJson,
  terminalBenchScoreLadderPlanToJson,
  terminalBenchScoreLadderRunChainReceiptToJson,
  terminalBenchScoreLoopPlanToJson,
  terminalBenchTop5PriorityPlanToJson,
  terminalBenchTop5PriorityRunNextReceiptToJson,
  terminalBenchAttemptStrategyFeedbackToJson,
  terminalBenchAttemptStrategyIdsEnv,
  terminalBenchAttemptStrategyIdsFromFeedback,
  terminalBenchDashboardToJson,
  terminalBenchOfficialFailureFeedbackToJson,
  terminalBenchPolicyPresetToJson,
  type TerminalBenchScoreLoopCommandSet,
  type TerminalBenchScoreLadderPlan,
  type TerminalBenchScoreLadderRunChainStepStatus,
  type TerminalBenchScoreLoopPlan,
  type TerminalBenchScoreLoopRunChainStepStatus,
  type TerminalBenchAttemptStrategyFeedback,
  type TerminalBenchFailureCategory,
  type TerminalBenchOfficialFailureFeedback,
  type TerminalBenchOfficialRunEvidence
} from "@omega/bench";
import {
  isOmegaWorkerPatchCapture,
  isOmegaWorkerPatchPolicyEval,
  parseOmegaDelegatedWorkDispatchPlan,
  summarizeOmegaDelegatedWorkDispatchPlan,
  type JsonObject,
  type OmegaDelegatedWorkDispatchPlan,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaWorkerPatchCapture,
  type OmegaWorkerPatchPolicyEval
} from "@omega/core";
import {
  parseOfficialEvidence,
  parseOfficialGateOrEvalResult
} from "./bench-official-command.js";
import {
  withTerminalBenchRepairRunStore,
  withTerminalBenchScheduledRunRecordStore
} from "./bench-run-stores.js";
import { scheduledRunRecordStatusFromArg } from "./bench-schedule-command.js";
import { userNodeCommand } from "@omega/studio";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";

const DEFAULT_OMEGA_TERMINAL_BENCH_MODEL = "futureagi/omega-terminal";
const DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV = "OMEGA_MODEL_API_KEY";

const SCORE_LOOP_DISPATCH_VALUE_FLAGS = [
  "--score-loop",
  "--score-loop-plan",
  "--plan",
  "--worker",
  "--worker-id",
  "--to",
  "--max-items",
  "--out",
  "--mailbox-store",
  "--delegated-work-store",
  "--store",
  "--plan-id",
  "--session-id",
  "--record-id",
  "--dispatch-plan-record-id",
  "--dispatch-record-id",
  "--worker-pool-id",
  "--pool-id",
  "--worker-pool-receipt-id",
  "--pool-receipt-id",
  "--worker-pool-record-id",
  "--model",
  "--api-key-env",
  "--omega-api-key-env",
  "--sandbox-root",
  "--worker-pool-eval-out",
  "--pool-eval-out",
  "--eval-out",
  "--worker-pool-optimization-profile-id",
  "--team-optimization-profile-id",
  "--optimization-profile-id",
  "--worker-pool-optimization-record-id",
  "--team-optimization-record-id",
  "--optimization-record-id",
  "--memory-store",
  "--team-optimization-memory-store",
  "--team-memory-store",
  "--team-optimization-agent-id",
  "--agent-id",
  "--team-optimization-memory",
  "--dispatch-policy-memory",
  "--reuse-team-optimization-memory",
  "--runner-env-file",
  "--omega-cli"
] as const;

const SCORE_LOOP_NEXT_VALUE_FLAGS = [
  "--score-loop",
  "--score-loop-plan",
  "--plan",
  "--require-decision-action",
  "--require-action"
] as const;

const SCORE_LOOP_RUN_NEXT_VALUE_FLAGS = [
  ...SCORE_LOOP_NEXT_VALUE_FLAGS,
  "--out",
  "--receipt-out",
  "--cwd",
  "--omega-cli"
] as const;

const SCORE_LOOP_RUN_CHAIN_VALUE_FLAGS = [
  ...SCORE_LOOP_RUN_NEXT_VALUE_FLAGS,
  "--max-steps",
  "--runner-env-file"
] as const;

const SCORE_LOOP_CYCLE_VALUE_FLAGS = [
  ...SCORE_LOOP_RUN_CHAIN_VALUE_FLAGS,
  "--chain-receipt-out",
  "--run-chain-receipt-out",
  "--next-score-loop-out",
  "--cycle-run-receipt-out",
  "--cycle-out",
  "--cycle-plan-out",
  "--plan-out",
  "--preset",
  "--metric",
  "--target-score",
  "--required-score"
] as const;

const SCORE_LOOP_REPAIR_CHAIN_VALUE_FLAGS = [
  "--dispatch-plan",
  "--plan",
  "--score-loop",
  "--score-loop-plan",
  "--out",
  "--receipt-out",
  "--cwd",
  "--max-steps",
  "--mailbox-store",
  "--delegated-work-store",
  "--store",
  "--model",
  "--api-key-env",
  "--omega-api-key-env",
  "--sandbox-root",
  "--worker-pool-eval-out",
  "--pool-eval-out",
  "--eval-out",
  "--memory-store",
  "--team-optimization-memory-store",
  "--team-memory-store",
  "--team-optimization-agent-id",
  "--agent-id",
  "--runner-env-file",
  "--omega-cli"
] as const;

const SCORE_LOOP_REPAIR_CYCLE_VALUE_FLAGS = [
  "--repair-chain-receipt",
  "--repair-receipt",
  "--receipt",
  "--score-loop",
  "--score-loop-plan",
  "--plan",
  "--out",
  "--receipt-out",
  "--cwd",
  "--runner-env-file",
  "--delegated-work-store",
  "--store",
  "--next-score-loop-out",
  "--omega-cli"
] as const;

const SCORE_LOOP_REPAIR_CYCLE_COMPARE_VALUE_FLAGS = [
  "--repair-cycle-run-receipt",
  "--repair-cycle-receipt",
  "--receipt",
  "--previous-score-loop",
  "--before-score-loop",
  "--score-loop",
  "--score-loop-plan",
  "--plan",
  "--next-score-loop",
  "--after-score-loop",
  "--out",
  "--receipt-out",
  "--target-score",
  "--required-score"
] as const;

const TOP5_PRIORITY_PLAN_VALUE_FLAGS = [
  "--score-loop",
  "--score-loop-plan",
  "--plan",
  "--out",
  "--priority-out",
  "--max-items",
  "--plan-id"
] as const;

const TOP5_PRIORITY_RUN_NEXT_VALUE_FLAGS = [
  "--priority-plan",
  "--top5-priority-plan",
  "--plan",
  "--require-module",
  "--required-module",
  "--require-priority-id",
  "--required-priority-id",
  "--out",
  "--receipt-out",
  "--cwd",
  "--omega-cli"
] as const;

const SCORE_LADDER_PLAN_VALUE_FLAGS = [
  "--score-loop",
  "--score-loop-plan",
  "--plan",
  "--out",
  "--ladder-out",
  "--model",
  "--api-key-env",
  "--omega-api-key-env",
  "--runner-env-file",
  "--omega-cli",
  "--output-root",
  "--output-dir",
  "--run-id-prefix",
  "--target-score",
  "--required-score",
  "--harbor",
  "--harbor-executable",
  "--plan-id"
] as const;

const SCORE_LADDER_RUN_CHAIN_VALUE_FLAGS = [
  "--score-ladder",
  "--ladder-plan",
  "--plan",
  "--require-ladder-action",
  "--require-action",
  "--out",
  "--receipt-out",
  "--cwd",
  "--max-steps",
  "--runner-env-file",
  "--omega-cli"
] as const;

const SCORE_LADDER_CYCLE_VALUE_FLAGS = [
  ...SCORE_LADDER_RUN_CHAIN_VALUE_FLAGS,
  "--chain-receipt-out",
  "--run-chain-receipt-out",
  "--cycle-run-receipt-out",
  "--next-ladder-out",
  "--next-score-ladder-out",
  "--ladder-out",
  "--model",
  "--api-key-env",
  "--omega-api-key-env",
  "--output-root",
  "--output-dir",
  "--run-id-prefix",
  "--target-score",
  "--required-score",
  "--harbor",
  "--harbor-executable"
] as const;

export async function benchPolicyPresetsCommand(args: string[]): Promise<number> {
  const presets = listTerminalBenchPolicyPresets();
  if (hasFlag(args, "--json")) {
    writeJson({
      count: presets.length,
      presets: presets.map(terminalBenchPolicyPresetToJson)
    });
    return 0;
  }

  process.stdout.write(
    [
      "Terminal-Bench policy presets:",
      "",
      ...presets.map((preset) => `- ${preset.id}: ${preset.name} (${preset.scope}) minAccuracy=${preset.officialGate.minAccuracy ?? 1}`)
    ].join("\n") + "\n"
  );
  return 0;
}

export async function benchPolicyPresetCommand(args: string[]): Promise<number> {
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--id"]);
  if (!id) {
    throw new Error("Usage: omega bench policy-preset <presetId> [--json]");
  }
  const preset = listTerminalBenchPolicyPresets().find((candidate) => candidate.id === id);
  if (preset === undefined) {
    throw new Error(`Unsupported Terminal-Bench policy preset: ${id}`);
  }

  if (hasFlag(args, "--json")) {
    writeJson({ preset: terminalBenchPolicyPresetToJson(preset) });
    return 0;
  }

  process.stdout.write(
    [
      `Preset: ${preset.id}`,
      `Name: ${preset.name}`,
      `Scope: ${preset.scope}`,
      `Release gate: ${preset.releaseGateRecommended ? "recommended" : "optional"}`,
      `Description: ${preset.description}`,
      "",
      "Run defaults:",
      ...Object.entries(preset.officialRun).map(([key, value]) => `- ${key}: ${JSON.stringify(value)}`),
      "",
      "Gate thresholds:",
      ...Object.entries(preset.officialGate).map(([key, value]) => `- ${key}: ${JSON.stringify(value)}`),
      "",
      "Evidence requirements:",
      ...preset.evidenceRequirements.map((requirement) => `- ${requirement}`),
      "",
      "Anti-leak notes:",
      ...preset.antiLeakNotes.map((note) => `- ${note}`)
    ].join("\n") + "\n"
  );
  return 0;
}

export async function benchDashboardCommand(args: string[]): Promise<number> {
  const officialEvidenceFiles = valuesAfter(args, "--official-evidence").concat(valuesAfter(args, "--evidence"));
  const gateFiles = valuesAfter(args, "--gate-result").concat(valuesAfter(args, "--eval-result"));
  const harborRepairProofFiles = valuesAfter(args, "--harbor-repair-proof").concat(valuesAfter(args, "--repair-proof"));
  const officialEvidence = await Promise.all(
    officialEvidenceFiles.map(async (filePath) => parseOfficialEvidence(parseJsonOfFile(await readFile(filePath, "utf8"), filePath), filePath))
  );
  const parsedGateFiles = await Promise.all(
    gateFiles.map(async (filePath) => parseOfficialGateOrEvalResult(parseJsonOfFile(await readFile(filePath, "utf8"), filePath), filePath))
  );
  const harborRepairProofs = await Promise.all(
    harborRepairProofFiles.map(async (filePath) =>
      parseTerminalBenchHarborRepairProof(parseJsonOfFile(await readFile(filePath, "utf8"), filePath), filePath)
    )
  );
  const storePath = valueAfter(args, "--repair-store");
  const checkpointStorePath = valueAfter(args, "--checkpoint-store") ?? valueAfter(args, "--repair-checkpoint-store");
  const snapshotStorePath = valueAfter(args, "--snapshot-store") ?? valueAfter(args, "--workspace-snapshot-store");
  const scheduledRunStorePath = valueAfter(args, "--schedule-run-store") ?? valueAfter(args, "--scheduled-run-store");
  const repairRecords = storePath !== undefined ? await withTerminalBenchRepairRunStore(storePath, (store) => store.list({
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  })) : [];
  const repairCheckpoints = checkpointStorePath !== undefined ? await new FileTerminalBenchRepairCheckpointStore(checkpointStorePath).list({
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  }) : [];
  const workspaceSnapshots = snapshotStorePath !== undefined ? await new FileTerminalBenchWorkspaceSnapshotStore(snapshotStorePath).list({
    ...(valueAfter(args, "--task-id") !== undefined ? { taskId: valueAfter(args, "--task-id")! } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  }) : [];
  const scheduledRuns = scheduledRunStorePath !== undefined ? await withTerminalBenchScheduledRunRecordStore(scheduledRunStorePath, (store) => store.list({
    ...(valueAfter(args, "--schedule-id") !== undefined ? { scheduleId: valueAfter(args, "--schedule-id")! } : {}),
    ...(valueAfter(args, "--preset") !== undefined ? { presetId: valueAfter(args, "--preset")! } : {}),
    ...(valueAfter(args, "--run-id") !== undefined ? { runId: valueAfter(args, "--run-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: scheduledRunRecordStatusFromArg(valueAfter(args, "--status")!) } : {}),
    ...(hasFlag(args, "--due") ? { due: true } : {}),
    ...(hasFlag(args, "--not-due") ? { due: false } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  })) : [];
  const dashboard = createTerminalBenchDashboard({
    officialEvidence,
    officialGates: parsedGateFiles.flatMap((item) => item.kind === "gate" ? [item.gate] : []),
    officialEvalResults: parsedGateFiles.flatMap((item) => item.kind === "eval" ? [item.evalResult] : []),
    repairRecords,
    repairCheckpoints,
    workspaceSnapshots,
    scheduledRuns,
    harborRepairProofs,
    policyPresets: hasFlag(args, "--without-presets") ? [] : listTerminalBenchPolicyPresets(),
    metadata: {
      source: "omega-cli",
      command: "bench dashboard",
      officialEvidenceFiles,
      gateFiles,
      harborRepairProofFiles,
      ...(storePath !== undefined ? { repairStore: storePath } : {}),
      ...(checkpointStorePath !== undefined ? { checkpointStore: checkpointStorePath } : {}),
      ...(snapshotStorePath !== undefined ? { snapshotStore: snapshotStorePath } : {}),
      ...(scheduledRunStorePath !== undefined ? { scheduledRunStore: scheduledRunStorePath } : {})
    }
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, dashboard);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      dashboard: terminalBenchDashboardToJson(dashboard)
    });
    return 0;
  }

  process.stdout.write(
    [
      `Terminal-Bench dashboard: ${dashboard.status}`,
      `Official evidence: ${dashboard.official.evidenceCount} runs, best accuracy ${(dashboard.official.bestAccuracy * 100).toFixed(2)}%`,
      `Scoring target: ${dashboard.scoring.targetPresetId ?? "benchmark"} ${dashboard.scoring.metric}=${dashboard.scoring.bestScore.toFixed(4)} required=${dashboard.scoring.requiredScore.toFixed(4)} gap=${dashboard.scoring.gapToRequired.toFixed(4)} status=${dashboard.scoring.status}`,
      `Bridge verification: ${dashboard.official.bridgeVerification.passed} passed, ${dashboard.official.bridgeVerification.failed} failed, ${dashboard.official.bridgeVerification.missing} missing`,
      `Bridge retry policy: trials=${dashboard.official.bridgeVerification.retryPolicyTrials ?? 0} plans=${dashboard.official.bridgeVerification.retryPolicyPlanCount ?? 0} retries_used=${dashboard.official.bridgeVerification.retryPolicyRetriesUsed ?? 0} exhausted=${dashboard.official.bridgeVerification.retryPolicyExhausted ?? 0} integrity_blocked=${dashboard.official.bridgeVerification.retryPolicyIntegrityBlocked ?? 0} zero_budget=${dashboard.official.bridgeVerification.retryPolicyZeroBudgetBlocked ?? 0}`,
      `Executed verification commands: ${dashboard.official.bridgeVerification.executedCommandMatched ?? 0} matched, ${dashboard.official.bridgeVerification.executedCommandMissing ?? 0} missing, ${dashboard.official.bridgeVerification.executedCommandFailed ?? 0} failed`,
      `Gates: ${dashboard.gates.passed}/${dashboard.gates.total} passed`,
      `Repairs: ${dashboard.repairs.passed} passed, ${dashboard.repairs.failed} failed, ${dashboard.repairs.error} error`,
      `Checkpoints: ${dashboard.checkpoints.total} total, ${dashboard.checkpoints.withWorkspaceSnapshots} with snapshots`,
      `Snapshots: ${dashboard.snapshots.total} total, ${dashboard.snapshots.fileCount} files`,
      `Scheduled runs: ${dashboard.scheduledRuns.completed} completed, ${dashboard.scheduledRuns.failed} failed, ${dashboard.scheduledRuns.planned} planned, ${dashboard.scheduledRuns.skipped} skipped`,
      `Harbor repair proofs: ${dashboard.harborRepairProofs.passed}/${dashboard.harborRepairProofs.total} passed`,
      out !== undefined ? `Wrote: ${out}` : undefined,
      dashboard.reasons.length ? "" : undefined,
      dashboard.reasons.length ? "Reasons:" : undefined,
      ...dashboard.reasons.map((reason) => `- ${reason}`),
      dashboard.recommendations.length ? "" : undefined,
      dashboard.recommendations.length ? "Recommendations:" : undefined,
      ...dashboard.recommendations.map((recommendation) => `- ${recommendation}`)
    ].filter((line): line is string => line !== undefined).join("\n") + "\n"
  );
  return 0;
}

export async function benchAttemptFeedbackCommand(args: string[]): Promise<number> {
  if (requestsHelp(args)) {
    process.stdout.write("Usage: omega bench attempt-feedback (--official-evidence evidence.json | --official-feedback failure-feedback.json | --repair-store repairs.json) [--task-id task] [--delegated-work-store work.json] [--out feedback.json] [--json]\n\nRecommend attempt profiles from saved benchmark and repair evidence.\n");
    return 0;
  }
  const repairStorePath = valueAfter(args, "--repair-store");
  const taskId = valueAfter(args, "--task-id");
  const officialEvidenceFiles = valuesAfter(args, "--official-evidence").concat(valuesAfter(args, "--evidence"));
  const officialFeedbackFiles = valuesAfter(args, "--official-feedback").concat(valuesAfter(args, "--failure-feedback"));
  if (repairStorePath === undefined && officialEvidenceFiles.length === 0 && officialFeedbackFiles.length === 0) {
    throw new Error("Expected --repair-store <path>, --official-evidence <path>, or --official-feedback <path>.");
  }
  const repairRecords = repairStorePath !== undefined ? await withTerminalBenchRepairRunStore(repairStorePath, (store) => store.list({
    ...(taskId !== undefined ? { taskId } : {}),
    ...(valueAfter(args, "--branch-id") !== undefined ? { branchId: valueAfter(args, "--branch-id")! } : {}),
    ...(valueAfter(args, "--status") !== undefined ? { status: repairStatusFromArg(valueAfter(args, "--status")!) } : {}),
    ...(valueAfter(args, "--failure-category") !== undefined ? { failureCategory: repairFailureCategoryFromArg(valueAfter(args, "--failure-category")!) } : {}),
    ...optionalPositiveInt(args, "--limit", "limit")
  })) : [];
  const parsedOfficialFailureFeedbacks = await Promise.all(officialFeedbackFiles.map(async (filePath) =>
    parseTerminalBenchOfficialFailureFeedback(parseJsonOfFile(await readFile(filePath, "utf8"), filePath), filePath)
  ));
  const derivedOfficialFailureFeedbacks = await Promise.all(officialEvidenceFiles.map(async (filePath) => {
    const evidence = parseOfficialEvidence(parseJsonOfFile(await readFile(filePath, "utf8"), filePath), filePath);
    return createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: filePath,
      ...(repairStorePath !== undefined ? { repairStorePath } : {}),
      ...(valueAfter(args, "--out") !== undefined ? { feedbackOut: valueAfter(args, "--out")! } : {}),
      metadata: cleanCliJson({
        source: "omega-cli",
        command: "bench attempt-feedback",
        derivedFrom: filePath
      })
    });
  }));
  const officialFailureFeedbacks = [
    ...parsedOfficialFailureFeedbacks,
    ...derivedOfficialFailureFeedbacks
  ];
  const delegatedWorkStorePathValue = valueAfter(args, "--delegated-work-store") ?? valueAfter(args, "--store");
  const patchEvidence = delegatedWorkStorePathValue !== undefined
    ? await terminalBenchPatchEvidenceFromDelegatedWorkStore(delegatedWorkStorePathValue, taskId)
    : { patchCaptures: [], patchPolicyEvals: [] };
  const feedback = createTerminalBenchAttemptStrategyFeedback({
    ...(taskId !== undefined ? { taskId } : {}),
    officialFailureFeedbacks,
    repairRecords,
    patchCaptures: patchEvidence.patchCaptures,
    patchPolicyEvals: patchEvidence.patchPolicyEvals,
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench attempt-feedback",
      repairStorePath,
      delegatedWorkStorePath: delegatedWorkStorePathValue,
      officialEvidenceFiles,
      officialFeedbackFiles
    })
  });
  const feedbackJson = terminalBenchAttemptStrategyFeedbackToJson(feedback);
  const summary = summarizeTerminalBenchAttemptStrategyFeedback(feedback);
  const strategyIds = terminalBenchAttemptStrategyIdsFromFeedback(feedback);
  const strategyEnv = terminalBenchAttemptStrategyIdsEnv(strategyIds);
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, feedbackJson);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      ...(repairStorePath !== undefined ? { repairStore: repairStorePath } : {}),
      ...(delegatedWorkStorePathValue !== undefined ? { delegatedWorkStore: delegatedWorkStorePathValue } : {}),
      officialFailureFeedbacks: officialFailureFeedbacks.map(terminalBenchOfficialFailureFeedbackToJson),
      officialFailureFeedbackSummaries: officialFailureFeedbacks.map(summarizeTerminalBenchOfficialFailureFeedback),
      feedback: feedbackJson,
      summary,
      strategyIds,
      strategyEnv
    });
    return 0;
  }

  process.stdout.write([
    `Terminal-Bench attempt feedback: ${feedback.feedbackId}`,
    ...(taskId !== undefined ? [`Task: ${taskId}`] : []),
    ...(repairStorePath !== undefined ? [`Repair store: ${repairStorePath}`] : []),
    ...(officialEvidenceFiles.length > 0 ? [`Official evidence: ${officialEvidenceFiles.join(", ")}`] : []),
    ...(officialFeedbackFiles.length > 0 ? [`Official failure feedback: ${officialFeedbackFiles.join(", ")}`] : []),
    ...(delegatedWorkStorePathValue !== undefined ? [`Delegated-work store: ${delegatedWorkStorePathValue}`] : []),
    `Official failure feedbacks: ${feedback.metrics.officialFailureFeedbacks}`,
    `Unresolved official trials: ${feedback.metrics.unresolvedOfficialTrials}`,
    `Repair runs: ${feedback.metrics.repairRuns}`,
    `Patch captures: ${feedback.metrics.patchCaptures}`,
    `Patch policy evals: ${feedback.metrics.patchPolicyEvals}`,
    `Recommended strategies: ${feedback.recommendedStrategyIds.join(", ")}`,
    `Strategy env: OMEGA_TB_ATTEMPT_STRATEGIES=${strategyEnv}`,
    `Summary: ${feedback.summary}`,
    ...(out !== undefined ? [`Wrote: ${out}`] : [])
  ].join("\n") + "\n");
  return 0;
}

export async function benchScoreLoopCommand(args: string[]): Promise<number> {
  const officialEvidenceFiles = valuesAfter(args, "--official-evidence").concat(valuesAfter(args, "--evidence"));
  if (officialEvidenceFiles.length === 0) {
    throw new Error("Expected at least one --official-evidence <path> for score-loop.");
  }
  const officialEvidence = await Promise.all(
    officialEvidenceFiles.map(async (filePath) => parseOfficialEvidence(parseJsonOfFile(await readFile(filePath, "utf8"), filePath), filePath))
  );
  const officialFeedbackFiles = valuesAfter(args, "--official-feedback").concat(valuesAfter(args, "--failure-feedback"));
  const parsedOfficialFailureFeedbackEntries = await Promise.all(officialFeedbackFiles.map(async (filePath) => ({
    filePath,
    feedback: parseTerminalBenchOfficialFailureFeedback(parseJsonOfFile(await readFile(filePath, "utf8"), filePath), filePath)
  })
  ));
  const parsedOfficialFailureFeedbacks = parsedOfficialFailureFeedbackEntries.map((entry) => entry.feedback);
  const derivedOfficialFailureFeedbacks = officialFeedbackFiles.length > 0 ? [] : officialEvidence.map((evidence, index) =>
    createTerminalBenchOfficialFailureFeedback({
      evidence,
      evidencePath: officialEvidenceFiles[index]!,
      metadata: cleanCliJson({
        source: "omega-cli",
        command: "bench score-loop",
        derivedFrom: officialEvidenceFiles[index]!
      })
    })
  );
  const officialFailureFeedbacks = [
    ...parsedOfficialFailureFeedbacks,
    ...derivedOfficialFailureFeedbacks
  ];
  const attemptFeedbackPath = valueAfter(args, "--attempt-feedback") ?? valueAfter(args, "--omega-attempt-feedback");
  const parsedAttemptFeedback = attemptFeedbackPath !== undefined
    ? parseTerminalBenchAttemptFeedbackArtifact(parseJsonOfFile(await readFile(attemptFeedbackPath, "utf8"), attemptFeedbackPath), attemptFeedbackPath)
    : undefined;
  const presetId = valueAfter(args, "--preset") ?? "leaderboard-top5";
  const metric = valueAfter(args, "--metric") ?? defaultScoreLoopMetricForPreset(presetId);
  const requiredScore = optionalNumber(args, "--target-score") ?? optionalNumber(args, "--required-score");
  const out = valueAfter(args, "--out");
  const outputRoot = valueAfter(args, "--output-root") ?? valueAfter(args, "--output-dir") ?? (out !== undefined ? path.dirname(out) : path.join(".omega", "tbench-score-loop"));
  const latestEvidence = latestScoreLoopEvidenceWithPath(officialEvidence.map((evidence, index) => ({
    evidence,
    path: officialEvidenceFiles[index]!
  })));
  const nextRunId = valueAfter(args, "--run-id") ?? `${safePathId(latestEvidence?.evidence.metadata.runId ?? "tbench-score-loop")}.next`;
  const commandPaths = scoreLoopCommandPaths(outputRoot, nextRunId);
  const attemptFeedback = latestEvidence !== undefined
    ? relevantAttemptFeedbackForEvidence(parsedAttemptFeedback, latestEvidence.evidence)
    : parsedAttemptFeedback;
  const activeAttemptFeedbackPath = attemptFeedback !== undefined ? attemptFeedbackPath : undefined;
  const generatedAttemptFeedbackPath = activeAttemptFeedbackPath ?? commandPaths.attemptFeedbackPath;
  const model = valueAfter(args, "--model") ?? "futureagi/omega-terminal";
  const apiKeyEnv = valueAfter(args, "--omega-api-key-env") ?? valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
  const latestManifest = latestEvidence?.evidence.manifest;
  const runnerLauncher = valueAfter(args, "--runner-launcher") ?? valueAfter(args, "--launcher") ?? latestManifest?.launcher;
  const harborPackage = valueAfter(args, "--harbor-package") ?? latestManifest?.harborPackage;
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const delegatedWorkStorePath = valueAfter(args, "--delegated-work-store");
  const commands = scoreLoopNextCommands({
    presetId,
    metric,
    model,
    apiKeyEnv,
    ...(runnerLauncher !== undefined ? { runnerLauncher } : {}),
    ...(harborPackage !== undefined ? { harborPackage } : {}),
    runId: nextRunId,
    outputRoot,
    latestEvidencePath: latestEvidence?.path ?? officialEvidenceFiles[officialEvidenceFiles.length - 1]!,
    officialFeedbackFiles: latestEvidence !== undefined
      ? parsedOfficialFailureFeedbackEntries
        .filter((entry) => officialFailureFeedbackMatchesEvidence(entry.feedback, latestEvidence.evidence))
        .map((entry) => entry.filePath)
      : officialFeedbackFiles,
    attemptFeedbackPath: generatedAttemptFeedbackPath,
    ...(out !== undefined ? { scoreLoopPath: out } : {}),
    ...(delegatedWorkStorePath !== undefined ? { delegatedWorkStorePath } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    commandPaths
  });
  const plan = createTerminalBenchScoreLoopPlan({
    officialEvidence,
    ...(attemptFeedback !== undefined ? { attemptFeedback } : {}),
    officialFailureFeedbacks,
    presetId,
    metric,
    ...(requiredScore !== undefined ? { requiredScore } : {}),
    commands,
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-loop",
      officialEvidenceFiles,
      officialFeedbackFiles,
      attemptFeedbackPath,
      activeAttemptFeedbackPath,
      ignoredAttemptFeedbackPath: parsedAttemptFeedback !== undefined && attemptFeedback === undefined ? attemptFeedbackPath : undefined,
      runnerLauncher,
      harborPackage,
      envFilePath,
      omegaCliPath,
      outputRoot
    })
  });
  const planJson = terminalBenchScoreLoopPlanToJson(plan);
  const summary = summarizeTerminalBenchScoreLoopPlan(plan);
  const top5PriorityPlanOut = scoreLoopTop5PriorityPlanOutputPath(args, out, outputRoot);
  const top5PriorityMaxItems = optionalInt(args, "--top5-priority-max-items") ?? optionalInt(args, "--priority-max-items");
  if (top5PriorityMaxItems !== undefined && top5PriorityMaxItems < 1) {
    throw new Error("omega bench score-loop --top5-priority-max-items must be greater than zero.");
  }
  const top5PriorityPlan = top5PriorityPlanOut !== undefined
    ? createTerminalBenchTop5PriorityPlan({
      scoreLoopPlan: plan,
      ...(out !== undefined ? { scoreLoopPath: out } : {}),
      ...(top5PriorityMaxItems !== undefined ? { maxItems: top5PriorityMaxItems } : {}),
      metadata: cleanCliJson({
        source: "omega-cli",
        command: "bench score-loop",
        scoreLoopPath: out,
        companionArtifact: true
      })
    })
    : undefined;
  const top5PriorityPlanJson = top5PriorityPlan !== undefined
    ? terminalBenchTop5PriorityPlanToJson(top5PriorityPlan)
    : undefined;
  const top5PrioritySummary = top5PriorityPlan !== undefined
    ? summarizeTerminalBenchTop5PriorityPlan(top5PriorityPlan)
    : undefined;
  if (out !== undefined) {
    await writeJsonFile(out, planJson);
  }
  if (top5PriorityPlanOut !== undefined && top5PriorityPlanJson !== undefined) {
    await writeJsonFile(top5PriorityPlanOut, top5PriorityPlanJson);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      ...(top5PriorityPlanOut !== undefined ? { top5PriorityPlanOut } : {}),
      plan: planJson,
      summary,
      nextCommands: plan.commands,
      ...(top5PriorityPlanJson !== undefined ? { top5PriorityPlan: top5PriorityPlanJson } : {}),
      ...(top5PrioritySummary !== undefined ? { top5PrioritySummary } : {})
    });
    return 0;
  }

  process.stdout.write([
    `Terminal-Bench score loop: ${plan.planId}`,
    `Target: ${plan.target.presetId} ${plan.target.metric}${plan.target.requiredScore !== undefined ? ` >= ${plan.target.requiredScore}` : ""}`,
    `Latest score: ${plan.scoring.latestScore.toFixed(4)}${plan.scoring.deltaFromPrevious !== undefined ? ` delta=${plan.scoring.deltaFromPrevious.toFixed(4)}` : ""}`,
    `Best score: ${plan.history.bestScore.toFixed(4)}${plan.history.bestRunId !== undefined ? ` run=${plan.history.bestRunId}` : ""}; history=${plan.history.count} trend=${plan.history.latestTrend ?? "none"} clean=${plan.history.cleanRuns} attention=${plan.history.attentionRuns} blocked=${plan.history.blockedRuns}`,
    `Decision: ${plan.decision.action}; broader=${plan.decision.readyForBroaderRun ? "yes" : "no"} submission-dry-run=${plan.decision.readyForSubmissionDryRun ? "yes" : "no"} blockers=${plan.decision.blockers.length}`,
    plan.commands.decisionCommand !== undefined ? `Decision command: ${plan.commands.decisionCommand}` : "Decision command: unavailable",
    `Unresolved tasks: ${plan.taskFocus.unresolvedTaskIds.length}`,
    `Unfinished-trajectory tasks: ${plan.taskFocus.unfinishedTrajectoryTaskIds.length}`,
    `Proof-gap tasks: ${plan.taskFocus.proofGapTaskIds.length}`,
    `Repair queue: ${(plan.repairQueue ?? []).length}`,
    `Recommended strategies: ${plan.strategy.recommendedStrategyIds.join(", ")}`,
    `Strategy env: ${plan.strategy.strategyEnv}`,
    plan.strategy.rationale !== undefined ? `Strategy rationale: ${plan.strategy.rationale.summary}` : undefined,
    plan.strategy.rationale?.findingKinds.length
      ? `Strategy findings: ${plan.strategy.rationale.findingKinds.join(", ")}`
      : undefined,
    top5PriorityPlanOut !== undefined ? `Top-5 priority plan: ${top5PriorityPlanOut}` : undefined,
    top5PriorityPlan?.selectedPriority !== undefined ? `Top-5 module: ${top5PriorityPlan.selectedPriority.module}` : undefined,
    top5PriorityPlan?.nextCommand !== undefined ? `Top-5 next command: ${top5PriorityPlan.nextCommand}` : undefined,
    `Summary: ${plan.summary}`,
    out !== undefined ? `Wrote: ${out}` : undefined,
    "",
    "Next commands:",
    ...Object.entries(plan.commands)
      .filter(([key, value]) => key !== "repairCommands" && typeof value === "string")
      .map(([key, value]) => `- ${key}: ${value}`),
    ...plan.commands.repairCommands.map((command) => `- repair: ${command}`),
    ...((plan.repairQueue ?? []).length > 0
      ? [
          "",
          "Repair queue:",
          ...(plan.repairQueue ?? []).slice(0, 10).map((item) => `- #${item.priority} ${item.taskId}: ${item.workerHint} (${item.issueKinds.join(", ")})`)
        ]
      : [])
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return 0;
}

function scoreLoopTop5PriorityPlanOutputPath(
  args: readonly string[],
  scoreLoopOut: string | undefined,
  outputRoot: string
): string | undefined {
  const explicit = valueAfter(args, "--top5-priority-plan-out") ??
    valueAfter(args, "--benchmark-top5-priority-plan-out") ??
    valueAfter(args, "--priority-plan-out");
  if (explicit !== undefined) {
    return explicit;
  }
  if (!hasFlag(args, "--write-top5-priority-plan") && !hasFlag(args, "--top5-priority-plan")) {
    return undefined;
  }
  if (scoreLoopOut !== undefined) {
    const extension = path.extname(scoreLoopOut);
    return extension.length > 0
      ? `${scoreLoopOut.slice(0, -extension.length)}.top5-priority-plan${extension}`
      : `${scoreLoopOut}.top5-priority-plan.json`;
  }
  return path.join(outputRoot, "score-loop.top5-priority-plan.json");
}

function defaultScoreLoopMetricForPreset(presetId: string): string {
  return presetId === "leaderboard-top5" || presetId === "leaderboard-strict"
    ? "pass@5"
    : "accuracy";
}

export async function benchTop5PriorityPlanCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, TOP5_PRIORITY_PLAN_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench top5-priority-plan <score-loop.json> [--out priority-plan.json] [--max-items N] [--json]");
  }
  const scoreLoopPlan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--priority-out");
  const maxItems = optionalInt(args, "--max-items");
  if (maxItems !== undefined && maxItems < 1) {
    throw new Error("omega bench top5-priority-plan --max-items must be greater than zero.");
  }
  const priorityPlan = createTerminalBenchTop5PriorityPlan({
    scoreLoopPlan,
    scoreLoopPath,
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench top5-priority-plan",
      scoreLoopPath
    })
  });
  const priorityPlanJson = terminalBenchTop5PriorityPlanToJson(priorityPlan);
  const summary = summarizeTerminalBenchTop5PriorityPlan(priorityPlan);
  if (out !== undefined) {
    await writeJsonFile(out, priorityPlanJson);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      priorityPlan: priorityPlanJson,
      summary
    });
    return 0;
  }

  process.stdout.write([
    `Terminal-Bench top-5 priority plan: ${priorityPlan.planId}`,
    `Score loop: ${priorityPlan.scoreLoop.planId}`,
    `Target: ${priorityPlan.target.presetId} ${priorityPlan.target.metric}${priorityPlan.target.requiredScore !== undefined ? ` >= ${priorityPlan.target.requiredScore}` : ""}`,
    `Decision: ${priorityPlan.scoreLoop.decisionAction}`,
    priorityPlan.selectedPriority !== undefined
      ? `Selected module: ${priorityPlan.selectedPriority.module} (${priorityPlan.selectedPriority.urgency}, score=${priorityPlan.selectedPriority.priorityScore})`
      : "Selected module: none",
    priorityPlan.nextCommand !== undefined ? `Next command: ${priorityPlan.nextCommand}` : undefined,
    `Summary: ${priorityPlan.summary}`,
    out !== undefined ? `Wrote: ${out}` : undefined,
    "",
    "Priorities:",
    ...priorityPlan.priorities.map((item) => `- #${item.rank} ${item.module}: ${item.urgency} score=${item.priorityScore} blockers=${item.blockerCount} - ${item.reason}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return 0;
}

export async function benchTop5PriorityRunNextCommand(args: string[]): Promise<number> {
  const priorityPlanPath = valueAfter(args, "--priority-plan") ??
    valueAfter(args, "--top5-priority-plan") ??
    valueAfter(args, "--plan") ??
    firstPositionalArg(args, TOP5_PRIORITY_RUN_NEXT_VALUE_FLAGS);
  if (priorityPlanPath === undefined) {
    throw new Error("Usage: omega bench top5-priority-run-next <priority-plan.json> [--require-module repair-lane-throughput] [--out receipt.json] [--execute] [--cwd path] [--omega-cli packages/cli/dist/index.js] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for top5-priority-run-next, not both.");
  }

  const priorityPlan = parseTerminalBenchTop5PriorityPlan(parseJsonOfFile(await readFile(priorityPlanPath, "utf8"), priorityPlanPath), priorityPlanPath);
  const selectedPriority = priorityPlan.selectedPriority;
  const requiredModule = valueAfter(args, "--require-module") ?? valueAfter(args, "--required-module");
  const requiredPriorityId = valueAfter(args, "--require-priority-id") ?? valueAfter(args, "--required-priority-id");
  const requiredModulePassed = requiredModule === undefined || selectedPriority?.module === requiredModule;
  const requiredPriorityIdPassed = requiredPriorityId === undefined || selectedPriority?.id === requiredPriorityId;
  const nextCommand = priorityPlan.nextCommand;
  const commandRecommended = nextCommand !== undefined && selectedPriority !== undefined && selectedPriority.recommendedCommands.includes(nextCommand);
  const executableCommand = nextCommand !== undefined
    ? parseOmegaCliDecisionCommand(nextCommand)
    : undefined;
  const commandAvailable = executableCommand !== undefined;
  const checkPassed = requiredModulePassed && requiredPriorityIdPassed && commandAvailable && commandRecommended;
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const omegaCliPath = omegaCliPathFromArgs(args);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  const baseOutput = cleanCliJson({
    priorityPlanPath,
    priorityPlanId: priorityPlan.planId,
    scoreLoopPlanId: priorityPlan.scoreLoop.planId,
    scoreLoopFingerprint: priorityPlan.scoreLoop.fingerprint,
    selectedModule: selectedPriority?.module,
    selectedPriorityId: selectedPriority?.id,
    requiredModule,
    requiredModulePassed,
    requiredPriorityId,
    requiredPriorityIdPassed,
    nextCommandAvailable: commandAvailable,
    nextCommandRecommended: commandRecommended,
    nextCommand,
    executable: executableCommand?.executable,
    argv: executableCommand?.argv,
    cwd,
    omegaCliPath,
    executionMode: execute ? "execute" : "dry-run",
    checkPassed
  });
  const receiptMetadata = cleanCliJson({
    source: "omega-cli",
    command: "bench top5-priority-run-next",
    priorityPlanPath,
    ...(out !== undefined ? { out } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
  });

  if (!checkPassed || !execute) {
    const receipt = createTerminalBenchTop5PriorityRunNextReceipt({
      priorityPlan,
      priorityPlanPath: maskKnownSecretValues(priorityPlanPath),
      ...(requiredModule !== undefined ? { requiredModule: maskKnownSecretValues(requiredModule) } : {}),
      requiredModulePassed,
      ...(requiredPriorityId !== undefined ? { requiredPriorityId: maskKnownSecretValues(requiredPriorityId) } : {}),
      requiredPriorityIdPassed,
      commandAvailable,
      commandRecommended,
      ...(nextCommand !== undefined ? { command: nextCommand } : {}),
      ...(executableCommand !== undefined ? { executable: executableCommand.executable, argv: executableCommand.argv } : {}),
      executionMode: "dry-run",
      executed: false,
      ...(cwd !== undefined ? { cwd: maskKnownSecretValues(cwd) } : {}),
      metadata: maskKnownSecretValuesInJson(receiptMetadata)
    });
    const receiptJson = terminalBenchTop5PriorityRunNextReceiptToJson(receipt);
    if (out !== undefined) {
      await writeJsonFile(out, receiptJson);
    }
    if (hasFlag(args, "--json")) {
      writeJson({
        ...baseOutput,
        ...(out !== undefined ? { out: maskEchoedField(out) } : {}),
        receipt: receiptJson
      });
    } else {
      process.stdout.write([
        `Terminal-Bench top-5 priority run-next: ${maskEchoedSpan(priorityPlan.planId)}`,
        selectedPriority !== undefined ? `Selected module: ${maskEchoedSpan(selectedPriority.module)}` : "Selected module: unavailable",
        requiredModule !== undefined ? `Required module: ${maskEchoedSpan(requiredModule)} (${maskEchoedSpan(requiredModulePassed ? "passed" : "failed")})` : undefined,
        requiredPriorityId !== undefined ? `Required priority: ${maskEchoedSpan(requiredPriorityId)} (${maskEchoedSpan(requiredPriorityIdPassed ? "passed" : "failed")})` : undefined,
        `Next command: ${maskEchoedSpan(nextCommand ?? "unavailable")}`,
        `Execution mode: dry-run`,
        out !== undefined ? `Receipt: ${maskEchoedSpan(out)}` : undefined,
        executableCommand !== undefined ? `Executable: ${maskEchoedSpan(executableCommand.executable)}` : undefined,
        executableCommand !== undefined ? `Arguments: ${maskEchoedSpan(executableCommand.argv.slice(1).join(" "))}` : undefined,
        !checkPassed ? `Check: failed` : `Check: passed`
      ].filter((line): line is string => line !== undefined).join("\n") + "\n");
    }
    return checkPassed ? 0 : 1;
  }

  const run = await runParsedDecisionCommand(executableCommand, {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    capture: hasFlag(args, "--json")
  });
  const receipt = createTerminalBenchTop5PriorityRunNextReceipt({
    priorityPlan,
    priorityPlanPath,
    ...(requiredModule !== undefined ? { requiredModule } : {}),
    requiredModulePassed,
    ...(requiredPriorityId !== undefined ? { requiredPriorityId } : {}),
    requiredPriorityIdPassed,
    commandAvailable,
    commandRecommended,
    command: nextCommand,
    executable: executableCommand.executable,
    argv: executableCommand.argv,
    executionMode: "execute",
    executed: true,
    ...(cwd !== undefined ? { cwd } : {}),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    exitCode: run.exitCode,
    ...(run.signal !== undefined ? { signal: run.signal } : {}),
    ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
    ...(run.stderr !== undefined ? { stderr: run.stderr } : {}),
    metadata: receiptMetadata
  });
  const receiptJson = terminalBenchTop5PriorityRunNextReceiptToJson(receipt);
  if (out !== undefined) {
    await writeJsonFile(out, receiptJson);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...baseOutput,
      ...(out !== undefined ? { out: maskEchoedField(out) } : {}),
      executed: true,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      durationMs: run.durationMs,
      exitCode: run.exitCode,
      signal: run.signal,
      stdout: run.stdout,
      stderr: run.stderr,
      receipt: receiptJson
    });
  }
  return run.exitCode;
}

export async function benchScoreLadderPlanCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, SCORE_LADDER_PLAN_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench score-ladder-plan <score-loop.json> [--out ladder-plan.json] [--model model] [--output-root dir] [--runner-launcher uvx] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]");
  }
  const scoreLoopPlan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--ladder-out");
  const targetScore = optionalNumber(args, "--target-score") ?? optionalNumber(args, "--required-score");
  const omegaCliPath = omegaCliPathFromArgs(args);
  const ladderPlan = createTerminalBenchScoreLadderPlan({
    scoreLoopPlan,
    scoreLoopPath,
    // Do not restore benchmark-owned runtime controls from legacy score-loop plans.
    bridgeControlAgentKwargs: [],
    ...(valueAfter(args, "--model") !== undefined ? { model: valueAfter(args, "--model")! } : {}),
    ...(valueAfter(args, "--omega-api-key-env") !== undefined ? { apiKeyEnv: valueAfter(args, "--omega-api-key-env")! } : {}),
    ...(valueAfter(args, "--api-key-env") !== undefined && valueAfter(args, "--omega-api-key-env") === undefined ? { apiKeyEnv: valueAfter(args, "--api-key-env")! } : {}),
    ...(benchRunnerEnvFilePath(args) !== undefined ? { envFile: benchRunnerEnvFilePath(args)! } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    ...(valueAfter(args, "--output-root") !== undefined ? { outputRoot: valueAfter(args, "--output-root")! } : {}),
    ...(valueAfter(args, "--output-dir") !== undefined && valueAfter(args, "--output-root") === undefined ? { outputRoot: valueAfter(args, "--output-dir")! } : {}),
    ...(valueAfter(args, "--run-id-prefix") !== undefined ? { runIdPrefix: valueAfter(args, "--run-id-prefix")! } : {}),
    ...(targetScore !== undefined ? { targetScore } : {}),
    ...(valueAfter(args, "--runner-launcher") !== undefined ? { runnerLauncher: valueAfter(args, "--runner-launcher")! } : {}),
    ...(valueAfter(args, "--launcher") !== undefined && valueAfter(args, "--runner-launcher") === undefined ? { runnerLauncher: valueAfter(args, "--launcher")! } : {}),
    ...(valueAfter(args, "--harbor-package") !== undefined ? { harborPackage: valueAfter(args, "--harbor-package")! } : {}),
    ...(valueAfter(args, "--harbor") !== undefined ? { harborExecutable: valueAfter(args, "--harbor")! } : {}),
    ...(valueAfter(args, "--harbor-executable") !== undefined && valueAfter(args, "--harbor") === undefined ? { harborExecutable: valueAfter(args, "--harbor-executable")! } : {}),
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-ladder-plan",
      scoreLoopPath,
      omegaCliPath
    })
  });
  const ladderPlanJson = terminalBenchScoreLadderPlanToJson(ladderPlan);
  const summary = summarizeTerminalBenchScoreLadderPlan(ladderPlan);
  if (out !== undefined) {
    await writeJsonFile(out, ladderPlanJson);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      ladderPlan: ladderPlanJson,
      summary,
      nextCommands: ladderPlan.commands
    });
    return 0;
  }

  process.stdout.write([
    `Terminal-Bench score ladder plan: ${ladderPlan.planId}`,
    `Score loop: ${ladderPlan.scoreLoop.planId}`,
    `Action: ${ladderPlan.decision.action}; status=${ladderPlan.decision.status}; broaden=${ladderPlan.decision.broadenAllowed ? "yes" : "no"}`,
    ladderPlan.decision.selectedRungId !== undefined ? `Selected rung: ${ladderPlan.decision.selectedRungId}` : undefined,
    `Observed: trials=${ladderPlan.current.observedTrialCount} ${ladderPlan.current.metric}=${ladderPlan.current.latestScore.toFixed(4)} metricAvailable=${ladderPlan.current.metricAvailable ? "yes" : "no"}`,
    `Reason: ${ladderPlan.decision.reason}`,
    out !== undefined ? `Wrote: ${out}` : undefined,
    "",
    "Next commands:",
    ...Object.entries(ladderPlan.commands)
      .filter(([key, value]) => key !== "repairCommands" && typeof value === "string")
      .map(([key, value]) => `- ${key}: ${value}`),
    ...ladderPlan.commands.repairCommands.map((command) => `- repair: ${command}`),
    ...(ladderPlan.decision.blockers.length > 0
      ? [
          "",
          "Blockers:",
          ...ladderPlan.decision.blockers.map((blocker) => `- ${blocker}`)
        ]
      : []),
    `Summary: ${ladderPlan.summary}`
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return 0;
}

export async function benchScoreLadderRunChainCommand(args: string[]): Promise<number> {
  const ladderPlanPath = valueAfter(args, "--score-ladder") ??
    valueAfter(args, "--ladder-plan") ??
    valueAfter(args, "--plan") ??
    firstPositionalArg(args, SCORE_LADDER_RUN_CHAIN_VALUE_FLAGS);
  if (ladderPlanPath === undefined) {
    throw new Error("Usage: omega bench score-ladder-run-chain <ladder-plan.json> [--require-ladder-action run-ladder-rung] [--out receipt.json] [--execute] [--cwd path] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--max-steps N] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-ladder-run-chain, not both.");
  }

  const ladderPlan = parseTerminalBenchScoreLadderPlan(parseJsonOfFile(await readFile(ladderPlanPath, "utf8"), ladderPlanPath), ladderPlanPath);
  const requiredAction = valueAfter(args, "--require-ladder-action") ?? valueAfter(args, "--require-action");
  const requiredActionPassed = requiredAction === undefined || ladderPlan.decision.action === requiredAction;
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  const maxSteps = optionalInt(args, "--max-steps");
  const definitions = scoreLadderRunChainDefinitions(ladderPlan)
    .slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);
  const executionMode = execute ? "execute" : "dry-run";
  let steps = prepareScoreLoopRunChainSteps(definitions, {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {})
  });

  if (requiredActionPassed && execute && steps.every((step) => step.status === "ready")) {
    const executedSteps: PreparedScoreLoopRunChainStep[] = [];
    let failed = false;
    for (const step of steps) {
      if (failed) {
        executedSteps.push({ ...step, status: "skipped", executed: false });
        continue;
      }
      const parsed = step.parsed;
      if (parsed === undefined) {
        executedSteps.push({ ...step, status: "blocked", executed: false });
        failed = true;
        continue;
      }
      const run = await runParsedDecisionCommand(parsed, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        capture: hasFlag(args, "--json")
      });
      const continued = isContinuableScoreLadderEvidenceFailure(step, run.exitCode);
      const status = run.exitCode === 0 ? "passed" : continued ? "continued" : "failed";
      executedSteps.push({
        ...step,
        status,
        executed: true,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        durationMs: run.durationMs,
        exitCode: run.exitCode,
        ...(run.signal !== undefined ? { signal: run.signal } : {}),
        ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
        ...(run.stderr !== undefined ? { stderr: run.stderr } : {})
      });
      failed = status === "failed";
    }
    steps = executedSteps;
  }
  const continuedAfterFailureStepIds = scoreLadderContinuableFailureStepIds(steps);
  const blockingFailedStep = scoreLadderBlockingFailedStep(steps);
  const metadata = cleanCliJson({
    source: "omega-cli",
    command: "bench score-ladder-run-chain",
    ladderPlanPath,
    ...(out !== undefined ? { out } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    continuedAfterFailureStepIds
  });

  const receipt = createTerminalBenchScoreLadderRunChainReceipt({
    ladderPlan,
    ladderPlanPath,
    ...(requiredAction !== undefined ? { requiredAction } : {}),
    requiredActionPassed,
    executionMode,
    executed: execute,
    steps: steps.map((step) => ({
      id: step.id,
      command: step.command,
      ...(step.parsed !== undefined ? { executable: step.parsed.executable, argv: step.parsed.argv } : {}),
      required: step.required,
      status: step.status as TerminalBenchScoreLadderRunChainStepStatus,
      executed: step.executed,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
      ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
      ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
      ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
      ...(step.signal !== undefined ? { signal: step.signal } : {}),
      ...(step.stdout !== undefined ? { stdout: step.stdout } : {}),
      ...(step.stderr !== undefined ? { stderr: step.stderr } : {})
    })),
    metadata
  });
  const receiptJson = terminalBenchScoreLadderRunChainReceiptToJson(receipt);
  if (out !== undefined) {
    await writeJsonFile(out, receiptJson);
  }
  const output = cleanCliJson({
    ladderPlanPath,
    planId: ladderPlan.planId,
    ladderAction: ladderPlan.decision.action,
    ladderStatus: ladderPlan.decision.status,
    selectedRungId: ladderPlan.decision.selectedRungId,
    requiredAction,
    requiredActionPassed,
    executionMode,
    executed: execute,
    chainStatus: receipt.chain.status,
    stepCount: receipt.chain.steps.length,
    failedStepId: receipt.chain.failedStepId,
    continuedAfterFailureStepIds,
    blockingFailedStepId: blockingFailedStep?.id,
    steps: receipt.chain.steps.map((step) => ({
      id: step.id,
      command: step.command,
      executable: step.executable,
      argv: step.argv,
      required: step.required,
      status: step.status,
      executed: step.executed,
      exitCode: step.exitCode,
      signal: step.signal
    })),
    ...(out !== undefined ? { out } : {}),
    receipt: receiptJson
  });
  if (hasFlag(args, "--json")) {
    writeJson(output);
  } else {
    process.stdout.write([
      `Terminal-Bench score-ladder run-chain: ${ladderPlan.planId}`,
      `Ladder action: ${ladderPlan.decision.action}`,
      requiredAction !== undefined ? `Required action: ${requiredAction} (${requiredActionPassed ? "passed" : "failed"})` : undefined,
      ladderPlan.decision.selectedRungId !== undefined ? `Selected rung: ${ladderPlan.decision.selectedRungId}` : undefined,
      `Execution mode: ${executionMode}`,
      `Chain status: ${receipt.chain.status}`,
      out !== undefined ? `Receipt: ${out}` : undefined,
      "",
      "Steps:",
      ...receipt.chain.steps.map((step) => `- ${step.id}: ${step.status} ${step.command}`)
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  if (receipt.chain.status === "passed" || receipt.chain.status === "ready") {
    return 0;
  }
  if (blockingFailedStep === undefined && continuedAfterFailureStepIds.length > 0) {
    return 0;
  }
  return blockingFailedStep?.exitCode !== undefined && blockingFailedStep.exitCode !== 0 ? blockingFailedStep.exitCode : 1;
}

export async function benchScoreLadderCycleRunCommand(args: string[]): Promise<number> {
  const ladderPlanPath = valueAfter(args, "--score-ladder") ??
    valueAfter(args, "--ladder-plan") ??
    valueAfter(args, "--plan") ??
    firstPositionalArg(args, SCORE_LADDER_CYCLE_VALUE_FLAGS);
  if (ladderPlanPath === undefined) {
    throw new Error("Usage: omega bench score-ladder-cycle-run <ladder-plan.json> [--chain-receipt-out receipt.json] [--next-ladder-out next-ladder.json] [--execute] [--cwd path] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--max-steps N] [--out receipt.json] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-ladder-cycle-run, not both.");
  }

  const ladderPlan = parseTerminalBenchScoreLadderPlan(parseJsonOfFile(await readFile(ladderPlanPath, "utf8"), ladderPlanPath), ladderPlanPath);
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const maxSteps = optionalInt(args, "--max-steps");
  const out = valueAfter(args, "--out") ??
    valueAfter(args, "--receipt-out") ??
    valueAfter(args, "--cycle-run-receipt-out");
  const chainReceiptOut = valueAfter(args, "--chain-receipt-out") ??
    valueAfter(args, "--run-chain-receipt-out") ??
    defaultScoreLadderCycleChainReceiptPath(ladderPlanPath);
  const nextScoreLoopOut = omegaCommandArgValue(ladderPlan.commands.scoreLoop, "--out");
  const nextLadderOut = valueAfter(args, "--next-ladder-out") ??
    valueAfter(args, "--next-score-ladder-out") ??
    valueAfter(args, "--ladder-out") ??
    defaultScoreLadderCycleNextLadderPath(nextScoreLoopOut, ladderPlanPath);
  const requiredAction = valueAfter(args, "--require-ladder-action") ??
    valueAfter(args, "--require-action") ??
    "run-ladder-rung";
  const requiredActionPassed = ladderPlan.decision.action === requiredAction;
  const definitions = scoreLadderRunChainDefinitions(ladderPlan);
  const selectedDefinitions = definitions.slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);
  const selectedStepIds = selectedDefinitions.map((definition) => definition.id);
  const selectedChainIncludesScoreLoop = selectedStepIds.includes("score-loop");
  const reentryAvailable = requiredActionPassed &&
    ladderPlan.decision.action === "run-ladder-rung" &&
    selectedChainIncludesScoreLoop &&
    nextScoreLoopOut !== undefined &&
    nextLadderOut !== undefined;
  const cycleModel = valueAfter(args, "--model") ??
    omegaCommandArgValue(ladderPlan.commands.officialPlan, "--model") ??
    DEFAULT_OMEGA_TERMINAL_BENCH_MODEL;
  const cycleApiKeyEnv = valueAfter(args, "--omega-api-key-env") ??
    valueAfter(args, "--api-key-env") ??
    omegaCommandArgValue(ladderPlan.commands.officialPlan, "--omega-api-key-env") ??
    omegaCommandArgValue(ladderPlan.commands.officialPlan, "--api-key-env") ??
    DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV;
  const cycleOutputRoot = valueAfter(args, "--output-root") ??
    valueAfter(args, "--output-dir") ??
    (nextLadderOut !== undefined ? path.join(path.dirname(nextLadderOut), "runs") : path.join(".omega", "tbench-score-ladder"));
  const cycleRunIdPrefix = valueAfter(args, "--run-id-prefix");
  const cycleTargetScore = optionalNumber(args, "--target-score") ?? optionalNumber(args, "--required-score");
  const cycleRunnerLauncher = valueAfter(args, "--runner-launcher") ??
    valueAfter(args, "--launcher") ??
    omegaCommandArgValue(ladderPlan.commands.officialPlan, "--runner-launcher") ??
    omegaCommandArgValue(ladderPlan.commands.officialPlan, "--launcher");
  const cycleHarborPackage = valueAfter(args, "--harbor-package") ??
    omegaCommandArgValue(ladderPlan.commands.officialPlan, "--harbor-package");
  const cycleHarborExecutable = valueAfter(args, "--harbor") ??
    valueAfter(args, "--harbor-executable");
  const nextLadderCommand = reentryAvailable
    ? scoreLadderCycleNextLadderCommand({
        scoreLoopPath: nextScoreLoopOut,
        nextLadderOut,
        model: cycleModel,
        apiKeyEnv: cycleApiKeyEnv,
        outputRoot: cycleOutputRoot,
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        ...(cycleRunIdPrefix !== undefined ? { runIdPrefix: cycleRunIdPrefix } : {}),
        ...(envFilePath !== undefined ? { envFilePath } : {}),
        ...(cycleTargetScore !== undefined ? { targetScore: String(cycleTargetScore) } : {}),
        ...(cycleRunnerLauncher !== undefined ? { runnerLauncher: cycleRunnerLauncher } : {}),
        ...(cycleHarborPackage !== undefined ? { harborPackage: cycleHarborPackage } : {}),
        ...(cycleHarborExecutable !== undefined ? { harborExecutable: cycleHarborExecutable } : {})
      })
    : undefined;
  const runChainCommand = scoreLadderCycleRunChainCommand({
    ladderPlanPath,
    chainReceiptOut,
    requiredAction,
    execute,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
  });
  const staticBlockers = uniqueCliStrings([
    ...(requiredActionPassed ? [] : [`ladder action ${ladderPlan.decision.action} does not match required ${requiredAction}`]),
    ...(ladderPlan.decision.action === "run-ladder-rung" ? [] : ["score-ladder cycle-run only advances run-ladder-rung decisions; run the repair lane first"]),
    ...(selectedChainIncludesScoreLoop ? [] : ["selected ladder chain stops before score-loop re-entry"]),
    ...(nextScoreLoopOut !== undefined ? [] : ["ladder score-loop command does not expose --out next score-loop path"]),
    ...(nextLadderOut !== undefined ? [] : ["next ladder output path could not be derived"])
  ]);
  let steps = prepareScoreLoopRunChainSteps(selectedDefinitions, {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {})
  });
  const readySteps = steps.every((step) => step.status === "ready");
  const checkPassed = staticBlockers.length === 0 && readySteps && reentryAvailable;
  let cycleStatus: "blocked" | "ready" | "passed" | "failed" = checkPassed ? "ready" : "blocked";

  if (checkPassed && execute) {
    const executedSteps: PreparedScoreLoopRunChainStep[] = [];
    let failed = false;
    for (const step of steps) {
      if (failed) {
        executedSteps.push({ ...step, status: "skipped", executed: false });
        continue;
      }
      const parsed = step.parsed;
      if (parsed === undefined) {
        executedSteps.push({ ...step, status: "blocked", executed: false });
        failed = true;
        continue;
      }
      const run = await runParsedDecisionCommand(parsed, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        capture: true
      });
      const continued = isContinuableScoreLadderEvidenceFailure(step, run.exitCode);
      const status = run.exitCode === 0 ? "passed" : continued ? "continued" : "failed";
      executedSteps.push({
        ...step,
        status,
        executed: true,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        durationMs: run.durationMs,
        exitCode: run.exitCode,
        ...(run.signal !== undefined ? { signal: run.signal } : {}),
        ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
        ...(run.stderr !== undefined ? { stderr: run.stderr } : {})
      });
      failed = status === "failed";
    }
    steps = executedSteps;
    cycleStatus = scoreLadderBlockingFailedStep(steps) === undefined &&
      steps.every((step) => step.status === "passed" || isContinuableScoreLadderExecutedStepFailure(step))
      ? "passed"
      : "failed";
  }
  const continuedAfterFailureStepIds = scoreLadderContinuableFailureStepIds(steps);
  const blockingFailedStep = scoreLadderBlockingFailedStep(steps);

  const chainReceipt = createTerminalBenchScoreLadderRunChainReceipt({
    ladderPlan,
    ladderPlanPath,
    requiredAction,
    requiredActionPassed,
    executionMode: execute ? "execute" : "dry-run",
    executed: execute,
    steps: steps.map((step) => ({
      id: step.id,
      command: step.command,
      ...(step.parsed !== undefined ? { executable: step.parsed.executable, argv: step.parsed.argv } : {}),
      required: step.required,
      status: step.status as TerminalBenchScoreLadderRunChainStepStatus,
      executed: step.executed,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
      ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
      ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
      ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
      ...(step.signal !== undefined ? { signal: step.signal } : {}),
      ...(step.stdout !== undefined ? { stdout: step.stdout } : {}),
      ...(step.stderr !== undefined ? { stderr: step.stderr } : {})
    })),
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-ladder-cycle-run",
      ladderPlanPath,
      out: chainReceiptOut,
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
      continuedAfterFailureStepIds
    })
  });
  const chainReceiptJson = terminalBenchScoreLadderRunChainReceiptToJson(chainReceipt);
  await writeJsonFile(chainReceiptOut, chainReceiptJson);

  let nextScoreLoopPlan: TerminalBenchScoreLoopPlan | undefined;
  let nextScoreLoopReadError: string | undefined;
  let nextLadderPlan: TerminalBenchScoreLadderPlan | undefined;
  let nextLadderWriteError: string | undefined;
  if (execute && cycleStatus === "passed" && nextScoreLoopOut !== undefined && nextLadderOut !== undefined) {
    try {
      nextScoreLoopPlan = parseTerminalBenchScoreLoopPlan(
        parseJsonOfFile(await readFile(executionOutputReadPath(nextScoreLoopOut, cwd), "utf8"), executionOutputReadPath(nextScoreLoopOut, cwd)),
        nextScoreLoopOut
      );
      nextLadderPlan = createTerminalBenchScoreLadderPlan({
        scoreLoopPlan: nextScoreLoopPlan,
        scoreLoopPath: nextScoreLoopOut,
        // The next plan remains a strict-alpha launch even after a legacy cycle input.
        bridgeControlAgentKwargs: [],
        model: cycleModel,
        apiKeyEnv: cycleApiKeyEnv,
        ...(envFilePath !== undefined ? { envFile: envFilePath } : {}),
        outputRoot: cycleOutputRoot,
        ...(cycleRunIdPrefix !== undefined ? { runIdPrefix: cycleRunIdPrefix } : {}),
        ...(cycleTargetScore !== undefined ? { targetScore: cycleTargetScore } : {}),
        ...(cycleRunnerLauncher !== undefined ? { runnerLauncher: cycleRunnerLauncher } : {}),
        ...(cycleHarborPackage !== undefined ? { harborPackage: cycleHarborPackage } : {}),
        ...(cycleHarborExecutable !== undefined ? { harborExecutable: cycleHarborExecutable } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        metadata: cleanCliJson({
          source: "omega-cli",
          command: "bench score-ladder-cycle-run",
          previousLadderPlanPath: ladderPlanPath,
          chainReceiptOut
        })
      });
      await writeJsonFile(nextLadderOut, terminalBenchScoreLadderPlanToJson(nextLadderPlan));
    } catch (error) {
      if (nextScoreLoopPlan === undefined) {
        nextScoreLoopReadError = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
      } else {
        nextLadderWriteError = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
      }
      cycleStatus = "failed";
    }
  }

  const stepBlockers = steps
    .filter((step) => step.status === "blocked" || (step.status === "failed" && !isContinuableScoreLadderExecutedStepFailure(step)))
    .map((step) => `${step.id}: ${step.status}`);
  const blockers = uniqueCliStrings([
    ...staticBlockers,
    ...stepBlockers,
    ...(nextScoreLoopReadError !== undefined ? [`next score-loop read failed: ${nextScoreLoopReadError}`] : []),
    ...(nextLadderWriteError !== undefined ? [`next ladder write failed: ${nextLadderWriteError}`] : [])
  ]);
  const receiptShape = cleanCliJson({
    protocol: "omega-terminal-bench-score-ladder-cycle-run/v0",
    createdAt: new Date().toISOString(),
    ladderPlan: {
      planId: ladderPlan.planId,
      fingerprint: ladderPlan.fingerprint,
      path: ladderPlanPath
    },
    scoreLoop: {
      planId: ladderPlan.scoreLoop.planId,
      fingerprint: ladderPlan.scoreLoop.fingerprint,
      path: ladderPlan.scoreLoop.path,
      decisionAction: ladderPlan.scoreLoop.decisionAction,
      strategy: ladderPlan.scoreLoop.strategy
    },
    decision: {
      action: ladderPlan.decision.action,
      status: ladderPlan.decision.status,
      selectedRungId: ladderPlan.decision.selectedRungId,
      requiredAction,
      requiredActionPassed,
      blockers: ladderPlan.decision.blockers
    },
    executionMode: execute ? "execute" : "dry-run",
    status: cycleStatus,
    checkPassed,
    blockers,
    chain: {
      command: runChainCommand,
      receiptPath: chainReceiptOut,
      receiptId: chainReceipt.receiptId,
      status: chainReceipt.chain.status,
      executed: chainReceipt.chain.executed,
      stepCount: chainReceipt.chain.steps.length,
      failedStepId: chainReceipt.chain.failedStepId,
      continuedAfterFailureStepIds,
      blockingFailedStepId: blockingFailedStep?.id,
      feedbackHandoff: chainReceipt.feedbackHandoff
    },
    reentry: {
      available: reentryAvailable,
      nextScoreLoopOut,
      nextLadderOut,
      nextLadderCommand,
      scoreLoopStepIncluded: selectedChainIncludesScoreLoop,
      nextScoreLoopPlanId: nextScoreLoopPlan?.planId,
      nextScoreLoopFingerprint: nextScoreLoopPlan?.fingerprint,
      nextLadderPlanId: nextLadderPlan?.planId,
      nextLadderFingerprint: nextLadderPlan?.fingerprint,
      nextLadderAction: nextLadderPlan?.decision.action,
      readError: nextScoreLoopReadError,
      writeError: nextLadderWriteError
    },
    postStepCommands: [
      runChainCommand,
      ...(nextLadderCommand !== undefined ? [nextLadderCommand] : [])
    ],
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-ladder cycle receipts bind one rung run-chain receipt to the next ladder plan.",
        "They store artifact ids, paths, statuses, commands, and output digests only.",
        "They do not store raw Harbor output, task instructions, withheld verification cases, solution files, or benchmark-private logs."
      ]
    },
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-ladder-cycle-run",
      ladderPlanPath,
      chainReceiptOut,
      nextScoreLoopOut,
      nextLadderOut,
      ...(out !== undefined ? { out } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
    })
  });
  const fingerprint = stableCliFingerprint(receiptShape);
  const receipt = cleanCliJson({
    ...receiptShape,
    id: `tb-score-ladder-cycle-run-${fingerprint.slice(0, 16)}`,
    fingerprint
  });
  if (out !== undefined) {
    await writeJsonFile(out, receipt);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      chainReceiptOut,
      ...(nextLadderOut !== undefined ? { nextLadderOut } : {}),
      receipt
    });
  } else {
    process.stdout.write([
      `Terminal-Bench score-ladder cycle run: ${ladderPlan.planId}`,
      `Ladder action: ${ladderPlan.decision.action}`,
      `Execution mode: ${execute ? "execute" : "dry-run"}`,
      `Status: ${cycleStatus}`,
      `Run-chain: ${runChainCommand}`,
      nextLadderCommand !== undefined ? `Next ladder: ${nextLadderCommand}` : "Next ladder: unavailable",
      ...blockers.map((blocker) => `- blocker: ${blocker}`),
      out !== undefined ? `Receipt: ${out}` : undefined
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  if (cycleStatus === "passed" || cycleStatus === "ready") {
    return 0;
  }
  return blockingFailedStep?.exitCode !== undefined && blockingFailedStep.exitCode !== 0 ? blockingFailedStep.exitCode : 1;
}

function isContinuableScoreLadderEvidenceFailure(
  step: PreparedScoreLoopRunChainStep,
  exitCode: number | undefined
): boolean {
  if (!isOfficialRunChainStepId(step.id) || exitCode === undefined || exitCode === 0) {
    return false;
  }
  const argv = step.parsed?.argv ?? [];
  return argv.includes("official-run") &&
    argv.includes("--import") &&
    argv.includes("--evidence-out") &&
    argv.includes("--feedback-out");
}

function isContinuableScoreLadderExecutedStepFailure(step: PreparedScoreLoopRunChainStep): boolean {
  return (step.status === "continued" || step.status === "failed") &&
    step.executed &&
    isContinuableScoreLadderEvidenceFailure(step, step.exitCode);
}

function scoreLadderContinuableFailureStepIds(steps: readonly PreparedScoreLoopRunChainStep[]): string[] {
  return steps
    .filter((step) => isContinuableScoreLadderExecutedStepFailure(step))
    .map((step) => step.id);
}

function scoreLadderBlockingFailedStep(
  steps: readonly PreparedScoreLoopRunChainStep[]
): PreparedScoreLoopRunChainStep | undefined {
  return steps.find((step) =>
    (step.status === "blocked" || step.status === "failed") &&
    !isContinuableScoreLadderExecutedStepFailure(step)
  );
}

function isContinuableScoreLoopEvidenceFailure(
  step: PreparedScoreLoopRunChainStep,
  exitCode: number | undefined,
  hasDownstreamOfficialImport: boolean
): boolean {
  if (!isOfficialRunChainStepId(step.id) || exitCode === undefined || exitCode === 0) {
    return false;
  }
  const argv = step.parsed?.argv ?? [];
  if (!argv.includes("official-run")) {
    return false;
  }
  const inlineImport = argv.includes("--import") &&
    argv.includes("--evidence-out") &&
    argv.includes("--feedback-out");
  return inlineImport || hasDownstreamOfficialImport;
}

function isOfficialRunChainStepId(stepId: string): boolean {
  return stepId === "official-run" || stepId === "post-repair-official-run";
}

function isContinuableScoreLoopExecutedStepFailure(
  step: PreparedScoreLoopRunChainStep,
  hasDownstreamOfficialImport: boolean
): boolean {
  return (step.status === "continued" || step.status === "failed") &&
    step.executed &&
    isContinuableScoreLoopEvidenceFailure(step, step.exitCode, hasDownstreamOfficialImport);
}

function scoreLoopContinuableFailureStepIds(
  steps: readonly PreparedScoreLoopRunChainStep[],
  hasDownstreamOfficialImport: boolean
): string[] {
  return steps
    .filter((step) => isContinuableScoreLoopExecutedStepFailure(step, hasDownstreamOfficialImport))
    .map((step) => step.id);
}

function scoreLoopBlockingFailedStep(
  steps: readonly PreparedScoreLoopRunChainStep[],
  hasDownstreamOfficialImport: boolean
): PreparedScoreLoopRunChainStep | undefined {
  return steps.find((step) =>
    (step.status === "blocked" || step.status === "failed") &&
    !isContinuableScoreLoopExecutedStepFailure(step, hasDownstreamOfficialImport)
  );
}

export async function benchScoreLoopNextCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, SCORE_LOOP_NEXT_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench score-loop-next <score-loop.json> [--require-decision-action repair] [--check] [--json]");
  }
  const plan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const requiredAction = valueAfter(args, "--require-decision-action") ?? valueAfter(args, "--require-action");
  const decisionCommand = plan.commands.decisionCommand;
  const strategySnapshot = terminalBenchScoreLoopRunNextStrategySnapshot(plan);
  const checkPassed = (requiredAction === undefined || plan.decision.action === requiredAction) &&
    (!hasFlag(args, "--check") || decisionCommand !== undefined);
  const output = cleanCliJson({
    scoreLoopPath,
    planId: plan.planId,
    decisionAction: plan.decision.action,
    requiredAction,
    requiredActionPassed: requiredAction === undefined ? undefined : plan.decision.action === requiredAction,
    decisionCommandAvailable: decisionCommand !== undefined,
    decisionCommand,
    readyForBroaderRun: plan.decision.readyForBroaderRun,
    readyForSubmissionDryRun: plan.decision.readyForSubmissionDryRun,
    blockers: plan.decision.blockers,
    recommendations: plan.decision.recommendations,
    nextActions: plan.nextActions,
    strategy: cleanCliJson({
      source: strategySnapshot.source,
      recommendedStrategyIds: strategySnapshot.recommendedStrategyIds,
      strategyEnv: strategySnapshot.strategyEnv,
      rationale: cleanCliJson({
        summary: strategySnapshot.rationaleSummary,
        findingKinds: strategySnapshot.findingKinds,
        findingCount: strategySnapshot.findingCount,
        causeCounts: strategySnapshot.causeCounts,
        strategyRationales: strategySnapshot.strategyRationales,
        evidenceRefs: strategySnapshot.evidenceRefs,
        sourceRefs: strategySnapshot.sourceRefs
      })
    }),
    summary: summarizeTerminalBenchScoreLoopPlan(plan),
    checkPassed
  });
  if (hasFlag(args, "--json")) {
    writeJson(output);
    return checkPassed ? 0 : 1;
  }

  process.stdout.write([
    `Terminal-Bench score-loop next: ${plan.planId}`,
    `Decision: ${plan.decision.action}`,
    requiredAction !== undefined ? `Required action: ${requiredAction} (${plan.decision.action === requiredAction ? "passed" : "failed"})` : undefined,
    `Decision command: ${decisionCommand ?? "unavailable"}`,
    strategySnapshot.rationaleSummary !== undefined ? `Strategy rationale: ${strategySnapshot.rationaleSummary}` : undefined,
    `Broader run ready: ${plan.decision.readyForBroaderRun ? "yes" : "no"}`,
    `Submission dry run ready: ${plan.decision.readyForSubmissionDryRun ? "yes" : "no"}`,
    `Blockers: ${plan.decision.blockers.length}`,
    ...plan.decision.recommendations.map((recommendation) => `- recommendation: ${recommendation}`),
    ...plan.nextActions.map((action) => `- next-action: ${action}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return checkPassed ? 0 : 1;
}

export async function benchScoreLoopRunNextCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, SCORE_LOOP_RUN_NEXT_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench score-loop-run-next <score-loop.json> [--require-decision-action repair] [--out receipt.json] [--execute] [--cwd path] [--omega-cli packages/cli/dist/index.js] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-loop-run-next, not both.");
  }

  const plan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const requiredAction = valueAfter(args, "--require-decision-action") ?? valueAfter(args, "--require-action");
  const decisionCommand = plan.commands.decisionCommand;
  const requiredActionPassed = requiredAction === undefined || plan.decision.action === requiredAction;
  const executableCommand = decisionCommand !== undefined
    ? parseOmegaCliDecisionCommand(decisionCommand)
    : undefined;
  const commandAvailable = executableCommand !== undefined;
  const checkPassed = requiredActionPassed && commandAvailable;
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const omegaCliPath = omegaCliPathFromArgs(args);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  const strategySnapshot = terminalBenchScoreLoopRunNextStrategySnapshot(plan);
  const baseOutput = cleanCliJson({
    scoreLoopPath,
    planId: plan.planId,
    decisionAction: plan.decision.action,
    requiredAction,
    requiredActionPassed,
    decisionCommandAvailable: commandAvailable,
    decisionCommand,
    executable: executableCommand?.executable,
    argv: executableCommand?.argv,
    cwd,
    omegaCliPath,
    executionMode: execute ? "execute" : "dry-run",
    strategy: strategySnapshot,
    checkPassed
  });
  const receiptMetadata = cleanCliJson({
    source: "omega-cli",
    command: "bench score-loop-run-next",
    scoreLoopPath,
    ...(out !== undefined ? { out } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
  });

  if (!checkPassed || !execute) {
    const receipt = createTerminalBenchScoreLoopRunNextReceipt({
      scoreLoopPlan: plan,
      scoreLoopPath: maskKnownSecretValues(scoreLoopPath),
      ...(requiredAction !== undefined ? { requiredAction: maskKnownSecretValues(requiredAction) } : {}),
      requiredActionPassed,
      commandAvailable,
      ...(decisionCommand !== undefined ? { decisionCommand } : {}),
      ...(executableCommand !== undefined ? { executable: executableCommand.executable, argv: executableCommand.argv } : {}),
      executionMode: "dry-run",
      executed: false,
      ...(cwd !== undefined ? { cwd: maskKnownSecretValues(cwd) } : {}),
      metadata: maskKnownSecretValuesInJson(receiptMetadata)
    });
    const receiptJson = terminalBenchScoreLoopRunNextReceiptToJson(receipt);
    if (out !== undefined) {
      await writeJsonFile(out, receiptJson);
    }
    if (hasFlag(args, "--json")) {
      writeJson({
        ...baseOutput,
        ...(out !== undefined ? { out: maskEchoedField(out) } : {}),
        receipt: receiptJson
      });
    } else {
      process.stdout.write([
        `Terminal-Bench score-loop run-next: ${maskEchoedSpan(plan.planId)}`,
        `Decision: ${maskEchoedSpan(plan.decision.action)}`,
        requiredAction !== undefined ? `Required action: ${maskEchoedSpan(requiredAction)} (${maskEchoedSpan(requiredActionPassed ? "passed" : "failed")})` : undefined,
        `Decision command: ${maskEchoedSpan(decisionCommand ?? "unavailable")}`,
        `Execution mode: dry-run`,
        out !== undefined ? `Receipt: ${maskEchoedSpan(out)}` : undefined,
        executableCommand !== undefined ? `Executable: ${maskEchoedSpan(executableCommand.executable)}` : undefined,
        executableCommand !== undefined ? `Arguments: ${maskEchoedSpan(executableCommand.argv.slice(1).join(" "))}` : undefined,
        !checkPassed ? `Check: failed` : `Check: passed`
      ].filter((line): line is string => line !== undefined).join("\n") + "\n");
    }
    return checkPassed ? 0 : 1;
  }

  const run = await runParsedDecisionCommand(executableCommand, {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    capture: hasFlag(args, "--json")
  });
  const receipt = createTerminalBenchScoreLoopRunNextReceipt({
    scoreLoopPlan: plan,
    scoreLoopPath,
    ...(requiredAction !== undefined ? { requiredAction } : {}),
    requiredActionPassed,
    commandAvailable,
    ...(decisionCommand !== undefined ? { decisionCommand } : {}),
    executable: executableCommand.executable,
    argv: executableCommand.argv,
    executionMode: "execute",
    executed: true,
    ...(cwd !== undefined ? { cwd } : {}),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    exitCode: run.exitCode,
    ...(run.signal !== undefined ? { signal: run.signal } : {}),
    ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
    ...(run.stderr !== undefined ? { stderr: run.stderr } : {}),
    metadata: receiptMetadata
  });
  const receiptJson = terminalBenchScoreLoopRunNextReceiptToJson(receipt);
  if (out !== undefined) {
    await writeJsonFile(out, receiptJson);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...baseOutput,
      ...(out !== undefined ? { out: maskEchoedField(out) } : {}),
      executed: true,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      durationMs: run.durationMs,
      exitCode: run.exitCode,
      signal: run.signal,
      stdout: run.stdout,
      stderr: run.stderr,
      receipt: receiptJson
    });
  }
  return run.exitCode;
}

export async function benchScoreLoopRunChainCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, SCORE_LOOP_RUN_CHAIN_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench score-loop-run-chain <score-loop.json> [--require-decision-action repair] [--out receipt.json] [--execute] [--cwd path] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--max-steps N] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-loop-run-chain, not both.");
  }

  const plan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const requiredAction = valueAfter(args, "--require-decision-action") ?? valueAfter(args, "--require-action");
  const requiredActionPassed = requiredAction === undefined || plan.decision.action === requiredAction;
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  const maxSteps = optionalInt(args, "--max-steps");
  const definitions = scoreLoopRunChainDefinitions(plan).slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);
  const executionMode = execute ? "execute" : "dry-run";
  const hasDownstreamOfficialImport = definitions.some((definition) => definition.id === "official-import");
  let steps = prepareScoreLoopRunChainSteps(definitions, {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {})
  });

  if (requiredActionPassed && execute && steps.every((step) => step.status === "ready")) {
    const executedSteps: PreparedScoreLoopRunChainStep[] = [];
    let failed = false;
    for (const step of steps) {
      if (failed) {
        executedSteps.push({ ...step, status: "skipped", executed: false });
        continue;
      }
      const parsed = step.parsed;
      if (parsed === undefined) {
        executedSteps.push({ ...step, status: "blocked", executed: false });
        failed = true;
        continue;
      }
      const run = await runParsedDecisionCommand(parsed, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        capture: hasFlag(args, "--json")
      });
      const continued = isContinuableScoreLoopEvidenceFailure(step, run.exitCode, hasDownstreamOfficialImport);
      const status = run.exitCode === 0 ? "passed" : continued ? "continued" : "failed";
      executedSteps.push({
        ...step,
        status,
        executed: true,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        durationMs: run.durationMs,
        exitCode: run.exitCode,
        ...(run.signal !== undefined ? { signal: run.signal } : {}),
        ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
        ...(run.stderr !== undefined ? { stderr: run.stderr } : {})
      });
      failed = status === "failed";
    }
    steps = executedSteps;
  }
  const continuedAfterFailureStepIds = scoreLoopContinuableFailureStepIds(steps, hasDownstreamOfficialImport);
  const blockingFailedStep = scoreLoopBlockingFailedStep(steps, hasDownstreamOfficialImport);
  const metadata = cleanCliJson({
    source: "omega-cli",
    command: "bench score-loop-run-chain",
    scoreLoopPath,
    ...(out !== undefined ? { out } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    continuedAfterFailureStepIds
  });

  const receipt = createTerminalBenchScoreLoopRunChainReceipt({
    scoreLoopPlan: plan,
    scoreLoopPath,
    ...(requiredAction !== undefined ? { requiredAction } : {}),
    requiredActionPassed,
    executionMode,
    executed: execute,
    steps: steps.map((step) => ({
      id: step.id,
      command: step.command,
      ...(step.parsed !== undefined ? { executable: step.parsed.executable, argv: step.parsed.argv } : {}),
      required: step.required,
      status: step.status,
      executed: step.executed,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
      ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
      ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
      ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
      ...(step.signal !== undefined ? { signal: step.signal } : {}),
      ...(step.stdout !== undefined ? { stdout: step.stdout } : {}),
      ...(step.stderr !== undefined ? { stderr: step.stderr } : {})
    })),
    metadata
  });
  const receiptJson = terminalBenchScoreLoopRunChainReceiptToJson(receipt);
  if (out !== undefined) {
    await writeJsonFile(out, receiptJson);
  }
  const output = cleanCliJson({
    scoreLoopPath,
    planId: plan.planId,
    decisionAction: plan.decision.action,
    requiredAction,
    requiredActionPassed,
    executionMode,
    executed: execute,
    chainStatus: receipt.chain.status,
    stepCount: receipt.chain.steps.length,
    failedStepId: receipt.chain.failedStepId,
    continuedAfterFailureStepIds,
    blockingFailedStepId: blockingFailedStep?.id,
    steps: receipt.chain.steps.map((step) => ({
      id: step.id,
      command: step.command,
      executable: step.executable,
      argv: step.argv,
      status: step.status,
      executed: step.executed,
      exitCode: step.exitCode,
      signal: step.signal
    })),
    ...(out !== undefined ? { out } : {}),
    receipt: receiptJson
  });
  if (hasFlag(args, "--json")) {
    writeJson(output);
  } else {
    process.stdout.write([
      `Terminal-Bench score-loop run-chain: ${plan.planId}`,
      `Decision: ${plan.decision.action}`,
      requiredAction !== undefined ? `Required action: ${requiredAction} (${requiredActionPassed ? "passed" : "failed"})` : undefined,
      `Execution mode: ${executionMode}`,
      `Chain status: ${receipt.chain.status}`,
      out !== undefined ? `Receipt: ${out}` : undefined,
      "",
      "Steps:",
      ...receipt.chain.steps.map((step) => `- ${step.id}: ${step.status} ${step.command}`)
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  if (receipt.chain.status === "passed" || receipt.chain.status === "ready") {
    return 0;
  }
  if (blockingFailedStep === undefined && continuedAfterFailureStepIds.length > 0) {
    return 0;
  }
  return blockingFailedStep?.exitCode !== undefined && blockingFailedStep.exitCode !== 0 ? blockingFailedStep.exitCode : 1;
}

export async function benchScoreLoopRepairChainCommand(args: string[]): Promise<number> {
  const dispatchPlanPath = valueAfter(args, "--dispatch-plan") ??
    valueAfter(args, "--plan") ??
    firstPositionalArg(args, SCORE_LOOP_REPAIR_CHAIN_VALUE_FLAGS);
  if (dispatchPlanPath === undefined) {
    throw new Error("Usage: omega bench score-loop-repair-chain <dispatch-plan.json> [--score-loop score-loop.json] [--out receipt.json] [--execute] [--cwd path] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--include-learned-policy] [--max-steps N] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-loop-repair-chain, not both.");
  }

  const dispatchPlan = parseOmegaDelegatedWorkDispatchPlan(
    parseJsonOfFile(await readFile(dispatchPlanPath, "utf8"), dispatchPlanPath),
    { sourceRef: dispatchPlanPath }
  );
  const dispatchMetadata = dispatchPlan.metadata ?? {};
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--score-loop-plan") ??
    dispatchPlanMetadataString(dispatchMetadata, "scoreLoopPath");
  if (scoreLoopPath === undefined) {
    throw new Error("omega bench score-loop-repair-chain requires --score-loop or dispatch plan metadata.scoreLoopPath.");
  }
  const scoreLoopPlan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const requiredActionPassed = scoreLoopPlan.decision.action === "repair";
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const envFilePath = benchRunnerEnvFilePath(args) ?? dispatchPlanMetadataString(dispatchMetadata, "envFilePath");
  const omegaCliPath = omegaCliPathFromArgs(args);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  const maxSteps = optionalInt(args, "--max-steps");
  const includeLearnedPolicy = hasFlag(args, "--include-learned-policy") ||
    hasFlag(args, "--with-team-memory") ||
    hasFlag(args, "--learned-policy");
  const definitions = scoreLoopRepairChainDefinitions({
    dispatchPlan,
    dispatchPlanPath,
    scoreLoopPath,
    includeLearnedPolicy,
    mailboxStorePath: valueAfter(args, "--mailbox-store") ??
      dispatchPlanMetadataString(dispatchMetadata, "mailboxStorePath") ??
      ".omega/agent-mailboxes.json",
    delegatedWorkStorePath: valueAfter(args, "--delegated-work-store") ??
      valueAfter(args, "--store") ??
      dispatchPlanMetadataString(dispatchMetadata, "delegatedWorkStorePath") ??
      ".omega/delegated-work.json",
    model: valueAfter(args, "--model") ?? DEFAULT_OMEGA_TERMINAL_BENCH_MODEL,
    apiKeyEnv: valueAfter(args, "--api-key-env") ??
      valueAfter(args, "--omega-api-key-env") ??
      DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV,
    sandboxRoot: valueAfter(args, "--sandbox-root") ?? ".",
    memoryStorePath: valueAfter(args, "--memory-store") ??
      valueAfter(args, "--team-optimization-memory-store") ??
      valueAfter(args, "--team-memory-store") ??
      ".omega/memory.json",
    teamOptimizationAgentId: valueAfter(args, "--team-optimization-agent-id") ??
      valueAfter(args, "--agent-id") ??
      "agent:terminal-bench-score-loop",
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    workerPoolEvalOutPath: valueAfter(args, "--worker-pool-eval-out") ??
      valueAfter(args, "--pool-eval-out") ??
      valueAfter(args, "--eval-out") ??
      scoreLoopDispatchWorkerPoolEvalOutPath(dispatchPlanPath)
  }).slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);
  const executionMode = execute ? "execute" : "dry-run";
  let steps = prepareScoreLoopRunChainSteps(definitions, {
    ...(cwd !== undefined ? { cwd } : {})
  });

  if (requiredActionPassed && execute && steps.every((step) => step.status === "ready")) {
    const executedSteps: PreparedScoreLoopRunChainStep[] = [];
    let failed = false;
    for (const step of steps) {
      if (failed) {
        executedSteps.push({ ...step, status: "skipped", executed: false });
        continue;
      }
      const parsed = step.parsed;
      if (parsed === undefined) {
        executedSteps.push({ ...step, status: "blocked", executed: false });
        failed = true;
        continue;
      }
      const run = await runParsedDecisionCommand(parsed, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        capture: hasFlag(args, "--json")
      });
      const status = run.exitCode === 0 ? "passed" : "failed";
      executedSteps.push({
        ...step,
        status,
        executed: true,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        durationMs: run.durationMs,
        exitCode: run.exitCode,
        ...(run.signal !== undefined ? { signal: run.signal } : {}),
        ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
        ...(run.stderr !== undefined ? { stderr: run.stderr } : {})
      });
      failed = status === "failed";
    }
    steps = executedSteps;
  }

  const repairCycleRunReceiptOutPath = out !== undefined
    ? defaultScoreLoopRepairCycleRunReceiptPath(out)
    : undefined;
  const postRepairReentry = scoreLoopPostRepairReentryPlan({
    scoreLoopPlan,
    scoreLoopPath,
    delegatedWorkStorePath: valueAfter(args, "--delegated-work-store") ??
      valueAfter(args, "--store") ??
      dispatchPlanMetadataString(dispatchMetadata, "delegatedWorkStorePath") ??
      ".omega/delegated-work.json",
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
  });
  const repairCycleRunCommand = out !== undefined && repairCycleRunReceiptOutPath !== undefined
    ? scoreLoopRepairCycleRunCommand({
        repairChainReceiptPath: out,
        scoreLoopPath,
        delegatedWorkStorePath: postRepairReentry.delegatedWorkStorePath,
        nextScoreLoopOut: postRepairReentry.nextScoreLoopOut,
        out: repairCycleRunReceiptOutPath,
        ...(envFilePath !== undefined ? { envFilePath } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
      })
    : undefined;
  const nextCommands = cleanCliJson({
    repairCycleRun: repairCycleRunCommand,
    ...postRepairReentry.nextCommands
  });

  const receipt = createTerminalBenchScoreLoopRunChainReceipt({
    scoreLoopPlan,
    scoreLoopPath,
    requiredAction: "repair",
    requiredActionPassed,
    executionMode,
    executed: execute,
    steps: steps.map((step) => ({
      id: step.id,
      command: step.command,
      ...(step.parsed !== undefined ? { executable: step.parsed.executable, argv: step.parsed.argv } : {}),
      required: step.required,
      status: step.status,
      executed: step.executed,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
      ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
      ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
      ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
      ...(step.signal !== undefined ? { signal: step.signal } : {}),
      ...(step.stdout !== undefined ? { stdout: step.stdout } : {}),
      ...(step.stderr !== undefined ? { stderr: step.stderr } : {})
    })),
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-loop-repair-chain",
      dispatchPlanPath,
      scoreLoopPath,
      includeLearnedPolicy,
      delegatedWorkStorePath: postRepairReentry.delegatedWorkStorePath,
      nextCommands,
      ...(out !== undefined ? { out } : {}),
      ...(repairCycleRunReceiptOutPath !== undefined ? { repairCycleRunReceiptOutPath } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
    })
  });
  const receiptJson = terminalBenchScoreLoopRunChainReceiptToJson(receipt);
  if (out !== undefined) {
    await writeJsonFile(out, receiptJson);
  }
  const output = cleanCliJson({
    dispatchPlanPath,
    scoreLoopPath,
    planId: scoreLoopPlan.planId,
    dispatchPlanId: dispatchPlan.planId,
    decisionAction: scoreLoopPlan.decision.action,
    requiredActionPassed,
    includeLearnedPolicy,
    executionMode,
    executed: execute,
    chainStatus: receipt.chain.status,
    stepCount: receipt.chain.steps.length,
    failedStepId: receipt.chain.failedStepId,
    steps: receipt.chain.steps.map((step) => ({
      id: step.id,
      command: step.command,
      executable: step.executable,
      argv: step.argv,
      status: step.status,
      executed: step.executed,
      exitCode: step.exitCode,
      signal: step.signal
    })),
    ...(out !== undefined ? { out } : {}),
    ...(repairCycleRunReceiptOutPath !== undefined ? { repairCycleRunReceiptOutPath } : {}),
    nextCommands,
    receipt: receiptJson
  });
  if (hasFlag(args, "--json")) {
    writeJson(output);
  } else {
    process.stdout.write([
      `Terminal-Bench score-loop repair chain: ${scoreLoopPlan.planId}`,
      `Dispatch plan: ${dispatchPlan.planId}`,
      `Decision: ${scoreLoopPlan.decision.action}`,
      `Required repair action: ${requiredActionPassed ? "passed" : "failed"}`,
      `Execution mode: ${executionMode}`,
      `Chain status: ${receipt.chain.status}`,
      out !== undefined ? `Receipt: ${out}` : undefined,
      "",
      "Steps:",
      ...receipt.chain.steps.map((step) => `- ${step.id}: ${step.status} ${step.command}`),
      "",
      "Next commands:",
      typeof nextCommands.repairCycleRun === "string" ? `- repair-cycle-run: ${nextCommands.repairCycleRun}` : undefined,
      typeof nextCommands.attemptFeedback === "string" ? `- attempt-feedback-after-repair: ${nextCommands.attemptFeedback}` : undefined,
      typeof nextCommands.officialPlan === "string" ? `- official-plan-after-repair: ${nextCommands.officialPlan}` : undefined,
      typeof nextCommands.officialPreflight === "string" ? `- official-preflight-after-repair: ${nextCommands.officialPreflight}` : undefined,
      typeof nextCommands.officialRun === "string" ? `- official-run-after-repair: ${nextCommands.officialRun}` : undefined,
      typeof nextCommands.officialImport === "string" ? `- official-import-after-repair: ${nextCommands.officialImport}` : undefined,
      typeof nextCommands.officialGate === "string" ? `- official-gate-after-repair: ${nextCommands.officialGate}` : undefined,
      typeof nextCommands.dashboard === "string" ? `- dashboard-after-repair: ${nextCommands.dashboard}` : undefined,
      typeof nextCommands.scoreLoop === "string" ? `- score-loop-after-repair: ${nextCommands.scoreLoop}` : undefined
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  if (receipt.chain.status === "passed" || receipt.chain.status === "ready") {
    return 0;
  }
  const failedStep = receipt.chain.steps.find((step) => step.status === "failed");
  return failedStep?.exitCode !== undefined && failedStep.exitCode !== 0 ? failedStep.exitCode : 1;
}

export async function benchScoreLoopRepairCycleRunCommand(args: string[]): Promise<number> {
  const repairChainReceiptPath = valueAfter(args, "--repair-chain-receipt") ??
    valueAfter(args, "--repair-receipt") ??
    valueAfter(args, "--receipt") ??
    firstPositionalArg(args, SCORE_LOOP_REPAIR_CYCLE_VALUE_FLAGS);
  if (repairChainReceiptPath === undefined) {
    throw new Error("Usage: omega bench score-loop-repair-cycle-run --repair-chain-receipt receipt.json --score-loop score-loop.json [--delegated-work-store .omega/delegated-work.json] [--next-score-loop-out score-loop.json] [--out receipt.json] [--execute] [--cwd path] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-loop-repair-cycle-run, not both.");
  }

  const repairChainReceipt = await readJsonObjectFile(repairChainReceiptPath);
  const receiptScoreLoop = isJsonObject(repairChainReceipt.scoreLoop) ? repairChainReceipt.scoreLoop : undefined;
  const receiptMetadata = isJsonObject(repairChainReceipt.metadata) ? repairChainReceipt.metadata : undefined;
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--score-loop-plan") ??
    valueAfter(args, "--plan") ??
    stringJsonValue(receiptScoreLoop?.path);
  if (scoreLoopPath === undefined) {
    throw new Error("omega bench score-loop-repair-cycle-run requires --score-loop or repair receipt scoreLoop.path.");
  }

  const scoreLoopPlan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  const delegatedWorkStorePath = valueAfter(args, "--delegated-work-store") ??
    valueAfter(args, "--store") ??
    stringJsonValue(receiptMetadata?.delegatedWorkStorePath) ??
    ".omega/delegated-work.json";
  const nextScoreLoopOut = valueAfter(args, "--next-score-loop-out");
  const repairChainGate = validateScoreLoopRepairChainReceipt(repairChainReceipt, scoreLoopPlan);
  const postRepairReentry = scoreLoopPostRepairReentryPlan({
    scoreLoopPlan,
    scoreLoopPath,
    delegatedWorkStorePath,
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    ...(nextScoreLoopOut !== undefined ? { nextScoreLoopOut } : {})
  });

  let steps = prepareScoreLoopRunChainSteps(postRepairReentry.definitions, {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {})
  });
  let nextScoreLoop: JsonObject | undefined;
  let nextScoreLoopReadError: string | undefined;
  const readySteps = steps.every((step) => step.status === "ready");
  const checkPassed = repairChainGate.passed && readySteps && postRepairReentry.nextScoreLoopCommand !== undefined;
  let cycleStatus: "blocked" | "ready" | "passed" | "failed" = checkPassed ? "ready" : "blocked";

  if (execute && checkPassed) {
    const executedSteps: PreparedScoreLoopRunChainStep[] = [];
    let failed = false;
    for (const step of steps) {
      if (failed) {
        executedSteps.push({ ...step, status: "skipped", executed: false });
        continue;
      }
      const parsed = step.parsed;
      if (parsed === undefined) {
        executedSteps.push({ ...step, status: "blocked", executed: false });
        failed = true;
        continue;
      }
      const run = await runParsedDecisionCommand(parsed, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        capture: true
      });
      const status = run.exitCode === 0 ? "passed" : "failed";
      executedSteps.push({
        ...step,
        status,
        executed: true,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        durationMs: run.durationMs,
        exitCode: run.exitCode,
        ...(run.signal !== undefined ? { signal: run.signal } : {}),
        ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
        ...(run.stderr !== undefined ? { stderr: run.stderr } : {})
      });
      failed = status === "failed";
    }
    steps = executedSteps;
    cycleStatus = scoreLoopBlockingFailedStep(
      steps,
      postRepairReentry.definitions.some((definition) => definition.id === "post-repair-official-import")
    ) === undefined &&
      steps.every((step) => step.status === "passed" || isContinuableScoreLoopExecutedStepFailure(step, true))
      ? "passed"
      : "failed";
    if (cycleStatus === "passed") {
      try {
        nextScoreLoop = await readJsonObjectFile(executionOutputReadPath(postRepairReentry.nextScoreLoopOut, cwd));
      } catch (error) {
        nextScoreLoopReadError = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
        cycleStatus = "failed";
      }
    }
  }

  const stepIssues = steps
    .filter((step) => step.status === "blocked" || step.status === "failed")
    .map((step) => `${step.id}: ${step.status}`);
  const blockers = uniqueCliStrings([
    ...repairChainGate.reasons,
    ...(postRepairReentry.nextScoreLoopCommand !== undefined ? [] : ["post-repair score-loop re-entry command is unavailable"]),
    ...stepIssues
  ]);
  const compareOut = out !== undefined ? defaultScoreLoopRepairCycleCompareReceiptPath(out) : undefined;
  const repairCycleNextCommands = cleanCliJson({
    ...postRepairReentry.nextCommands,
    ...(out !== undefined ? {
      compare: scoreLoopRepairCycleCompareCliCommand({
        repairCycleRunReceiptPath: out,
        previousScoreLoopPath: scoreLoopPath,
        nextScoreLoopPath: postRepairReentry.nextScoreLoopOut,
        ...(compareOut !== undefined ? { out: compareOut } : {})
      })
    } : {})
  });
  const receiptShape = cleanCliJson({
    protocol: "omega-terminal-bench-score-loop-repair-cycle-run/v0",
    createdAt: new Date().toISOString(),
    scoreLoop: {
      planId: scoreLoopPlan.planId,
      fingerprint: scoreLoopPlan.fingerprint,
      path: scoreLoopPath
    },
    decision: {
      action: scoreLoopPlan.decision.action,
      requiredAction: "repair",
      requiredActionPassed: repairChainGate.passed
    },
    strategy: terminalBenchScoreLoopRunNextStrategySnapshot(scoreLoopPlan),
    executionMode: execute ? "execute" : "dry-run",
    status: cycleStatus,
    checkPassed,
    blockers,
    repairChain: {
      receiptPath: repairChainReceiptPath,
      receiptId: repairChainGate.receiptId,
      status: repairChainGate.chainStatus,
      executed: repairChainGate.executed,
      valid: repairChainGate.passed,
      stepCount: repairChainGate.stepCount,
      reasons: repairChainGate.reasons
    },
    reentry: {
      available: postRepairReentry.nextScoreLoopCommand !== undefined,
      nextCommands: repairCycleNextCommands,
      nextScoreLoopCommand: postRepairReentry.nextScoreLoopCommand,
      nextScoreLoopOut: postRepairReentry.nextScoreLoopOut,
      officialEvidencePath: postRepairReentry.officialEvidencePath,
      officialFailureFeedbackPath: postRepairReentry.officialFailureFeedbackPath,
      executed: execute && checkPassed,
      readError: nextScoreLoopReadError,
      nextScoreLoopPlanId: typeof nextScoreLoop?.planId === "string" ? nextScoreLoop.planId : undefined,
      nextScoreLoopFingerprint: typeof nextScoreLoop?.fingerprint === "string" ? nextScoreLoop.fingerprint : undefined
    },
    chain: {
      mode: execute ? "execute" : "dry-run",
      executed: execute && checkPassed,
      status: cycleStatus,
      steps: steps.map(scoreLoopRepairCycleReceiptStep),
      failedStepId: steps.find((step) => step.status === "failed" || step.status === "blocked")?.id
    },
    postStepCommands: steps.map((step) => step.command),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Repair-cycle receipts bind a validated repair-chain receipt to fresh official rerun commands.",
        "They store command argv, artifact paths, statuses, and output hashes only.",
        "They do not store raw Harbor output, task instructions, withheld verification cases, solution files, or worker terminal logs."
      ]
    },
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-loop-repair-cycle-run",
      repairChainReceiptPath,
      scoreLoopPath,
      delegatedWorkStorePath,
      compareOut,
      ...(out !== undefined ? { out } : {}),
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
    })
  });
  const fingerprint = stableCliFingerprint(receiptShape);
  const receipt = cleanCliJson({
    ...receiptShape,
    id: `tb-score-loop-repair-cycle-run-${fingerprint.slice(0, 16)}`,
    fingerprint
  });
  if (out !== undefined) {
    await writeJsonFile(out, receipt);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      receipt,
      nextCommands: repairCycleNextCommands
    });
  } else {
    process.stdout.write([
      `Terminal-Bench score-loop repair cycle run: ${scoreLoopPlan.planId}`,
      `Repair receipt: ${repairChainReceiptPath}`,
      `Repair receipt valid: ${repairChainGate.passed ? "yes" : "no"}`,
      `Execution mode: ${execute ? "execute" : "dry-run"}`,
      `Status: ${cycleStatus}`,
      postRepairReentry.nextScoreLoopCommand !== undefined
        ? `Next score-loop: ${postRepairReentry.nextScoreLoopCommand}`
        : "Next score-loop: unavailable",
      ...blockers.map((blocker) => `- blocker: ${blocker}`),
      out !== undefined ? `Receipt: ${out}` : undefined
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  if (cycleStatus === "passed" || cycleStatus === "ready") {
    return 0;
  }
  const failedStep = steps.find((step) => step.status === "failed" && step.exitCode !== undefined);
  return failedStep?.exitCode !== undefined && failedStep.exitCode !== 0 ? failedStep.exitCode : 1;
}

export async function benchScoreLoopRepairCycleCompareCommand(args: string[]): Promise<number> {
  const repairCycleRunReceiptPath = valueAfter(args, "--repair-cycle-run-receipt") ??
    valueAfter(args, "--repair-cycle-receipt") ??
    valueAfter(args, "--receipt") ??
    firstPositionalArg(args, SCORE_LOOP_REPAIR_CYCLE_COMPARE_VALUE_FLAGS);
  if (repairCycleRunReceiptPath === undefined) {
    throw new Error("Usage: omega bench score-loop-repair-cycle-compare --repair-cycle-run-receipt receipt.json --previous-score-loop before.json --next-score-loop after.json [--out receipt.json] [--check] [--json]");
  }

  const repairCycleRunReceipt = await readJsonObjectFile(repairCycleRunReceiptPath);
  const receiptScoreLoop = isJsonObject(repairCycleRunReceipt.scoreLoop) ? repairCycleRunReceipt.scoreLoop : undefined;
  const receiptReentry = isJsonObject(repairCycleRunReceipt.reentry) ? repairCycleRunReceipt.reentry : undefined;
  const previousScoreLoopPath = valueAfter(args, "--previous-score-loop") ??
    valueAfter(args, "--before-score-loop") ??
    valueAfter(args, "--score-loop") ??
    valueAfter(args, "--score-loop-plan") ??
    valueAfter(args, "--plan") ??
    stringJsonValue(receiptScoreLoop?.path);
  const nextScoreLoopPath = valueAfter(args, "--next-score-loop") ??
    valueAfter(args, "--after-score-loop") ??
    stringJsonValue(receiptReentry?.nextScoreLoopOut);
  if (previousScoreLoopPath === undefined) {
    throw new Error("omega bench score-loop-repair-cycle-compare requires --previous-score-loop or repair-cycle receipt scoreLoop.path.");
  }
  if (nextScoreLoopPath === undefined) {
    throw new Error("omega bench score-loop-repair-cycle-compare requires --next-score-loop or repair-cycle receipt reentry.nextScoreLoopOut.");
  }

  const previousPlan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(previousScoreLoopPath, "utf8"), previousScoreLoopPath), previousScoreLoopPath);
  const nextPlan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(nextScoreLoopPath, "utf8"), nextScoreLoopPath), nextScoreLoopPath);
  const requiredScore = optionalNumber(args, "--target-score") ??
    optionalNumber(args, "--required-score") ??
    nextPlan.target.requiredScore ??
    previousPlan.target.requiredScore;
  const previousScore = previousPlan.scoring.latestScore;
  const nextScore = nextPlan.scoring.latestScore;
  const scoreDelta = nextScore - previousScore;
  const bestScoreDelta = nextPlan.history.bestScore - previousPlan.history.bestScore;
  const blockerDelta = nextPlan.decision.blockers.length - previousPlan.decision.blockers.length;
  const unresolvedDelta = nextPlan.taskFocus.unresolvedTaskIds.length - previousPlan.taskFocus.unresolvedTaskIds.length;
  const proofGapDelta = nextPlan.taskFocus.proofGapTaskIds.length - previousPlan.taskFocus.proofGapTaskIds.length;
  const unfinishedDelta = nextPlan.taskFocus.unfinishedTrajectoryTaskIds.length - previousPlan.taskFocus.unfinishedTrajectoryTaskIds.length;
  const integrityDelta = nextPlan.taskFocus.integrityViolationTaskIds.length - previousPlan.taskFocus.integrityViolationTaskIds.length;
  const targetMetBefore = requiredScore !== undefined ? previousScore >= requiredScore : undefined;
  const targetMetAfter = requiredScore !== undefined ? nextScore >= requiredScore : undefined;
  const receiptNextScoreLoopPlanId = stringJsonValue(receiptReentry?.nextScoreLoopPlanId);
  const receiptNextScoreLoopFingerprint = stringJsonValue(receiptReentry?.nextScoreLoopFingerprint);
  const receiptNextScoreLoopOut = stringJsonValue(receiptReentry?.nextScoreLoopOut);
  const repairCycleStatus = stringJsonValue(repairCycleRunReceipt.status);
  const repairCycleValid = repairCycleRunReceipt.protocol === "omega-terminal-bench-score-loop-repair-cycle-run/v0" &&
    (repairCycleStatus === "ready" || repairCycleStatus === "passed") &&
    booleanJsonValue(repairCycleRunReceipt.checkPassed) === true;
  const validationReasons = uniqueCliStrings([
    ...(repairCycleRunReceipt.protocol === "omega-terminal-bench-score-loop-repair-cycle-run/v0"
      ? []
      : ["protocol must be omega-terminal-bench-score-loop-repair-cycle-run/v0"]),
    ...(repairCycleStatus === "ready" || repairCycleStatus === "passed"
      ? []
      : [`repair-cycle-run status is ${repairCycleStatus ?? "missing"}`]),
    ...(booleanJsonValue(repairCycleRunReceipt.checkPassed) === true ? [] : ["repair-cycle-run checkPassed must be true"]),
    ...(stringJsonValue(receiptScoreLoop?.planId) === previousPlan.planId ? [] : ["repair-cycle-run scoreLoop.planId must match previous score-loop plan"]),
    ...(stringJsonValue(receiptScoreLoop?.fingerprint) === previousPlan.fingerprint ? [] : ["repair-cycle-run scoreLoop.fingerprint must match previous score-loop plan"]),
    ...(receiptNextScoreLoopOut === undefined || path.resolve(receiptNextScoreLoopOut) === path.resolve(nextScoreLoopPath)
      ? []
      : ["repair-cycle-run reentry.nextScoreLoopOut must match next score-loop path"]),
    ...(receiptNextScoreLoopPlanId === undefined || receiptNextScoreLoopPlanId === nextPlan.planId
      ? []
      : ["repair-cycle-run reentry.nextScoreLoopPlanId must match next score-loop plan"]),
    ...(receiptNextScoreLoopFingerprint === undefined || receiptNextScoreLoopFingerprint === nextPlan.fingerprint
      ? []
      : ["repair-cycle-run reentry.nextScoreLoopFingerprint must match next score-loop plan"])
  ]);
  const comparisonStatus = validationReasons.length > 0
    ? "blocked"
    : scoreDelta > 0 || bestScoreDelta > 0 || blockerDelta < 0 || unresolvedDelta < 0 || proofGapDelta < 0 || unfinishedDelta < 0 || integrityDelta < 0
      ? "improved"
      : scoreDelta < 0 || bestScoreDelta < 0 || blockerDelta > 0 || unresolvedDelta > 0 || proofGapDelta > 0 || unfinishedDelta > 0 || integrityDelta > 0
        ? "regressed"
        : "unchanged";
  const unchangedTargetBlocked = comparisonStatus === "unchanged" && targetMetAfter !== true;
  const reasons = uniqueCliStrings([
    ...validationReasons,
    ...(unchangedTargetBlocked
      ? ["repair-cycle compare is unchanged and the next score-loop has not met the required target"]
      : [])
  ]);
  const checkPassed = comparisonStatus === "improved" || (comparisonStatus === "unchanged" && targetMetAfter === true);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out");
  const receiptShape = cleanCliJson({
    protocol: "omega-terminal-bench-score-loop-repair-cycle-compare/v0",
    createdAt: new Date().toISOString(),
    repairCycleRun: {
      receiptPath: repairCycleRunReceiptPath,
      receiptId: stringJsonValue(repairCycleRunReceipt.id),
      fingerprint: stringJsonValue(repairCycleRunReceipt.fingerprint),
      status: repairCycleStatus,
      checkPassed: booleanJsonValue(repairCycleRunReceipt.checkPassed),
      valid: repairCycleValid
    },
    previousScoreLoop: scoreLoopComparisonPlanSnapshot(previousPlan, previousScoreLoopPath),
    nextScoreLoop: scoreLoopComparisonPlanSnapshot(nextPlan, nextScoreLoopPath),
    comparison: {
      status: comparisonStatus,
      metric: nextPlan.target.metric,
      requiredScore,
      previousScore,
      nextScore,
      scoreDelta,
      previousBestScore: previousPlan.history.bestScore,
      nextBestScore: nextPlan.history.bestScore,
      bestScoreDelta,
      targetMetBefore,
      targetMetAfter,
      blockerDelta,
      unresolvedDelta,
      proofGapDelta,
      unfinishedDelta,
      integrityDelta,
      nextDecisionAction: nextPlan.decision.action,
      nextReadyForBroaderRun: nextPlan.decision.readyForBroaderRun,
      nextReadyForSubmissionDryRun: nextPlan.decision.readyForSubmissionDryRun,
      recommendations: nextPlan.decision.recommendations,
      reasons
    },
    nextCommands: cleanCliJson({
      scoreLoopNext: `omega bench score-loop-next ${shellQuote(nextScoreLoopPath)} --check --json`,
      decisionCommand: nextPlan.commands.decisionCommand
    }),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Repair-cycle comparison receipts store score-loop ids, scores, deltas, decisions, and blocker counts only.",
        "They do not store raw Harbor output, task instructions, withheld verification cases, solution files, or worker terminal logs."
      ]
    },
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-loop-repair-cycle-compare",
      repairCycleRunReceiptPath,
      previousScoreLoopPath,
      nextScoreLoopPath,
      ...(out !== undefined ? { out } : {})
    })
  });
  const fingerprint = stableCliFingerprint(receiptShape);
  const receipt = cleanCliJson({
    ...receiptShape,
    id: `tb-score-loop-repair-cycle-compare-${fingerprint.slice(0, 16)}`,
    fingerprint,
    checkPassed
  });
  if (out !== undefined) {
    await writeJsonFile(out, receipt);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      receipt,
      summary: {
        status: comparisonStatus,
        metric: nextPlan.target.metric,
        previousScore,
        nextScore,
        scoreDelta,
        bestScoreDelta,
        blockerDelta,
        unresolvedDelta,
        proofGapDelta,
        checkPassed,
        nextDecisionAction: nextPlan.decision.action
      },
      nextCommands: receipt.nextCommands
    });
  } else {
    process.stdout.write([
      `Terminal-Bench score-loop repair-cycle compare: ${comparisonStatus}`,
      `Previous: ${previousPlan.planId} ${previousScore.toFixed(4)}`,
      `Next: ${nextPlan.planId} ${nextScore.toFixed(4)}`,
      `Delta: score=${scoreDelta.toFixed(4)} best=${bestScoreDelta.toFixed(4)} blockers=${blockerDelta} unresolved=${unresolvedDelta} proof-gap=${proofGapDelta}`,
      `Next decision: ${nextPlan.decision.action}`,
      ...reasons.map((reason) => `- blocker: ${reason}`),
      out !== undefined ? `Receipt: ${out}` : undefined
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  return hasFlag(args, "--check") && !checkPassed ? 1 : 0;
}

export async function benchScoreLoopCycleCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, SCORE_LOOP_CYCLE_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench score-loop-cycle <score-loop.json> [--chain-receipt-out receipt.json] [--next-score-loop-out next-score-loop.json] [--execute] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--max-steps N] [--out cycle.json] [--check] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-loop-cycle, not both.");
  }

  const plan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--cycle-out") ?? valueAfter(args, "--plan-out");
  const chainReceiptOut = valueAfter(args, "--chain-receipt-out")
    ?? valueAfter(args, "--run-chain-receipt-out")
    ?? valueAfter(args, "--receipt-out")
    ?? defaultScoreLoopCycleChainReceiptPath(scoreLoopPath);
  const maxSteps = optionalInt(args, "--max-steps");
  const cwd = valueAfter(args, "--cwd");
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const execute = hasFlag(args, "--execute");
  const preset = valueAfter(args, "--preset") ?? plan.target.presetId;
  const metric = valueAfter(args, "--metric") ?? plan.target.metric;
  const requiredScore = optionalNumber(args, "--target-score")
    ?? optionalNumber(args, "--required-score")
    ?? plan.target.requiredScore;
  const definitions = scoreLoopRunChainDefinitions(plan);
  const selectedDefinitions = definitions.slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);
  const selectedStepIds = selectedDefinitions.map((definition) => definition.id);
  const evidenceSource = scoreLoopSelectedEvidenceSource(selectedDefinitions, plan.commands);
  const officialEvidencePath = evidenceSource.officialEvidencePath;
  const officialFailureFeedbackPath = evidenceSource.officialFailureFeedbackPath;
  const nextScoreLoopOut = valueAfter(args, "--next-score-loop-out")
    ?? defaultNextScoreLoopPath(officialEvidencePath, scoreLoopPath);
  const runChainCommand = scoreLoopCycleRunChainCommand({
    scoreLoopPath,
    chainReceiptOut,
    decisionAction: plan.decision.action,
    execute,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
  });
  const actionCanProduceOfficialEvidence = plan.decision.action === "rerun-feedback"
    || plan.decision.action === "start-official-run"
    || plan.decision.action === "broaden-public-subset";
  const reentryAvailable = actionCanProduceOfficialEvidence &&
    evidenceSource.producerStepId !== undefined &&
    officialEvidencePath !== undefined &&
    nextScoreLoopOut !== undefined;
  const nextScoreLoopCommand = reentryAvailable
    ? scoreLoopCycleNextScoreLoopCommand({
        officialEvidencePath,
        ...(officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath } : {}),
        preset,
        metric,
        ...(requiredScore !== undefined ? { requiredScore } : {}),
        ...(envFilePath !== undefined ? { envFilePath } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        nextScoreLoopOut
      })
    : undefined;
  const blockers = [
    ...(plan.decision.action === "repair"
      ? ["selected score-loop action is repair; run dispatch, worker-pool, worker-pool eval, and official rerun evidence before score-loop re-entry"]
      : []),
    ...(plan.decision.action === "submission-dry-run"
      ? ["selected score-loop action is submission-dry-run; review the submission package before starting another score-loop iteration"]
      : []),
    ...(actionCanProduceOfficialEvidence && evidenceSource.producerStepId === undefined
      ? ["selected run-chain step bound stops before evidence-producing official-run/import, so it cannot create next official evidence"]
      : []),
    ...(actionCanProduceOfficialEvidence && officialEvidencePath === undefined
      ? [`${evidenceSource.producerStepId ?? "official-import"} command does not expose an official evidence output path`]
      : []),
    ...(actionCanProduceOfficialEvidence && nextScoreLoopOut === undefined
      ? ["next score-loop output path could not be derived"]
      : [])
  ];
  const requireReentry = hasFlag(args, "--require-reentry") || hasFlag(args, "--require-next-score-loop");
  const checkPassed = !requireReentry || reentryAvailable;
  const cycleShape = cleanCliJson({
    protocol: "omega-terminal-bench-score-loop-cycle-plan/v0",
    createdAt: new Date().toISOString(),
    scoreLoop: {
      planId: plan.planId,
      fingerprint: plan.fingerprint,
      path: scoreLoopPath
    },
    decision: {
      action: plan.decision.action,
      readyForBroaderRun: plan.decision.readyForBroaderRun,
      readyForSubmissionDryRun: plan.decision.readyForSubmissionDryRun,
      blockers: plan.decision.blockers,
      recommendations: plan.decision.recommendations
    },
    strategy: terminalBenchScoreLoopRunNextStrategySnapshot(plan),
    chain: {
      command: runChainCommand,
      receiptPath: chainReceiptOut,
      executionMode: execute ? "execute" : "dry-run",
      maxSteps,
      stepIds: selectedStepIds,
      fullStepCount: definitions.length,
      selectedStepCount: selectedStepIds.length,
      producesOfficialEvidence: reentryAvailable
    },
    reentry: {
      available: reentryAvailable,
      nextScoreLoopCommand,
      nextScoreLoopOut,
      officialEvidencePath,
      officialFailureFeedbackPath,
      preset,
      metric,
      requiredScore
    },
    handoffAction: reentryAvailable
      ? "run_chain_then_score_loop"
      : plan.decision.action === "repair"
        ? "run_repair_lane_then_rerun"
        : "run_selected_chain",
    blockers,
    postStepCommands: [
      runChainCommand,
      ...(nextScoreLoopCommand !== undefined ? [nextScoreLoopCommand] : [])
    ],
    checkPassed,
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop cycle plans contain command paths, ids, and redacted controller state only.",
        "They do not store raw Harbor output, task instructions, withheld verification cases, or solution files.",
        "Use the generated run-chain receipt and next score-loop plan as benchmark-private loop evidence."
      ]
    }
  });
  const fingerprint = stableCliFingerprint(cycleShape);
  const cyclePlan = cleanCliJson({
    ...cycleShape,
    cycleId: `tb-score-loop-cycle-${fingerprint.slice(0, 16)}`,
    fingerprint
  });
  if (out !== undefined) {
    await writeJsonFile(out, cyclePlan);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      cyclePlan
    });
    return checkPassed ? 0 : 1;
  }

  process.stdout.write([
    `Terminal-Bench score-loop cycle: ${plan.planId}`,
    `Decision: ${plan.decision.action}`,
    `Run-chain: ${runChainCommand}`,
    nextScoreLoopCommand !== undefined ? `Next score-loop: ${nextScoreLoopCommand}` : "Next score-loop: unavailable",
    `Re-entry available: ${reentryAvailable ? "yes" : "no"}`,
    ...blockers.map((blocker) => `- blocker: ${blocker}`),
    out !== undefined ? `Wrote: ${out}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return checkPassed ? 0 : 1;
}

export async function benchScoreLoopCycleRunCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, SCORE_LOOP_CYCLE_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench score-loop-cycle-run <score-loop.json> [--chain-receipt-out receipt.json] [--next-score-loop-out next-score-loop.json] [--cycle-plan-out cycle.json] [--out receipt.json] [--execute] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--max-steps N] [--require-reentry] [--json]");
  }
  if (hasFlag(args, "--execute") && hasFlag(args, "--dry-run")) {
    throw new Error("Use either --execute or --dry-run for score-loop-cycle-run, not both.");
  }

  const plan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const execute = hasFlag(args, "--execute");
  const cwd = valueAfter(args, "--cwd");
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const maxSteps = optionalInt(args, "--max-steps");
  const out = valueAfter(args, "--out") ?? valueAfter(args, "--receipt-out") ?? valueAfter(args, "--cycle-run-receipt-out");
  const cyclePlanOut = valueAfter(args, "--cycle-plan-out")
    ?? valueAfter(args, "--cycle-out")
    ?? valueAfter(args, "--plan-out");
  const chainReceiptOut = valueAfter(args, "--chain-receipt-out")
    ?? valueAfter(args, "--run-chain-receipt-out")
    ?? defaultScoreLoopCycleChainReceiptPath(scoreLoopPath);
  const preset = valueAfter(args, "--preset") ?? plan.target.presetId;
  const metric = valueAfter(args, "--metric") ?? plan.target.metric;
  const requiredScore = optionalNumber(args, "--target-score")
    ?? optionalNumber(args, "--required-score")
    ?? plan.target.requiredScore;
  const definitions = scoreLoopRunChainDefinitions(plan);
  const selectedDefinitions = definitions.slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);
  const selectedStepIds = selectedDefinitions.map((definition) => definition.id);
  const evidenceSource = scoreLoopSelectedEvidenceSource(selectedDefinitions, plan.commands);
  const officialEvidencePath = evidenceSource.officialEvidencePath;
  const officialFailureFeedbackPath = evidenceSource.officialFailureFeedbackPath;
  const nextScoreLoopOut = valueAfter(args, "--next-score-loop-out")
    ?? defaultNextScoreLoopPath(officialEvidencePath, scoreLoopPath);
  const actionCanProduceOfficialEvidence = plan.decision.action === "rerun-feedback"
    || plan.decision.action === "start-official-run"
    || plan.decision.action === "broaden-public-subset";
  const reentryAvailable = actionCanProduceOfficialEvidence &&
    evidenceSource.producerStepId !== undefined &&
    officialEvidencePath !== undefined &&
    nextScoreLoopOut !== undefined;
  const nextScoreLoopCommand = reentryAvailable
    ? scoreLoopCycleNextScoreLoopCommand({
        officialEvidencePath,
        ...(officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath } : {}),
        preset,
        metric,
        ...(requiredScore !== undefined ? { requiredScore } : {}),
        ...(envFilePath !== undefined ? { envFilePath } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        nextScoreLoopOut
      })
    : undefined;
  const blockers = [
    ...(plan.decision.action === "repair"
      ? ["selected score-loop action is repair; run dispatch, worker-pool, worker-pool eval, and official rerun evidence before score-loop re-entry"]
      : []),
    ...(plan.decision.action === "submission-dry-run"
      ? ["selected score-loop action is submission-dry-run; review the submission package before starting another score-loop iteration"]
      : []),
    ...(actionCanProduceOfficialEvidence && evidenceSource.producerStepId === undefined
      ? ["selected run-chain step bound stops before evidence-producing official-run/import, so it cannot create next official evidence"]
      : []),
    ...(actionCanProduceOfficialEvidence && officialEvidencePath === undefined
      ? [`${evidenceSource.producerStepId ?? "official-import"} command does not expose an official evidence output path`]
      : []),
    ...(actionCanProduceOfficialEvidence && nextScoreLoopOut === undefined
      ? ["next score-loop output path could not be derived"]
      : [])
  ];
  const requireReentry = hasFlag(args, "--require-reentry") || hasFlag(args, "--require-next-score-loop");
  const checkPassed = !requireReentry || reentryAvailable;
  const runChainCommand = scoreLoopCycleRunChainCommand({
    scoreLoopPath,
    chainReceiptOut,
    decisionAction: plan.decision.action,
    execute,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
  });
  const cyclePlan = createScoreLoopCyclePlanJson({
    plan,
    scoreLoopPath,
    chainReceiptOut,
    runChainCommand,
    selectedStepIds,
    fullStepCount: definitions.length,
    selectedStepCount: selectedStepIds.length,
    executionMode: execute ? "execute" : "dry-run",
    reentryAvailable,
    preset,
    metric,
    blockers,
    checkPassed,
    ...(nextScoreLoopCommand !== undefined ? { nextScoreLoopCommand } : {}),
    ...(nextScoreLoopOut !== undefined ? { nextScoreLoopOut } : {}),
    ...(officialEvidencePath !== undefined ? { officialEvidencePath } : {}),
    ...(officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath } : {}),
    ...(requiredScore !== undefined ? { requiredScore } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {})
  });
  if (cyclePlanOut !== undefined) {
    await writeJsonFile(cyclePlanOut, cyclePlan);
  }

  let chainReceipt: JsonObject | undefined;
  let nextScoreLoop: JsonObject | undefined;
  let reentryRun: { readonly exitCode: number; readonly signal?: NodeJS.Signals; readonly stdout?: string; readonly stderr?: string } | undefined;
  let reentryReadError: string | undefined;
  let continuedAfterFailureStepIds: string[] = [];
  let blockingFailedStep: PreparedScoreLoopRunChainStep | undefined;
  let cycleStatus: "blocked" | "ready" | "passed" | "failed" = checkPassed ? "ready" : "blocked";
  if (checkPassed) {
    const hasDownstreamOfficialImport = selectedDefinitions.some((definition) => definition.id === "official-import");
    let steps = prepareScoreLoopRunChainSteps(selectedDefinitions, {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(envFilePath !== undefined ? { envFilePath } : {})
    });
    if (execute && steps.every((step) => step.status === "ready")) {
      const executedSteps: PreparedScoreLoopRunChainStep[] = [];
      let failed = false;
      for (const step of steps) {
        if (failed) {
          executedSteps.push({ ...step, status: "skipped", executed: false });
          continue;
        }
        const parsed = step.parsed;
        if (parsed === undefined) {
          executedSteps.push({ ...step, status: "blocked", executed: false });
          failed = true;
          continue;
        }
        const run = await runParsedDecisionCommand(parsed, {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
          capture: true
        });
        const continued = isContinuableScoreLoopEvidenceFailure(step, run.exitCode, hasDownstreamOfficialImport);
        const status = run.exitCode === 0 ? "passed" : continued ? "continued" : "failed";
        executedSteps.push({
          ...step,
          status,
          executed: true,
          startedAt: run.startedAt,
          endedAt: run.endedAt,
          durationMs: run.durationMs,
          exitCode: run.exitCode,
          ...(run.signal !== undefined ? { signal: run.signal } : {}),
          ...(run.stdout !== undefined ? { stdout: run.stdout } : {}),
          ...(run.stderr !== undefined ? { stderr: run.stderr } : {})
        });
        failed = status === "failed";
      }
      steps = executedSteps;
    }
    continuedAfterFailureStepIds = scoreLoopContinuableFailureStepIds(steps, hasDownstreamOfficialImport);
    blockingFailedStep = scoreLoopBlockingFailedStep(steps, hasDownstreamOfficialImport);
    const chainReceiptShape = createTerminalBenchScoreLoopRunChainReceipt({
      scoreLoopPlan: plan,
      scoreLoopPath,
      requiredAction: plan.decision.action,
      requiredActionPassed: true,
      executionMode: execute ? "execute" : "dry-run",
      executed: execute,
      steps: steps.map((step) => ({
        id: step.id,
        command: step.command,
        ...(step.parsed !== undefined ? { executable: step.parsed.executable, argv: step.parsed.argv } : {}),
        required: step.required,
        status: step.status,
        executed: step.executed,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
        ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
        ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
        ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
        ...(step.signal !== undefined ? { signal: step.signal } : {}),
        ...(step.stdout !== undefined ? { stdout: step.stdout } : {}),
        ...(step.stderr !== undefined ? { stderr: step.stderr } : {})
      })),
      metadata: cleanCliJson({
        source: "omega-cli",
        command: "bench score-loop-cycle-run",
        scoreLoopPath,
        out: chainReceiptOut,
        ...(maxSteps !== undefined ? { maxSteps } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        continuedAfterFailureStepIds
      })
    });
    chainReceipt = terminalBenchScoreLoopRunChainReceiptToJson(chainReceiptShape);
    await writeJsonFile(chainReceiptOut, chainReceipt);
    const chain = isJsonObject(chainReceipt.chain) ? chainReceipt.chain : undefined;
    const chainStatus = typeof chain?.status === "string" ? chain.status : undefined;
    const chainReadyForReentry = chainStatus === "passed" ||
      chainStatus === "ready" ||
      (blockingFailedStep === undefined && continuedAfterFailureStepIds.length > 0);
    if (chainReadyForReentry) {
      if (execute && reentryAvailable && nextScoreLoopCommand !== undefined) {
        reentryRun = await runParsedDecisionCommand(parseOmegaCliDecisionCommand(nextScoreLoopCommand), {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
          capture: true
        });
        if (reentryRun.exitCode === 0 && nextScoreLoopOut !== undefined) {
          try {
            nextScoreLoop = await readJsonObjectFile(executionOutputReadPath(nextScoreLoopOut, cwd));
            cycleStatus = "passed";
          } catch (error) {
            reentryReadError = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
            cycleStatus = "failed";
          }
        } else {
          cycleStatus = "failed";
        }
      } else {
        cycleStatus = chainStatus === "passed" ? "passed" : "ready";
      }
    } else {
      cycleStatus = "failed";
    }
  }
  const chain = isJsonObject(chainReceipt?.chain) ? chainReceipt.chain : undefined;
  const chainSteps = Array.isArray(chain?.steps) ? chain.steps : undefined;

  const receiptShape = cleanCliJson({
    protocol: "omega-terminal-bench-score-loop-cycle-run/v0",
    createdAt: new Date().toISOString(),
    scoreLoop: {
      planId: plan.planId,
      fingerprint: plan.fingerprint,
      path: scoreLoopPath
    },
    cyclePlan: {
      cycleId: cyclePlan.cycleId,
      fingerprint: cyclePlan.fingerprint,
      ...(cyclePlanOut !== undefined ? { path: cyclePlanOut } : {})
    },
    decision: {
      action: plan.decision.action,
      blockers: plan.decision.blockers,
      recommendations: plan.decision.recommendations
    },
    strategy: terminalBenchScoreLoopRunNextStrategySnapshot(plan),
    executionMode: execute ? "execute" : "dry-run",
    status: cycleStatus,
    checkPassed,
    blockers,
    chain: {
      command: runChainCommand,
      receiptPath: chainReceiptOut,
      receiptId: typeof chainReceipt?.id === "string" ? chainReceipt.id : undefined,
      status: typeof chain?.status === "string" ? chain.status : undefined,
      executed: typeof chain?.executed === "boolean" ? chain.executed : undefined,
      stepCount: chainSteps?.length,
      failedStepId: typeof chain?.failedStepId === "string" ? chain.failedStepId : undefined,
      continuedAfterFailureStepIds,
      blockingFailedStepId: blockingFailedStep?.id
    },
    reentry: {
      available: reentryAvailable,
      command: nextScoreLoopCommand,
      nextScoreLoopOut,
      officialEvidencePath,
      officialFailureFeedbackPath,
      executed: execute && reentryAvailable && nextScoreLoopCommand !== undefined && reentryRun !== undefined,
      exitCode: reentryRun?.exitCode,
      signal: reentryRun?.signal,
      stdout: reentryRun?.stdout !== undefined ? outputDigest(reentryRun.stdout) : undefined,
      stderr: reentryRun?.stderr !== undefined ? outputDigest(reentryRun.stderr) : undefined,
      readError: reentryReadError,
      nextScoreLoopPlanId: typeof nextScoreLoop?.planId === "string" ? nextScoreLoop.planId : undefined,
      nextScoreLoopFingerprint: typeof nextScoreLoop?.fingerprint === "string" ? nextScoreLoop.fingerprint : undefined
    },
    postStepCommands: [
      runChainCommand,
      ...(nextScoreLoopCommand !== undefined ? [nextScoreLoopCommand] : [])
    ],
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-loop-cycle-run",
      scoreLoopPath,
      ...(out !== undefined ? { out } : {}),
      chainReceiptOut,
      ...(nextScoreLoopOut !== undefined ? { nextScoreLoopOut } : {}),
      ...(cyclePlanOut !== undefined ? { cyclePlanOut } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
    }),
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Cycle-run receipts store command argv, artifact ids, paths, statuses, and output digests only.",
        "They do not store raw Harbor output, withheld verification cases, solution files, or task-private logs.",
        "Use the referenced run-chain receipt and next score-loop plan as the auditable benchmark-private loop state."
      ]
    }
  });
  const fingerprint = stableCliFingerprint(receiptShape);
  const receipt = cleanCliJson({
    ...receiptShape,
    id: `tb-score-loop-cycle-run-${fingerprint.slice(0, 16)}`,
    fingerprint
  });
  if (out !== undefined) {
    await writeJsonFile(out, receipt);
  }

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      ...(cyclePlanOut !== undefined ? { cyclePlanOut } : {}),
      receipt
    });
  } else {
    process.stdout.write([
      `Terminal-Bench score-loop cycle run: ${plan.planId}`,
      `Decision: ${plan.decision.action}`,
      `Execution mode: ${execute ? "execute" : "dry-run"}`,
      `Status: ${cycleStatus}`,
      `Run-chain: ${runChainCommand}`,
      nextScoreLoopCommand !== undefined ? `Next score-loop: ${nextScoreLoopCommand}` : "Next score-loop: unavailable",
      ...blockers.map((blocker) => `- blocker: ${blocker}`),
      out !== undefined ? `Receipt: ${out}` : undefined
    ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  }
  return cycleStatus === "passed" || cycleStatus === "ready" ? 0 : 1;
}

export async function benchScoreLoopDispatchCommand(args: string[]): Promise<number> {
  const scoreLoopPath = valueAfter(args, "--score-loop") ??
    valueAfter(args, "--plan") ??
    valueAfter(args, "--score-loop-plan") ??
    firstPositionalArg(args, SCORE_LOOP_DISPATCH_VALUE_FLAGS);
  if (scoreLoopPath === undefined) {
    throw new Error("Usage: omega bench score-loop-dispatch <score-loop.json> [--worker agent:id] [--max-items N] [--out dispatch-plan.json] [--runner-env-file .env] [--omega-cli packages/cli/dist/index.js] [--json]");
  }
  const scoreLoopPlan = parseTerminalBenchScoreLoopPlan(parseJsonOfFile(await readFile(scoreLoopPath, "utf8"), scoreLoopPath), scoreLoopPath);
  const out = valueAfter(args, "--out");
  const mailboxStorePath = valueAfter(args, "--mailbox-store") ?? ".omega/agent-mailboxes.json";
  const delegatedWorkStorePath = valueAfter(args, "--delegated-work-store") ?? valueAfter(args, "--store") ?? ".omega/delegated-work.json";
  const envFilePath = benchRunnerEnvFilePath(args);
  const omegaCliPath = omegaCliPathFromArgs(args);
  const workerIds = valuesAfter(args, "--worker")
    .concat(valuesAfter(args, "--worker-id"))
    .concat(valuesAfter(args, "--to"));
  const dispatchPlan = createTerminalBenchScoreLoopDispatchPlan({
    scoreLoopPlan,
    ...(workerIds.length > 0 ? { workerIds } : {}),
    ...optionalPositiveInt(args, "--max-items", "maxItems"),
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {}),
    metadata: cleanCliJson({
      source: "omega-cli",
      command: "bench score-loop-dispatch",
      scoreLoopPath,
      mailboxStorePath,
      delegatedWorkStorePath,
      ...(envFilePath !== undefined ? { envFilePath } : {}),
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {})
    })
  });
  const dispatchPlanJson = terminalBenchScoreLoopDispatchPlanToJson(dispatchPlan);
  if (out !== undefined) {
    await writeJsonFile(out, dispatchPlanJson);
  }
  const summary = summarizeOmegaDelegatedWorkDispatchPlan(dispatchPlan);
  const repairLaneSummary = scoreLoopDispatchRepairLaneSummary(dispatchPlan);
  const dispatchPlanRecordId = valueAfter(args, "--dispatch-plan-record-id") ??
    valueAfter(args, "--dispatch-record-id") ??
    valueAfter(args, "--record-id") ??
    `${safePathId(dispatchPlan.planId)}-record`;
  const workerPoolId = valueAfter(args, "--worker-pool-id") ??
    valueAfter(args, "--pool-id") ??
    `${safePathId(dispatchPlan.planId)}-worker-pool`;
  const workerPoolReceiptId = valueAfter(args, "--worker-pool-receipt-id") ??
    valueAfter(args, "--pool-receipt-id") ??
    `${workerPoolId}-receipt`;
  const workerPoolRecordId = valueAfter(args, "--worker-pool-record-id") ??
    `${workerPoolId}-record`;
  const workerPoolEvalRecordId = `${workerPoolRecordId}-eval`;
  const workerPoolWithTeamMemoryRecordId = `${workerPoolRecordId}-with-team-memory`;
  const workerPoolWithTeamMemoryEvalRecordId = `${workerPoolEvalRecordId}-with-team-memory`;
  const teamOptimizationProfileId = valueAfter(args, "--worker-pool-optimization-profile-id") ??
    valueAfter(args, "--team-optimization-profile-id") ??
    valueAfter(args, "--optimization-profile-id") ??
    `${workerPoolId}-team-optimization`;
  const teamOptimizationRecordId = valueAfter(args, "--worker-pool-optimization-record-id") ??
    valueAfter(args, "--team-optimization-record-id") ??
    valueAfter(args, "--optimization-record-id") ??
    `${teamOptimizationProfileId}-record`;
  const teamOptimizationWithTeamMemoryProfileId = `${teamOptimizationProfileId}-with-team-memory`;
  const teamOptimizationWithTeamMemoryRecordId = `${teamOptimizationRecordId}-with-team-memory`;
  const teamOptimizationMemoryStorePath = valueAfter(args, "--memory-store") ??
    valueAfter(args, "--team-optimization-memory-store") ??
    valueAfter(args, "--team-memory-store") ??
    ".omega/memory.json";
  const teamOptimizationMemoryAgentId = valueAfter(args, "--team-optimization-agent-id") ??
    valueAfter(args, "--agent-id") ??
    "agent:terminal-bench-score-loop";
  const teamOptimizationMemoryReuseRef = valueAfter(args, "--team-optimization-memory") ??
    valueAfter(args, "--dispatch-policy-memory") ??
    valueAfter(args, "--reuse-team-optimization-memory");
  const teamOptimizationMemoryReuseArgs = teamOptimizationMemoryReuseRef !== undefined
    ? ` --team-optimization-memory ${shellQuote(teamOptimizationMemoryReuseRef)} --memory-store ${shellQuote(teamOptimizationMemoryStorePath)}`
    : "";
  const workerPoolModel = valueAfter(args, "--model") ?? DEFAULT_OMEGA_TERMINAL_BENCH_MODEL;
  const workerPoolApiKeyEnv = valueAfter(args, "--api-key-env") ??
    valueAfter(args, "--omega-api-key-env") ??
    DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV;
  const workerPoolSandboxRoot = valueAfter(args, "--sandbox-root") ?? ".";
  const workerPoolEvalOutPath = valueAfter(args, "--worker-pool-eval-out") ??
    valueAfter(args, "--pool-eval-out") ??
    valueAfter(args, "--eval-out") ??
    (out !== undefined ? scoreLoopDispatchWorkerPoolEvalOutPath(out) : undefined);
  const workerPoolEvalOutArg = workerPoolEvalOutPath !== undefined
    ? ` --out ${shellQuote(workerPoolEvalOutPath)}`
    : "";
  const workerPoolWithTeamMemoryEvalOutPath = workerPoolEvalOutPath !== undefined
    ? scoreLoopDispatchWorkerPoolWithTeamMemoryEvalOutPath(workerPoolEvalOutPath)
    : undefined;
  const workerPoolWithTeamMemoryEvalOutArg = workerPoolWithTeamMemoryEvalOutPath !== undefined
    ? ` --out ${shellQuote(workerPoolWithTeamMemoryEvalOutPath)}`
    : "";
  const workerPoolWithTeamMemoryCompareOutPath = workerPoolEvalOutPath !== undefined
    ? scoreLoopDispatchWorkerPoolWithTeamMemoryCompareOutPath(workerPoolEvalOutPath)
    : undefined;
  const workerPoolWithTeamMemoryCompareOutArg = workerPoolWithTeamMemoryCompareOutPath !== undefined
    ? ` --out ${shellQuote(workerPoolWithTeamMemoryCompareOutPath)}`
    : "";
  const workerPoolWithTeamMemoryPromotionCompareArg = workerPoolWithTeamMemoryCompareOutPath !== undefined
    ? ` --promotion-compare ${shellQuote(workerPoolWithTeamMemoryCompareOutPath)}`
    : "";
  const workerPoolTeamMemoryRef = teamOptimizationMemoryReuseRef ?? "latest";
  const dispatchPlanWithTeamMemorySessionId = scoreLoopDispatchWithTeamMemorySessionId(dispatchPlan.sessionId);
  const dispatchPlanWithTeamMemoryOutPath = out !== undefined
    ? scoreLoopDispatchWithTeamMemoryOutPath(out)
    : undefined;
  const repairChainReceiptOutPath = out !== undefined
    ? scoreLoopDispatchRepairChainReceiptOutPath(out)
    : undefined;
  const repairChainCommand = out !== undefined && repairChainReceiptOutPath !== undefined
    ? scoreLoopRepairChainNextCommand({
        dispatchPlanPath: out,
        scoreLoopPath,
        receiptOut: repairChainReceiptOutPath,
        mailboxStorePath,
        delegatedWorkStorePath,
        memoryStorePath: teamOptimizationMemoryStorePath,
        model: workerPoolModel,
        apiKeyEnv: workerPoolApiKeyEnv,
        sandboxRoot: workerPoolSandboxRoot,
        includeLearnedPolicy: true,
        ...(envFilePath !== undefined ? { envFilePath } : {}),
        ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
        ...(workerPoolEvalOutPath !== undefined ? { workerPoolEvalOutPath } : {})
      })
    : undefined;
  const scoreLoopDispatchWithTeamMemoryCommand = scoreLoopDispatchWithTeamMemoryNextCommand({
    scoreLoopPath,
    workerIds,
    mailboxStorePath,
    delegatedWorkStorePath,
    memoryStorePath: teamOptimizationMemoryStorePath,
    memoryRecordRef: "latest",
    planId: dispatchPlan.planId,
    sessionId: dispatchPlanWithTeamMemorySessionId,
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
    ...(dispatchPlanWithTeamMemoryOutPath !== undefined ? { out: dispatchPlanWithTeamMemoryOutPath } : {})
  });
  const postWorkerPoolCommands = scoreLoopDispatchPostWorkerPoolCommands(scoreLoopPlan.commands, delegatedWorkStorePath, envFilePath);
  const nextCommands = cleanCliJson({
    ...(out !== undefined && dispatchPlanWithTeamMemoryOutPath !== undefined
      ? {
          dispatchPlan: `omega delegated-work dispatch-plan ${shellQuote(out)} --mailbox-store ${shellQuote(mailboxStorePath)} --store ${shellQuote(delegatedWorkStorePath)} --record-id ${shellQuote(dispatchPlanRecordId)}${teamOptimizationMemoryReuseArgs} --json`,
          dispatchPlanWithTeamMemory: `omega delegated-work dispatch-plan ${shellQuote(dispatchPlanWithTeamMemoryOutPath)} --mailbox-store ${shellQuote(mailboxStorePath)} --store ${shellQuote(delegatedWorkStorePath)} --session-id ${shellQuote(dispatchPlanWithTeamMemorySessionId)} --record-id ${shellQuote(`${dispatchPlanRecordId}-with-team-memory`)} --team-optimization-memory latest --memory-store ${shellQuote(teamOptimizationMemoryStorePath)} --json`
        }
      : {}),
    workerPool: `omega delegated-work worker-pool ${shellQuote(dispatchPlan.sessionId)} --mailbox-store ${shellQuote(mailboxStorePath)} --store ${shellQuote(delegatedWorkStorePath)} --native-code-worker --model ${shellQuote(workerPoolModel)} --api-key-env ${shellQuote(workerPoolApiKeyEnv)} --sandbox-root ${shellQuote(workerPoolSandboxRoot)} --plan-id ${shellQuote(dispatchPlan.planId)} --pool-id ${shellQuote(workerPoolId)} --receipt-id ${shellQuote(workerPoolReceiptId)} --record-id ${shellQuote(workerPoolRecordId)} --parallel --include-mailbox-context --capture-patch --retry-failed --max-retries 1 --json`,
    workerPoolWithTeamMemory: `omega delegated-work worker-pool ${shellQuote(dispatchPlanWithTeamMemorySessionId)} --mailbox-store ${shellQuote(mailboxStorePath)} --store ${shellQuote(delegatedWorkStorePath)} --memory-store ${shellQuote(teamOptimizationMemoryStorePath)} --team-optimization-memory ${shellQuote(workerPoolTeamMemoryRef)} --native-code-worker --model ${shellQuote(workerPoolModel)} --api-key-env ${shellQuote(workerPoolApiKeyEnv)} --sandbox-root ${shellQuote(workerPoolSandboxRoot)} --plan-id ${shellQuote(dispatchPlan.planId)} --pool-id ${shellQuote(`${workerPoolId}-with-team-memory`)} --receipt-id ${shellQuote(`${workerPoolReceiptId}-with-team-memory`)} --record-id ${shellQuote(workerPoolWithTeamMemoryRecordId)} --parallel --include-mailbox-context --capture-patch --retry-failed --max-retries 1 --json`,
    workerPoolEval: `omega delegated-work worker-pool-eval ${shellQuote(workerPoolRecordId)} --store ${shellQuote(delegatedWorkStorePath)} --eval-record-id ${shellQuote(workerPoolEvalRecordId)} --minimum-score 1${workerPoolEvalOutArg} --check --json`,
    workerPoolOptimize: `omega delegated-work worker-pool-optimize --store ${shellQuote(delegatedWorkStorePath)} --eval-record-id ${shellQuote(workerPoolEvalRecordId)} --profile-id ${shellQuote(teamOptimizationProfileId)} --profile-record-id ${shellQuote(teamOptimizationRecordId)} --tag terminal-bench --tag score-loop --check --json`,
    teamOptimizationMemory: `omega delegated-work team-optimization-memory ${shellQuote(teamOptimizationRecordId)} --store ${shellQuote(delegatedWorkStorePath)} --memory-store ${shellQuote(teamOptimizationMemoryStorePath)} --agent-id ${shellQuote(teamOptimizationMemoryAgentId)} --tag terminal-bench --tag score-loop --tag dispatch-policy --json`,
    workerPoolWithTeamMemoryEval: `omega delegated-work worker-pool-eval ${shellQuote(workerPoolWithTeamMemoryRecordId)} --store ${shellQuote(delegatedWorkStorePath)} --eval-record-id ${shellQuote(workerPoolWithTeamMemoryEvalRecordId)} --minimum-score 1${workerPoolWithTeamMemoryEvalOutArg} --check --json`,
    workerPoolWithTeamMemoryCompare: `omega delegated-work worker-pool-eval-compare --store ${shellQuote(delegatedWorkStorePath)} --baseline ${shellQuote(workerPoolEvalRecordId)} --candidate ${shellQuote(workerPoolWithTeamMemoryEvalRecordId)}${workerPoolWithTeamMemoryCompareOutArg} --check --require-improvement --json`,
    workerPoolWithTeamMemoryOptimize: `omega delegated-work worker-pool-optimize --store ${shellQuote(delegatedWorkStorePath)} --eval-record-id ${shellQuote(workerPoolWithTeamMemoryEvalRecordId)} --profile-id ${shellQuote(teamOptimizationWithTeamMemoryProfileId)} --profile-record-id ${shellQuote(teamOptimizationWithTeamMemoryRecordId)} --tag terminal-bench --tag score-loop --tag learned-worker-pool --check --json`,
    teamOptimizationMemoryWithTeamMemory: `omega delegated-work team-optimization-memory ${shellQuote(teamOptimizationWithTeamMemoryRecordId)} --store ${shellQuote(delegatedWorkStorePath)} --memory-store ${shellQuote(teamOptimizationMemoryStorePath)} --agent-id ${shellQuote(teamOptimizationMemoryAgentId)} --tag terminal-bench --tag score-loop --tag dispatch-policy --tag learned-worker-pool${workerPoolWithTeamMemoryPromotionCompareArg} --json`,
    repairChain: repairChainCommand,
    scoreLoopDispatchWithTeamMemory: scoreLoopDispatchWithTeamMemoryCommand,
    ...postWorkerPoolCommands
  });

  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      dispatchPlanRecordId,
      workerPoolId,
      workerPoolReceiptId,
      workerPoolRecordId,
      workerPoolEvalRecordId,
      workerPoolWithTeamMemoryRecordId,
      workerPoolWithTeamMemoryEvalRecordId,
      dispatchPlanWithTeamMemorySessionId,
      ...(dispatchPlanWithTeamMemoryOutPath !== undefined ? { dispatchPlanWithTeamMemoryOutPath } : {}),
      ...(repairChainReceiptOutPath !== undefined ? { repairChainReceiptOutPath } : {}),
      ...(workerPoolWithTeamMemoryCompareOutPath !== undefined ? { workerPoolWithTeamMemoryCompareOutPath } : {}),
      teamOptimizationProfileId,
      teamOptimizationRecordId,
      teamOptimizationWithTeamMemoryProfileId,
      teamOptimizationWithTeamMemoryRecordId,
      teamOptimizationMemoryStorePath,
      teamOptimizationMemoryAgentId,
      ...(teamOptimizationMemoryReuseRef !== undefined ? { teamOptimizationMemoryReuseRef } : {}),
      workerPoolModel,
      workerPoolApiKeyEnv,
      workerPoolSandboxRoot,
      ...(envFilePath !== undefined ? { envFilePath } : {}),
      ...(omegaCliPath !== undefined ? { omegaCliPath } : {}),
      ...(workerPoolEvalOutPath !== undefined ? { workerPoolEvalOutPath } : {}),
      dispatchPlan: dispatchPlanJson,
      summary,
      repairLanes: repairLaneSummary,
      nextCommands
    });
    return 0;
  }

  process.stdout.write([
    `Terminal-Bench score-loop dispatch: ${dispatchPlan.planId}`,
    `Session: ${dispatchPlan.sessionId}`,
    `Work items: ${dispatchPlan.workItems.length}`,
    `Workers: ${summary.workers}`,
    `Repair lanes: ${formatScoreLoopDispatchRepairLaneSummary(repairLaneSummary)}`,
    out !== undefined ? `Wrote: ${out}` : undefined,
    "",
    "Next commands:",
    typeof nextCommands.dispatchPlan === "string" ? `- dispatch-plan: ${nextCommands.dispatchPlan}` : undefined,
    typeof nextCommands.dispatchPlanWithTeamMemory === "string" ? `- dispatch-plan-with-team-memory: ${nextCommands.dispatchPlanWithTeamMemory}` : undefined,
    `- worker-pool: ${nextCommands.workerPool}`,
    `- worker-pool-with-team-memory: ${nextCommands.workerPoolWithTeamMemory}`,
    `- worker-pool-eval: ${nextCommands.workerPoolEval}`,
    `- worker-pool-optimize: ${nextCommands.workerPoolOptimize}`,
    `- team-optimization-memory: ${nextCommands.teamOptimizationMemory}`,
    `- worker-pool-with-team-memory-eval: ${nextCommands.workerPoolWithTeamMemoryEval}`,
    `- worker-pool-with-team-memory-compare: ${nextCommands.workerPoolWithTeamMemoryCompare}`,
    `- worker-pool-with-team-memory-optimize: ${nextCommands.workerPoolWithTeamMemoryOptimize}`,
    `- team-optimization-memory-with-team-memory: ${nextCommands.teamOptimizationMemoryWithTeamMemory}`,
    typeof nextCommands.repairChain === "string" ? `- repair-chain: ${nextCommands.repairChain}` : undefined,
    `- next-score-loop-dispatch-with-team-memory: ${nextCommands.scoreLoopDispatchWithTeamMemory}`,
    typeof nextCommands.attemptFeedback === "string" ? `- attempt-feedback-after-worker-pool: ${nextCommands.attemptFeedback}` : undefined,
    typeof nextCommands.officialPlan === "string" ? `- official-plan-after-worker-pool: ${nextCommands.officialPlan}` : undefined,
    typeof nextCommands.officialPreflight === "string" ? `- official-preflight-after-worker-pool: ${nextCommands.officialPreflight}` : undefined,
    typeof nextCommands.officialRunPreview === "string" ? `- official-run-preview-after-worker-pool: ${nextCommands.officialRunPreview}` : undefined,
    typeof nextCommands.officialRun === "string" ? `- official-run-after-worker-pool: ${nextCommands.officialRun}` : undefined,
    typeof nextCommands.officialImport === "string" ? `- official-import-after-worker-pool: ${nextCommands.officialImport}` : undefined,
    typeof nextCommands.officialGate === "string" ? `- official-gate-after-worker-pool: ${nextCommands.officialGate}` : undefined,
    typeof nextCommands.dashboard === "string" ? `- dashboard-after-worker-pool: ${nextCommands.dashboard}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
  return 0;
}

interface ScoreLoopRunChainDefinition {
  readonly id: string;
  readonly command?: string | undefined;
  readonly required?: boolean;
}

interface PreparedScoreLoopRunChainStep {
  readonly id: string;
  readonly command: string;
  readonly parsed?: {
    readonly executable: string;
    readonly argv: readonly string[];
  };
  readonly required: boolean;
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

function scoreLoopRepairChainDefinitions(input: {
  readonly dispatchPlan: OmegaDelegatedWorkDispatchPlan;
  readonly dispatchPlanPath: string;
  readonly scoreLoopPath: string;
  readonly mailboxStorePath: string;
  readonly delegatedWorkStorePath: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly sandboxRoot: string;
  readonly memoryStorePath: string;
  readonly teamOptimizationAgentId: string;
  readonly workerPoolEvalOutPath: string;
  readonly envFilePath?: string;
  readonly includeLearnedPolicy: boolean;
}): readonly ScoreLoopRunChainDefinition[] {
  const dispatchPlanRecordId = `${safePathId(input.dispatchPlan.planId)}-record`;
  const workerPoolId = `${safePathId(input.dispatchPlan.planId)}-worker-pool`;
  const workerPoolReceiptId = `${workerPoolId}-receipt`;
  const workerPoolRecordId = `${workerPoolId}-record`;
  const workerPoolEvalRecordId = `${workerPoolRecordId}-eval`;
  const workerPoolWithTeamMemoryRecordId = `${workerPoolRecordId}-with-team-memory`;
  const workerPoolWithTeamMemoryEvalRecordId = `${workerPoolEvalRecordId}-with-team-memory`;
  const teamOptimizationProfileId = `${workerPoolId}-team-optimization`;
  const teamOptimizationRecordId = `${teamOptimizationProfileId}-record`;
  const teamOptimizationWithTeamMemoryProfileId = `${teamOptimizationProfileId}-with-team-memory`;
  const teamOptimizationWithTeamMemoryRecordId = `${teamOptimizationRecordId}-with-team-memory`;
  const workerPoolWithTeamMemoryEvalOutPath = scoreLoopDispatchWorkerPoolWithTeamMemoryEvalOutPath(input.workerPoolEvalOutPath);
  const workerPoolWithTeamMemoryCompareOutPath = scoreLoopDispatchWorkerPoolWithTeamMemoryCompareOutPath(input.workerPoolEvalOutPath);
  const dispatchPlanWithTeamMemorySessionId = scoreLoopDispatchWithTeamMemorySessionId(input.dispatchPlan.sessionId);
  const dispatchPlanWithTeamMemoryOutPath = scoreLoopDispatchWithTeamMemoryOutPath(input.dispatchPlanPath);
  const workerIds = scoreLoopRepairChainWorkerIds(input.dispatchPlan);
  const workerPoolEnvFileArgs = input.envFilePath !== undefined
    ? ["--runner-env-file", shellQuote(input.envFilePath)]
    : [];
  const baseline: ScoreLoopRunChainDefinition[] = [
    {
      id: "repair-dispatch-plan",
      command: [
        "omega delegated-work dispatch-plan",
        shellQuote(input.dispatchPlanPath),
        "--mailbox-store",
        shellQuote(input.mailboxStorePath),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--record-id",
        shellQuote(dispatchPlanRecordId),
        "--json"
      ].join(" ")
    },
    {
      id: "repair-worker-pool",
      command: [
        "omega delegated-work worker-pool",
        shellQuote(input.dispatchPlan.sessionId),
        "--mailbox-store",
        shellQuote(input.mailboxStorePath),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--native-code-worker",
        "--model",
        shellQuote(input.model),
        "--api-key-env",
        shellQuote(input.apiKeyEnv),
        ...workerPoolEnvFileArgs,
        "--sandbox-root",
        shellQuote(input.sandboxRoot),
        "--plan-id",
        shellQuote(input.dispatchPlan.planId),
        "--pool-id",
        shellQuote(workerPoolId),
        "--receipt-id",
        shellQuote(workerPoolReceiptId),
        "--record-id",
        shellQuote(workerPoolRecordId),
        "--parallel",
        "--include-mailbox-context",
        "--capture-patch",
        "--retry-failed",
        "--max-retries",
        "1",
        "--json"
      ].join(" ")
    },
    {
      id: "repair-worker-pool-eval",
      command: [
        "omega delegated-work worker-pool-eval",
        shellQuote(workerPoolRecordId),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--eval-record-id",
        shellQuote(workerPoolEvalRecordId),
        "--minimum-score",
        "1",
        "--out",
        shellQuote(input.workerPoolEvalOutPath),
        "--check",
        "--json"
      ].join(" ")
    },
    {
      id: "repair-worker-pool-optimize",
      command: [
        "omega delegated-work worker-pool-optimize",
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--eval-record-id",
        shellQuote(workerPoolEvalRecordId),
        "--profile-id",
        shellQuote(teamOptimizationProfileId),
        "--profile-record-id",
        shellQuote(teamOptimizationRecordId),
        "--tag",
        "terminal-bench",
        "--tag",
        "score-loop",
        "--check",
        "--json"
      ].join(" ")
    },
    {
      id: "repair-team-optimization-memory",
      command: [
        "omega delegated-work team-optimization-memory",
        shellQuote(teamOptimizationRecordId),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--memory-store",
        shellQuote(input.memoryStorePath),
        "--agent-id",
        shellQuote(input.teamOptimizationAgentId),
        "--tag",
        "terminal-bench",
        "--tag",
        "score-loop",
        "--tag",
        "dispatch-policy",
        "--json"
      ].join(" ")
    }
  ];
  if (!input.includeLearnedPolicy) {
    return baseline;
  }
  return [
    ...baseline,
    {
      id: "repair-score-loop-dispatch-with-team-memory",
      command: scoreLoopDispatchWithTeamMemoryNextCommand({
        scoreLoopPath: input.scoreLoopPath,
        workerIds,
        mailboxStorePath: input.mailboxStorePath,
        delegatedWorkStorePath: input.delegatedWorkStorePath,
        memoryStorePath: input.memoryStorePath,
        memoryRecordRef: "latest",
        planId: input.dispatchPlan.planId,
        sessionId: dispatchPlanWithTeamMemorySessionId,
        ...(input.envFilePath !== undefined ? { envFilePath: input.envFilePath } : {}),
        out: dispatchPlanWithTeamMemoryOutPath
      })
    },
    {
      id: "repair-dispatch-plan-with-team-memory",
      command: [
        "omega delegated-work dispatch-plan",
        shellQuote(dispatchPlanWithTeamMemoryOutPath),
        "--mailbox-store",
        shellQuote(input.mailboxStorePath),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--session-id",
        shellQuote(dispatchPlanWithTeamMemorySessionId),
        "--record-id",
        shellQuote(`${dispatchPlanRecordId}-with-team-memory`),
        "--team-optimization-memory",
        "latest",
        "--memory-store",
        shellQuote(input.memoryStorePath),
        "--json"
      ].join(" ")
    },
    {
      id: "repair-worker-pool-with-team-memory",
      command: [
        "omega delegated-work worker-pool",
        shellQuote(dispatchPlanWithTeamMemorySessionId),
        "--mailbox-store",
        shellQuote(input.mailboxStorePath),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--memory-store",
        shellQuote(input.memoryStorePath),
        "--team-optimization-memory",
        "latest",
        "--native-code-worker",
        "--model",
        shellQuote(input.model),
        "--api-key-env",
        shellQuote(input.apiKeyEnv),
        ...workerPoolEnvFileArgs,
        "--sandbox-root",
        shellQuote(input.sandboxRoot),
        "--plan-id",
        shellQuote(input.dispatchPlan.planId),
        "--pool-id",
        shellQuote(`${workerPoolId}-with-team-memory`),
        "--receipt-id",
        shellQuote(`${workerPoolReceiptId}-with-team-memory`),
        "--record-id",
        shellQuote(workerPoolWithTeamMemoryRecordId),
        "--parallel",
        "--include-mailbox-context",
        "--capture-patch",
        "--retry-failed",
        "--max-retries",
        "1",
        "--json"
      ].join(" ")
    },
    {
      id: "repair-worker-pool-with-team-memory-eval",
      command: [
        "omega delegated-work worker-pool-eval",
        shellQuote(workerPoolWithTeamMemoryRecordId),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--eval-record-id",
        shellQuote(workerPoolWithTeamMemoryEvalRecordId),
        "--minimum-score",
        "1",
        "--out",
        shellQuote(workerPoolWithTeamMemoryEvalOutPath),
        "--check",
        "--json"
      ].join(" ")
    },
    {
      id: "repair-worker-pool-with-team-memory-compare",
      command: [
        "omega delegated-work worker-pool-eval-compare",
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--baseline",
        shellQuote(workerPoolEvalRecordId),
        "--candidate",
        shellQuote(workerPoolWithTeamMemoryEvalRecordId),
        "--out",
        shellQuote(workerPoolWithTeamMemoryCompareOutPath),
        "--check",
        "--require-improvement",
        "--json"
      ].join(" ")
    },
    {
      id: "repair-worker-pool-with-team-memory-optimize",
      command: [
        "omega delegated-work worker-pool-optimize",
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--eval-record-id",
        shellQuote(workerPoolWithTeamMemoryEvalRecordId),
        "--profile-id",
        shellQuote(teamOptimizationWithTeamMemoryProfileId),
        "--profile-record-id",
        shellQuote(teamOptimizationWithTeamMemoryRecordId),
        "--tag",
        "terminal-bench",
        "--tag",
        "score-loop",
        "--tag",
        "learned-worker-pool",
        "--check",
        "--json"
      ].join(" ")
    },
    {
      id: "repair-team-optimization-memory-with-team-memory",
      command: [
        "omega delegated-work team-optimization-memory",
        shellQuote(teamOptimizationWithTeamMemoryRecordId),
        "--store",
        shellQuote(input.delegatedWorkStorePath),
        "--memory-store",
        shellQuote(input.memoryStorePath),
        "--agent-id",
        shellQuote(input.teamOptimizationAgentId),
        "--tag",
        "terminal-bench",
        "--tag",
        "score-loop",
        "--tag",
        "dispatch-policy",
        "--tag",
        "learned-worker-pool",
        "--promotion-compare",
        shellQuote(workerPoolWithTeamMemoryCompareOutPath),
        "--json"
      ].join(" ")
    }
  ];
}

function scoreLoopRepairChainWorkerIds(plan: OmegaDelegatedWorkDispatchPlan): string[] {
  const participantIds = plan.participants.map((participant) => participant.endpoint.id);
  const workItemWorkerIds = plan.workItems.map((item) => item.to.id);
  return uniqueCliStrings([...participantIds, ...workItemWorkerIds]);
}

function uniqueCliStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort();
}

function dispatchPlanMetadataString(metadata: JsonObject, key: string): string | undefined {
  return stringJsonValue(metadata[key]);
}

function scoreLoopRunChainDefinitions(plan: TerminalBenchScoreLoopPlan): readonly ScoreLoopRunChainDefinition[] {
  const commands = plan.commands;
  if (plan.decision.action === "repair") {
    return [
      { id: "score-loop-dispatch", command: commands.decisionCommand ?? commands.scoreLoopDispatch ?? commands.repairCommands[0] }
    ];
  }
  if (plan.decision.action === "rerun-feedback") {
    return [
      { id: "attempt-feedback", command: commands.attemptFeedback },
      { id: "official-plan", command: commands.officialPlan },
      { id: "official-preflight", command: commands.officialPreflight },
      { id: "official-run", command: commands.officialRun },
      { id: "official-import", command: commands.officialImport },
      { id: "official-gate", command: commands.officialGate },
      { id: "dashboard", command: commands.dashboard }
    ];
  }
  if (plan.decision.action === "start-official-run" || plan.decision.action === "broaden-public-subset") {
    return [
      { id: "attempt-feedback", command: commands.attemptFeedback },
      { id: "official-plan", command: commands.officialPlan },
      { id: "official-preflight", command: commands.officialPreflight },
      { id: "official-run", command: commands.officialRun },
      { id: "official-import", command: commands.officialImport },
      { id: "official-gate", command: commands.officialGate },
      { id: "dashboard", command: commands.dashboard }
    ];
  }
  return [
    { id: "submission-package", command: commands.decisionCommand ?? commands.submissionPackage ?? commands.dashboard ?? commands.officialGate }
  ];
}

function scoreLadderRunChainDefinitions(plan: TerminalBenchScoreLadderPlan): readonly ScoreLoopRunChainDefinition[] {
  const commands = plan.commands;
  if (plan.decision.action === "run-ladder-rung") {
    return [
      { id: "attempt-feedback", command: commands.attemptFeedback },
      { id: "official-plan", command: commands.officialPlan },
      { id: "official-preflight", command: commands.officialPreflight },
      { id: "official-run", command: commands.officialRun },
      { id: "official-gate", command: commands.officialGate },
      { id: "dashboard", command: commands.dashboard },
      { id: "score-loop", command: commands.scoreLoop }
    ];
  }
  if (plan.decision.action === "repair-before-broadening") {
    return [
      { id: "score-loop-next", command: commands.scoreLoopNext },
      { id: "score-loop-run-chain", command: commands.scoreLoopRunChain },
      { id: "repair-dispatch", command: commands.repairDispatch, required: commands.scoreLoopRunChain === undefined },
      ...commands.repairCommands.map((command, index) => ({
        id: `repair-command-${index + 1}`,
        command,
        required: false
      }))
    ].filter((definition) => definition.command !== undefined || definition.required !== false);
  }
  return [
    { id: "score-loop-next", command: commands.scoreLoopNext }
  ];
}

function prepareScoreLoopRunChainSteps(
  definitions: readonly ScoreLoopRunChainDefinition[],
  options: {
    readonly cwd?: string;
    readonly envFilePath?: string;
  }
): PreparedScoreLoopRunChainStep[] {
  return definitions.map((definition) => {
    const required = definition.required ?? true;
    if (definition.command === undefined || definition.command.trim().length === 0) {
      return {
        id: definition.id,
        command: `<missing ${definition.id}>`,
        required,
        status: "blocked",
        executed: false,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {})
      };
    }
    const command = scoreLoopRunChainStepCommand(definition, options);
    const parsed = parseOmegaCliDecisionCommand(command);
    return {
      id: definition.id,
      command,
      parsed,
      required,
      status: "ready",
      executed: false,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {})
    };
  });
}

function scoreLoopRunChainStepCommand(
  definition: ScoreLoopRunChainDefinition,
  options: {
    readonly envFilePath?: string;
  }
): string {
  if (
    (definition.id !== "official-run" && definition.id !== "official-preflight") ||
    options.envFilePath === undefined
  ) {
    return definition.command ?? "";
  }
  const parsed = parseOmegaCliDecisionCommand(definition.command ?? "");
  const expectedCommand = definition.id === "official-preflight" ? "schedule-preflight" : "official-run";
  if (
    parsed.argv[0] !== "omega" ||
    parsed.argv[1] !== "bench" ||
    parsed.argv[2] !== expectedCommand ||
    parsed.argv.includes("--runner-env-file") ||
    parsed.argv.includes("--env-file")
  ) {
    return definition.command ?? "";
  }
  return parsed.argv.concat(["--runner-env-file", options.envFilePath]).map(shellQuote).join(" ");
}

function defaultScoreLoopCycleChainReceiptPath(scoreLoopPath: string): string {
  const parsed = path.parse(scoreLoopPath);
  const base = parsed.name.endsWith(".score-loop")
    ? parsed.name.slice(0, -".score-loop".length)
    : parsed.name;
  return path.join(parsed.dir, `${base}.score-loop-run-chain.receipt.json`);
}

function defaultScoreLadderCycleChainReceiptPath(ladderPlanPath: string): string {
  const parsed = path.parse(ladderPlanPath);
  const base = parsed.name.endsWith(".score-ladder")
    ? parsed.name.slice(0, -".score-ladder".length)
    : parsed.name;
  return path.join(parsed.dir, `${base}.score-ladder-run-chain.receipt.json`);
}

function defaultScoreLadderCycleNextLadderPath(
  nextScoreLoopOut: string | undefined,
  ladderPlanPath: string
): string {
  if (nextScoreLoopOut !== undefined) {
    const parsed = path.parse(nextScoreLoopOut);
    const base = parsed.name.endsWith(".score-loop")
      ? parsed.name.slice(0, -".score-loop".length)
      : parsed.name;
    return path.join(parsed.dir, `${base}.score-ladder.json`);
  }
  const parsed = path.parse(ladderPlanPath);
  return path.join(parsed.dir, `${parsed.name}.next.json`);
}

function defaultNextScoreLoopPath(
  officialEvidencePath: string | undefined,
  scoreLoopPath: string
): string | undefined {
  if (officialEvidencePath !== undefined) {
    const parsed = path.parse(officialEvidencePath);
    const base = parsed.name.endsWith(".official-evidence")
      ? parsed.name.slice(0, -".official-evidence".length)
      : parsed.name;
    return path.join(parsed.dir, `${base}.score-loop.json`);
  }
  const parsed = path.parse(scoreLoopPath);
  return path.join(parsed.dir, `${parsed.name}.next.json`);
}

function defaultScoreLoopRepairCycleRunReceiptPath(repairChainReceiptPath: string): string {
  const parsed = path.parse(repairChainReceiptPath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  if (base.endsWith(".score-loop-repair-chain.receipt")) {
    return path.join(parsed.dir, `${base.slice(0, -".score-loop-repair-chain.receipt".length)}.score-loop-repair-cycle-run.receipt.json`);
  }
  if (base.endsWith(".repair-chain.receipt")) {
    return path.join(parsed.dir, `${base.slice(0, -".repair-chain.receipt".length)}.repair-cycle-run.receipt.json`);
  }
  return path.join(parsed.dir, `${base}.repair-cycle-run.receipt.json`);
}

function defaultScoreLoopRepairCycleCompareReceiptPath(repairCycleRunReceiptPath: string): string {
  const parsed = path.parse(repairCycleRunReceiptPath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  if (base.endsWith(".score-loop-repair-cycle-run.receipt")) {
    return path.join(parsed.dir, `${base.slice(0, -".score-loop-repair-cycle-run.receipt".length)}.score-loop-repair-cycle-compare.receipt.json`);
  }
  if (base.endsWith(".repair-cycle-run.receipt")) {
    return path.join(parsed.dir, `${base.slice(0, -".repair-cycle-run.receipt".length)}.repair-cycle-compare.receipt.json`);
  }
  return path.join(parsed.dir, `${base}.compare.receipt.json`);
}

function scoreLoopRepairCycleCompareCliCommand(input: {
  readonly repairCycleRunReceiptPath: string;
  readonly previousScoreLoopPath: string;
  readonly nextScoreLoopPath: string;
  readonly out?: string;
}): string {
  return [
    "omega",
    "bench",
    "score-loop-repair-cycle-compare",
    "--repair-cycle-run-receipt",
    shellQuote(input.repairCycleRunReceiptPath),
    "--previous-score-loop",
    shellQuote(input.previousScoreLoopPath),
    "--next-score-loop",
    shellQuote(input.nextScoreLoopPath),
    ...(input.out !== undefined ? ["--out", shellQuote(input.out)] : []),
    "--check",
    "--json"
  ].join(" ");
}

function scoreLoopComparisonPlanSnapshot(
  plan: TerminalBenchScoreLoopPlan,
  scoreLoopPath: string
): JsonObject {
  return cleanCliJson({
    path: scoreLoopPath,
    planId: plan.planId,
    fingerprint: plan.fingerprint,
    presetId: plan.target.presetId,
    metric: plan.target.metric,
    requiredScore: plan.target.requiredScore,
    latestScore: plan.scoring.latestScore,
    bestScore: plan.history.bestScore,
    historyCount: plan.history.count,
    latestTrend: plan.history.latestTrend,
    cleanRuns: plan.history.cleanRuns,
    attentionRuns: plan.history.attentionRuns,
    blockedRuns: plan.history.blockedRuns,
    latestRunId: plan.runs.latestRunId,
    latestRunKind: plan.decision.latestRunKind,
    latestLeaderboardCompatible: plan.decision.latestLeaderboardCompatible,
    decisionAction: plan.decision.action,
    readyForBroaderRun: plan.decision.readyForBroaderRun,
    readyForSubmissionDryRun: plan.decision.readyForSubmissionDryRun,
    blockerCount: plan.decision.blockers.length,
    recommendationCount: plan.decision.recommendations.length,
    unresolvedTasks: plan.taskFocus.unresolvedTaskIds.length,
    proofGapTasks: plan.taskFocus.proofGapTaskIds.length,
    unfinishedTrajectoryTasks: plan.taskFocus.unfinishedTrajectoryTaskIds.length,
    integrityViolationTasks: plan.taskFocus.integrityViolationTaskIds.length,
    generatedArtifactStubTasks: plan.taskFocus.generatedArtifactStubTaskIds.length,
    bridgeAssetGroundingExpectedTrials: plan.latest.bridgeAssetGroundingExpectedTrials,
    bridgeAssetGroundingMatchedTrials: plan.latest.bridgeAssetGroundingMatchedTrials,
    bridgeAssetGroundingMissingTrials: plan.latest.bridgeAssetGroundingMissingTrials,
    bridgeAssetGroundingExpectedTokens: plan.latest.bridgeAssetGroundingExpectedTokens,
    bridgeAssetGroundingMatchedTokens: plan.latest.bridgeAssetGroundingMatchedTokens,
    bridgeAssetGroundingMissingTokens: plan.latest.bridgeAssetGroundingMissingTokens,
    bridgeVerificationMissing: plan.latest.bridgeVerificationMissing,
    bridgeVerificationFailed: plan.latest.bridgeVerificationFailed,
    bridgeExecutedCommandMissing: plan.latest.bridgeExecutedCommandMissing,
    bridgeExecutedCommandFailed: plan.latest.bridgeExecutedCommandFailed,
    strategy: terminalBenchScoreLoopRunNextStrategySnapshot(plan)
  });
}

function scoreLoopPostRepairReentryPlan(input: {
  readonly scoreLoopPlan: TerminalBenchScoreLoopPlan;
  readonly scoreLoopPath: string;
  readonly delegatedWorkStorePath: string;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
  readonly nextScoreLoopOut?: string;
}): {
  readonly delegatedWorkStorePath: string;
  readonly officialEvidencePath?: string;
  readonly officialFailureFeedbackPath?: string;
  readonly nextScoreLoopOut: string;
  readonly nextScoreLoopCommand?: string;
  readonly nextCommands: JsonObject;
  readonly definitions: readonly ScoreLoopRunChainDefinition[];
} {
  const commands = scoreLoopDispatchPostWorkerPoolCommands(
    input.scoreLoopPlan.commands,
    input.delegatedWorkStorePath,
    input.envFilePath
  );
  const officialEvidencePath = omegaCommandArgValue(commands.officialImport, "--out");
  const officialFailureFeedbackPath = omegaCommandArgValue(commands.officialImport, "--feedback-out");
  const nextScoreLoopOut = input.nextScoreLoopOut ??
    defaultNextScoreLoopPath(officialEvidencePath, input.scoreLoopPath) ??
    `${input.scoreLoopPath}.post-repair.json`;
  const nextScoreLoopCommand = officialEvidencePath !== undefined
    ? scoreLoopCycleNextScoreLoopCommand({
        officialEvidencePath,
        ...(officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath } : {}),
        preset: input.scoreLoopPlan.target.presetId,
        metric: input.scoreLoopPlan.target.metric,
        ...(input.scoreLoopPlan.target.requiredScore !== undefined ? { requiredScore: input.scoreLoopPlan.target.requiredScore } : {}),
        ...(input.envFilePath !== undefined ? { envFilePath: input.envFilePath } : {}),
        ...(input.omegaCliPath !== undefined ? { omegaCliPath: input.omegaCliPath } : {}),
        nextScoreLoopOut
      })
    : undefined;
  const nextCommands = cleanCliJson({
    attemptFeedback: commands.attemptFeedback,
    officialPlan: commands.officialPlan,
    officialPreflight: commands.officialPreflight,
    officialRunPreview: commands.officialRunPreview,
    officialRun: commands.officialRun,
    officialImport: commands.officialImport,
    officialGate: commands.officialGate,
    dashboard: commands.dashboard,
    scoreLoop: nextScoreLoopCommand
  });
  return {
    delegatedWorkStorePath: input.delegatedWorkStorePath,
    ...(officialEvidencePath !== undefined ? { officialEvidencePath } : {}),
    ...(officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath } : {}),
    nextScoreLoopOut,
    ...(nextScoreLoopCommand !== undefined ? { nextScoreLoopCommand } : {}),
    nextCommands,
    definitions: [
      { id: "post-repair-attempt-feedback", command: commands.attemptFeedback },
      { id: "post-repair-official-plan", command: commands.officialPlan },
      { id: "post-repair-official-preflight", command: commands.officialPreflight },
      { id: "post-repair-official-run", command: commands.officialRun },
      { id: "post-repair-official-import", command: commands.officialImport },
      { id: "post-repair-official-gate", command: commands.officialGate },
      { id: "post-repair-dashboard", command: commands.dashboard },
      { id: "post-repair-score-loop", command: nextScoreLoopCommand }
    ]
  };
}

function scoreLoopRepairCycleRunCommand(input: {
  readonly repairChainReceiptPath: string;
  readonly scoreLoopPath: string;
  readonly delegatedWorkStorePath: string;
  readonly nextScoreLoopOut: string;
  readonly out: string;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
}): string {
  return [
    "omega",
    "bench",
    "score-loop-repair-cycle-run",
    "--repair-chain-receipt",
    shellQuote(input.repairChainReceiptPath),
    "--score-loop",
    shellQuote(input.scoreLoopPath),
    "--delegated-work-store",
    shellQuote(input.delegatedWorkStorePath),
    "--next-score-loop-out",
    shellQuote(input.nextScoreLoopOut),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    "--out",
    shellQuote(input.out),
    "--json"
  ].join(" ");
}

function scoreLoopCycleRunChainCommand(input: {
  readonly scoreLoopPath: string;
  readonly chainReceiptOut: string;
  readonly decisionAction?: string;
  readonly execute: boolean;
  readonly cwd?: string;
  readonly envFilePath?: string;
  readonly maxSteps?: number;
  readonly omegaCliPath?: string;
}): string {
  return [
    "omega",
    "bench",
    "score-loop-run-chain",
    shellQuote(input.scoreLoopPath),
    ...(input.decisionAction !== undefined ? ["--require-decision-action", shellQuote(input.decisionAction)] : []),
    "--out",
    shellQuote(input.chainReceiptOut),
    ...(input.execute ? ["--execute"] : []),
    ...(input.cwd !== undefined ? ["--cwd", shellQuote(input.cwd)] : []),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.maxSteps !== undefined ? ["--max-steps", shellQuote(String(input.maxSteps))] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    "--json"
  ].join(" ");
}

function scoreLoopCycleCommand(input: {
  readonly scoreLoopPath: string;
  readonly chainReceiptOut: string;
  readonly nextScoreLoopOut: string;
  readonly cyclePlanOut: string;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
}): string {
  return [
    "omega",
    "bench",
    "score-loop-cycle",
    shellQuote(input.scoreLoopPath),
    "--chain-receipt-out",
    shellQuote(input.chainReceiptOut),
    "--next-score-loop-out",
    shellQuote(input.nextScoreLoopOut),
    "--out",
    shellQuote(input.cyclePlanOut),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    "--require-reentry",
    "--json"
  ].join(" ");
}

function scoreLoopCycleRunCommand(input: {
  readonly scoreLoopPath: string;
  readonly chainReceiptOut: string;
  readonly nextScoreLoopOut: string;
  readonly cyclePlanOut: string;
  readonly cycleRunReceiptOut: string;
  readonly requireReentry?: boolean;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
}): string {
  return [
    "omega",
    "bench",
    "score-loop-cycle-run",
    shellQuote(input.scoreLoopPath),
    "--chain-receipt-out",
    shellQuote(input.chainReceiptOut),
    "--next-score-loop-out",
    shellQuote(input.nextScoreLoopOut),
    "--cycle-plan-out",
    shellQuote(input.cyclePlanOut),
    "--out",
    shellQuote(input.cycleRunReceiptOut),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    ...(input.requireReentry === true ? ["--require-reentry"] : []),
    "--json"
  ].join(" ");
}

function scoreLadderCycleRunChainCommand(input: {
  readonly ladderPlanPath: string;
  readonly chainReceiptOut: string;
  readonly requiredAction: string;
  readonly execute: boolean;
  readonly cwd?: string;
  readonly envFilePath?: string;
  readonly maxSteps?: number;
  readonly omegaCliPath?: string;
}): string {
  return [
    "omega",
    "bench",
    "score-ladder-run-chain",
    shellQuote(input.ladderPlanPath),
    "--require-ladder-action",
    shellQuote(input.requiredAction),
    "--out",
    shellQuote(input.chainReceiptOut),
    ...(input.execute ? ["--execute"] : []),
    ...(input.cwd !== undefined ? ["--cwd", shellQuote(input.cwd)] : []),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.maxSteps !== undefined ? ["--max-steps", shellQuote(String(input.maxSteps))] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    "--json"
  ].join(" ");
}

function scoreLoopCycleNextScoreLoopCommand(input: {
  readonly officialEvidencePath: string;
  readonly officialFailureFeedbackPath?: string;
  readonly preset: string;
  readonly metric: string;
  readonly requiredScore?: number;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
  readonly nextScoreLoopOut: string;
}): string {
  return [
    "omega",
    "bench",
    "score-loop",
    "--official-evidence",
    shellQuote(input.officialEvidencePath),
    ...(input.officialFailureFeedbackPath !== undefined ? ["--official-feedback", shellQuote(input.officialFailureFeedbackPath)] : []),
    "--preset",
    shellQuote(input.preset),
    "--metric",
    shellQuote(input.metric),
    ...(input.requiredScore !== undefined ? ["--target-score", shellQuote(String(input.requiredScore))] : []),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    "--out",
    shellQuote(input.nextScoreLoopOut),
    "--json"
  ].join(" ");
}

function scoreLadderCycleNextLadderCommand(input: {
  readonly scoreLoopPath: string;
  readonly nextLadderOut: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly outputRoot: string;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
  readonly runIdPrefix?: string;
  readonly targetScore?: string;
  readonly runnerLauncher?: string;
  readonly harborPackage?: string;
  readonly harborExecutable?: string;
}): string {
  return [
    "omega",
    "bench",
    "score-ladder-plan",
    shellQuote(input.scoreLoopPath),
    "--model",
    shellQuote(input.model),
    "--omega-api-key-env",
    shellQuote(input.apiKeyEnv),
    "--output-root",
    shellQuote(input.outputRoot),
    ...(input.runIdPrefix !== undefined ? ["--run-id-prefix", shellQuote(input.runIdPrefix)] : []),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    ...(input.targetScore !== undefined ? ["--target-score", shellQuote(input.targetScore)] : []),
    ...(input.runnerLauncher !== undefined ? ["--runner-launcher", shellQuote(input.runnerLauncher)] : []),
    ...(input.harborPackage !== undefined ? ["--harbor-package", shellQuote(input.harborPackage)] : []),
    ...(input.harborExecutable !== undefined ? ["--harbor", shellQuote(input.harborExecutable)] : []),
    "--out",
    shellQuote(input.nextLadderOut),
    "--json"
  ].join(" ");
}

function createScoreLoopCyclePlanJson(input: {
  readonly plan: TerminalBenchScoreLoopPlan;
  readonly scoreLoopPath: string;
  readonly chainReceiptOut: string;
  readonly nextScoreLoopOut?: string;
  readonly runChainCommand: string;
  readonly nextScoreLoopCommand?: string;
  readonly selectedStepIds: readonly string[];
  readonly fullStepCount: number;
  readonly selectedStepCount: number;
  readonly executionMode: "dry-run" | "execute";
  readonly maxSteps?: number;
  readonly reentryAvailable: boolean;
  readonly officialEvidencePath?: string;
  readonly officialFailureFeedbackPath?: string;
  readonly preset: string;
  readonly metric: string;
  readonly requiredScore?: number;
  readonly blockers: readonly string[];
  readonly checkPassed: boolean;
}): JsonObject {
  const cycleShape = cleanCliJson({
    protocol: "omega-terminal-bench-score-loop-cycle-plan/v0",
    createdAt: new Date().toISOString(),
    scoreLoop: {
      planId: input.plan.planId,
      fingerprint: input.plan.fingerprint,
      path: input.scoreLoopPath
    },
    decision: {
      action: input.plan.decision.action,
      readyForBroaderRun: input.plan.decision.readyForBroaderRun,
      readyForSubmissionDryRun: input.plan.decision.readyForSubmissionDryRun,
      blockers: input.plan.decision.blockers,
      recommendations: input.plan.decision.recommendations
    },
    strategy: terminalBenchScoreLoopRunNextStrategySnapshot(input.plan),
    chain: {
      command: input.runChainCommand,
      receiptPath: input.chainReceiptOut,
      executionMode: input.executionMode,
      maxSteps: input.maxSteps,
      stepIds: input.selectedStepIds,
      fullStepCount: input.fullStepCount,
      selectedStepCount: input.selectedStepCount,
      producesOfficialEvidence: input.reentryAvailable
    },
    reentry: {
      available: input.reentryAvailable,
      nextScoreLoopCommand: input.nextScoreLoopCommand,
      nextScoreLoopOut: input.nextScoreLoopOut,
      officialEvidencePath: input.officialEvidencePath,
      officialFailureFeedbackPath: input.officialFailureFeedbackPath,
      preset: input.preset,
      metric: input.metric,
      requiredScore: input.requiredScore
    },
    handoffAction: input.reentryAvailable
      ? "run_chain_then_score_loop"
      : input.plan.decision.action === "repair"
        ? "run_repair_lane_then_rerun"
        : "run_selected_chain",
    blockers: input.blockers,
    postStepCommands: [
      input.runChainCommand,
      ...(input.nextScoreLoopCommand !== undefined ? [input.nextScoreLoopCommand] : [])
    ],
    checkPassed: input.checkPassed,
    integrity: {
      benchmarkPrivate: true,
      rawOutputStored: false,
      promotionAllowed: false,
      antiLeakNotes: [
        "Score-loop cycle plans contain command paths, ids, and redacted controller state only.",
        "They do not store raw Harbor output, task instructions, withheld verification cases, or solution files.",
        "Use the generated run-chain receipt and next score-loop plan as benchmark-private loop evidence."
      ]
    }
  });
  const fingerprint = stableCliFingerprint(cycleShape);
  return cleanCliJson({
    ...cycleShape,
    cycleId: `tb-score-loop-cycle-${fingerprint.slice(0, 16)}`,
    fingerprint
  });
}

function omegaCommandArgValue(command: string | undefined, flag: string): string | undefined {
  if (command === undefined) {
    return undefined;
  }
  try {
    return valueAfter(parseOmegaCliDecisionCommand(command).argv, flag);
  } catch {
    return undefined;
  }
}

function scoreLoopSelectedEvidenceSource(
  selectedDefinitions: readonly ScoreLoopRunChainDefinition[],
  commands: TerminalBenchScoreLoopPlan["commands"]
): {
  readonly producerStepId?: string;
  readonly officialEvidencePath?: string;
  readonly officialFailureFeedbackPath?: string;
} {
  const selectedOfficialImport = selectedDefinitions.find((definition) => definition.id === "official-import");
  if (selectedOfficialImport !== undefined) {
    const officialEvidencePath = omegaCommandArgValue(commands.officialImport, "--out");
    const officialFailureFeedbackPath = omegaCommandArgValue(commands.officialImport, "--feedback-out");
    return {
      producerStepId: selectedOfficialImport.id,
      ...(officialEvidencePath !== undefined ? { officialEvidencePath } : {}),
      ...(officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath } : {})
    };
  }

  const selectedOfficialRun = selectedDefinitions.find((definition) => isOfficialRunChainStepId(definition.id));
  if (selectedOfficialRun?.command !== undefined && isInlineImportOfficialRunCommand(selectedOfficialRun.command)) {
    const officialEvidencePath = omegaCommandArgValue(selectedOfficialRun.command, "--evidence-out");
    const officialFailureFeedbackPath = omegaCommandArgValue(selectedOfficialRun.command, "--feedback-out");
    return {
      producerStepId: selectedOfficialRun.id,
      ...(officialEvidencePath !== undefined ? { officialEvidencePath } : {}),
      ...(officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath } : {})
    };
  }

  return {};
}

function isInlineImportOfficialRunCommand(command: string): boolean {
  try {
    const parsed = parseOmegaCliDecisionCommand(command);
    const argv = parsed.argv;
    return argv[0] === "omega" &&
      argv[1] === "bench" &&
      argv[2] === "official-run" &&
      argv.includes("--import") &&
      argv.includes("--evidence-out") &&
      argv.includes("--feedback-out");
  } catch {
    return false;
  }
}

function validateScoreLoopRepairChainReceipt(
  receipt: JsonObject,
  scoreLoopPlan: TerminalBenchScoreLoopPlan
): {
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly receiptId?: string;
  readonly chainStatus?: string;
  readonly executed?: boolean;
  readonly stepCount: number;
} {
  const scoreLoop = isJsonObject(receipt.scoreLoop) ? receipt.scoreLoop : undefined;
  const decision = isJsonObject(receipt.decision) ? receipt.decision : undefined;
  const chain = isJsonObject(receipt.chain) ? receipt.chain : undefined;
  const integrity = isJsonObject(receipt.integrity) ? receipt.integrity : undefined;
  const metadata = isJsonObject(receipt.metadata) ? receipt.metadata : undefined;
  const receiptId = stringJsonValue(receipt.receiptId);
  const executed = booleanJsonValue(chain?.executed);
  const steps = Array.isArray(chain?.steps)
    ? chain.steps.filter(isJsonObject)
    : [];
  const stepIds = steps.map((step) => stringJsonValue(step.id)).filter((value): value is string => value !== undefined);
  const stepStatuses = steps.map((step) => stringJsonValue(step.status) ?? "missing");
  const requiredRepairStepIds = [
    "repair-dispatch-plan",
    "repair-worker-pool",
    "repair-worker-pool-eval"
  ];
  const missingRepairStepIds = requiredRepairStepIds.filter((stepId) => !stepIds.includes(stepId));
  const nonRepairStepIds = stepIds.filter((stepId) => !stepId.startsWith("repair-"));
  const chainStatus = stringJsonValue(chain?.status);
  const outputDigestsRedacted = steps.every((step) => {
    const stdout = isJsonObject(step.stdout) ? step.stdout : undefined;
    const stderr = isJsonObject(step.stderr) ? step.stderr : undefined;
    return (stdout === undefined || booleanJsonValue(stdout.stored) === false)
      && (stderr === undefined || booleanJsonValue(stderr.stored) === false);
  });
  const reasons = uniqueCliStrings([
    ...(receipt.protocol === "omega-terminal-bench-score-loop-run-chain/v0"
      ? []
      : ["protocol must be omega-terminal-bench-score-loop-run-chain/v0"]),
    ...(receiptId !== undefined ? [] : ["receiptId is required"]),
    ...(typeof receipt.fingerprint === "string" ? [] : ["fingerprint is required"]),
    ...(typeof receipt.createdAt === "string" ? [] : ["createdAt timestamp is required"]),
    ...(scoreLoop !== undefined ? [] : ["scoreLoop block is required"]),
    ...(stringJsonValue(scoreLoop?.planId) === scoreLoopPlan.planId
      ? []
      : [`scoreLoop.planId must match ${scoreLoopPlan.planId}`]),
    ...(stringJsonValue(scoreLoop?.fingerprint) === scoreLoopPlan.fingerprint
      ? []
      : ["scoreLoop.fingerprint must match the provided score-loop plan"]),
    ...(stringJsonValue(decision?.action) === "repair" ? [] : ["decision.action must be repair"]),
    ...(stringJsonValue(decision?.requiredAction) === "repair" ? [] : ["decision.requiredAction must be repair"]),
    ...(booleanJsonValue(decision?.requiredActionPassed) === true ? [] : ["required repair action did not pass"]),
    ...(chain !== undefined ? [] : ["chain block is required"]),
    ...(stringJsonValue(chain?.mode) === "dry-run" || stringJsonValue(chain?.mode) === "execute"
      ? []
      : ["chain.mode must be dry-run or execute"]),
    ...(typeof executed === "boolean" ? [] : ["chain.executed is required"]),
    ...(chainStatus === "ready" || chainStatus === "passed" ? [] : [`chain.status is ${chainStatus ?? "missing"}`]),
    ...(steps.length > 0 ? [] : ["chain.steps must contain repair steps"]),
    ...(missingRepairStepIds.length === 0 ? [] : [`missing repair-chain step ids: ${missingRepairStepIds.join(", ")}`]),
    ...(nonRepairStepIds.length === 0 ? [] : [`repair-chain steps must all use repair-* ids: ${nonRepairStepIds.join(", ")}`]),
    ...(stepStatuses.some((status) => status === "failed" || status === "blocked" || status === "skipped")
      ? [`repair-chain has non-ready steps: ${stepStatuses.join(", ")}`]
      : []),
    ...(stringJsonValue(metadata?.command) === undefined || stringJsonValue(metadata?.command) === "bench score-loop-repair-chain"
      ? []
      : ["metadata.command must be bench score-loop-repair-chain"]),
    ...(integrity !== undefined ? [] : ["integrity block is required"]),
    ...(booleanJsonValue(integrity?.benchmarkPrivate) === true ? [] : ["integrity.benchmarkPrivate must be true"]),
    ...(booleanJsonValue(integrity?.rawOutputStored) === false ? [] : ["integrity.rawOutputStored must be false"]),
    ...(booleanJsonValue(integrity?.promotionAllowed) === false ? [] : ["integrity.promotionAllowed must be false"]),
    ...(outputDigestsRedacted ? [] : ["step stdout/stderr digests must be redacted with stored=false"])
  ]);
  return {
    passed: reasons.length === 0,
    reasons,
    ...(receiptId !== undefined ? { receiptId } : {}),
    ...(chainStatus !== undefined ? { chainStatus } : {}),
    ...(executed !== undefined ? { executed } : {}),
    stepCount: steps.length
  };
}

function scoreLoopRepairCycleReceiptStep(step: PreparedScoreLoopRunChainStep): JsonObject {
  return cleanCliJson({
    id: step.id,
    command: step.command,
    executable: step.parsed?.executable,
    argv: step.parsed?.argv,
    argc: step.parsed?.argv.length ?? 0,
    required: step.required,
    status: step.status,
    executed: step.executed,
    cwd: step.cwd,
    startedAt: step.startedAt,
    endedAt: step.endedAt,
    durationMs: step.durationMs,
    exitCode: step.exitCode,
    signal: step.signal,
    stdout: step.stdout !== undefined ? outputDigest(step.stdout) : undefined,
    stderr: step.stderr !== undefined ? outputDigest(step.stderr) : undefined
  });
}

async function terminalBenchPatchEvidenceFromDelegatedWorkStore(
  storePath: string,
  taskId: string | undefined
): Promise<{
  readonly patchCaptures: readonly OmegaWorkerPatchCapture[];
  readonly patchPolicyEvals: readonly OmegaWorkerPatchPolicyEval[];
}> {
  return withDelegatedWorkArtifactStore(storePath, async (store) => {
    const patchCaptureRecords = await store.list({ kind: "worker_patch_capture" });
    const patchCaptures = patchCaptureRecords
      .filter((record) => isOmegaWorkerPatchCapture(record.artifact) && terminalBenchPatchCaptureRecordMatchesTask(record, taskId))
      .map((record) => record.artifact)
      .filter(isOmegaWorkerPatchCapture);
    const selectedCaptureIds = new Set(patchCaptures.map((capture) => capture.captureId));
    const patchPolicyEvalRecords = await store.list({ kind: "worker_patch_policy_eval" });
    const patchPolicyEvals = patchPolicyEvalRecords
      .filter((record) => isOmegaWorkerPatchPolicyEval(record.artifact) && terminalBenchPatchPolicyEvalRecordMatchesTask(record, taskId, selectedCaptureIds))
      .map((record) => record.artifact)
      .filter(isOmegaWorkerPatchPolicyEval);
    return {
      patchCaptures,
      patchPolicyEvals
    };
  });
}

function terminalBenchPatchCaptureRecordMatchesTask(
  record: OmegaDelegatedWorkArtifactRecord,
  taskId: string | undefined
): boolean {
  if (taskId === undefined) {
    return true;
  }
  if (record.tags.includes(taskId)) {
    return true;
  }
  return isOmegaWorkerPatchCapture(record.artifact) && metadataText(record.artifact.metadata, "taskId") === taskId;
}

function terminalBenchPatchPolicyEvalRecordMatchesTask(
  record: OmegaDelegatedWorkArtifactRecord,
  taskId: string | undefined,
  selectedCaptureIds: ReadonlySet<string>
): boolean {
  if (!isOmegaWorkerPatchPolicyEval(record.artifact)) {
    return false;
  }
  if (taskId === undefined) {
    return true;
  }
  if (selectedCaptureIds.has(record.artifact.captureId) || record.tags.includes(taskId)) {
    return true;
  }
  return metadataText(record.artifact.metadata, "taskId") === taskId;
}

function metadataText(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function requiredRepairStorePath(args: readonly string[]): string {
  const storePath = valueAfter(args, "--repair-store");
  if (storePath === undefined) {
    throw new Error("Expected --repair-store <path>.");
  }
  return storePath;
}

function repairStatusFromArg(value: string): "passed" | "failed" | "error" {
  if (value === "passed" || value === "failed" || value === "error") {
    return value;
  }
  throw new Error(`Unsupported repair status: ${value}`);
}

function repairFailureCategoryFromArg(value: string): TerminalBenchFailureCategory {
  const aliases: Record<string, TerminalBenchFailureCategory> = {
    dependency: "dependency_missing",
    syntax_or_compile: "syntax_or_compile_error",
    tool: "tool_error",
    sandbox: "sandbox_error",
    controller: "controller_error"
  };
  const canonical = aliases[value] ?? value;
  if (
    canonical === "missing_artifact" ||
    canonical === "dependency_missing" ||
    canonical === "syntax_or_compile_error" ||
    canonical === "test_assertion" ||
    canonical === "timeout" ||
    canonical === "permission" ||
    canonical === "tool_error" ||
    canonical === "sandbox_error" ||
    canonical === "controller_error" ||
    canonical === "insufficient_action" ||
    canonical === "unknown"
  ) {
    return canonical;
  }
  throw new Error(`Unsupported repair failure category: ${value}`);
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalNumber(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalPositiveInt<T extends string>(args: readonly string[], flag: string, key: T): Record<T, number> | Record<string, never> {
  const parsed = optionalInt(args, flag);
  return parsed && parsed > 0 ? { [key]: parsed } as Record<T, number> : {};
}

function firstPositionalArg(args: readonly string[], valueFlags: readonly string[] = []): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (arg.startsWith("-")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function benchRunnerEnvFilePath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--runner-env-file") ?? valueAfter(args, "--env-file");
}

function omegaCliPathFromArgs(args: readonly string[]): string | undefined {
  return valueAfter(args, "--omega-cli");
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function parseTerminalBenchAttemptFeedbackArtifact(
  value: unknown,
  source: string
): TerminalBenchAttemptStrategyFeedback {
  const candidate = isJsonObject(value) && isJsonObject(value.feedback) ? value.feedback : value;
  if (!isJsonObject(candidate) || candidate.protocol !== "omega-terminal-bench-attempt-strategy-feedback/v0") {
    throw new Error(`${source} is not an omega-terminal-bench-attempt-strategy-feedback/v0 artifact.`);
  }
  const recommendedStrategyIds = stringArrayField(candidate, "recommendedStrategyIds", source);
  const sourceOfficialEvidenceIds = optionalStringArrayField(candidate, "sourceOfficialEvidenceIds", source);
  const sourceOfficialRunIds = optionalStringArrayField(candidate, "sourceOfficialRunIds", source);
  if (recommendedStrategyIds.length === 0) {
    throw new Error(`${source} is missing recommendedStrategyIds.`);
  }
  return cleanCliJson({
    ...candidate,
    recommendedStrategyIds,
    sourceOfficialEvidenceIds,
    sourceOfficialRunIds
  }) as unknown as TerminalBenchAttemptStrategyFeedback;
}

function stringArrayField(candidate: JsonObject, key: string, source: string): readonly string[] {
  const value = candidate[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${source} has invalid ${key}; expected an array of strings.`);
  }
  const strings = value as string[];
  return strings.map((item) => item.trim()).filter(Boolean);
}

function optionalStringArrayField(candidate: JsonObject, key: string, source: string): readonly string[] | undefined {
  if (candidate[key] === undefined) {
    return undefined;
  }
  return stringArrayField(candidate, key, source);
}

interface ScoreLoopCommandInput {
  readonly presetId: string;
  readonly metric: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly runnerLauncher?: string;
  readonly harborPackage?: string;
  readonly runId: string;
  readonly outputRoot: string;
  readonly latestEvidencePath: string;
  readonly officialFeedbackFiles: readonly string[];
  readonly attemptFeedbackPath: string;
  readonly scoreLoopPath?: string;
  readonly delegatedWorkStorePath?: string;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
  readonly commandPaths: ReturnType<typeof scoreLoopCommandPaths>;
}

function latestScoreLoopEvidenceWithPath(
  inputs: readonly {
    readonly evidence: TerminalBenchOfficialRunEvidence;
    readonly path: string;
  }[]
): {
  readonly evidence: TerminalBenchOfficialRunEvidence;
  readonly path: string;
} | undefined {
  const sorted = [...inputs]
    .sort((left, right) => scoreLoopEvidenceTime(left.evidence).localeCompare(scoreLoopEvidenceTime(right.evidence)));
  return sorted[sorted.length - 1];
}

function scoreLoopEvidenceTime(evidence: TerminalBenchOfficialRunEvidence): string {
  return evidence.metadata.endTime ?? evidence.importedAt ?? evidence.metadata.startTime ?? evidence.metadata.runId;
}

function officialFailureFeedbackMatchesEvidence(
  feedback: TerminalBenchOfficialFailureFeedback,
  evidence: TerminalBenchOfficialRunEvidence
): boolean {
  return feedback.evidenceId === evidence.id || feedback.runId === evidence.metadata.runId;
}

function relevantAttemptFeedbackForEvidence(
  feedback: TerminalBenchAttemptStrategyFeedback | undefined,
  evidence: TerminalBenchOfficialRunEvidence
): TerminalBenchAttemptStrategyFeedback | undefined {
  if (feedback === undefined) {
    return undefined;
  }
  return terminalBenchAttemptFeedbackMatchesOfficialEvidence(feedback, evidence)
    ? feedback
    : undefined;
}

function scoreLoopNextCommands(input: ScoreLoopCommandInput): {
  readonly attemptFeedback: string;
  readonly officialPlan: string;
  readonly officialPreflight: string;
  readonly officialRunPreview: string;
  readonly officialRun: string;
  readonly officialImport: string;
  readonly officialGate: string;
  readonly dashboard: string;
  readonly scoreLoopRunChain?: string;
  readonly scoreLoopCycle?: string;
  readonly scoreLoopCycleRun?: string;
  readonly submissionPackage: string;
  readonly submissionTransport: string;
  readonly submissionRemote: string;
  readonly scoreLoopDispatch?: string;
} {
  const feedbackInputs = input.officialFeedbackFiles.length > 0
    ? input.officialFeedbackFiles.map((filePath) => `--official-feedback ${shellQuote(filePath)}`).join(" ")
    : `--official-evidence ${shellQuote(input.latestEvidencePath)}`;
  const delegatedStore = input.delegatedWorkStorePath !== undefined
    ? ` --delegated-work-store ${shellQuote(input.delegatedWorkStorePath)}`
    : "";
  const envFileArg = input.envFilePath !== undefined
    ? ` --runner-env-file ${shellQuote(input.envFilePath)}`
    : "";
  const omegaCliArg = input.omegaCliPath !== undefined
    ? ` --omega-cli ${shellQuote(input.omegaCliPath)}`
    : "";
  const runnerLauncherArg = input.runnerLauncher !== undefined && input.runnerLauncher !== "direct"
    ? ` --runner-launcher ${shellQuote(input.runnerLauncher)}`
    : "";
  const harborPackageArg = input.harborPackage !== undefined && input.harborPackage !== "harbor"
    ? ` --harbor-package ${shellQuote(input.harborPackage)}`
    : "";
  const executedCommandArg = input.presetId === "leaderboard-top5" || input.presetId === "leaderboard-strict"
    ? " --require-bridge-executed-command"
    : "";
  const scoreLoopDispatch = input.scoreLoopPath !== undefined
    ? `omega bench score-loop-dispatch ${shellQuote(input.scoreLoopPath)} --model ${shellQuote(input.model)} --api-key-env ${shellQuote(input.apiKeyEnv)}${delegatedStore}${envFileArg}${omegaCliArg} --out ${shellQuote(input.commandPaths.scoreLoopDispatchPath)} --json`
    : undefined;
  const scoreLoopRunChain = input.scoreLoopPath !== undefined
    ? scoreLoopCycleRunChainCommand({
      scoreLoopPath: input.scoreLoopPath,
      chainReceiptOut: input.commandPaths.scoreLoopRunChainReceiptPath,
      execute: false,
      ...(input.envFilePath !== undefined ? { envFilePath: input.envFilePath } : {}),
      ...(input.omegaCliPath !== undefined ? { omegaCliPath: input.omegaCliPath } : {})
    })
    : undefined;
  const scoreLoopCycle = input.scoreLoopPath !== undefined
    ? scoreLoopCycleCommand({
      scoreLoopPath: input.scoreLoopPath,
      chainReceiptOut: input.commandPaths.scoreLoopRunChainReceiptPath,
      nextScoreLoopOut: input.commandPaths.nextScoreLoopPath,
      cyclePlanOut: input.commandPaths.scoreLoopCyclePlanPath,
      ...(input.envFilePath !== undefined ? { envFilePath: input.envFilePath } : {}),
      ...(input.omegaCliPath !== undefined ? { omegaCliPath: input.omegaCliPath } : {})
    })
    : undefined;
  const scoreLoopCycleRun = input.scoreLoopPath !== undefined
    ? scoreLoopCycleRunCommand({
      scoreLoopPath: input.scoreLoopPath,
      chainReceiptOut: input.commandPaths.scoreLoopRunChainReceiptPath,
      nextScoreLoopOut: input.commandPaths.nextScoreLoopPath,
      cyclePlanOut: input.commandPaths.scoreLoopCyclePlanPath,
      cycleRunReceiptOut: input.commandPaths.scoreLoopCycleRunReceiptPath,
      requireReentry: true,
      ...(input.envFilePath !== undefined ? { envFilePath: input.envFilePath } : {}),
      ...(input.omegaCliPath !== undefined ? { omegaCliPath: input.omegaCliPath } : {})
    })
    : undefined;
  return {
    attemptFeedback: `omega bench attempt-feedback ${feedbackInputs}${delegatedStore} --out ${shellQuote(input.attemptFeedbackPath)} --json`,
    officialPlan: `omega bench official-plan --omega-agent --model ${shellQuote(input.model)} --omega-api-key-env ${shellQuote(input.apiKeyEnv)} --omega-attempt-feedback ${shellQuote(input.attemptFeedbackPath)} --preset ${shellQuote(input.presetId)}${runnerLauncherArg}${harborPackageArg} --run-id ${shellQuote(input.runId)} --output-path ${shellQuote(input.outputRoot)} --out ${shellQuote(input.commandPaths.manifestPath)} --json`,
    officialPreflight: `omega bench schedule-preflight --schedule-id ${shellQuote(`${safePathId(input.runId)}-preflight`)} --preset ${shellQuote(input.presetId)} --omega-agent --model ${shellQuote(input.model)} --omega-api-key-env ${shellQuote(input.apiKeyEnv)}${runnerLauncherArg}${harborPackageArg} --run-id ${shellQuote(input.runId)} --output-dir ${shellQuote(input.outputRoot)} --force --allow-not-due${envFileArg} --out ${shellQuote(input.commandPaths.preflightPath)} --json`,
    officialRunPreview: `omega bench official-run --manifest ${shellQuote(input.commandPaths.manifestPath)} --run-dir ${shellQuote(input.commandPaths.runDir)}${envFileArg} --dry-run --json`,
    officialRun: `omega bench official-run --manifest ${shellQuote(input.commandPaths.manifestPath)} --run-dir ${shellQuote(input.commandPaths.runDir)}${envFileArg} --receipt-out ${shellQuote(input.commandPaths.receiptPath)} --import --evidence-out ${shellQuote(input.commandPaths.evidencePath)} --feedback-out ${shellQuote(input.commandPaths.failureFeedbackPath)} --json`,
    officialImport: `omega bench official-import ${shellQuote(input.commandPaths.runDir)} --manifest ${shellQuote(input.commandPaths.manifestPath)} --out ${shellQuote(input.commandPaths.evidencePath)} --feedback-out ${shellQuote(input.commandPaths.failureFeedbackPath)} --json`,
    officialGate: `omega bench official-gate ${shellQuote(input.commandPaths.evidencePath)} --preset ${shellQuote(input.presetId)} --require-bridge-verification${executedCommandArg} --out ${shellQuote(input.commandPaths.gatePath)} --json`,
    dashboard: `omega bench dashboard --official-evidence ${shellQuote(input.commandPaths.evidencePath)} --gate-result ${shellQuote(input.commandPaths.gatePath)} --out ${shellQuote(input.commandPaths.dashboardPath)} --json`,
    ...(scoreLoopRunChain !== undefined ? { scoreLoopRunChain } : {}),
    ...(scoreLoopCycle !== undefined ? { scoreLoopCycle } : {}),
    ...(scoreLoopCycleRun !== undefined ? { scoreLoopCycleRun } : {}),
    submissionPackage: `omega bench submission-package --evidence ${shellQuote(input.commandPaths.evidencePath)} --manifest ${shellQuote(input.commandPaths.manifestPath)} --gate-result ${shellQuote(input.commandPaths.gatePath)} --dashboard ${shellQuote(input.commandPaths.dashboardPath)} --agent-url https://example.com/omega-terminal-agent --agent-name ${shellQuote("Omega Terminal Agent")} --agent-org ${shellQuote("Future AGI")} --model-name ${shellQuote(input.model)} --out ${shellQuote(input.commandPaths.submissionPackagePath)} --metadata-out ${shellQuote(input.commandPaths.submissionMetadataPath)} --config-out ${shellQuote(input.commandPaths.submissionConfigPath)} --materialization-out ${shellQuote(input.commandPaths.submissionMaterializationPath)} --materialize --destination-root ${shellQuote(input.commandPaths.submissionMaterializationRoot)} --public-required-only --json`,
    submissionTransport: `omega bench submission-transport --package ${shellQuote(input.commandPaths.submissionPackagePath)} --materialization ${shellQuote(input.commandPaths.submissionMaterializationPath)} --repo-path ${shellQuote(input.commandPaths.submissionRepositoryPath)} --out ${shellQuote(input.commandPaths.submissionTransportPlanPath)} --json`,
    submissionRemote: `omega bench submission-remote --package ${shellQuote(input.commandPaths.submissionPackagePath)} --materialization ${shellQuote(input.commandPaths.submissionMaterializationPath)} --repository-id harborframework/terminal-bench-2-leaderboard --allow-repository-id harborframework/terminal-bench-2-leaderboard --out ${shellQuote(input.commandPaths.submissionRemotePlanPath)} --json`,
    ...(scoreLoopDispatch !== undefined ? { scoreLoopDispatch } : {})
  };
}

function scoreLoopCommandPaths(outputRoot: string, runId: string): {
  readonly attemptFeedbackPath: string;
  readonly dashboardPath: string;
  readonly evidencePath: string;
  readonly failureFeedbackPath: string;
  readonly gatePath: string;
  readonly manifestPath: string;
  readonly nextScoreLoopPath: string;
  readonly preflightPath: string;
  readonly receiptPath: string;
  readonly runDir: string;
  readonly scoreLoopCyclePlanPath: string;
  readonly scoreLoopCycleRunReceiptPath: string;
  readonly scoreLoopDispatchPath: string;
  readonly scoreLoopRunChainReceiptPath: string;
  readonly submissionConfigPath: string;
  readonly submissionMaterializationPath: string;
  readonly submissionMaterializationRoot: string;
  readonly submissionMetadataPath: string;
  readonly submissionPackagePath: string;
  readonly submissionRemotePlanPath: string;
  readonly submissionRepositoryPath: string;
  readonly submissionTransportPlanPath: string;
} {
  const base = safePathId(runId);
  return {
    attemptFeedbackPath: path.join(outputRoot, `${base}.attempt-feedback.json`),
    dashboardPath: path.join(outputRoot, `${base}.dashboard.json`),
    evidencePath: path.join(outputRoot, `${base}.official-evidence.json`),
    failureFeedbackPath: path.join(outputRoot, `${base}.official-failure-feedback.json`),
    gatePath: path.join(outputRoot, `${base}.official-gate.json`),
    manifestPath: path.join(outputRoot, `${base}.official-manifest.json`),
    nextScoreLoopPath: path.join(outputRoot, `${base}.score-loop.json`),
    preflightPath: path.join(outputRoot, `${base}.official-preflight.json`),
    receiptPath: path.join(outputRoot, `${base}.official-run-receipt.json`),
    runDir: path.join(outputRoot, `${base}.official-run`),
    scoreLoopCyclePlanPath: path.join(outputRoot, `${base}.score-loop-cycle.json`),
    scoreLoopCycleRunReceiptPath: path.join(outputRoot, `${base}.score-loop-cycle-run.receipt.json`),
    scoreLoopDispatchPath: path.join(outputRoot, `${base}.score-loop-dispatch.json`),
    scoreLoopRunChainReceiptPath: path.join(outputRoot, `${base}.score-loop-run-chain.receipt.json`),
    submissionConfigPath: path.join(outputRoot, `${base}.submission-config.json`),
    submissionMaterializationPath: path.join(outputRoot, `${base}.submission-materialization.json`),
    submissionMaterializationRoot: path.join(outputRoot, `${base}.leaderboard-submission`),
    submissionMetadataPath: path.join(outputRoot, `${base}.submission-metadata.yaml`),
    submissionPackagePath: path.join(outputRoot, `${base}.submission-package.json`),
    submissionRemotePlanPath: path.join(outputRoot, `${base}.submission-remote.json`),
    submissionRepositoryPath: path.join(outputRoot, `${base}.leaderboard-repo`),
    submissionTransportPlanPath: path.join(outputRoot, `${base}.submission-transport.json`)
  };
}

function scoreLoopDispatchWorkerPoolEvalOutPath(dispatchPlanOutPath: string): string {
  const parsed = path.parse(dispatchPlanOutPath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  return path.join(parsed.dir, `${base}.worker-pool.eval.json`);
}

function scoreLoopDispatchRepairChainReceiptOutPath(dispatchPlanOutPath: string): string {
  const parsed = path.parse(dispatchPlanOutPath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  return path.join(parsed.dir, `${base}.repair-chain.receipt.json`);
}

function scoreLoopDispatchWithTeamMemoryOutPath(dispatchPlanOutPath: string): string {
  const parsed = path.parse(dispatchPlanOutPath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  const ext = parsed.ext.length > 0 ? parsed.ext : ".json";
  return path.join(parsed.dir, `${base}.with-team-memory${ext}`);
}

function scoreLoopDispatchWorkerPoolWithTeamMemoryEvalOutPath(workerPoolEvalOutPath: string): string {
  const parsed = path.parse(workerPoolEvalOutPath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  const ext = parsed.ext.length > 0 ? parsed.ext : ".json";
  return path.join(parsed.dir, `${base}.with-team-memory${ext}`);
}

function scoreLoopDispatchWorkerPoolWithTeamMemoryCompareOutPath(workerPoolEvalOutPath: string): string {
  const parsed = path.parse(workerPoolEvalOutPath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  const ext = parsed.ext.length > 0 ? parsed.ext : ".json";
  return path.join(parsed.dir, `${base}.compare.with-team-memory${ext}`);
}

function scoreLoopDispatchRepairLaneSummary(plan: OmegaDelegatedWorkDispatchPlan): JsonObject {
  const metadata = plan.metadata ?? {};
  const lanes = new Set<string>(stringArrayJsonValue(metadata.repairLanes));
  const metadataCounts = numberRecordJsonValue(metadata.repairLaneCounts);
  const itemCounts = new Map<string, number>();
  const workerIdsByLane = new Map<string, Set<string>>();
  const workItemIdsByLane = new Map<string, string[]>();

  for (const lane of Object.keys(metadataCounts)) {
    lanes.add(lane);
  }

  for (const item of plan.workItems) {
    const lane = stringJsonValue(item.metadata?.repairLane);
    if (lane === undefined) {
      continue;
    }
    lanes.add(lane);
    itemCounts.set(lane, (itemCounts.get(lane) ?? 0) + 1);
    const workerIds = workerIdsByLane.get(lane) ?? new Set<string>();
    workerIds.add(item.to.id);
    workerIdsByLane.set(lane, workerIds);
    const workItemIds = workItemIdsByLane.get(lane) ?? [];
    workItemIds.push(item.workItemId);
    workItemIdsByLane.set(lane, workItemIds);
  }

  const sortedLanes = [...lanes].sort();
  return cleanCliJson({
    lanes: sortedLanes,
    laneCounts: Object.fromEntries(sortedLanes.map((lane) => [
      lane,
      itemCounts.get(lane) ?? metadataCounts[lane] ?? 0
    ])),
    workerIdsByLane: Object.fromEntries(sortedLanes.map((lane) => [
      lane,
      [...(workerIdsByLane.get(lane) ?? new Set<string>())].sort()
    ])),
    workItemIdsByLane: Object.fromEntries(sortedLanes.map((lane) => [
      lane,
      [...(workItemIdsByLane.get(lane) ?? [])].sort()
    ]))
  });
}

function formatScoreLoopDispatchRepairLaneSummary(summary: JsonObject): string {
  const lanes = stringArrayJsonValue(summary.lanes);
  if (lanes.length === 0) {
    return "none";
  }
  const laneCounts = numberRecordJsonValue(summary.laneCounts);
  const workerIdsByLane = recordOfStringArraysJsonValue(summary.workerIdsByLane);
  return lanes.map((lane) => {
    const count = laneCounts[lane] ?? 0;
    const workers = workerIdsByLane[lane] ?? [];
    const workerSuffix = workers.length > 0 ? ` -> ${workers.join(",")}` : "";
    return `${lane}=${count}${workerSuffix}`;
  }).join("; ");
}

function stringJsonValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function booleanJsonValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayJsonValue(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(stringJsonValue).filter((item): item is string => item !== undefined);
}

function numberRecordJsonValue(value: unknown): Record<string, number> {
  if (!isJsonObject(value)) {
    return {};
  }
  const entries = Object.entries(value)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
    .sort(([left], [right]) => left.localeCompare(right));
  return Object.fromEntries(entries);
}

function recordOfStringArraysJsonValue(value: unknown): Record<string, readonly string[]> {
  if (!isJsonObject(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [key, stringArrayJsonValue(item)] as const)
    .filter(([, item]) => item.length > 0)
    .sort(([left], [right]) => left.localeCompare(right)));
}

function scoreLoopDispatchWithTeamMemorySessionId(sessionId: string): string {
  return `${sessionId}-with-team-memory`;
}

function scoreLoopDispatchWithTeamMemoryNextCommand(input: {
  readonly scoreLoopPath: string;
  readonly workerIds: readonly string[];
  readonly mailboxStorePath: string;
  readonly delegatedWorkStorePath: string;
  readonly memoryStorePath: string;
  readonly memoryRecordRef: string;
  readonly planId: string;
  readonly sessionId: string;
  readonly envFilePath?: string;
  readonly omegaCliPath?: string;
  readonly out?: string;
}): string {
  return [
    "omega bench score-loop-dispatch",
    shellQuote(input.scoreLoopPath),
    ...input.workerIds.flatMap((workerId) => ["--worker", shellQuote(workerId)]),
    "--mailbox-store",
    shellQuote(input.mailboxStorePath),
    "--delegated-work-store",
    shellQuote(input.delegatedWorkStorePath),
    "--memory-store",
    shellQuote(input.memoryStorePath),
    "--team-optimization-memory",
    shellQuote(input.memoryRecordRef),
    "--plan-id",
    shellQuote(input.planId),
    "--session-id",
    shellQuote(input.sessionId),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    ...(input.out !== undefined ? ["--out", shellQuote(input.out)] : []),
    "--json"
  ].join(" ");
}

function scoreLoopRepairChainNextCommand(input: {
  readonly dispatchPlanPath: string;
  readonly scoreLoopPath: string;
  readonly receiptOut: string;
  readonly mailboxStorePath: string;
  readonly delegatedWorkStorePath: string;
  readonly memoryStorePath: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly sandboxRoot: string;
  readonly envFilePath?: string;
  readonly workerPoolEvalOutPath?: string;
  readonly includeLearnedPolicy?: boolean;
  readonly omegaCliPath?: string;
}): string {
  return [
    "omega bench score-loop-repair-chain",
    shellQuote(input.dispatchPlanPath),
    "--score-loop",
    shellQuote(input.scoreLoopPath),
    "--mailbox-store",
    shellQuote(input.mailboxStorePath),
    "--delegated-work-store",
    shellQuote(input.delegatedWorkStorePath),
    "--memory-store",
    shellQuote(input.memoryStorePath),
    "--model",
    shellQuote(input.model),
    "--api-key-env",
    shellQuote(input.apiKeyEnv),
    "--sandbox-root",
    shellQuote(input.sandboxRoot),
    ...(input.workerPoolEvalOutPath !== undefined ? ["--worker-pool-eval-out", shellQuote(input.workerPoolEvalOutPath)] : []),
    ...(input.envFilePath !== undefined ? ["--runner-env-file", shellQuote(input.envFilePath)] : []),
    ...(input.omegaCliPath !== undefined ? ["--omega-cli", shellQuote(input.omegaCliPath)] : []),
    ...(input.includeLearnedPolicy === true ? ["--include-learned-policy"] : []),
    "--out",
    shellQuote(input.receiptOut),
    "--json"
  ].join(" ");
}

function scoreLoopDispatchPostWorkerPoolCommands(
  commands: TerminalBenchScoreLoopCommandSet,
  delegatedWorkStorePath: string,
  envFilePath?: string
): Partial<Omit<TerminalBenchScoreLoopCommandSet, "repairCommands">> {
  return cleanCliJson({
    attemptFeedback: commands.attemptFeedback !== undefined
      ? retargetAttemptFeedbackDelegatedWorkStore(commands.attemptFeedback, delegatedWorkStorePath)
      : undefined,
    officialPlan: commands.officialPlan,
    officialPreflight: appendBenchmarkRunnerEnvFile(commands.officialPreflight, envFilePath, "schedule-preflight"),
    officialRunPreview: appendOfficialRunEnvFile(commands.officialRunPreview, envFilePath),
    officialRun: appendOfficialRunEnvFile(commands.officialRun, envFilePath),
    officialImport: commands.officialImport,
    officialGate: commands.officialGate,
    dashboard: commands.dashboard,
    submissionPackage: commands.submissionPackage
  }) as unknown as Partial<Omit<TerminalBenchScoreLoopCommandSet, "repairCommands">>;
}

function appendOfficialRunEnvFile(command: string | undefined, envFilePath: string | undefined): string | undefined {
  return appendBenchmarkRunnerEnvFile(command, envFilePath, "official-run");
}

function appendBenchmarkRunnerEnvFile(
  command: string | undefined,
  envFilePath: string | undefined,
  benchCommand: "official-run" | "schedule-preflight"
): string | undefined {
  if (command === undefined || envFilePath === undefined) {
    return command;
  }
  try {
    const tokens = splitShellLikeCommand(command);
    if (tokens.length < 3 || tokens[0] !== "omega" || tokens[1] !== "bench" || tokens[2] !== benchCommand) {
      return command;
    }
    if (tokens.some((token) =>
      token === "--runner-env-file" ||
      token.startsWith("--runner-env-file=") ||
      token === "--env-file" ||
      token.startsWith("--env-file=")
    )) {
      return command;
    }
    return [...tokens, "--runner-env-file", envFilePath].map(shellQuote).join(" ");
  } catch {
    return command;
  }
}

function retargetAttemptFeedbackDelegatedWorkStore(command: string, delegatedWorkStorePath: string): string {
  try {
    const tokens = splitShellLikeCommand(command);
    if (tokens.length < 3 || tokens[0] !== "omega" || tokens[1] !== "bench" || tokens[2] !== "attempt-feedback") {
      return appendDelegatedWorkStoreIfMissing(command, delegatedWorkStorePath);
    }
    const filtered = removeValueFlags(tokens, new Set(["--delegated-work-store", "--store"]));
    return [...filtered, "--delegated-work-store", delegatedWorkStorePath].map(shellQuote).join(" ");
  } catch {
    return appendDelegatedWorkStoreIfMissing(command, delegatedWorkStorePath);
  }
}

function appendDelegatedWorkStoreIfMissing(command: string, delegatedWorkStorePath: string): string {
  if (/(^|\s)(--delegated-work-store|--store)(=|\s|$)/.test(command)) {
    return command;
  }
  return `${command} --delegated-work-store ${shellQuote(delegatedWorkStorePath)}`;
}

function removeValueFlags(tokens: readonly string[], flags: ReadonlySet<string>): string[] {
  const result: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const equalsFlag = Array.from(flags).find((flag) => token.startsWith(`${flag}=`));
    if (flags.has(token)) {
      index += 1;
      continue;
    }
    if (equalsFlag !== undefined) {
      continue;
    }
    result.push(token);
  }
  return result;
}

function splitShellLikeCommand(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (escaped) {
    current += "\\";
  }
  if (quote !== undefined) {
    throw new Error("Unterminated shell quote.");
  }
  if (current.length > 0) {
    words.push(current);
  }
  return words;
}

function parseOmegaCliDecisionCommand(command: string): {
  readonly executable: string;
  readonly argv: readonly string[];
} {
  const argv = splitShellLikeCommand(command);
  if (argv.length === 0) {
    throw new Error("Terminal-Bench score-loop decision command is empty.");
  }
  if (argv[0] !== "omega") {
    throw new Error(`Terminal-Bench score-loop run-next only executes omega CLI commands; got ${argv[0]}.`);
  }
  const blockedToken = argv.find((token) =>
    token === "|" ||
    token === "||" ||
    token === "&&" ||
    token === ";" ||
    token === ">" ||
    token === ">>" ||
    token === "<" ||
    token.includes("`") ||
    token.includes("$(")
  );
  if (blockedToken !== undefined) {
    throw new Error(`Terminal-Bench score-loop run-next rejected shell control token ${blockedToken}.`);
  }
  return {
    executable: argv[0],
    argv
  };
}

async function runParsedDecisionCommand(
  command: {
    readonly executable: string;
    readonly argv: readonly string[];
  },
  options: {
    readonly cwd?: string;
    readonly omegaCliPath?: string;
    readonly capture: boolean;
  }
): Promise<{
  readonly exitCode: number;
  readonly signal?: NodeJS.Signals;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly stdout?: string;
  readonly stderr?: string;
}> {
  return new Promise((resolve, reject) => {
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const executionCommand = resolveOmegaCliExecutionCommand(command, options.omegaCliPath);
    const child = spawn(executionCommand.executable, executionCommand.argv.slice(1), {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      shell: false,
      stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit"
    });
    let stdout = ""; const stdoutDecoder = new StringDecoder("utf8");
    let stderr = ""; const stderrDecoder = new StringDecoder("utf8");
    const maxCapturedBytes = 1024 * 1024;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxCapturedBytes) {
        stdout += stdoutDecoder.write(chunk).slice(0, maxCapturedBytes - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxCapturedBytes) {
        stderr += stderrDecoder.write(chunk).slice(0, maxCapturedBytes - stderr.length);
      }
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const endedAtMs = Date.now(); if (stdout.length < maxCapturedBytes) stdout += stdoutDecoder.end().slice(0, maxCapturedBytes - stdout.length); if (stderr.length < maxCapturedBytes) stderr += stderrDecoder.end().slice(0, maxCapturedBytes - stderr.length); // decoders ended once (review R32S10-OPS-CAPTURE-DECODERS-ARE-NOT-ENDED)
      const endedAt = new Date(endedAtMs).toISOString();
      resolve(cleanCliJson({
        exitCode: code ?? (signal == null ? 1 : 128),
        signal: signal ?? undefined,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAtMs - startedAtMs),
        stdout: options.capture ? (stdout.length >= maxCapturedBytes ? maskCapturedCut(stdout) : stdout) : undefined,
        stderr: options.capture ? (stderr.length >= maxCapturedBytes ? maskCapturedCut(stderr) : stderr) : undefined
      }) as unknown as {
        readonly exitCode: number;
        readonly signal?: NodeJS.Signals;
        readonly startedAt: string;
        readonly endedAt: string;
        readonly durationMs: number;
        readonly stdout?: string;
        readonly stderr?: string;
      });
    });
  });
}

function resolveOmegaCliExecutionCommand(
  command: {
    readonly executable: string;
    readonly argv: readonly string[];
  },
  omegaCliPath: string | undefined
): {
  readonly executable: string;
  readonly argv: readonly string[];
} {
  if (omegaCliPath === undefined) {
    return command;
  }
  // The omega CLI script the user named, run with this Node (module-scope.ts).
  const node = userNodeCommand(omegaCliPath, command.argv.slice(1), process.cwd());
  return {
    executable: node.command,
    argv: [node.command, ...node.args]
  };
}

function safePathId(value: string): string {
  const normalized = value.trim().replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : "tbench-score-loop";
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function cleanCliJson(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function stableCliFingerprint(value: JsonObject): string {
  return pbkdf2Sync(
    stableCliStringify(value),
    "omega:cli-fingerprint:v1",
    4_096,
    32,
    "sha256"
  ).toString("hex");
}

function outputDigest(value: string): JsonObject {
  return cleanCliJson({
    stored: false,
    byteLength: Buffer.byteLength(value, "utf8"),
    sha256: createHash("sha256").update(value).digest("hex")
  });
}

function stableCliStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableCliStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableCliStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const outputDir = path.dirname(outputPath);
  const tempPath = path.join(outputDir, `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(outputDir, { recursive: true });
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

async function readJsonObjectFile(filePath: string): Promise<JsonObject> {
  const parsed = parseJsonOfFile(await readFile(filePath, "utf8"), filePath);
  if (!isJsonObject(parsed)) {
    throw new Error(`${filePath} must contain a JSON object.`);
  }
  return parsed;
}

function executionOutputReadPath(filePath: string, cwd: string | undefined): string {
  return cwd !== undefined && !path.isAbsolute(filePath)
    ? path.join(cwd, filePath)
    : filePath;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedSpan, maskKnownSecretValues, maskKnownSecretValuesInJson } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { maskCapturedCut } from "./environment-variable-name.js";
import { StringDecoder } from "node:string_decoder";
import { parseJsonOfFile } from "./json-file.js";
