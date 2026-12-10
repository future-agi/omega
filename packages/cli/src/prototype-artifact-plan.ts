import {
  OMEGA_NO_UI_ARTIFACT_PRODUCER_PLAN_PROTOCOL,
  type JsonObject,
  type JsonValue
} from "@omega/core";

export interface NoUiPrototypeArtifactProducerPlanInput {
  readonly replSessionCommand: string;
  readonly patchIntegrationWorkerCommand: string;
  readonly patchPolicyEvalCommand: string;
  readonly codeReviewCommand: string;
  readonly mergeReconciliationCommand: string;
  readonly restCycleConsolidationCommand: string;
  readonly patchReleaseGateCommand: string;
  readonly benchmarkOfficialPlanCommand: string;
  readonly benchmarkOfficialPreflightCommand: string;
  readonly benchmarkOfficialRunPreviewCommand: string;
  readonly benchmarkOfficialRunCommand: string;
  readonly benchmarkOfficialImportCommand: string;
  readonly benchmarkAttemptFeedbackCommand: string;
  readonly benchmarkScoreLoopCommand: string;
  readonly benchmarkTop5PriorityPlanCommand: string;
  readonly benchmarkTop5PriorityRunNextCommand: string;
  readonly benchmarkScoreLadderPlanCommand: string;
  readonly benchmarkScoreLadderRunChainCommand: string;
  readonly benchmarkScoreLadderCycleRunCommand: string;
  readonly benchmarkScoreLoopNextCommand: string;
  readonly benchmarkScoreLoopRunNextCommand: string;
  readonly benchmarkScoreLoopRunChainCommand: string;
  readonly benchmarkScoreLoopCycleCommand: string;
  readonly benchmarkScoreLoopCycleRunCommand: string;
  readonly benchmarkScoreLoopDispatchCommand: string;
  readonly benchmarkScoreLoopDispatchWithTeamMemoryCommand: string;
  readonly benchmarkRepairQueueDispatchCommand: string;
  readonly benchmarkRepairQueueDispatchWithTeamMemoryCommand: string;
  readonly benchmarkRepairQueueWorkerPoolCommand: string;
  readonly benchmarkRepairQueueWorkerPoolEvalCommand: string;
  readonly benchmarkRepairQueueWorkerPoolOptimizeCommand: string;
  readonly benchmarkRepairQueueTeamOptimizationMemoryCommand: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand: string;
  readonly benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand: string;
  readonly benchmarkRepairQueueRunChainCommand: string;
  readonly benchmarkRepairQueueRunCycleCommand: string;
  readonly benchmarkRepairQueueRunCompareCommand: string;
  readonly benchmarkOfficialPlanWithAttemptFeedbackCommand: string;
  readonly benchmarkOfficialPreflightWithAttemptFeedbackCommand: string;
  readonly benchmarkOfficialRunWithAttemptFeedbackPreviewCommand: string;
  readonly benchmarkOfficialRunWithAttemptFeedbackCommand: string;
  readonly benchmarkOfficialImportWithAttemptFeedbackCommand: string;
  readonly benchmarkOfficialGateWithAttemptFeedbackCommand: string;
  readonly benchmarkDashboardWithAttemptFeedbackCommand: string;
  readonly benchmarkSubmissionPackageCommand: string;
  readonly benchmarkSubmissionTransportCommand: string;
  readonly benchmarkSubmissionRemoteCommand: string;
  readonly benchmarkOfficialGateCommand: string;
  readonly benchmarkDashboardCommand: string;
  readonly speechProviderConformanceCommand: string;
  readonly agentOrchestrationReceiptCommand: string;
  readonly dispatchRunEvalCommand: string;
  readonly workerSupervisorPoolEvalCommand: string;
  readonly workerRecoveryPlanCommand: string;
  readonly workerRecoveryExecutionCommand: string;
  readonly requireCodeWorkerReplSessionReady: boolean;
  readonly requireCodeWorkerPatchIntegrationReady: boolean;
  readonly requireCodeWorkerPatchLifecycleReady: boolean;
  readonly requireBenchmarkReady: boolean;
  readonly requireBenchmarkLeaderboardReady: boolean;
  readonly requireSpeechProviderConformanceReady: boolean;
  readonly requireAgentOrchestrationReady: boolean;
  readonly requireDispatchRunEvalReady: boolean;
  readonly requireWorkerSupervisorPoolEvalReady: boolean;
  readonly requireWorkerRecoveryExecutionReady: boolean;
}

export interface PrototypeArtifactProducerPlanEntryInput {
  readonly id: string;
  readonly gateId: string;
  readonly commandKey: string;
  readonly command: string;
  readonly required: boolean;
  readonly summary: string;
  readonly branch?: JsonObject;
}

export function createNoUiPrototypeArtifactProducerPlan(
  input: NoUiPrototypeArtifactProducerPlanInput
): JsonObject {
  const benchmarkRequired = input.requireBenchmarkReady || input.requireBenchmarkLeaderboardReady;
  return createPrototypeArtifactProducerPlan([
    {
      id: "code-worker-repl-session",
      gateId: "code_worker_repl_session",
      commandKey: "replSessionCommand",
      command: input.replSessionCommand,
      required: input.requireCodeWorkerReplSessionReady,
      summary: "Save terminal-cockpit REPL evidence."
    },
    {
      id: "code-worker-patch-capture",
      gateId: "code_worker_patch_integration",
      commandKey: "patchIntegrationWorkerCommand",
      command: input.patchIntegrationWorkerCommand,
      required: input.requireCodeWorkerPatchIntegrationReady,
      summary: "Capture a delegated code-worker patch session."
    },
    {
      id: "code-worker-patch-policy-eval",
      gateId: "code_worker_patch_integration",
      commandKey: "patchPolicyEvalCommand",
      command: input.patchPolicyEvalCommand,
      required: input.requireCodeWorkerPatchIntegrationReady,
      summary: "Evaluate the captured patch against integration policy."
    },
    {
      id: "code-worker-patch-review",
      gateId: "code_worker_patch_integration",
      commandKey: "codeReviewCommand",
      command: input.codeReviewCommand,
      required: input.requireCodeWorkerPatchIntegrationReady,
      summary: "Record approved review evidence for the patch session."
    },
    {
      id: "code-worker-patch-merge",
      gateId: "code_worker_patch_integration",
      commandKey: "mergeReconciliationCommand",
      command: input.mergeReconciliationCommand,
      required: input.requireCodeWorkerPatchIntegrationReady,
      summary: "Record merge reconciliation evidence for the patch session."
    },
    {
      id: "code-worker-patch-rest-cycle",
      gateId: "code_worker_patch_integration",
      commandKey: "restCycleConsolidationCommand",
      command: input.restCycleConsolidationCommand,
      required: input.requireCodeWorkerPatchLifecycleReady,
      summary: "Record rest-cycle consolidation evidence for the integrated patch."
    },
    {
      id: "code-worker-patch-release-gate",
      gateId: "code_worker_patch_integration",
      commandKey: "patchReleaseGateCommand",
      command: input.patchReleaseGateCommand,
      required: input.requireCodeWorkerPatchLifecycleReady,
      summary: "Create patch lifecycle release-gate evidence from patch, review, merge, and rest receipts."
    },
    {
      id: "benchmark-official-plan",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialPlanCommand",
      command: input.benchmarkOfficialPlanCommand,
      required: benchmarkRequired,
      summary: "Create the official benchmark manifest."
    },
    {
      id: "benchmark-official-preflight",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialPreflightCommand",
      command: input.benchmarkOfficialPreflightCommand,
      required: benchmarkRequired,
      summary: "Preflight the baseline official benchmark run before execution."
    },
    {
      id: "benchmark-official-run-preview",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialRunPreviewCommand",
      command: input.benchmarkOfficialRunPreviewCommand,
      required: benchmarkRequired,
      summary: "Dry-run the official benchmark bridge."
    },
    {
      id: "benchmark-official-run",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialRunCommand",
      command: input.benchmarkOfficialRunCommand,
      required: benchmarkRequired,
      summary: "Run the official benchmark and write an execution receipt."
    },
    {
      id: "benchmark-official-import",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialImportCommand",
      command: input.benchmarkOfficialImportCommand,
      required: benchmarkRequired,
      summary: "Import official benchmark results into Omega evidence and failure feedback."
    },
    {
      id: "benchmark-attempt-feedback",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkAttemptFeedbackCommand",
      command: input.benchmarkAttemptFeedbackCommand,
      required: benchmarkRequired,
      summary: "Convert official failure feedback into next attempt strategy evidence."
    },
    {
      id: "benchmark-score-loop",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkScoreLoopCommand",
      command: input.benchmarkScoreLoopCommand,
      required: benchmarkRequired,
      summary: "Plan the next Terminal-Bench score-climbing run from evidence and attempt feedback."
    },
    {
      id: "benchmark-top5-priority-plan",
      gateId: "benchmark_top5_priority_plan",
      commandKey: "benchmarkTop5PriorityPlanCommand",
      command: input.benchmarkTop5PriorityPlanCommand,
      required: benchmarkRequired,
      summary: "Rank the next Terminal-Bench top-5 module from score-loop evidence before dispatching budget."
    },
    {
      id: "benchmark-top5-priority-run-next-receipt",
      gateId: "benchmark_top5_priority_run_next_receipt",
      commandKey: "benchmarkTop5PriorityRunNextCommand",
      command: input.benchmarkTop5PriorityRunNextCommand,
      required: benchmarkRequired,
      summary: "Dry-run the selected Terminal-Bench top-5 module command and write a run-next receipt."
    },
    {
      id: "benchmark-score-ladder-plan",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkScoreLadderPlanCommand",
      command: input.benchmarkScoreLadderPlanCommand,
      required: benchmarkRequired,
      summary: "Select the next earned Terminal-Bench top-5 ladder rung before broadening benchmark budget."
    },
    {
      id: "benchmark-score-ladder-run-chain-receipt",
      gateId: "benchmark_score_ladder_run_chain_receipt",
      commandKey: "benchmarkScoreLadderRunChainCommand",
      command: input.benchmarkScoreLadderRunChainCommand,
      required: benchmarkRequired,
      summary: "Dry-run the selected Terminal-Bench score-ladder rung or repair lane and write a run-chain receipt."
    },
    {
      id: "benchmark-score-ladder-cycle-run-receipt",
      gateId: "benchmark_score_ladder_cycle_run_receipt",
      commandKey: "benchmarkScoreLadderCycleRunCommand",
      command: input.benchmarkScoreLadderCycleRunCommand,
      required: benchmarkRequired,
      summary: "Run one Terminal-Bench score-ladder rung and write the next ladder plan for repeatable score climbing."
    },
    {
      id: "benchmark-score-loop-next",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkScoreLoopNextCommand",
      command: input.benchmarkScoreLoopNextCommand,
      required: benchmarkRequired,
      summary: "Read the Terminal-Bench score-loop controller decision and selected next command."
    },
    {
      id: "benchmark-score-loop-run-next-receipt",
      gateId: "benchmark_score_loop_run_next_receipt",
      commandKey: "benchmarkScoreLoopRunNextCommand",
      command: input.benchmarkScoreLoopRunNextCommand,
      required: benchmarkRequired,
      summary: "Dry-run the controller-selected Terminal-Bench score-loop command and write a run-next receipt."
    },
    {
      id: "benchmark-score-loop-run-chain-receipt",
      gateId: "benchmark_score_loop_run_chain_receipt",
      commandKey: "benchmarkScoreLoopRunChainCommand",
      command: input.benchmarkScoreLoopRunChainCommand,
      required: benchmarkRequired,
      summary: "Dry-run the controller-selected Terminal-Bench score-loop command chain and write a run-chain receipt."
    },
    {
      id: "benchmark-score-loop-cycle-plan",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkScoreLoopCycleCommand",
      command: input.benchmarkScoreLoopCycleCommand,
      required: benchmarkRequired,
      summary: "Plan the restartable Terminal-Bench score-loop cycle and next re-entry command."
    },
    {
      id: "benchmark-score-loop-cycle-run-receipt",
      gateId: "benchmark_score_loop_cycle_run_receipt",
      commandKey: "benchmarkScoreLoopCycleRunCommand",
      command: input.benchmarkScoreLoopCycleRunCommand,
      required: benchmarkRequired,
      summary: "Run the restartable Terminal-Bench score-loop cycle in dry-run mode and write a cycle-run receipt."
    },
    {
      id: "benchmark-score-loop-dispatch",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkScoreLoopDispatchCommand",
      command: input.benchmarkScoreLoopDispatchCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: convert the Terminal-Bench score-loop repair queue into delegated-work dispatch items."
    },
    {
      id: "benchmark-score-loop-dispatch-with-team-memory",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkScoreLoopDispatchWithTeamMemoryCommand",
      command: input.benchmarkScoreLoopDispatchWithTeamMemoryCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: create the candidate-policy Terminal-Bench repair queue in an isolated mailbox session."
    },
    {
      id: "benchmark-repair-queue-dispatch",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueDispatchCommand",
      command: input.benchmarkRepairQueueDispatchCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: dispatch Terminal-Bench repair-queue items into worker mailboxes."
    },
    {
      id: "benchmark-repair-queue-dispatch-with-team-memory",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueDispatchWithTeamMemoryCommand",
      command: input.benchmarkRepairQueueDispatchWithTeamMemoryCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: dispatch the candidate-policy repair queue without contaminating the baseline mailbox session."
    },
    {
      id: "benchmark-repair-queue-worker-pool",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueWorkerPoolCommand",
      command: input.benchmarkRepairQueueWorkerPoolCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: run the native worker pool against Terminal-Bench repair-queue mailbox items."
    },
    {
      id: "benchmark-repair-queue-worker-pool-eval",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueWorkerPoolEvalCommand",
      command: input.benchmarkRepairQueueWorkerPoolEvalCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: score the baseline Terminal-Bench repair worker pool before optimization."
    },
    {
      id: "benchmark-repair-queue-worker-pool-optimize",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueWorkerPoolOptimizeCommand",
      command: input.benchmarkRepairQueueWorkerPoolOptimizeCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: convert Terminal-Bench repair-pool eval evidence into team optimization policy."
    },
    {
      id: "benchmark-repair-queue-team-optimization-memory",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueTeamOptimizationMemoryCommand",
      command: input.benchmarkRepairQueueTeamOptimizationMemoryCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: materialize the candidate Terminal-Bench team policy into dispatch memory."
    },
    {
      id: "benchmark-repair-queue-worker-pool-with-team-memory",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand",
      command: input.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: rerun the Terminal-Bench repair worker pool with candidate team memory in an isolated session."
    },
    {
      id: "benchmark-repair-queue-worker-pool-with-team-memory-eval",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand",
      command: input.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: score the candidate-policy Terminal-Bench repair worker pool as a separate candidate."
    },
    {
      id: "benchmark-repair-queue-worker-pool-with-team-memory-compare",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand",
      command: input.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: compare candidate-policy repair evidence against the baseline and require improvement."
    },
    {
      id: "benchmark-repair-queue-worker-pool-with-team-memory-optimize",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand",
      command: input.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: convert comparison-passing candidate-policy evidence into the next team optimization profile."
    },
    {
      id: "benchmark-repair-queue-team-optimization-memory-with-team-memory",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand",
      command: input.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand,
      required: false,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: promote candidate Terminal-Bench team memory only after the worker-pool comparison improves."
    },
    {
      id: "benchmark-repair-queue-run-chain",
      gateId: "benchmark_score_loop_repair_chain_receipt",
      commandKey: "benchmarkRepairQueueRunChainCommand",
      command: input.benchmarkRepairQueueRunChainCommand,
      required: benchmarkRequired,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: dry-run or execute the full Terminal-Bench repair lane as one bounded receipt."
    },
    {
      id: "benchmark-score-loop-repair-cycle-run-receipt",
      gateId: "benchmark_score_loop_repair_cycle_run_receipt",
      commandKey: "benchmarkRepairQueueRunCycleCommand",
      command: input.benchmarkRepairQueueRunCycleCommand,
      required: benchmarkRequired,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: validate the repair-chain receipt and write a post-repair feedback/rerun score-loop receipt."
    },
    {
      id: "benchmark-score-loop-repair-cycle-compare-receipt",
      gateId: "benchmark_score_loop_repair_cycle_compare_receipt",
      commandKey: "benchmarkRepairQueueRunCompareCommand",
      command: input.benchmarkRepairQueueRunCompareCommand,
      required: benchmarkRequired,
      branch: scoreLoopDecisionBranch("repair"),
      summary: "Repair-branch command: compare pre/post repair score-loop evidence and fail on measured regression."
    },
    {
      id: "benchmark-official-plan-with-feedback",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialPlanWithAttemptFeedbackCommand",
      command: input.benchmarkOfficialPlanWithAttemptFeedbackCommand,
      required: false,
      branch: scoreLoopDecisionBranch("rerun-feedback"),
      summary: "Rerun-feedback branch command: regenerate an official benchmark manifest with candidate attempt strategies."
    },
    {
      id: "benchmark-official-preflight-with-feedback",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialPreflightWithAttemptFeedbackCommand",
      command: input.benchmarkOfficialPreflightWithAttemptFeedbackCommand,
      required: false,
      branch: scoreLoopDecisionBranch("rerun-feedback"),
      summary: "Rerun-feedback branch command: preflight the feedback-ranked official benchmark rerun before execution."
    },
    {
      id: "benchmark-official-run-with-feedback-preview",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialRunWithAttemptFeedbackPreviewCommand",
      command: input.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand,
      required: false,
      branch: scoreLoopDecisionBranch("rerun-feedback"),
      summary: "Rerun-feedback branch command: preview the feedback-ranked official benchmark rerun before execution."
    },
    {
      id: "benchmark-official-run-with-feedback",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialRunWithAttemptFeedbackCommand",
      command: input.benchmarkOfficialRunWithAttemptFeedbackCommand,
      required: false,
      branch: scoreLoopDecisionBranch("rerun-feedback"),
      summary: "Rerun-feedback branch command: run the feedback-ranked official benchmark attempt with an execution receipt."
    },
    {
      id: "benchmark-official-import-with-feedback",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialImportWithAttemptFeedbackCommand",
      command: input.benchmarkOfficialImportWithAttemptFeedbackCommand,
      required: false,
      branch: scoreLoopDecisionBranch("rerun-feedback"),
      summary: "Rerun-feedback branch command: import feedback-ranked official evidence and fresh failure feedback."
    },
    {
      id: "benchmark-official-gate-with-feedback",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialGateWithAttemptFeedbackCommand",
      command: input.benchmarkOfficialGateWithAttemptFeedbackCommand,
      required: false,
      branch: scoreLoopDecisionBranch("rerun-feedback"),
      summary: "Rerun-feedback branch command: gate the feedback-ranked benchmark rerun against the requested preset."
    },
    {
      id: "benchmark-dashboard-with-feedback",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkDashboardWithAttemptFeedbackCommand",
      command: input.benchmarkDashboardWithAttemptFeedbackCommand,
      required: false,
      branch: scoreLoopDecisionBranch("rerun-feedback"),
      summary: "Rerun-feedback branch command: write the feedback-ranked benchmark dashboard for the next score loop."
    },
    {
      id: "benchmark-submission-package",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkSubmissionPackageCommand",
      command: input.benchmarkSubmissionPackageCommand,
      required: false,
      branch: scoreLoopDecisionBranch("submission-dry-run"),
      summary: "Submission-dry-run branch command: materialize the Terminal-Bench leaderboard package for review."
    },
    {
      id: "benchmark-submission-transport",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkSubmissionTransportCommand",
      command: input.benchmarkSubmissionTransportCommand,
      required: false,
      branch: scoreLoopDecisionBranch("submission-dry-run"),
      summary: "Submission-dry-run branch command: prepare the local leaderboard transport plan from the materialized package."
    },
    {
      id: "benchmark-submission-remote",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkSubmissionRemoteCommand",
      command: input.benchmarkSubmissionRemoteCommand,
      required: false,
      branch: scoreLoopDecisionBranch("submission-dry-run"),
      summary: "Submission-dry-run branch command: prepare the guarded remote PR upload plan after package materialization."
    },
    {
      id: "benchmark-official-gate",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkOfficialGateCommand",
      command: input.benchmarkOfficialGateCommand,
      required: benchmarkRequired,
      summary: "Gate benchmark evidence against the requested release preset."
    },
    {
      id: "benchmark-dashboard",
      gateId: "benchmark_readiness",
      commandKey: "benchmarkDashboardCommand",
      command: input.benchmarkDashboardCommand,
      required: benchmarkRequired,
      summary: "Write the benchmark readiness dashboard consumed by prototype readiness."
    },
    {
      id: "speech-provider-conformance",
      gateId: "speech_provider_conformance",
      commandKey: "speechProviderConformanceCommand",
      command: input.speechProviderConformanceCommand,
      required: input.requireSpeechProviderConformanceReady,
      summary: "Write the redacted realtime speech conformance report."
    },
    {
      id: "agent-orchestration-receipt",
      gateId: "agent_orchestration_receipt",
      commandKey: "agentOrchestrationReceiptCommand",
      command: input.agentOrchestrationReceiptCommand,
      required: input.requireAgentOrchestrationReady,
      summary: "Record multi-agent team closure evidence."
    },
    {
      id: "delegated-work-dispatch-run-eval",
      gateId: "delegated_work_dispatch_run_eval",
      commandKey: "dispatchRunEvalCommand",
      command: input.dispatchRunEvalCommand,
      required: input.requireDispatchRunEvalReady,
      summary: "Write the native delegated-work dispatch eval artifact."
    },
    {
      id: "delegated-worker-supervisor-pool-eval",
      gateId: "delegated_worker_supervisor_pool_eval",
      commandKey: "workerSupervisorPoolEvalCommand",
      command: input.workerSupervisorPoolEvalCommand,
      required: input.requireWorkerSupervisorPoolEvalReady,
      summary: "Write the native worker supervisor pool eval artifact."
    },
    {
      id: "worker-recovery-plan",
      gateId: "worker_recovery_execution",
      commandKey: "workerRecoveryPlanCommand",
      command: input.workerRecoveryPlanCommand,
      required: input.requireWorkerRecoveryExecutionReady,
      summary: "Plan recovery for interrupted worker/mailbox state."
    },
    {
      id: "worker-recovery-execution",
      gateId: "worker_recovery_execution",
      commandKey: "workerRecoveryExecutionCommand",
      command: input.workerRecoveryExecutionCommand,
      required: input.requireWorkerRecoveryExecutionReady,
      summary: "Apply recovery and write the execution receipt."
    }
  ]);
}

export function createPrototypeArtifactProducerPlan(
  entries: readonly PrototypeArtifactProducerPlanEntryInput[]
): JsonObject {
  const sequence = entries
    .filter((entry) => entry.command.trim().length > 0)
    .map((entry, index) => ({
      order: index + 1,
      id: entry.id,
      gateId: entry.gateId,
      commandKey: entry.commandKey,
      command: entry.command,
      required: entry.required,
      branch: entry.branch,
      summary: entry.summary
    }));
  const required = sequence.filter((entry) => entry.required);
  const optional = sequence.filter((entry) => !entry.required);
  return cleanJsonObject({
    protocol: OMEGA_NO_UI_ARTIFACT_PRODUCER_PLAN_PROTOCOL,
    summary: artifactProducerPlanSummary(required.length, sequence.length),
    requiredCount: required.length,
    optionalCount: optional.length,
    requiredCommandKeys: required.map((entry) => entry.commandKey),
    optionalCommandKeys: optional.map((entry) => entry.commandKey),
    sequence: sequence as unknown as JsonValue,
    required: required as unknown as JsonValue,
    optional: optional as unknown as JsonValue
  });
}

function scoreLoopDecisionBranch(action: string): JsonObject {
  return {
    type: "score-loop-decision",
    action,
    selectedBy: "omega bench score-loop-next"
  };
}

function artifactProducerPlanSummary(requiredCount: number, totalCount: number): string {
  if (requiredCount === 0) {
    return `${totalCount} artifact producer commands available; none are required by current readiness flags.`;
  }
  return `${requiredCount} required artifact producer commands available out of ${totalCount} total handoff commands.`;
}

function cleanJsonObject(value: Record<string, JsonValue | undefined>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw !== undefined) {
      output[key] = raw;
    }
  }
  return output;
}
