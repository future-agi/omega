import path from "node:path";

const DEFAULT_OMEGA_TERMINAL_BENCH_MODEL = "futureagi/omega-terminal";
const DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV = "OMEGA_MODEL_API_KEY";
const DEFAULT_TERMINAL_BENCH_REPAIR_WORKERS = [
  "agent:tbench-repair-a",
  "agent:tbench-repair-b",
  "agent:tbench-repair-c"
] as const;
const DEFAULT_TERMINAL_BENCH_BRIDGE_CONTROL_AGENT_KWARGS = [
  "omega_timeout_recovery_max_turns=2",
  "omega_timeout_recovery_attempt_timeout_ms=90000",
  "omega_verification_retry_attempt_timeout_ms=80000"
] as const;

export interface BenchmarkReadinessNextCommandInput {
  readonly baseDir: string;
  readonly benchmarkDashboardPath?: string;
  readonly benchmarkEnvFilePath?: string;
  readonly benchmarkOmegaCliPath?: string;
  readonly requireBenchmarkLeaderboardReady: boolean;
}

export interface BenchmarkReadinessNextCommands {
  readonly benchmarkDelegatedWorkStorePath: string;
  readonly benchmarkRepairQueueDispatchPlanRecordId: string;
  readonly benchmarkRepairQueueDispatchWithTeamMemoryPath: string;
  readonly benchmarkRepairQueueDispatchWithTeamMemorySessionId: string;
  readonly benchmarkRepairQueueWorkerPoolRecordId: string;
  readonly benchmarkRepairQueueWorkerPoolEvalRecordId: string;
  readonly benchmarkRepairQueueWorkerPoolEvalPath: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryRecordId: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalRecordId: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalPath: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryComparePath: string;
  readonly benchmarkRepairQueueTeamOptimizationProfileId: string;
  readonly benchmarkRepairQueueTeamOptimizationRecordId: string;
  readonly benchmarkRepairQueueTeamOptimizationWithTeamMemoryProfileId: string;
  readonly benchmarkRepairQueueTeamOptimizationWithTeamMemoryRecordId: string;
  readonly benchmarkRepairQueueRunChainReceiptPath: string;
  readonly benchmarkRepairQueueRunCycleReceiptPath: string;
  readonly benchmarkRepairQueueRunCompareReceiptPath: string;
  readonly benchmarkTeamOptimizationMemoryStorePath: string;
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
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand: string;
  readonly benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand: string;
  readonly benchmarkRepairQueueWorkerPoolOptimizeCommand: string;
  readonly benchmarkRepairQueueTeamOptimizationMemoryCommand: string;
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
  readonly benchmarkScoreLoopRunNextReceiptPath: string;
  readonly benchmarkScoreLoopRunChainReceiptPath: string;
  readonly benchmarkScoreLadderPlanPath: string;
  readonly benchmarkScoreLadderRunChainReceiptPath: string;
  readonly benchmarkScoreLadderCycleRunReceiptPath: string;
  readonly benchmarkScoreLadderNextPlanPath: string;
  readonly benchmarkScoreLoopCyclePlanPath: string;
  readonly benchmarkScoreLoopCycleRunReceiptPath: string;
  readonly benchmarkScoreLoopNextScoreLoopPath: string;
  readonly benchmarkTop5PriorityPlanPath: string;
  readonly benchmarkTop5PriorityRunNextReceiptPath: string;
}

export function createBenchmarkReadinessNextCommands(
  input: BenchmarkReadinessNextCommandInput
): BenchmarkReadinessNextCommands {
  const paths = benchmarkReadinessHelperPaths(input.baseDir, input.benchmarkDashboardPath);
  const preset = input.requireBenchmarkLeaderboardReady ? "leaderboard-top5" : "release-candidate";
  const executedCommandArg = input.requireBenchmarkLeaderboardReady ? " --require-bridge-executed-command" : "";
  const strictReceiptExecutionArg = input.requireBenchmarkLeaderboardReady ? " --execute" : "";
  const benchmarkEnvFileArgs = input.benchmarkEnvFilePath !== undefined
    ? ` --runner-env-file ${shellQuote(input.benchmarkEnvFilePath)}`
    : "";
  const benchmarkOmegaCliArg = input.benchmarkOmegaCliPath !== undefined
    ? ` --omega-cli ${shellQuote(input.benchmarkOmegaCliPath)}`
    : "";
  const repairWorkerArgs = DEFAULT_TERMINAL_BENCH_REPAIR_WORKERS.map((workerId) => `--worker ${shellQuote(workerId)}`).join(" ");
  const bridgeControlAgentKwargArgs = defaultBridgeControlAgentKwargArgs();
  const scoreLoopDispatchWithTeamMemoryPath = withTeamMemoryJsonPath(paths.scoreLoopDispatchPath);
  const scoreLoopDispatchWithTeamMemorySessionId = withTeamMemorySessionId(paths.scoreLoopDispatchSessionId);
  const scoreLoopWorkerPoolWithTeamMemoryEvalPath = withTeamMemoryJsonPath(paths.scoreLoopWorkerPoolEvalPath);
  const scoreLoopWorkerPoolWithTeamMemoryComparePath = withTeamMemoryCompareJsonPath(paths.scoreLoopWorkerPoolEvalPath);
  return {
    benchmarkDelegatedWorkStorePath: paths.delegatedWorkStorePath,
    benchmarkRepairQueueDispatchPlanRecordId: paths.scoreLoopDispatchPlanRecordId,
    benchmarkRepairQueueDispatchWithTeamMemoryPath: scoreLoopDispatchWithTeamMemoryPath,
    benchmarkRepairQueueDispatchWithTeamMemorySessionId: scoreLoopDispatchWithTeamMemorySessionId,
    benchmarkRepairQueueWorkerPoolRecordId: paths.scoreLoopWorkerPoolRecordId,
    benchmarkRepairQueueWorkerPoolEvalRecordId: paths.scoreLoopWorkerPoolEvalRecordId,
    benchmarkRepairQueueWorkerPoolEvalPath: paths.scoreLoopWorkerPoolEvalPath,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryRecordId: `${paths.scoreLoopWorkerPoolRecordId}-with-team-memory`,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalRecordId: `${paths.scoreLoopWorkerPoolEvalRecordId}-with-team-memory`,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalPath: scoreLoopWorkerPoolWithTeamMemoryEvalPath,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryComparePath: scoreLoopWorkerPoolWithTeamMemoryComparePath,
    benchmarkRepairQueueTeamOptimizationProfileId: paths.scoreLoopTeamOptimizationProfileId,
    benchmarkRepairQueueTeamOptimizationRecordId: paths.scoreLoopTeamOptimizationRecordId,
    benchmarkRepairQueueTeamOptimizationWithTeamMemoryProfileId: `${paths.scoreLoopTeamOptimizationProfileId}-with-team-memory`,
    benchmarkRepairQueueTeamOptimizationWithTeamMemoryRecordId: `${paths.scoreLoopTeamOptimizationRecordId}-with-team-memory`,
    benchmarkRepairQueueRunChainReceiptPath: paths.scoreLoopRepairChainReceiptPath,
    benchmarkRepairQueueRunCycleReceiptPath: paths.scoreLoopRepairCycleRunReceiptPath,
    benchmarkRepairQueueRunCompareReceiptPath: paths.scoreLoopRepairCycleCompareReceiptPath,
    benchmarkTeamOptimizationMemoryStorePath: paths.memoryStorePath,
    benchmarkOfficialPlanCommand: `omega bench official-plan --omega-agent --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --omega-api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)} --preset ${preset}${bridgeControlAgentKwargArgs} --run-id ${shellQuote(paths.runId)} --output-path ${shellQuote(paths.officialOutputPath)} --out ${shellQuote(paths.officialManifestPath)} --json`,
    benchmarkOfficialPreflightCommand: `omega bench schedule-preflight --schedule-id ${shellQuote(`${safeCommandId(paths.runId)}-preflight`)} --preset ${preset} --omega-agent --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --omega-api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)}${bridgeControlAgentKwargArgs} --run-id ${shellQuote(paths.runId)} --output-dir ${shellQuote(paths.officialOutputPath)} --force --allow-not-due${benchmarkEnvFileArgs} --out ${shellQuote(paths.officialPreflightPath)} --json`,
    benchmarkOfficialRunPreviewCommand: `omega bench official-run --manifest ${shellQuote(paths.officialManifestPath)} --run-dir ${shellQuote(paths.officialRunDir)}${benchmarkEnvFileArgs} --dry-run --json`,
    benchmarkOfficialRunCommand: `omega bench official-run --manifest ${shellQuote(paths.officialManifestPath)} --run-dir ${shellQuote(paths.officialRunDir)}${benchmarkEnvFileArgs} --receipt-out ${shellQuote(paths.officialRunReceiptPath)} --import --evidence-out ${shellQuote(paths.officialEvidencePath)} --feedback-out ${shellQuote(paths.officialFailureFeedbackPath)} --json`,
    benchmarkOfficialImportCommand: `omega bench official-import ${shellQuote(paths.officialRunDir)} --manifest ${shellQuote(paths.officialManifestPath)} --out ${shellQuote(paths.officialEvidencePath)} --feedback-out ${shellQuote(paths.officialFailureFeedbackPath)} --json`,
    benchmarkAttemptFeedbackCommand: `omega bench attempt-feedback --official-feedback ${shellQuote(paths.officialFailureFeedbackPath)} --out ${shellQuote(paths.attemptFeedbackPath)} --json`,
    benchmarkScoreLoopCommand: `omega bench score-loop --official-evidence ${shellQuote(paths.officialEvidencePath)} --official-feedback ${shellQuote(paths.officialFailureFeedbackPath)} --attempt-feedback ${shellQuote(paths.attemptFeedbackPath)} --preset ${preset}${benchmarkEnvFileArgs}${benchmarkOmegaCliArg} --out ${shellQuote(paths.scoreLoopPath)} --json`,
    benchmarkTop5PriorityPlanCommand: `omega bench top5-priority-plan ${shellQuote(paths.scoreLoopPath)} --out ${shellQuote(paths.top5PriorityPlanPath)} --json`,
    benchmarkTop5PriorityRunNextCommand: `omega bench top5-priority-run-next ${shellQuote(paths.top5PriorityPlanPath)} --out ${shellQuote(paths.top5PriorityRunNextReceiptPath)}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --json`,
    benchmarkScoreLadderPlanCommand: `omega bench score-ladder-plan ${shellQuote(paths.scoreLoopPath)} --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --omega-api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)} --output-root ${shellQuote(paths.officialOutputPath)} --run-id-prefix ${shellQuote(paths.runId)}${benchmarkEnvFileArgs}${benchmarkOmegaCliArg} --out ${shellQuote(paths.scoreLadderPlanPath)} --json`,
    benchmarkScoreLadderRunChainCommand: `omega bench score-ladder-run-chain ${shellQuote(paths.scoreLadderPlanPath)} --out ${shellQuote(paths.scoreLadderRunChainReceiptPath)}${benchmarkEnvFileArgs}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --json`,
    benchmarkScoreLadderCycleRunCommand: `omega bench score-ladder-cycle-run ${shellQuote(paths.scoreLadderPlanPath)} --chain-receipt-out ${shellQuote(paths.scoreLadderRunChainReceiptPath)} --next-ladder-out ${shellQuote(paths.scoreLadderNextPlanPath)} --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --omega-api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)} --output-root ${shellQuote(paths.officialOutputPath)} --run-id-prefix ${shellQuote(paths.runId)}${benchmarkEnvFileArgs}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --out ${shellQuote(paths.scoreLadderCycleRunReceiptPath)} --json`,
    benchmarkScoreLoopNextCommand: `omega bench score-loop-next ${shellQuote(paths.scoreLoopPath)} --check --json`,
    benchmarkScoreLoopRunNextCommand: `omega bench score-loop-run-next ${shellQuote(paths.scoreLoopPath)} --out ${shellQuote(paths.scoreLoopRunNextReceiptPath)}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --json`,
    benchmarkScoreLoopRunChainCommand: `omega bench score-loop-run-chain ${shellQuote(paths.scoreLoopPath)} --out ${shellQuote(paths.scoreLoopRunChainReceiptPath)}${benchmarkEnvFileArgs}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --json`,
    benchmarkScoreLoopCycleCommand: `omega bench score-loop-cycle ${shellQuote(paths.scoreLoopPath)} --chain-receipt-out ${shellQuote(paths.scoreLoopRunChainReceiptPath)} --next-score-loop-out ${shellQuote(paths.feedbackScoreLoopPath)} --out ${shellQuote(paths.scoreLoopCyclePlanPath)}${benchmarkEnvFileArgs}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --json`,
    benchmarkScoreLoopCycleRunCommand: `omega bench score-loop-cycle-run ${shellQuote(paths.scoreLoopPath)} --chain-receipt-out ${shellQuote(paths.scoreLoopRunChainReceiptPath)} --next-score-loop-out ${shellQuote(paths.feedbackScoreLoopPath)} --cycle-plan-out ${shellQuote(paths.scoreLoopCyclePlanPath)} --out ${shellQuote(paths.scoreLoopCycleRunReceiptPath)}${benchmarkEnvFileArgs}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --json`,
    benchmarkScoreLoopDispatchCommand: `omega bench score-loop-dispatch ${shellQuote(paths.scoreLoopPath)} ${repairWorkerArgs} --mailbox-store ${shellQuote(paths.mailboxStorePath)} --delegated-work-store ${shellQuote(paths.delegatedWorkStorePath)} --plan-id ${shellQuote(paths.scoreLoopDispatchPlanId)} --session-id ${shellQuote(paths.scoreLoopDispatchSessionId)}${benchmarkEnvFileArgs}${benchmarkOmegaCliArg} --out ${shellQuote(paths.scoreLoopDispatchPath)} --json`,
    benchmarkScoreLoopDispatchWithTeamMemoryCommand: `omega bench score-loop-dispatch ${shellQuote(paths.scoreLoopPath)} ${repairWorkerArgs} --mailbox-store ${shellQuote(paths.mailboxStorePath)} --delegated-work-store ${shellQuote(paths.delegatedWorkStorePath)} --memory-store ${shellQuote(paths.memoryStorePath)} --team-optimization-memory latest --plan-id ${shellQuote(paths.scoreLoopDispatchPlanId)} --session-id ${shellQuote(scoreLoopDispatchWithTeamMemorySessionId)}${benchmarkEnvFileArgs}${benchmarkOmegaCliArg} --out ${shellQuote(scoreLoopDispatchWithTeamMemoryPath)} --json`,
    benchmarkRepairQueueDispatchCommand: `omega delegated-work dispatch-plan ${shellQuote(paths.scoreLoopDispatchPath)} --mailbox-store ${shellQuote(paths.mailboxStorePath)} --store ${shellQuote(paths.delegatedWorkStorePath)} --record-id ${shellQuote(paths.scoreLoopDispatchPlanRecordId)} --json`,
    benchmarkRepairQueueDispatchWithTeamMemoryCommand: `omega delegated-work dispatch-plan ${shellQuote(scoreLoopDispatchWithTeamMemoryPath)} --mailbox-store ${shellQuote(paths.mailboxStorePath)} --store ${shellQuote(paths.delegatedWorkStorePath)} --session-id ${shellQuote(scoreLoopDispatchWithTeamMemorySessionId)} --record-id ${shellQuote(`${paths.scoreLoopDispatchPlanRecordId}-with-team-memory`)} --team-optimization-memory latest --memory-store ${shellQuote(paths.memoryStorePath)} --json`,
    benchmarkRepairQueueWorkerPoolCommand: `omega delegated-work worker-pool ${shellQuote(paths.scoreLoopDispatchSessionId)} --mailbox-store ${shellQuote(paths.mailboxStorePath)} --store ${shellQuote(paths.delegatedWorkStorePath)} --native-code-worker --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)}${benchmarkEnvFileArgs} --sandbox-root ${shellQuote(input.baseDir)} --plan-id ${shellQuote(paths.scoreLoopDispatchPlanId)} --pool-id ${shellQuote(paths.scoreLoopWorkerPoolId)} --receipt-id ${shellQuote(paths.scoreLoopWorkerPoolReceiptId)} --record-id ${shellQuote(paths.scoreLoopWorkerPoolRecordId)} --parallel --include-mailbox-context --capture-patch --retry-failed --max-retries 1 --json`,
    benchmarkRepairQueueWorkerPoolEvalCommand: `omega delegated-work worker-pool-eval ${shellQuote(paths.scoreLoopWorkerPoolRecordId)} --store ${shellQuote(paths.delegatedWorkStorePath)} --eval-record-id ${shellQuote(paths.scoreLoopWorkerPoolEvalRecordId)} --minimum-score 1 --out ${shellQuote(paths.scoreLoopWorkerPoolEvalPath)} --check --json`,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand: `omega delegated-work worker-pool ${shellQuote(scoreLoopDispatchWithTeamMemorySessionId)} --mailbox-store ${shellQuote(paths.mailboxStorePath)} --store ${shellQuote(paths.delegatedWorkStorePath)} --memory-store ${shellQuote(paths.memoryStorePath)} --team-optimization-memory latest --native-code-worker --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)}${benchmarkEnvFileArgs} --sandbox-root ${shellQuote(input.baseDir)} --plan-id ${shellQuote(paths.scoreLoopDispatchPlanId)} --pool-id ${shellQuote(`${paths.scoreLoopWorkerPoolId}-with-team-memory`)} --receipt-id ${shellQuote(`${paths.scoreLoopWorkerPoolReceiptId}-with-team-memory`)} --record-id ${shellQuote(`${paths.scoreLoopWorkerPoolRecordId}-with-team-memory`)} --parallel --include-mailbox-context --capture-patch --retry-failed --max-retries 1 --json`,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand: `omega delegated-work worker-pool-eval ${shellQuote(`${paths.scoreLoopWorkerPoolRecordId}-with-team-memory`)} --store ${shellQuote(paths.delegatedWorkStorePath)} --eval-record-id ${shellQuote(`${paths.scoreLoopWorkerPoolEvalRecordId}-with-team-memory`)} --minimum-score 1 --out ${shellQuote(scoreLoopWorkerPoolWithTeamMemoryEvalPath)} --check --json`,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand: `omega delegated-work worker-pool-eval-compare --store ${shellQuote(paths.delegatedWorkStorePath)} --baseline ${shellQuote(paths.scoreLoopWorkerPoolEvalRecordId)} --candidate ${shellQuote(`${paths.scoreLoopWorkerPoolEvalRecordId}-with-team-memory`)} --out ${shellQuote(scoreLoopWorkerPoolWithTeamMemoryComparePath)} --check --require-improvement --json`,
    benchmarkRepairQueueWorkerPoolOptimizeCommand: `omega delegated-work worker-pool-optimize --store ${shellQuote(paths.delegatedWorkStorePath)} --eval-record-id ${shellQuote(paths.scoreLoopWorkerPoolEvalRecordId)} --profile-id ${shellQuote(paths.scoreLoopTeamOptimizationProfileId)} --profile-record-id ${shellQuote(paths.scoreLoopTeamOptimizationRecordId)} --tag terminal-bench --tag score-loop --check --json`,
    benchmarkRepairQueueTeamOptimizationMemoryCommand: `omega delegated-work team-optimization-memory ${shellQuote(paths.scoreLoopTeamOptimizationRecordId)} --store ${shellQuote(paths.delegatedWorkStorePath)} --memory-store ${shellQuote(paths.memoryStorePath)} --agent-id agent:terminal-bench-score-loop --tag terminal-bench --tag score-loop --tag dispatch-policy --json`,
    benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand: `omega delegated-work worker-pool-optimize --store ${shellQuote(paths.delegatedWorkStorePath)} --eval-record-id ${shellQuote(`${paths.scoreLoopWorkerPoolEvalRecordId}-with-team-memory`)} --profile-id ${shellQuote(`${paths.scoreLoopTeamOptimizationProfileId}-with-team-memory`)} --profile-record-id ${shellQuote(`${paths.scoreLoopTeamOptimizationRecordId}-with-team-memory`)} --tag terminal-bench --tag score-loop --tag learned-worker-pool --check --json`,
    benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand: `omega delegated-work team-optimization-memory ${shellQuote(`${paths.scoreLoopTeamOptimizationRecordId}-with-team-memory`)} --store ${shellQuote(paths.delegatedWorkStorePath)} --memory-store ${shellQuote(paths.memoryStorePath)} --agent-id agent:terminal-bench-score-loop --tag terminal-bench --tag score-loop --tag dispatch-policy --tag learned-worker-pool --promotion-compare ${shellQuote(scoreLoopWorkerPoolWithTeamMemoryComparePath)} --json`,
    benchmarkRepairQueueRunChainCommand: `omega bench score-loop-repair-chain ${shellQuote(paths.scoreLoopDispatchPath)} --score-loop ${shellQuote(paths.scoreLoopPath)} --mailbox-store ${shellQuote(paths.mailboxStorePath)} --delegated-work-store ${shellQuote(paths.delegatedWorkStorePath)} --memory-store ${shellQuote(paths.memoryStorePath)} --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)} --sandbox-root ${shellQuote(input.baseDir)} --worker-pool-eval-out ${shellQuote(paths.scoreLoopWorkerPoolEvalPath)}${benchmarkEnvFileArgs}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --include-learned-policy --out ${shellQuote(paths.scoreLoopRepairChainReceiptPath)} --json`,
    benchmarkRepairQueueRunCycleCommand: `omega bench score-loop-repair-cycle-run --repair-chain-receipt ${shellQuote(paths.scoreLoopRepairChainReceiptPath)} --score-loop ${shellQuote(paths.scoreLoopPath)} --delegated-work-store ${shellQuote(paths.delegatedWorkStorePath)} --next-score-loop-out ${shellQuote(paths.feedbackScoreLoopPath)}${benchmarkEnvFileArgs}${strictReceiptExecutionArg}${benchmarkOmegaCliArg} --out ${shellQuote(paths.scoreLoopRepairCycleRunReceiptPath)} --json`,
    benchmarkRepairQueueRunCompareCommand: `omega bench score-loop-repair-cycle-compare --repair-cycle-run-receipt ${shellQuote(paths.scoreLoopRepairCycleRunReceiptPath)} --previous-score-loop ${shellQuote(paths.scoreLoopPath)} --next-score-loop ${shellQuote(paths.feedbackScoreLoopPath)} --out ${shellQuote(paths.scoreLoopRepairCycleCompareReceiptPath)} --check --json`,
    benchmarkOfficialPlanWithAttemptFeedbackCommand: `omega bench official-plan --omega-agent --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --omega-api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)} --omega-attempt-feedback ${shellQuote(paths.attemptFeedbackPath)} --preset ${preset}${bridgeControlAgentKwargArgs} --run-id ${shellQuote(paths.feedbackRunId)} --output-path ${shellQuote(paths.officialOutputPath)} --out ${shellQuote(paths.feedbackOfficialManifestPath)} --json`,
    benchmarkOfficialPreflightWithAttemptFeedbackCommand: `omega bench schedule-preflight --schedule-id ${shellQuote(`${safeCommandId(paths.feedbackRunId)}-preflight`)} --preset ${preset} --omega-agent --model ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --omega-api-key-env ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_API_KEY_ENV)}${bridgeControlAgentKwargArgs} --run-id ${shellQuote(paths.feedbackRunId)} --output-dir ${shellQuote(paths.officialOutputPath)} --force --allow-not-due${benchmarkEnvFileArgs} --out ${shellQuote(paths.feedbackOfficialPreflightPath)} --json`,
    benchmarkOfficialRunWithAttemptFeedbackPreviewCommand: `omega bench official-run --manifest ${shellQuote(paths.feedbackOfficialManifestPath)} --run-dir ${shellQuote(paths.feedbackOfficialRunDir)}${benchmarkEnvFileArgs} --dry-run --json`,
    benchmarkOfficialRunWithAttemptFeedbackCommand: `omega bench official-run --manifest ${shellQuote(paths.feedbackOfficialManifestPath)} --run-dir ${shellQuote(paths.feedbackOfficialRunDir)}${benchmarkEnvFileArgs} --receipt-out ${shellQuote(paths.feedbackOfficialRunReceiptPath)} --import --evidence-out ${shellQuote(paths.feedbackOfficialEvidencePath)} --feedback-out ${shellQuote(paths.feedbackOfficialFailureFeedbackPath)} --json`,
    benchmarkOfficialImportWithAttemptFeedbackCommand: `omega bench official-import ${shellQuote(paths.feedbackOfficialRunDir)} --manifest ${shellQuote(paths.feedbackOfficialManifestPath)} --out ${shellQuote(paths.feedbackOfficialEvidencePath)} --feedback-out ${shellQuote(paths.feedbackOfficialFailureFeedbackPath)} --json`,
    benchmarkOfficialGateWithAttemptFeedbackCommand: `omega bench official-gate ${shellQuote(paths.feedbackOfficialEvidencePath)} --preset ${preset} --require-bridge-verification${executedCommandArg} --out ${shellQuote(paths.feedbackOfficialGatePath)} --json`,
    benchmarkDashboardWithAttemptFeedbackCommand: `omega bench dashboard --official-evidence ${shellQuote(paths.feedbackOfficialEvidencePath)} --gate-result ${shellQuote(paths.feedbackOfficialGatePath)} --out ${shellQuote(paths.feedbackDashboardPath)} --json`,
    benchmarkSubmissionPackageCommand: `omega bench submission-package --evidence ${shellQuote(paths.officialEvidencePath)} --manifest ${shellQuote(paths.officialManifestPath)} --gate-result ${shellQuote(paths.officialGatePath)} --dashboard ${shellQuote(paths.dashboardPath)} --agent-url https://example.com/omega-terminal-agent --agent-name ${shellQuote("Omega Terminal Agent")} --agent-org ${shellQuote("Future AGI")} --model-name ${shellQuote(DEFAULT_OMEGA_TERMINAL_BENCH_MODEL)} --out ${shellQuote(paths.submissionPackagePath)} --metadata-out ${shellQuote(paths.submissionMetadataPath)} --config-out ${shellQuote(paths.submissionConfigPath)} --materialization-out ${shellQuote(paths.submissionMaterializationPath)} --materialize --destination-root ${shellQuote(paths.submissionMaterializationRoot)} --public-required-only --json`,
    benchmarkSubmissionTransportCommand: `omega bench submission-transport --package ${shellQuote(paths.submissionPackagePath)} --materialization ${shellQuote(paths.submissionMaterializationPath)} --repo-path ${shellQuote(paths.submissionRepositoryPath)} --out ${shellQuote(paths.submissionTransportPlanPath)} --json`,
    benchmarkSubmissionRemoteCommand: `omega bench submission-remote --package ${shellQuote(paths.submissionPackagePath)} --materialization ${shellQuote(paths.submissionMaterializationPath)} --repository-id harborframework/terminal-bench-2-leaderboard --allow-repository-id harborframework/terminal-bench-2-leaderboard --out ${shellQuote(paths.submissionRemotePlanPath)} --json`,
    benchmarkOfficialGateCommand: `omega bench official-gate ${shellQuote(paths.officialEvidencePath)} --preset ${preset} --require-bridge-verification${executedCommandArg} --out ${shellQuote(paths.officialGatePath)} --json`,
    benchmarkDashboardCommand: `omega bench dashboard --official-evidence ${shellQuote(paths.officialEvidencePath)} --gate-result ${shellQuote(paths.officialGatePath)} --out ${shellQuote(paths.dashboardPath)} --json`,
    benchmarkScoreLoopRunNextReceiptPath: paths.scoreLoopRunNextReceiptPath,
    benchmarkScoreLoopRunChainReceiptPath: paths.scoreLoopRunChainReceiptPath,
    benchmarkScoreLadderPlanPath: paths.scoreLadderPlanPath,
    benchmarkScoreLadderRunChainReceiptPath: paths.scoreLadderRunChainReceiptPath,
    benchmarkScoreLadderCycleRunReceiptPath: paths.scoreLadderCycleRunReceiptPath,
    benchmarkScoreLadderNextPlanPath: paths.scoreLadderNextPlanPath,
    benchmarkScoreLoopCyclePlanPath: paths.scoreLoopCyclePlanPath,
    benchmarkScoreLoopCycleRunReceiptPath: paths.scoreLoopCycleRunReceiptPath,
    benchmarkScoreLoopNextScoreLoopPath: paths.feedbackScoreLoopPath,
    benchmarkTop5PriorityPlanPath: paths.top5PriorityPlanPath,
    benchmarkTop5PriorityRunNextReceiptPath: paths.top5PriorityRunNextReceiptPath
  };
}

function defaultBridgeControlAgentKwargArgs(): string {
  return DEFAULT_TERMINAL_BENCH_BRIDGE_CONTROL_AGENT_KWARGS
    .map((entry) => ` --agent-kwarg ${shellQuote(entry)}`)
    .join("");
}

function benchmarkReadinessHelperPaths(baseDir: string, benchmarkDashboardPath?: string): {
  readonly dashboardPath: string;
  readonly attemptFeedbackPath: string;
  readonly feedbackDashboardPath: string;
  readonly feedbackOfficialEvidencePath: string;
  readonly feedbackOfficialFailureFeedbackPath: string;
  readonly feedbackOfficialGatePath: string;
  readonly feedbackOfficialManifestPath: string;
  readonly feedbackOfficialPreflightPath: string;
  readonly feedbackOfficialRunDir: string;
  readonly feedbackOfficialRunReceiptPath: string;
  readonly feedbackRunId: string;
  readonly officialFailureFeedbackPath: string;
  readonly officialEvidencePath: string;
  readonly officialGatePath: string;
  readonly officialManifestPath: string;
  readonly officialOutputPath: string;
  readonly officialPreflightPath: string;
  readonly officialRunReceiptPath: string;
  readonly officialRunDir: string;
  readonly runId: string;
  readonly feedbackScoreLoopPath: string;
  readonly scoreLoopPath: string;
  readonly top5PriorityPlanPath: string;
  readonly top5PriorityRunNextReceiptPath: string;
  readonly scoreLadderPlanPath: string;
  readonly scoreLadderRunChainReceiptPath: string;
  readonly scoreLadderCycleRunReceiptPath: string;
  readonly scoreLadderNextPlanPath: string;
  readonly scoreLoopCyclePlanPath: string;
  readonly scoreLoopCycleRunReceiptPath: string;
  readonly scoreLoopRunNextReceiptPath: string;
  readonly scoreLoopRunChainReceiptPath: string;
  readonly scoreLoopDispatchPath: string;
  readonly scoreLoopDispatchPlanId: string;
  readonly scoreLoopDispatchPlanRecordId: string;
  readonly scoreLoopDispatchSessionId: string;
  readonly scoreLoopRepairChainReceiptPath: string;
  readonly scoreLoopRepairCycleRunReceiptPath: string;
  readonly scoreLoopRepairCycleCompareReceiptPath: string;
  readonly scoreLoopWorkerPoolId: string;
  readonly scoreLoopWorkerPoolReceiptId: string;
  readonly scoreLoopWorkerPoolRecordId: string;
  readonly scoreLoopWorkerPoolEvalRecordId: string;
  readonly scoreLoopWorkerPoolEvalPath: string;
  readonly scoreLoopTeamOptimizationProfileId: string;
  readonly scoreLoopTeamOptimizationRecordId: string;
  readonly submissionConfigPath: string;
  readonly submissionMaterializationPath: string;
  readonly submissionMaterializationRoot: string;
  readonly submissionMetadataPath: string;
  readonly submissionPackagePath: string;
  readonly submissionRemotePlanPath: string;
  readonly submissionRepositoryPath: string;
  readonly submissionTransportPlanPath: string;
  readonly delegatedWorkStorePath: string;
  readonly mailboxStorePath: string;
  readonly memoryStorePath: string;
} {
  if (benchmarkDashboardPath !== undefined) {
    const dashboardDir = path.dirname(benchmarkDashboardPath);
    const dashboardBase = path.basename(benchmarkDashboardPath).replace(/\.json$/i, "");
    const safeBase = safeCommandId(dashboardBase);
    return {
      dashboardPath: benchmarkDashboardPath,
      attemptFeedbackPath: path.join(dashboardDir, `${dashboardBase}.attempt-feedback.json`),
      feedbackDashboardPath: path.join(dashboardDir, `${dashboardBase}.feedback-dashboard.json`),
      feedbackOfficialEvidencePath: path.join(dashboardDir, `${dashboardBase}.feedback-official-evidence.json`),
      feedbackOfficialFailureFeedbackPath: path.join(dashboardDir, `${dashboardBase}.feedback-official-failure-feedback.json`),
      feedbackOfficialGatePath: path.join(dashboardDir, `${dashboardBase}.feedback-official-gate.json`),
      feedbackOfficialManifestPath: path.join(dashboardDir, `${dashboardBase}.feedback-manifest.json`),
      feedbackOfficialPreflightPath: path.join(dashboardDir, `${dashboardBase}.feedback-official-preflight.json`),
      feedbackOfficialRunDir: path.join(dashboardDir, `${dashboardBase}.feedback-run`),
      feedbackOfficialRunReceiptPath: path.join(dashboardDir, `${dashboardBase}.feedback-official-run-receipt.json`),
      feedbackRunId: `${dashboardBase}.feedback-run`,
      feedbackScoreLoopPath: path.join(dashboardDir, `${dashboardBase}.feedback-score-loop.json`),
      officialFailureFeedbackPath: path.join(dashboardDir, `${dashboardBase}.official-failure-feedback.json`),
      officialEvidencePath: path.join(dashboardDir, `${dashboardBase}.official-evidence.json`),
      officialGatePath: path.join(dashboardDir, `${dashboardBase}.official-gate.json`),
      officialManifestPath: path.join(dashboardDir, `${dashboardBase}.official-manifest.json`),
      officialOutputPath: dashboardDir,
      officialPreflightPath: path.join(dashboardDir, `${dashboardBase}.official-preflight.json`),
      officialRunReceiptPath: path.join(dashboardDir, `${dashboardBase}.official-run-receipt.json`),
      officialRunDir: path.join(dashboardDir, `${dashboardBase}.official-run`),
      runId: `${dashboardBase}.official-run`,
      scoreLoopPath: path.join(dashboardDir, `${dashboardBase}.score-loop.json`),
      top5PriorityPlanPath: path.join(dashboardDir, `${dashboardBase}.top5-priority-plan.json`),
      top5PriorityRunNextReceiptPath: path.join(dashboardDir, `${dashboardBase}.top5-priority-run-next.receipt.json`),
      scoreLadderPlanPath: path.join(dashboardDir, `${dashboardBase}.score-ladder.json`),
      scoreLadderRunChainReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-ladder-run-chain.receipt.json`),
      scoreLadderCycleRunReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-ladder-cycle-run.receipt.json`),
      scoreLadderNextPlanPath: path.join(dashboardDir, `${dashboardBase}.next-score-ladder.json`),
      scoreLoopCyclePlanPath: path.join(dashboardDir, `${dashboardBase}.score-loop-cycle.json`),
      scoreLoopCycleRunReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-loop-cycle-run.receipt.json`),
      scoreLoopRunNextReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-loop-run-next.receipt.json`),
      scoreLoopRunChainReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-loop-run-chain.receipt.json`),
      scoreLoopDispatchPath: path.join(dashboardDir, `${dashboardBase}.score-loop-dispatch.json`),
      scoreLoopDispatchPlanId: `${safeBase}-score-loop-dispatch`,
      scoreLoopDispatchPlanRecordId: `${safeBase}-score-loop-dispatch-plan-record`,
      scoreLoopDispatchSessionId: `${safeBase}-score-loop-repair-queue`,
      scoreLoopRepairChainReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-loop-repair-chain.receipt.json`),
      scoreLoopRepairCycleRunReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-loop-repair-cycle-run.receipt.json`),
      scoreLoopRepairCycleCompareReceiptPath: path.join(dashboardDir, `${dashboardBase}.score-loop-repair-cycle-compare.receipt.json`),
      scoreLoopWorkerPoolId: `${safeBase}-score-loop-worker-pool`,
      scoreLoopWorkerPoolReceiptId: `${safeBase}-score-loop-worker-pool-receipt`,
      scoreLoopWorkerPoolRecordId: `${safeBase}-score-loop-worker-pool-record`,
      scoreLoopWorkerPoolEvalRecordId: `${safeBase}-score-loop-worker-pool-record-eval`,
      scoreLoopWorkerPoolEvalPath: path.join(dashboardDir, `${dashboardBase}.score-loop-worker-pool.eval.json`),
      scoreLoopTeamOptimizationProfileId: `${safeBase}-score-loop-worker-pool-team-optimization`,
      scoreLoopTeamOptimizationRecordId: `${safeBase}-score-loop-worker-pool-team-optimization-record`,
      submissionConfigPath: path.join(dashboardDir, `${dashboardBase}.submission-config.json`),
      submissionMaterializationPath: path.join(dashboardDir, `${dashboardBase}.submission-materialization.json`),
      submissionMaterializationRoot: path.join(dashboardDir, `${dashboardBase}.leaderboard-submission`),
      submissionMetadataPath: path.join(dashboardDir, `${dashboardBase}.submission-metadata.yaml`),
      submissionPackagePath: path.join(dashboardDir, `${dashboardBase}.submission-package.json`),
      submissionRemotePlanPath: path.join(dashboardDir, `${dashboardBase}.submission-remote.json`),
      submissionRepositoryPath: path.join(dashboardDir, `${dashboardBase}.leaderboard-repo`),
      submissionTransportPlanPath: path.join(dashboardDir, `${dashboardBase}.submission-transport.json`),
      delegatedWorkStorePath: path.join(dashboardDir, "delegated-work.json"),
      mailboxStorePath: path.join(dashboardDir, "agent-mailboxes.json"),
      memoryStorePath: path.join(dashboardDir, "memory.json")
    };
  }
  const omegaDir = path.join(baseDir, ".omega");
  const runId = "bench-official-run";
  return {
    dashboardPath: path.join(omegaDir, "bench-dashboard.json"),
    attemptFeedbackPath: path.join(omegaDir, "bench-attempt-feedback.json"),
    feedbackDashboardPath: path.join(omegaDir, "bench-feedback-dashboard.json"),
    feedbackOfficialEvidencePath: path.join(omegaDir, "bench-official-feedback-evidence.json"),
    feedbackOfficialFailureFeedbackPath: path.join(omegaDir, "bench-official-feedback-failure-feedback.json"),
    feedbackOfficialGatePath: path.join(omegaDir, "bench-official-feedback-gate.json"),
    feedbackOfficialManifestPath: path.join(omegaDir, "bench-official-feedback-manifest.json"),
    feedbackOfficialPreflightPath: path.join(omegaDir, "bench-official-feedback-preflight.json"),
    feedbackOfficialRunDir: path.join(omegaDir, "bench-official-feedback-run"),
    feedbackOfficialRunReceiptPath: path.join(omegaDir, "bench-official-feedback-run-receipt.json"),
    feedbackRunId: "bench-official-feedback-run",
    feedbackScoreLoopPath: path.join(omegaDir, "bench-feedback-score-loop.json"),
    officialFailureFeedbackPath: path.join(omegaDir, "bench-official-failure-feedback.json"),
    officialEvidencePath: path.join(omegaDir, "bench-official-evidence.json"),
    officialGatePath: path.join(omegaDir, "bench-official-gate.json"),
    officialManifestPath: path.join(omegaDir, "bench-official-manifest.json"),
    officialOutputPath: omegaDir,
    officialPreflightPath: path.join(omegaDir, "bench-official-preflight.json"),
    officialRunReceiptPath: path.join(omegaDir, "bench-official-run-receipt.json"),
    officialRunDir: path.join(omegaDir, runId),
    runId,
    scoreLoopPath: path.join(omegaDir, "bench-score-loop.json"),
    top5PriorityPlanPath: path.join(omegaDir, "bench-top5-priority-plan.json"),
    top5PriorityRunNextReceiptPath: path.join(omegaDir, "bench-top5-priority-run-next.receipt.json"),
    scoreLadderPlanPath: path.join(omegaDir, "bench-score-ladder.json"),
    scoreLadderRunChainReceiptPath: path.join(omegaDir, "bench-score-ladder-run-chain.receipt.json"),
    scoreLadderCycleRunReceiptPath: path.join(omegaDir, "bench-score-ladder-cycle-run.receipt.json"),
    scoreLadderNextPlanPath: path.join(omegaDir, "bench-next-score-ladder.json"),
    scoreLoopCyclePlanPath: path.join(omegaDir, "bench-score-loop-cycle.json"),
    scoreLoopCycleRunReceiptPath: path.join(omegaDir, "bench-score-loop-cycle-run.receipt.json"),
    scoreLoopRunNextReceiptPath: path.join(omegaDir, "bench-score-loop-run-next.receipt.json"),
    scoreLoopRunChainReceiptPath: path.join(omegaDir, "bench-score-loop-run-chain.receipt.json"),
    scoreLoopDispatchPath: path.join(omegaDir, "bench-score-loop-dispatch.json"),
    scoreLoopDispatchPlanId: "bench-score-loop-dispatch",
    scoreLoopDispatchPlanRecordId: "bench-score-loop-dispatch-plan-record",
    scoreLoopDispatchSessionId: "bench-score-loop-repair-queue",
    scoreLoopRepairChainReceiptPath: path.join(omegaDir, "bench-score-loop-repair-chain.receipt.json"),
    scoreLoopRepairCycleRunReceiptPath: path.join(omegaDir, "bench-score-loop-repair-cycle-run.receipt.json"),
    scoreLoopRepairCycleCompareReceiptPath: path.join(omegaDir, "bench-score-loop-repair-cycle-compare.receipt.json"),
    scoreLoopWorkerPoolId: "bench-score-loop-worker-pool",
    scoreLoopWorkerPoolReceiptId: "bench-score-loop-worker-pool-receipt",
    scoreLoopWorkerPoolRecordId: "bench-score-loop-worker-pool-record",
    scoreLoopWorkerPoolEvalRecordId: "bench-score-loop-worker-pool-record-eval",
    scoreLoopWorkerPoolEvalPath: path.join(omegaDir, "bench-score-loop-worker-pool.eval.json"),
    scoreLoopTeamOptimizationProfileId: "bench-score-loop-worker-pool-team-optimization",
    scoreLoopTeamOptimizationRecordId: "bench-score-loop-worker-pool-team-optimization-record",
    submissionConfigPath: path.join(omegaDir, "bench-submission-config.json"),
    submissionMaterializationPath: path.join(omegaDir, "bench-submission-materialization.json"),
    submissionMaterializationRoot: path.join(omegaDir, "bench-leaderboard-submission"),
    submissionMetadataPath: path.join(omegaDir, "bench-submission-metadata.yaml"),
    submissionPackagePath: path.join(omegaDir, "bench-submission-package.json"),
    submissionRemotePlanPath: path.join(omegaDir, "bench-submission-remote.json"),
    submissionRepositoryPath: path.join(omegaDir, "bench-leaderboard-repo"),
    submissionTransportPlanPath: path.join(omegaDir, "bench-submission-transport.json"),
    delegatedWorkStorePath: path.join(omegaDir, "delegated-work.json"),
    mailboxStorePath: path.join(omegaDir, "agent-mailboxes.json"),
    memoryStorePath: path.join(omegaDir, "memory.json")
  };
}

function safeCommandId(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "bench";
}

function withTeamMemorySessionId(sessionId: string): string {
  return `${sessionId}-with-team-memory`;
}

function withTeamMemoryJsonPath(filePath: string): string {
  const parsed = path.parse(filePath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  const ext = parsed.ext.length > 0 ? parsed.ext : ".json";
  return path.join(parsed.dir, `${base}.with-team-memory${ext}`);
}

function withTeamMemoryCompareJsonPath(filePath: string): string {
  const parsed = path.parse(filePath);
  const base = parsed.ext.length > 0 ? parsed.name : parsed.base;
  const ext = parsed.ext.length > 0 ? parsed.ext : ".json";
  return path.join(parsed.dir, `${base}.compare.with-team-memory${ext}`);
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
