import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { benchOfficialPlanCommand } from "./bench-official-command.js";
import { createBenchmarkReadinessNextCommands } from "./benchmark-readiness-next-commands.js";

describe("benchmark readiness next commands", () => {
  it("builds a leaderboard official-run chain with matching output root and run directory", () => {
    const baseDir = path.join("/tmp", "omega workspace");
    const dashboardPath = path.join(baseDir, ".omega", "strict bench dashboard.json");
    const omegaCliPath = path.join(baseDir, "packages", "cli", "dist", "index.js");
    const commands = createBenchmarkReadinessNextCommands({
      baseDir,
      benchmarkDashboardPath: dashboardPath,
      benchmarkOmegaCliPath: omegaCliPath,
      requireBenchmarkLeaderboardReady: true
    });
    const omegaCliArg = `--omega-cli '${omegaCliPath}'`;
    const bridgeControlArgs = [
      "--agent-kwarg omega_timeout_recovery_max_turns=2",
      "--agent-kwarg omega_timeout_recovery_attempt_timeout_ms=90000",
      "--agent-kwarg omega_verification_retry_attempt_timeout_ms=80000"
    ];

    const outputRoot = path.dirname(dashboardPath);
    const runId = "strict bench dashboard.official-run";
    const runDir = path.join(outputRoot, runId);
    const manifestPath = path.join(outputRoot, "strict bench dashboard.official-manifest.json");
    const officialPreflightPath = path.join(outputRoot, "strict bench dashboard.official-preflight.json");
    const evidencePath = path.join(outputRoot, "strict bench dashboard.official-evidence.json");
    const failureFeedbackPath = path.join(outputRoot, "strict bench dashboard.official-failure-feedback.json");
    const attemptFeedbackPath = path.join(outputRoot, "strict bench dashboard.attempt-feedback.json");
    const scoreLoopPath = path.join(outputRoot, "strict bench dashboard.score-loop.json");
    const top5PriorityPlanPath = path.join(outputRoot, "strict bench dashboard.top5-priority-plan.json");
    const scoreLadderPlanPath = path.join(outputRoot, "strict bench dashboard.score-ladder.json");
    const scoreLadderRunChainReceiptPath = path.join(outputRoot, "strict bench dashboard.score-ladder-run-chain.receipt.json");
    const scoreLadderCycleRunReceiptPath = path.join(outputRoot, "strict bench dashboard.score-ladder-cycle-run.receipt.json");
    const nextScoreLadderPlanPath = path.join(outputRoot, "strict bench dashboard.next-score-ladder.json");
    const scoreLoopCyclePlanPath = path.join(outputRoot, "strict bench dashboard.score-loop-cycle.json");
    const scoreLoopCycleRunReceiptPath = path.join(outputRoot, "strict bench dashboard.score-loop-cycle-run.receipt.json");
    const feedbackScoreLoopPath = path.join(outputRoot, "strict bench dashboard.feedback-score-loop.json");
    const scoreLoopDispatchPath = path.join(outputRoot, "strict bench dashboard.score-loop-dispatch.json");
    const scoreLoopRunChainReceiptPath = path.join(outputRoot, "strict bench dashboard.score-loop-run-chain.receipt.json");
    const scoreLoopRepairChainReceiptPath = path.join(outputRoot, "strict bench dashboard.score-loop-repair-chain.receipt.json");
    const scoreLoopRepairCycleRunReceiptPath = path.join(outputRoot, "strict bench dashboard.score-loop-repair-cycle-run.receipt.json");
    const scoreLoopRepairCycleCompareReceiptPath = path.join(outputRoot, "strict bench dashboard.score-loop-repair-cycle-compare.receipt.json");
    const scoreLoopDispatchWithTeamMemoryPath = path.join(outputRoot, "strict bench dashboard.score-loop-dispatch.with-team-memory.json");
    const workerPoolEvalPath = path.join(outputRoot, "strict bench dashboard.score-loop-worker-pool.eval.json");
    const workerPoolWithTeamMemoryEvalPath = path.join(outputRoot, "strict bench dashboard.score-loop-worker-pool.eval.with-team-memory.json");
    const workerPoolWithTeamMemoryComparePath = path.join(outputRoot, "strict bench dashboard.score-loop-worker-pool.eval.compare.with-team-memory.json");
    const feedbackManifestPath = path.join(outputRoot, "strict bench dashboard.feedback-manifest.json");
    const feedbackPreflightPath = path.join(outputRoot, "strict bench dashboard.feedback-official-preflight.json");
    const feedbackRunDir = path.join(outputRoot, "strict bench dashboard.feedback-run");
    const feedbackReceiptPath = path.join(outputRoot, "strict bench dashboard.feedback-official-run-receipt.json");
    const feedbackEvidencePath = path.join(outputRoot, "strict bench dashboard.feedback-official-evidence.json");
    const feedbackFailureFeedbackPath = path.join(outputRoot, "strict bench dashboard.feedback-official-failure-feedback.json");
    const feedbackGatePath = path.join(outputRoot, "strict bench dashboard.feedback-official-gate.json");
    const feedbackDashboardPath = path.join(outputRoot, "strict bench dashboard.feedback-dashboard.json");
    const submissionPackagePath = path.join(outputRoot, "strict bench dashboard.submission-package.json");
    const submissionMetadataPath = path.join(outputRoot, "strict bench dashboard.submission-metadata.yaml");
    const submissionConfigPath = path.join(outputRoot, "strict bench dashboard.submission-config.json");
    const submissionMaterializationPath = path.join(outputRoot, "strict bench dashboard.submission-materialization.json");
    const submissionMaterializationRoot = path.join(outputRoot, "strict bench dashboard.leaderboard-submission");
    const submissionTransportPath = path.join(outputRoot, "strict bench dashboard.submission-transport.json");
    const submissionRemotePath = path.join(outputRoot, "strict bench dashboard.submission-remote.json");
    const submissionRepositoryPath = path.join(outputRoot, "strict bench dashboard.leaderboard-repo");
    const gatePath = path.join(outputRoot, "strict bench dashboard.official-gate.json");
    const receiptPath = path.join(outputRoot, "strict bench dashboard.official-run-receipt.json");

    expect(commands.benchmarkDelegatedWorkStorePath).toBe(path.join(outputRoot, "delegated-work.json"));
    expect(commands.benchmarkRepairQueueDispatchPlanRecordId).toBe("strict-bench-dashboard-score-loop-dispatch-plan-record");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryPath).toBe(scoreLoopDispatchWithTeamMemoryPath);
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemorySessionId).toBe("strict-bench-dashboard-score-loop-repair-queue-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolRecordId).toBe("strict-bench-dashboard-score-loop-worker-pool-record");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalRecordId).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalPath).toBe(workerPoolEvalPath);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryRecordId).toBe("strict-bench-dashboard-score-loop-worker-pool-record-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalRecordId).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalPath).toBe(workerPoolWithTeamMemoryEvalPath);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryComparePath).toBe(workerPoolWithTeamMemoryComparePath);
    expect(commands.benchmarkRepairQueueTeamOptimizationProfileId).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization");
    expect(commands.benchmarkRepairQueueTeamOptimizationRecordId).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-record");
    expect(commands.benchmarkRepairQueueTeamOptimizationWithTeamMemoryProfileId).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-with-team-memory");
    expect(commands.benchmarkRepairQueueTeamOptimizationWithTeamMemoryRecordId).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
    expect(commands.benchmarkRepairQueueRunChainReceiptPath).toBe(scoreLoopRepairChainReceiptPath);
    expect(commands.benchmarkRepairQueueRunCycleReceiptPath).toBe(scoreLoopRepairCycleRunReceiptPath);
    expect(commands.benchmarkRepairQueueRunCompareReceiptPath).toBe(scoreLoopRepairCycleCompareReceiptPath);
    expect(commands.benchmarkTeamOptimizationMemoryStorePath).toBe(path.join(outputRoot, "memory.json"));
    expect(commands.benchmarkOfficialPlanCommand).toContain("omega bench official-plan --omega-agent");
    expect(commands.benchmarkOfficialPlanCommand).toContain("--model futureagi/omega-terminal");
    expect(commands.benchmarkOfficialPlanCommand).toContain("--omega-api-key-env OMEGA_MODEL_API_KEY");
    expect(commands.benchmarkOfficialPlanCommand).toContain("--preset leaderboard-top5");
    for (const bridgeControlArg of bridgeControlArgs) {
      expect(commands.benchmarkOfficialPlanCommand).toContain(bridgeControlArg);
    }
    expect(commands.benchmarkOfficialPlanCommand).toContain(`--run-id '${runId}'`);
    expect(commands.benchmarkOfficialPlanCommand).toContain(`--output-path '${outputRoot}'`);
    expect(commands.benchmarkOfficialPlanCommand).toContain(`--out '${manifestPath}'`);
    expect(commands.benchmarkOfficialPlanCommand).not.toContain("<model>");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("omega bench schedule-preflight");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--omega-agent");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--model futureagi/omega-terminal");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--omega-api-key-env OMEGA_MODEL_API_KEY");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--preset leaderboard-top5");
    for (const bridgeControlArg of bridgeControlArgs) {
      expect(commands.benchmarkOfficialPreflightCommand).toContain(bridgeControlArg);
    }
    expect(commands.benchmarkOfficialPreflightCommand).toContain(`--run-id '${runId}'`);
    expect(commands.benchmarkOfficialPreflightCommand).toContain(`--output-dir '${outputRoot}'`);
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--force");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--allow-not-due");
    expect(commands.benchmarkOfficialPreflightCommand).toContain(`--out '${officialPreflightPath}'`);

    expect(commands.benchmarkOfficialRunCommand).toContain(`--manifest '${manifestPath}'`);
    expect(commands.benchmarkOfficialRunCommand).toContain(`--run-dir '${runDir}'`);
    expect(commands.benchmarkOfficialRunCommand).toContain(`--receipt-out '${receiptPath}'`);
    expect(commands.benchmarkOfficialRunCommand).toContain("--import");
    expect(commands.benchmarkOfficialRunCommand).toContain(`--evidence-out '${evidencePath}'`);
    expect(commands.benchmarkOfficialRunCommand).toContain(`--feedback-out '${failureFeedbackPath}'`);
    expect(commands.benchmarkOfficialRunPreviewCommand).toContain(`--manifest '${manifestPath}'`);
    expect(commands.benchmarkOfficialRunPreviewCommand).toContain(`--run-dir '${runDir}'`);
    expect(commands.benchmarkOfficialRunPreviewCommand).toContain("--dry-run");
    expect(commands.benchmarkOfficialRunPreviewCommand).not.toContain("--receipt-out");
    expect(commands.benchmarkOfficialRunPreviewCommand).not.toContain("--import");
    expect(commands.benchmarkOfficialImportCommand).toContain(`omega bench official-import '${runDir}'`);
    expect(commands.benchmarkOfficialImportCommand).toContain(`--manifest '${manifestPath}'`);
    expect(commands.benchmarkOfficialImportCommand).toContain(`--out '${evidencePath}'`);
    expect(commands.benchmarkOfficialImportCommand).toContain(`--feedback-out '${failureFeedbackPath}'`);
    expect(commands.benchmarkAttemptFeedbackCommand).toContain(`omega bench attempt-feedback --official-feedback '${failureFeedbackPath}'`);
    expect(commands.benchmarkAttemptFeedbackCommand).toContain(`--out '${attemptFeedbackPath}'`);
    expect(commands.benchmarkScoreLoopCommand).toContain("omega bench score-loop");
    expect(commands.benchmarkScoreLoopCommand).toContain(`--official-evidence '${evidencePath}'`);
    expect(commands.benchmarkScoreLoopCommand).toContain(`--official-feedback '${failureFeedbackPath}'`);
    expect(commands.benchmarkScoreLoopCommand).toContain(`--attempt-feedback '${attemptFeedbackPath}'`);
    expect(commands.benchmarkScoreLoopCommand).toContain("--preset leaderboard-top5");
    expect(commands.benchmarkScoreLoopCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLoopCommand).toContain(`--out '${scoreLoopPath}'`);
    expect(commands.benchmarkTop5PriorityPlanPath).toBe(top5PriorityPlanPath);
    expect(commands.benchmarkTop5PriorityPlanCommand).toContain(`omega bench top5-priority-plan '${scoreLoopPath}'`);
    expect(commands.benchmarkTop5PriorityPlanCommand).toContain(`--out '${top5PriorityPlanPath}'`);
    expect(commands.benchmarkTop5PriorityPlanCommand).toContain("--json");
    expect(commands.benchmarkTop5PriorityRunNextReceiptPath).toBe(path.join(outputRoot, "strict bench dashboard.top5-priority-run-next.receipt.json"));
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain(`omega bench top5-priority-run-next '${top5PriorityPlanPath}'`);
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain(`--out '${path.join(outputRoot, "strict bench dashboard.top5-priority-run-next.receipt.json")}'`);
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain("--execute");
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain(omegaCliArg);
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain("--json");
    expect(commands.benchmarkScoreLadderPlanPath).toBe(scoreLadderPlanPath);
    expect(commands.benchmarkScoreLadderPlanCommand).toContain(`omega bench score-ladder-plan '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLadderPlanCommand).toContain("--model futureagi/omega-terminal");
    expect(commands.benchmarkScoreLadderPlanCommand).toContain("--omega-api-key-env OMEGA_MODEL_API_KEY");
    expect(commands.benchmarkScoreLadderPlanCommand).toContain(`--output-root '${outputRoot}'`);
    expect(commands.benchmarkScoreLadderPlanCommand).toContain("--run-id-prefix 'strict bench dashboard.official-run'");
    expect(commands.benchmarkScoreLadderPlanCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLadderPlanCommand).toContain(`--out '${scoreLadderPlanPath}'`);
    expect(commands.benchmarkScoreLadderRunChainReceiptPath).toBe(scoreLadderRunChainReceiptPath);
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain(`omega bench score-ladder-run-chain '${scoreLadderPlanPath}'`);
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain(`--out '${scoreLadderRunChainReceiptPath}'`);
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain("--execute");
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain("--json");
    expect(commands.benchmarkScoreLadderCycleRunReceiptPath).toBe(scoreLadderCycleRunReceiptPath);
    expect(commands.benchmarkScoreLadderNextPlanPath).toBe(nextScoreLadderPlanPath);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`omega bench score-ladder-cycle-run '${scoreLadderPlanPath}'`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`--chain-receipt-out '${scoreLadderRunChainReceiptPath}'`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`--next-ladder-out '${nextScoreLadderPlanPath}'`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain("--model futureagi/omega-terminal");
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain("--omega-api-key-env OMEGA_MODEL_API_KEY");
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`--output-root '${outputRoot}'`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain("--run-id-prefix 'strict bench dashboard.official-run'");
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain("--execute");
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`--out '${scoreLadderCycleRunReceiptPath}'`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain("--json");
    expect(commands.benchmarkScoreLoopNextCommand).toContain(`omega bench score-loop-next '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopNextCommand).toContain("--check");
    expect(commands.benchmarkScoreLoopNextCommand).toContain("--json");
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain(`omega bench score-loop-run-next '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain(`--out '${path.join(outputRoot, "strict bench dashboard.score-loop-run-next.receipt.json")}'`);
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain("--execute");
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain("--json");
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain(`omega bench score-loop-run-chain '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain(`--out '${scoreLoopRunChainReceiptPath}'`);
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain("--execute");
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain("--json");
    expect(commands.benchmarkScoreLoopCyclePlanPath).toBe(scoreLoopCyclePlanPath);
    expect(commands.benchmarkScoreLoopCycleRunReceiptPath).toBe(scoreLoopCycleRunReceiptPath);
    expect(commands.benchmarkScoreLoopNextScoreLoopPath).toBe(feedbackScoreLoopPath);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(`omega bench score-loop-cycle '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(`--chain-receipt-out '${scoreLoopRunChainReceiptPath}'`);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(`--next-score-loop-out '${feedbackScoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(`--out '${scoreLoopCyclePlanPath}'`);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain("--execute");
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain("--json");
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`omega bench score-loop-cycle-run '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--chain-receipt-out '${scoreLoopRunChainReceiptPath}'`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--next-score-loop-out '${feedbackScoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--cycle-plan-out '${scoreLoopCyclePlanPath}'`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--out '${scoreLoopCycleRunReceiptPath}'`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain("--execute");
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain("--json");
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain(`omega bench score-loop-dispatch '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain("--worker agent:tbench-repair-a");
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain("--worker agent:tbench-repair-b");
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain("--worker agent:tbench-repair-c");
    expect(commands.benchmarkScoreLoopDispatchCommand).not.toContain("agent:tbench-repair-worker-");
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain(`--mailbox-store '${path.join(outputRoot, "agent-mailboxes.json")}'`);
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain(`--delegated-work-store '${path.join(outputRoot, "delegated-work.json")}'`);
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain("--plan-id strict-bench-dashboard-score-loop-dispatch");
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain("--session-id strict-bench-dashboard-score-loop-repair-queue");
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain(`--out '${scoreLoopDispatchPath}'`);
    expect(commands.benchmarkScoreLoopDispatchCommand).not.toContain("--team-optimization-memory latest");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain(`omega bench score-loop-dispatch '${scoreLoopPath}'`);
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--worker agent:tbench-repair-a");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--worker agent:tbench-repair-b");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--worker agent:tbench-repair-c");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain(`--memory-store '${path.join(outputRoot, "memory.json")}'`);
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--plan-id strict-bench-dashboard-score-loop-dispatch");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--session-id strict-bench-dashboard-score-loop-repair-queue-with-team-memory");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain(omegaCliArg);
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain(`--out '${scoreLoopDispatchWithTeamMemoryPath}'`);
    expect(commands.benchmarkRepairQueueDispatchCommand).toContain(`omega delegated-work dispatch-plan '${scoreLoopDispatchPath}'`);
    expect(commands.benchmarkRepairQueueDispatchCommand).toContain(`--mailbox-store '${path.join(outputRoot, "agent-mailboxes.json")}'`);
    expect(commands.benchmarkRepairQueueDispatchCommand).toContain(`--store '${path.join(outputRoot, "delegated-work.json")}'`);
    expect(commands.benchmarkRepairQueueDispatchCommand).toContain("--record-id strict-bench-dashboard-score-loop-dispatch-plan-record");
    expect(commands.benchmarkRepairQueueDispatchCommand).not.toContain("--team-optimization-memory latest");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain(`omega delegated-work dispatch-plan '${scoreLoopDispatchWithTeamMemoryPath}'`);
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("--session-id strict-bench-dashboard-score-loop-repair-queue-with-team-memory");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("--record-id strict-bench-dashboard-score-loop-dispatch-plan-record-with-team-memory");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain(`--memory-store '${path.join(outputRoot, "memory.json")}'`);
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("omega delegated-work worker-pool strict-bench-dashboard-score-loop-repair-queue");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--plan-id strict-bench-dashboard-score-loop-dispatch");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--pool-id strict-bench-dashboard-score-loop-worker-pool");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--receipt-id strict-bench-dashboard-score-loop-worker-pool-receipt");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--record-id strict-bench-dashboard-score-loop-worker-pool-record");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--native-code-worker");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--parallel");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--include-mailbox-context");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--capture-patch");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--retry-failed");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--max-retries 1");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("omega delegated-work worker-pool-eval strict-bench-dashboard-score-loop-worker-pool-record");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("--eval-record-id strict-bench-dashboard-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("--minimum-score 1");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalCommand).toContain(`--out '${workerPoolEvalPath}'`);
    expect(commands.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("--check");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("omega delegated-work worker-pool strict-bench-dashboard-score-loop-repair-queue-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain(`--memory-store '${path.join(outputRoot, "memory.json")}'`);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--pool-id strict-bench-dashboard-score-loop-worker-pool-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--receipt-id strict-bench-dashboard-score-loop-worker-pool-receipt-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--record-id strict-bench-dashboard-score-loop-worker-pool-record-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--parallel");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--retry-failed");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--max-retries 1");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain("omega delegated-work worker-pool-eval strict-bench-dashboard-score-loop-worker-pool-record-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain("--eval-record-id strict-bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain(`--out '${workerPoolWithTeamMemoryEvalPath}'`);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("omega delegated-work worker-pool-eval-compare");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--baseline strict-bench-dashboard-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--candidate strict-bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain(`--out '${workerPoolWithTeamMemoryComparePath}'`);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--check");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--require-improvement");
    expect(commands.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("omega delegated-work worker-pool-optimize");
    expect(commands.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain(`--store '${path.join(outputRoot, "delegated-work.json")}'`);
    expect(commands.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--eval-record-id strict-bench-dashboard-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--profile-id strict-bench-dashboard-score-loop-worker-pool-team-optimization");
    expect(commands.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--profile-record-id strict-bench-dashboard-score-loop-worker-pool-team-optimization-record");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("omega delegated-work team-optimization-memory strict-bench-dashboard-score-loop-worker-pool-team-optimization-record");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain(`--store '${path.join(outputRoot, "delegated-work.json")}'`);
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain(`--memory-store '${path.join(outputRoot, "memory.json")}'`);
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("--agent-id agent:terminal-bench-score-loop");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("--tag dispatch-policy");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--eval-record-id strict-bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--profile-id strict-bench-dashboard-score-loop-worker-pool-team-optimization-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--profile-record-id strict-bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--tag learned-worker-pool");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("omega delegated-work team-optimization-memory strict-bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("--tag learned-worker-pool");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain(`--promotion-compare '${workerPoolWithTeamMemoryComparePath}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`omega bench score-loop-repair-chain '${scoreLoopDispatchPath}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--score-loop '${scoreLoopPath}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--mailbox-store '${path.join(outputRoot, "agent-mailboxes.json")}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--delegated-work-store '${path.join(outputRoot, "delegated-work.json")}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--memory-store '${path.join(outputRoot, "memory.json")}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain("--model futureagi/omega-terminal");
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain("--api-key-env OMEGA_MODEL_API_KEY");
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--sandbox-root '${baseDir}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--worker-pool-eval-out '${workerPoolEvalPath}'`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain("--include-learned-policy");
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain("--execute");
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(omegaCliArg);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--out '${scoreLoopRepairChainReceiptPath}'`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain("omega bench score-loop-repair-cycle-run");
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--repair-chain-receipt '${scoreLoopRepairChainReceiptPath}'`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--score-loop '${scoreLoopPath}'`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--delegated-work-store '${path.join(outputRoot, "delegated-work.json")}'`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--next-score-loop-out '${feedbackScoreLoopPath}'`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain("--execute");
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(omegaCliArg);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--out '${scoreLoopRepairCycleRunReceiptPath}'`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain("omega bench score-loop-repair-cycle-compare");
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--repair-cycle-run-receipt '${scoreLoopRepairCycleRunReceiptPath}'`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--previous-score-loop '${scoreLoopPath}'`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--next-score-loop '${feedbackScoreLoopPath}'`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--out '${scoreLoopRepairCycleCompareReceiptPath}'`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain("--check");
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain("--json");
    expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("omega bench official-plan --omega-agent");
    expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain(`--omega-attempt-feedback '${attemptFeedbackPath}'`);
    expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("--preset leaderboard-top5");
    for (const bridgeControlArg of bridgeControlArgs) {
      expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain(bridgeControlArg);
    }
    expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("--run-id 'strict bench dashboard.feedback-run'");
    expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain(`--out '${feedbackManifestPath}'`);
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("omega bench schedule-preflight");
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--omega-agent");
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--preset leaderboard-top5");
    for (const bridgeControlArg of bridgeControlArgs) {
      expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain(bridgeControlArg);
    }
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--run-id 'strict bench dashboard.feedback-run'");
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain(`--output-dir '${outputRoot}'`);
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain(`--out '${feedbackPreflightPath}'`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain(`--manifest '${feedbackManifestPath}'`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain(`--run-dir '${feedbackRunDir}'`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain("--dry-run");
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(`--manifest '${feedbackManifestPath}'`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(`--run-dir '${feedbackRunDir}'`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(`--receipt-out '${feedbackReceiptPath}'`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain("--import");
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(`--evidence-out '${feedbackEvidencePath}'`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(`--feedback-out '${feedbackFailureFeedbackPath}'`);
    expect(commands.benchmarkOfficialImportWithAttemptFeedbackCommand).toContain(`omega bench official-import '${feedbackRunDir}'`);
    expect(commands.benchmarkOfficialImportWithAttemptFeedbackCommand).toContain(`--manifest '${feedbackManifestPath}'`);
    expect(commands.benchmarkOfficialImportWithAttemptFeedbackCommand).toContain(`--out '${feedbackEvidencePath}'`);
    expect(commands.benchmarkOfficialImportWithAttemptFeedbackCommand).toContain(`--feedback-out '${feedbackFailureFeedbackPath}'`);
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain(`omega bench official-gate '${feedbackEvidencePath}'`);
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("--preset leaderboard-top5");
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("--require-bridge-verification");
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("--require-bridge-executed-command");
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain(`--out '${feedbackGatePath}'`);
    expect(commands.benchmarkDashboardWithAttemptFeedbackCommand).toContain(`--official-evidence '${feedbackEvidencePath}'`);
    expect(commands.benchmarkDashboardWithAttemptFeedbackCommand).toContain(`--gate-result '${feedbackGatePath}'`);
    expect(commands.benchmarkDashboardWithAttemptFeedbackCommand).toContain(`--out '${feedbackDashboardPath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`omega bench submission-package --evidence '${evidencePath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--manifest '${manifestPath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--gate-result '${gatePath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--dashboard '${dashboardPath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain("--agent-url https://example.com/omega-terminal-agent");
    expect(commands.benchmarkSubmissionPackageCommand).toContain("--agent-name 'Omega Terminal Agent'");
    expect(commands.benchmarkSubmissionPackageCommand).toContain("--agent-org 'Future AGI'");
    expect(commands.benchmarkSubmissionPackageCommand).toContain("--model-name futureagi/omega-terminal");
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--out '${submissionPackagePath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--metadata-out '${submissionMetadataPath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--config-out '${submissionConfigPath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--materialization-out '${submissionMaterializationPath}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain("--materialize");
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--destination-root '${submissionMaterializationRoot}'`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain("--public-required-only");
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`omega bench submission-transport --package '${submissionPackagePath}'`);
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`--materialization '${submissionMaterializationPath}'`);
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`--repo-path '${submissionRepositoryPath}'`);
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`--out '${submissionTransportPath}'`);
    expect(commands.benchmarkSubmissionRemoteCommand).toContain(`omega bench submission-remote --package '${submissionPackagePath}'`);
    expect(commands.benchmarkSubmissionRemoteCommand).toContain(`--materialization '${submissionMaterializationPath}'`);
    expect(commands.benchmarkSubmissionRemoteCommand).toContain("--repository-id harborframework/terminal-bench-2-leaderboard");
    expect(commands.benchmarkSubmissionRemoteCommand).toContain("--allow-repository-id harborframework/terminal-bench-2-leaderboard");
    expect(commands.benchmarkSubmissionRemoteCommand).toContain(`--out '${submissionRemotePath}'`);
    expect(commands.benchmarkOfficialGateCommand).toContain(`omega bench official-gate '${evidencePath}'`);
    expect(commands.benchmarkOfficialGateCommand).toContain("--preset leaderboard-top5");
    expect(commands.benchmarkOfficialGateCommand).toContain("--require-bridge-verification");
    expect(commands.benchmarkOfficialGateCommand).toContain("--require-bridge-executed-command");
    expect(commands.benchmarkOfficialGateCommand).toContain(`--out '${gatePath}'`);
    expect(commands.benchmarkDashboardCommand).toContain(`--official-evidence '${evidencePath}'`);
    expect(commands.benchmarkDashboardCommand).toContain(`--gate-result '${gatePath}'`);
    expect(commands.benchmarkDashboardCommand).toContain(`--out '${dashboardPath}'`);
  });

  it("uses release-candidate gates for generic benchmark readiness helpers", () => {
    const baseDir = path.join("/tmp", "omega");
    const commands = createBenchmarkReadinessNextCommands({
      baseDir,
      requireBenchmarkLeaderboardReady: false
    });

    expect(commands.benchmarkOfficialPlanCommand).toContain("--preset release-candidate");
    expect(commands.benchmarkOfficialPlanCommand).toContain(`--output-path ${path.join(baseDir, ".omega")}`);
    expect(commands.benchmarkOfficialPlanCommand).toContain("--run-id bench-official-run");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("omega bench schedule-preflight");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--preset release-candidate");
    expect(commands.benchmarkOfficialPreflightCommand).toContain("--run-id bench-official-run");
    expect(commands.benchmarkOfficialPreflightCommand).toContain(`--output-dir ${path.join(baseDir, ".omega")}`);
    expect(commands.benchmarkOfficialPreflightCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-official-preflight.json")}`);
    expect(commands.benchmarkOfficialRunPreviewCommand).toContain(`--run-dir ${path.join(baseDir, ".omega", "bench-official-run")}`);
    expect(commands.benchmarkOfficialRunPreviewCommand).toContain("--dry-run");
    expect(commands.benchmarkOfficialRunCommand).toContain(`--run-dir ${path.join(baseDir, ".omega", "bench-official-run")}`);
    expect(commands.benchmarkOfficialImportCommand).toContain("--feedback-out");
    expect(commands.benchmarkDelegatedWorkStorePath).toBe(path.join(baseDir, ".omega", "delegated-work.json"));
    expect(commands.benchmarkRepairQueueDispatchPlanRecordId).toBe("bench-score-loop-dispatch-plan-record");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryPath).toBe(path.join(baseDir, ".omega", "bench-score-loop-dispatch.with-team-memory.json"));
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemorySessionId).toBe("bench-score-loop-repair-queue-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolRecordId).toBe("bench-score-loop-worker-pool-record");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalRecordId).toBe("bench-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalPath).toBe(path.join(baseDir, ".omega", "bench-score-loop-worker-pool.eval.json"));
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryRecordId).toBe("bench-score-loop-worker-pool-record-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalRecordId).toBe("bench-score-loop-worker-pool-record-eval-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalPath).toBe(path.join(baseDir, ".omega", "bench-score-loop-worker-pool.eval.with-team-memory.json"));
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryComparePath).toBe(path.join(baseDir, ".omega", "bench-score-loop-worker-pool.eval.compare.with-team-memory.json"));
    expect(commands.benchmarkRepairQueueTeamOptimizationProfileId).toBe("bench-score-loop-worker-pool-team-optimization");
    expect(commands.benchmarkRepairQueueTeamOptimizationRecordId).toBe("bench-score-loop-worker-pool-team-optimization-record");
    expect(commands.benchmarkRepairQueueTeamOptimizationWithTeamMemoryProfileId).toBe("bench-score-loop-worker-pool-team-optimization-with-team-memory");
    expect(commands.benchmarkRepairQueueTeamOptimizationWithTeamMemoryRecordId).toBe("bench-score-loop-worker-pool-team-optimization-record-with-team-memory");
    expect(commands.benchmarkRepairQueueRunChainReceiptPath).toBe(path.join(baseDir, ".omega", "bench-score-loop-repair-chain.receipt.json"));
    expect(commands.benchmarkRepairQueueRunCycleReceiptPath).toBe(path.join(baseDir, ".omega", "bench-score-loop-repair-cycle-run.receipt.json"));
    expect(commands.benchmarkAttemptFeedbackCommand).toContain("--official-feedback");
    expect(commands.benchmarkScoreLoopCommand).toContain("omega bench score-loop");
    expect(commands.benchmarkScoreLoopCommand).toContain("--preset release-candidate");
    expect(commands.benchmarkScoreLoopCommand).toContain("--official-feedback");
    expect(commands.benchmarkScoreLoopCommand).not.toContain("--omega-cli");
    expect(commands.benchmarkTop5PriorityPlanPath).toBe(path.join(baseDir, ".omega", "bench-top5-priority-plan.json"));
    expect(commands.benchmarkTop5PriorityPlanCommand).toContain("omega bench top5-priority-plan");
    expect(commands.benchmarkTop5PriorityPlanCommand).toContain(path.join(baseDir, ".omega", "bench-score-loop.json"));
    expect(commands.benchmarkTop5PriorityPlanCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-top5-priority-plan.json")}`);
    expect(commands.benchmarkTop5PriorityRunNextReceiptPath).toBe(path.join(baseDir, ".omega", "bench-top5-priority-run-next.receipt.json"));
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain("omega bench top5-priority-run-next");
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain(path.join(baseDir, ".omega", "bench-top5-priority-plan.json"));
    expect(commands.benchmarkTop5PriorityRunNextCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-top5-priority-run-next.receipt.json")}`);
    expect(commands.benchmarkScoreLadderPlanCommand).toContain("omega bench score-ladder-plan");
    expect(commands.benchmarkScoreLadderPlanCommand).toContain(path.join(baseDir, ".omega", "bench-score-ladder.json"));
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain("omega bench score-ladder-run-chain");
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain(path.join(baseDir, ".omega", "bench-score-ladder.json"));
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-ladder-run-chain.receipt.json")}`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain("omega bench score-ladder-cycle-run");
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(path.join(baseDir, ".omega", "bench-score-ladder.json"));
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`--chain-receipt-out ${path.join(baseDir, ".omega", "bench-score-ladder-run-chain.receipt.json")}`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`--next-ladder-out ${path.join(baseDir, ".omega", "bench-next-score-ladder.json")}`);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-ladder-cycle-run.receipt.json")}`);
    expect(commands.benchmarkScoreLoopNextCommand).toContain("omega bench score-loop-next");
    expect(commands.benchmarkScoreLoopNextCommand).toContain(path.join(baseDir, ".omega", "bench-score-loop.json"));
    expect(commands.benchmarkScoreLoopNextCommand).toContain("--check");
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain("omega bench score-loop-run-next");
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain(path.join(baseDir, ".omega", "bench-score-loop.json"));
    expect(commands.benchmarkScoreLoopRunNextCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-run-next.receipt.json")}`);
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain("omega bench score-loop-run-chain");
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain(path.join(baseDir, ".omega", "bench-score-loop.json"));
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-run-chain.receipt.json")}`);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain("omega bench score-loop-cycle");
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(path.join(baseDir, ".omega", "bench-score-loop.json"));
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(`--chain-receipt-out ${path.join(baseDir, ".omega", "bench-score-loop-run-chain.receipt.json")}`);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(`--next-score-loop-out ${path.join(baseDir, ".omega", "bench-feedback-score-loop.json")}`);
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-cycle.json")}`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain("omega bench score-loop-cycle-run");
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(path.join(baseDir, ".omega", "bench-score-loop.json"));
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--chain-receipt-out ${path.join(baseDir, ".omega", "bench-score-loop-run-chain.receipt.json")}`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--next-score-loop-out ${path.join(baseDir, ".omega", "bench-feedback-score-loop.json")}`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--cycle-plan-out ${path.join(baseDir, ".omega", "bench-score-loop-cycle.json")}`);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-cycle-run.receipt.json")}`);
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain("omega bench score-loop-dispatch");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain(`--memory-store ${path.join(baseDir, ".omega", "memory.json")}`);
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--session-id bench-score-loop-repair-queue-with-team-memory");
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-dispatch.with-team-memory.json")}`);
    expect(commands.benchmarkRepairQueueDispatchCommand).toContain("omega delegated-work dispatch-plan");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
    expect(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("--session-id bench-score-loop-repair-queue-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("omega delegated-work worker-pool");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--model futureagi/omega-terminal");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--api-key-env OMEGA_MODEL_API_KEY");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--record-id bench-score-loop-worker-pool-record");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--parallel");
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain("--retry-failed");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("--eval-record-id bench-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueWorkerPoolEvalCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-worker-pool.eval.json")}`);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain(`--memory-store ${path.join(baseDir, ".omega", "memory.json")}`);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--record-id bench-score-loop-worker-pool-record-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--parallel");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--retry-failed");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--max-retries 1");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain("--eval-record-id bench-score-loop-worker-pool-record-eval-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-worker-pool.eval.with-team-memory.json")}`);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--baseline bench-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--candidate bench-score-loop-worker-pool-record-eval-with-team-memory");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--require-improvement");
    expect(commands.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--eval-record-id bench-score-loop-worker-pool-record-eval");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("bench-score-loop-worker-pool-team-optimization-record");
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--tag learned-worker-pool");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("bench-score-loop-worker-pool-team-optimization-record-with-team-memory");
    expect(commands.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain(`--promotion-compare ${path.join(baseDir, ".omega", "bench-score-loop-worker-pool.eval.compare.with-team-memory.json")}`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain("omega bench score-loop-repair-chain");
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(path.join(baseDir, ".omega", "bench-score-loop-dispatch.json"));
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--score-loop ${path.join(baseDir, ".omega", "bench-score-loop.json")}`);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--worker-pool-eval-out ${path.join(baseDir, ".omega", "bench-score-loop-worker-pool.eval.json")}`);
    expect(commands.benchmarkRepairQueueRunChainCommand).not.toContain("--execute");
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain("--include-learned-policy");
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-repair-chain.receipt.json")}`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain("omega bench score-loop-repair-cycle-run");
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--repair-chain-receipt ${path.join(baseDir, ".omega", "bench-score-loop-repair-chain.receipt.json")}`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--score-loop ${path.join(baseDir, ".omega", "bench-score-loop.json")}`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--delegated-work-store ${path.join(baseDir, ".omega", "delegated-work.json")}`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--next-score-loop-out ${path.join(baseDir, ".omega", "bench-feedback-score-loop.json")}`);
    expect(commands.benchmarkRepairQueueRunCycleCommand).not.toContain("--execute");
    expect(commands.benchmarkRepairQueueRunCycleCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-repair-cycle-run.receipt.json")}`);
    expect(commands.benchmarkRepairQueueRunCompareReceiptPath).toBe(path.join(baseDir, ".omega", "bench-score-loop-repair-cycle-compare.receipt.json"));
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain("omega bench score-loop-repair-cycle-compare");
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--repair-cycle-run-receipt ${path.join(baseDir, ".omega", "bench-score-loop-repair-cycle-run.receipt.json")}`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--previous-score-loop ${path.join(baseDir, ".omega", "bench-score-loop.json")}`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--next-score-loop ${path.join(baseDir, ".omega", "bench-feedback-score-loop.json")}`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-score-loop-repair-cycle-compare.receipt.json")}`);
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain("--check");
    expect(commands.benchmarkRepairQueueRunCompareCommand).toContain("--json");
    expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).toContain("--omega-attempt-feedback");
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--run-id bench-official-feedback-run");
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-official-feedback-preflight.json")}`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(`--run-dir ${path.join(baseDir, ".omega", "bench-official-feedback-run")}`);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(`--receipt-out ${path.join(baseDir, ".omega", "bench-official-feedback-run-receipt.json")}`);
    expect(commands.benchmarkOfficialImportWithAttemptFeedbackCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-official-feedback-evidence.json")}`);
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("--preset release-candidate");
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).toContain("--require-bridge-verification");
    expect(commands.benchmarkOfficialGateWithAttemptFeedbackCommand).not.toContain("--require-bridge-executed-command");
    expect(commands.benchmarkDashboardWithAttemptFeedbackCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-feedback-dashboard.json")}`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-submission-package.json")}`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--materialization-out ${path.join(baseDir, ".omega", "bench-submission-materialization.json")}`);
    expect(commands.benchmarkSubmissionPackageCommand).toContain(`--destination-root ${path.join(baseDir, ".omega", "bench-leaderboard-submission")}`);
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`--package ${path.join(baseDir, ".omega", "bench-submission-package.json")}`);
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`--materialization ${path.join(baseDir, ".omega", "bench-submission-materialization.json")}`);
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`--repo-path ${path.join(baseDir, ".omega", "bench-leaderboard-repo")}`);
    expect(commands.benchmarkSubmissionTransportCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-submission-transport.json")}`);
    expect(commands.benchmarkSubmissionRemoteCommand).toContain(`--package ${path.join(baseDir, ".omega", "bench-submission-package.json")}`);
    expect(commands.benchmarkSubmissionRemoteCommand).toContain(`--materialization ${path.join(baseDir, ".omega", "bench-submission-materialization.json")}`);
    expect(commands.benchmarkSubmissionRemoteCommand).toContain(`--out ${path.join(baseDir, ".omega", "bench-submission-remote.json")}`);
    expect(commands.benchmarkOfficialGateCommand).toContain("--preset release-candidate");
    expect(commands.benchmarkOfficialGateCommand).toContain("--require-bridge-verification");
    expect(commands.benchmarkOfficialGateCommand).not.toContain("--require-bridge-executed-command");
  });

  it("propagates an execution env-file path into official-run and score-loop handoffs without secret values", () => {
    const baseDir = path.join("/tmp", "omega env workspace");
    const dashboardPath = path.join(baseDir, ".omega", "bench dashboard.json");
    const benchmarkEnvFilePath = path.join(baseDir, ".omega", "terminal bench.env");
    const commands = createBenchmarkReadinessNextCommands({
      baseDir,
      benchmarkDashboardPath: dashboardPath,
      benchmarkEnvFilePath,
      requireBenchmarkLeaderboardReady: true
    });

    const envFileArg = `--runner-env-file '${benchmarkEnvFilePath}'`;
    expect(commands.benchmarkOfficialRunPreviewCommand).toContain(envFileArg);
    expect(commands.benchmarkOfficialRunCommand).toContain(envFileArg);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand).toContain(envFileArg);
    expect(commands.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain(envFileArg);
    expect(commands.benchmarkScoreLoopCommand).toContain(envFileArg);
    expect(commands.benchmarkScoreLoopRunChainCommand).toContain(envFileArg);
    expect(commands.benchmarkScoreLadderRunChainCommand).toContain(envFileArg);
    expect(commands.benchmarkScoreLadderCycleRunCommand).toContain(envFileArg);
    expect(commands.benchmarkTop5PriorityPlanCommand).not.toContain("--runner-env-file");
    expect(commands.benchmarkScoreLoopCycleCommand).toContain(envFileArg);
    expect(commands.benchmarkScoreLoopCycleRunCommand).toContain(envFileArg);
    expect(commands.benchmarkScoreLoopDispatchCommand).toContain(envFileArg);
    expect(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain(envFileArg);
    expect(commands.benchmarkRepairQueueWorkerPoolCommand).toContain(envFileArg);
    expect(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain(envFileArg);
    expect(commands.benchmarkRepairQueueRunChainCommand).toContain(envFileArg);
    expect(commands.benchmarkOfficialPlanCommand).not.toContain("--runner-env-file");
    expect(commands.benchmarkOfficialPreflightCommand).toContain(envFileArg);
    expect(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand).not.toContain("--runner-env-file");
    expect(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain(envFileArg);
    expect(JSON.stringify(commands)).not.toContain("omega-secret-env-file-value");
  });

  it("writes a manifest whose resolved run directory matches the generated run and import commands", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-benchmark-next-commands-"));
    try {
      const dashboardPath = path.join(tmp, ".omega", "strict bench dashboard.json");
      const commands = createBenchmarkReadinessNextCommands({
        baseDir: tmp,
        benchmarkDashboardPath: dashboardPath,
        requireBenchmarkLeaderboardReady: true
      });
      const planArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialPlanCommand, "official-plan");
      const preflightArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialPreflightCommand, "schedule-preflight");
      const runPreviewArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialRunPreviewCommand, "official-run");
      const runArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialRunCommand, "official-run");
      const importArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialImportCommand, "official-import");
      const attemptFeedbackArgs = argsFromOmegaBenchCommand(commands.benchmarkAttemptFeedbackCommand, "attempt-feedback");
      const scoreLoopArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopCommand, "score-loop");
      const top5PriorityPlanArgs = argsFromOmegaBenchCommand(commands.benchmarkTop5PriorityPlanCommand, "top5-priority-plan");
      const scoreLadderPlanArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLadderPlanCommand, "score-ladder-plan");
      const scoreLadderRunChainArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLadderRunChainCommand, "score-ladder-run-chain");
      const scoreLadderCycleRunArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLadderCycleRunCommand, "score-ladder-cycle-run");
      const scoreLoopNextArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopNextCommand, "score-loop-next");
      const scoreLoopRunNextArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopRunNextCommand, "score-loop-run-next");
      const scoreLoopRunChainArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopRunChainCommand, "score-loop-run-chain");
      const scoreLoopCycleArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopCycleCommand, "score-loop-cycle");
      const scoreLoopCycleRunArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopCycleRunCommand, "score-loop-cycle-run");
      const scoreLoopDispatchArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopDispatchCommand, "score-loop-dispatch");
      const scoreLoopDispatchWithMemoryArgs = argsFromOmegaBenchCommand(commands.benchmarkScoreLoopDispatchWithTeamMemoryCommand, "score-loop-dispatch");
      const repairQueueDispatchArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueDispatchCommand, "dispatch-plan");
      const repairQueueDispatchWithMemoryArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueDispatchWithTeamMemoryCommand, "dispatch-plan");
      const workerPoolArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueWorkerPoolCommand, "worker-pool");
      const workerPoolEvalArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueWorkerPoolEvalCommand, "worker-pool-eval");
      const workerPoolWithMemoryArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand, "worker-pool");
      const workerPoolWithMemoryEvalArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand, "worker-pool-eval");
      const workerPoolWithMemoryCompareArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand, "worker-pool-eval-compare");
      const workerPoolOptimizeArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueWorkerPoolOptimizeCommand, "worker-pool-optimize");
      const teamOptimizationMemoryArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueTeamOptimizationMemoryCommand, "team-optimization-memory");
      const workerPoolWithMemoryOptimizeArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand, "worker-pool-optimize");
      const teamOptimizationMemoryWithMemoryArgs = argsFromOmegaDelegatedWorkCommand(commands.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand, "team-optimization-memory");
      const repairQueueRunChainArgs = argsFromOmegaBenchCommand(commands.benchmarkRepairQueueRunChainCommand, "score-loop-repair-chain");
      const repairQueueRunCycleArgs = argsFromOmegaBenchCommand(commands.benchmarkRepairQueueRunCycleCommand, "score-loop-repair-cycle-run");
      const feedbackPlanArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialPlanWithAttemptFeedbackCommand, "official-plan");
      const feedbackPreflightArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialPreflightWithAttemptFeedbackCommand, "schedule-preflight");
      const feedbackRunPreviewArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialRunWithAttemptFeedbackPreviewCommand, "official-run");
      const feedbackRunArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialRunWithAttemptFeedbackCommand, "official-run");
      const feedbackImportArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialImportWithAttemptFeedbackCommand, "official-import");
      const feedbackGateArgs = argsFromOmegaBenchCommand(commands.benchmarkOfficialGateWithAttemptFeedbackCommand, "official-gate");
      const feedbackDashboardArgs = argsFromOmegaBenchCommand(commands.benchmarkDashboardWithAttemptFeedbackCommand, "dashboard");
      const submissionPackageArgs = argsFromOmegaBenchCommand(commands.benchmarkSubmissionPackageCommand, "submission-package");
      const submissionTransportArgs = argsFromOmegaBenchCommand(commands.benchmarkSubmissionTransportCommand, "submission-transport");
      const submissionRemoteArgs = argsFromOmegaBenchCommand(commands.benchmarkSubmissionRemoteCommand, "submission-remote");

      const writes: string[] = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
      try {
        await expect(benchOfficialPlanCommand(planArgs)).resolves.toBe(0);
      } finally {
        process.stdout.write = originalWrite;
      }

      const manifestPath = valueAfter(planArgs, "--out");
      expect(manifestPath).toBe(path.join(tmp, ".omega", "strict bench dashboard.official-manifest.json"));
      const manifest = JSON.parse(await readFile(manifestPath!, "utf8")) as any;
      const expectedBridgeControlAgentKwargs = [
        "omega_timeout_recovery_max_turns=2",
        "omega_timeout_recovery_attempt_timeout_ms=90000",
        "omega_verification_retry_attempt_timeout_ms=80000"
      ];
      expect(manifest).toMatchObject({
        runner: "harbor",
        model: "futureagi/omega-terminal",
        outputPath: path.join(tmp, ".omega"),
        runId: "strict bench dashboard.official-run",
        jobName: "strict bench dashboard.official-run"
      });
      expect(manifest.agentKwargs).toEqual(expect.arrayContaining([
        "omega_api_key_env=OMEGA_MODEL_API_KEY",
        ...expectedBridgeControlAgentKwargs
      ]));
      expect(valuesAfter(planArgs, "--agent-kwarg")).toEqual(expect.arrayContaining(expectedBridgeControlAgentKwargs));
      expect(valuesAfter(preflightArgs, "--agent-kwarg")).toEqual(expect.arrayContaining(expectedBridgeControlAgentKwargs));
      const expectedRunDir = path.resolve(manifest.outputPath, manifest.jobName ?? manifest.runId);
      expect(valueAfter(preflightArgs, "--run-id")).toBe(manifest.runId);
      expect(valueAfter(preflightArgs, "--output-dir")).toBe(manifest.outputPath);
      expect(valueAfter(preflightArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.official-preflight.json"));
      expect(preflightArgs).toContain("--omega-agent");
      expect(preflightArgs).toContain("--force");
      expect(preflightArgs).toContain("--allow-not-due");
      expect(valueAfter(runPreviewArgs, "--run-dir")).toBe(expectedRunDir);
      expect(valueAfter(runPreviewArgs, "--manifest")).toBe(manifestPath);
      expect(runPreviewArgs).toContain("--dry-run");
      expect(runPreviewArgs).not.toContain("--receipt-out");
      expect(runPreviewArgs).not.toContain("--import");
      expect(valueAfter(runArgs, "--run-dir")).toBe(expectedRunDir);
      expect(importArgs[0]).toBe(expectedRunDir);
      expect(valueAfter(runArgs, "--manifest")).toBe(manifestPath);
      expect(valueAfter(importArgs, "--manifest")).toBe(manifestPath);
      expect(runArgs).toContain("--import");
      expect(valueAfter(runArgs, "--evidence-out")).toBe(valueAfter(importArgs, "--out"));
      expect(valueAfter(runArgs, "--feedback-out")).toBe(valueAfter(importArgs, "--feedback-out"));
      expect(valueAfter(importArgs, "--feedback-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.official-failure-feedback.json"));
      expect(valueAfter(attemptFeedbackArgs, "--official-feedback")).toBe(valueAfter(importArgs, "--feedback-out"));
      expect(valueAfter(attemptFeedbackArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.attempt-feedback.json"));
      expect(valueAfter(scoreLoopArgs, "--official-evidence")).toBe(valueAfter(importArgs, "--out"));
      expect(valueAfter(scoreLoopArgs, "--official-feedback")).toBe(valueAfter(importArgs, "--feedback-out"));
      expect(valueAfter(scoreLoopArgs, "--attempt-feedback")).toBe(valueAfter(attemptFeedbackArgs, "--out"));
      expect(valueAfter(scoreLoopArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop.json"));
      expect(top5PriorityPlanArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(top5PriorityPlanArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.top5-priority-plan.json"));
      expect(top5PriorityPlanArgs).toContain("--json");
      expect(scoreLadderPlanArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(scoreLadderPlanArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-ladder.json"));
      expect(scoreLadderRunChainArgs[0]).toBe(valueAfter(scoreLadderPlanArgs, "--out"));
      expect(valueAfter(scoreLadderRunChainArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-ladder-run-chain.receipt.json"));
      expect(scoreLadderRunChainArgs).toContain("--execute");
      expect(scoreLadderCycleRunArgs[0]).toBe(valueAfter(scoreLadderPlanArgs, "--out"));
      expect(valueAfter(scoreLadderCycleRunArgs, "--chain-receipt-out")).toBe(valueAfter(scoreLadderRunChainArgs, "--out"));
      expect(valueAfter(scoreLadderCycleRunArgs, "--next-ladder-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.next-score-ladder.json"));
      expect(valueAfter(scoreLadderCycleRunArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-ladder-cycle-run.receipt.json"));
      expect(scoreLadderCycleRunArgs).toContain("--execute");
      expect(scoreLadderCycleRunArgs).toContain("--json");
      expect(scoreLoopNextArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(scoreLoopNextArgs).toContain("--check");
      expect(scoreLoopNextArgs).toContain("--json");
      expect(scoreLoopRunNextArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(scoreLoopRunNextArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-run-next.receipt.json"));
      expect(scoreLoopRunNextArgs).toContain("--execute");
      expect(scoreLoopRunNextArgs).toContain("--json");
      expect(scoreLoopRunChainArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(scoreLoopRunChainArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-run-chain.receipt.json"));
      expect(scoreLoopRunChainArgs).toContain("--execute");
      expect(scoreLoopRunChainArgs).toContain("--json");
      expect(scoreLoopCycleArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(scoreLoopCycleArgs, "--chain-receipt-out")).toBe(valueAfter(scoreLoopRunChainArgs, "--out"));
      expect(valueAfter(scoreLoopCycleArgs, "--next-score-loop-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-score-loop.json"));
      expect(valueAfter(scoreLoopCycleArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-cycle.json"));
      expect(scoreLoopCycleArgs).toContain("--execute");
      expect(scoreLoopCycleArgs).toContain("--json");
      expect(scoreLoopCycleRunArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(scoreLoopCycleRunArgs, "--chain-receipt-out")).toBe(valueAfter(scoreLoopRunChainArgs, "--out"));
      expect(valueAfter(scoreLoopCycleRunArgs, "--next-score-loop-out")).toBe(valueAfter(scoreLoopCycleArgs, "--next-score-loop-out"));
      expect(valueAfter(scoreLoopCycleRunArgs, "--cycle-plan-out")).toBe(valueAfter(scoreLoopCycleArgs, "--out"));
      expect(valueAfter(scoreLoopCycleRunArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-cycle-run.receipt.json"));
      expect(scoreLoopCycleRunArgs).toContain("--execute");
      expect(scoreLoopCycleRunArgs).toContain("--json");
      expect(scoreLoopDispatchArgs[0]).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(scoreLoopDispatchArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-dispatch.json"));
      expect(valueAfter(scoreLoopDispatchArgs, "--plan-id")).toBe("strict-bench-dashboard-score-loop-dispatch");
      expect(valueAfter(scoreLoopDispatchArgs, "--session-id")).toBe("strict-bench-dashboard-score-loop-repair-queue");
      expect(valueAfter(scoreLoopDispatchArgs, "--mailbox-store")).toBe(path.join(tmp, ".omega", "agent-mailboxes.json"));
      expect(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store")).toBe(path.join(tmp, ".omega", "delegated-work.json"));
      expect(valuesAfter(scoreLoopDispatchArgs, "--worker")).toEqual([
        "agent:tbench-repair-a",
        "agent:tbench-repair-b",
        "agent:tbench-repair-c"
      ]);
      expect(valueAfter(scoreLoopDispatchArgs, "--team-optimization-memory")).toBeUndefined();
      expect(valueAfter(scoreLoopDispatchWithMemoryArgs, "--team-optimization-memory")).toBe("latest");
      expect(valueAfter(scoreLoopDispatchWithMemoryArgs, "--memory-store")).toBe(path.join(tmp, ".omega", "memory.json"));
      expect(valueAfter(scoreLoopDispatchWithMemoryArgs, "--plan-id")).toBe(valueAfter(scoreLoopDispatchArgs, "--plan-id"));
      expect(valueAfter(scoreLoopDispatchWithMemoryArgs, "--session-id")).toBe(`${valueAfter(scoreLoopDispatchArgs, "--session-id")}-with-team-memory`);
      expect(valueAfter(scoreLoopDispatchWithMemoryArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-dispatch.with-team-memory.json"));
      expect(valuesAfter(scoreLoopDispatchWithMemoryArgs, "--worker")).toEqual(valuesAfter(scoreLoopDispatchArgs, "--worker"));
      expect(repairQueueDispatchArgs[0]).toBe(valueAfter(scoreLoopDispatchArgs, "--out"));
      expect(valueAfter(repairQueueDispatchArgs, "--mailbox-store")).toBe(valueAfter(scoreLoopDispatchArgs, "--mailbox-store"));
      expect(valueAfter(repairQueueDispatchArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(repairQueueDispatchArgs, "--record-id")).toBe("strict-bench-dashboard-score-loop-dispatch-plan-record");
      expect(valueAfter(repairQueueDispatchArgs, "--team-optimization-memory")).toBeUndefined();
      expect(repairQueueDispatchWithMemoryArgs[0]).toBe(valueAfter(scoreLoopDispatchWithMemoryArgs, "--out"));
      expect(valueAfter(repairQueueDispatchWithMemoryArgs, "--session-id")).toBe(valueAfter(scoreLoopDispatchWithMemoryArgs, "--session-id"));
      expect(valueAfter(repairQueueDispatchWithMemoryArgs, "--record-id")).toBe("strict-bench-dashboard-score-loop-dispatch-plan-record-with-team-memory");
      expect(valueAfter(repairQueueDispatchWithMemoryArgs, "--team-optimization-memory")).toBe("latest");
      expect(valueAfter(repairQueueDispatchWithMemoryArgs, "--memory-store")).toBe(path.join(tmp, ".omega", "memory.json"));
      expect(workerPoolArgs[0]).toBe(valueAfter(scoreLoopDispatchArgs, "--session-id"));
      expect(valueAfter(workerPoolArgs, "--mailbox-store")).toBe(valueAfter(scoreLoopDispatchArgs, "--mailbox-store"));
      expect(valueAfter(workerPoolArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(workerPoolArgs, "--plan-id")).toBe(valueAfter(scoreLoopDispatchArgs, "--plan-id"));
      expect(valueAfter(workerPoolArgs, "--pool-id")).toBe("strict-bench-dashboard-score-loop-worker-pool");
      expect(valueAfter(workerPoolArgs, "--receipt-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-receipt");
      expect(valueAfter(workerPoolArgs, "--record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-record");
      expect(workerPoolArgs).toContain("--parallel");
      expect(workerPoolArgs).toContain("--retry-failed");
      expect(valueAfter(workerPoolArgs, "--max-retries")).toBe("1");
      expect(workerPoolEvalArgs[0]).toBe("strict-bench-dashboard-score-loop-worker-pool-record");
      expect(valueAfter(workerPoolEvalArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(workerPoolEvalArgs, "--eval-record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval");
      expect(valueAfter(workerPoolEvalArgs, "--minimum-score")).toBe("1");
      expect(valueAfter(workerPoolEvalArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-worker-pool.eval.json"));
      expect(workerPoolEvalArgs).toContain("--check");
      expect(workerPoolWithMemoryArgs[0]).toBe(valueAfter(scoreLoopDispatchWithMemoryArgs, "--session-id"));
      expect(valueAfter(workerPoolWithMemoryArgs, "--mailbox-store")).toBe(valueAfter(scoreLoopDispatchArgs, "--mailbox-store"));
      expect(valueAfter(workerPoolWithMemoryArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(workerPoolWithMemoryArgs, "--memory-store")).toBe(path.join(tmp, ".omega", "memory.json"));
      expect(valueAfter(workerPoolWithMemoryArgs, "--team-optimization-memory")).toBe("latest");
      expect(valueAfter(workerPoolWithMemoryArgs, "--pool-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-with-team-memory");
      expect(valueAfter(workerPoolWithMemoryArgs, "--receipt-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-receipt-with-team-memory");
      expect(valueAfter(workerPoolWithMemoryArgs, "--record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-record-with-team-memory");
      expect(workerPoolWithMemoryArgs).toContain("--parallel");
      expect(workerPoolWithMemoryArgs).toContain("--retry-failed");
      expect(valueAfter(workerPoolWithMemoryArgs, "--max-retries")).toBe("1");
      expect(workerPoolWithMemoryEvalArgs[0]).toBe("strict-bench-dashboard-score-loop-worker-pool-record-with-team-memory");
      expect(valueAfter(workerPoolWithMemoryEvalArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(workerPoolWithMemoryEvalArgs, "--eval-record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
      expect(valueAfter(workerPoolWithMemoryEvalArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-worker-pool.eval.with-team-memory.json"));
      expect(valueAfter(workerPoolWithMemoryCompareArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(workerPoolWithMemoryCompareArgs, "--baseline")).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval");
      expect(valueAfter(workerPoolWithMemoryCompareArgs, "--candidate")).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
      expect(valueAfter(workerPoolWithMemoryCompareArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-worker-pool.eval.compare.with-team-memory.json"));
      expect(workerPoolWithMemoryCompareArgs).toContain("--check");
      expect(workerPoolWithMemoryCompareArgs).toContain("--require-improvement");
      expect(valueAfter(workerPoolOptimizeArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(workerPoolOptimizeArgs, "--eval-record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval");
      expect(valueAfter(workerPoolOptimizeArgs, "--profile-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization");
      expect(valueAfter(workerPoolOptimizeArgs, "--profile-record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-record");
      expect(teamOptimizationMemoryArgs[0]).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-record");
      expect(valueAfter(teamOptimizationMemoryArgs, "--store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(teamOptimizationMemoryArgs, "--memory-store")).toBe(path.join(tmp, ".omega", "memory.json"));
      expect(valueAfter(teamOptimizationMemoryArgs, "--agent-id")).toBe("agent:terminal-bench-score-loop");
      expect(valueAfter(workerPoolWithMemoryOptimizeArgs, "--eval-record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
      expect(valueAfter(workerPoolWithMemoryOptimizeArgs, "--profile-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-with-team-memory");
      expect(valueAfter(workerPoolWithMemoryOptimizeArgs, "--profile-record-id")).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
      expect(teamOptimizationMemoryWithMemoryArgs[0]).toBe("strict-bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
      expect(valueAfter(teamOptimizationMemoryWithMemoryArgs, "--memory-store")).toBe(path.join(tmp, ".omega", "memory.json"));
      expect(valueAfter(teamOptimizationMemoryWithMemoryArgs, "--promotion-compare")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-worker-pool.eval.compare.with-team-memory.json"));
      expect(repairQueueRunChainArgs[0]).toBe(valueAfter(scoreLoopDispatchArgs, "--out"));
      expect(valueAfter(repairQueueRunChainArgs, "--score-loop")).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(repairQueueRunChainArgs, "--mailbox-store")).toBe(valueAfter(scoreLoopDispatchArgs, "--mailbox-store"));
      expect(valueAfter(repairQueueRunChainArgs, "--delegated-work-store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(repairQueueRunChainArgs, "--memory-store")).toBe(path.join(tmp, ".omega", "memory.json"));
      expect(valueAfter(repairQueueRunChainArgs, "--model")).toBe("futureagi/omega-terminal");
      expect(valueAfter(repairQueueRunChainArgs, "--api-key-env")).toBe("OMEGA_MODEL_API_KEY");
      expect(valueAfter(repairQueueRunChainArgs, "--sandbox-root")).toBe(tmp);
      expect(valueAfter(repairQueueRunChainArgs, "--worker-pool-eval-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-worker-pool.eval.json"));
      expect(repairQueueRunChainArgs).toContain("--include-learned-policy");
      expect(repairQueueRunChainArgs).toContain("--execute");
      expect(valueAfter(repairQueueRunChainArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-repair-chain.receipt.json"));
      expect(valueAfter(repairQueueRunCycleArgs, "--repair-chain-receipt")).toBe(valueAfter(repairQueueRunChainArgs, "--out"));
      expect(valueAfter(repairQueueRunCycleArgs, "--score-loop")).toBe(valueAfter(scoreLoopArgs, "--out"));
      expect(valueAfter(repairQueueRunCycleArgs, "--delegated-work-store")).toBe(valueAfter(scoreLoopDispatchArgs, "--delegated-work-store"));
      expect(valueAfter(repairQueueRunCycleArgs, "--next-score-loop-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-score-loop.json"));
      expect(valueAfter(repairQueueRunCycleArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.score-loop-repair-cycle-run.receipt.json"));
      expect(repairQueueRunCycleArgs).toContain("--execute");
      expect(repairQueueRunCycleArgs).toContain("--json");
      expect(valueAfter(feedbackPlanArgs, "--omega-attempt-feedback")).toBe(valueAfter(attemptFeedbackArgs, "--out"));
      expect(valueAfter(feedbackPlanArgs, "--run-id")).toBe("strict bench dashboard.feedback-run");
      expect(valueAfter(feedbackPlanArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-manifest.json"));
      await writeFile(valueAfter(attemptFeedbackArgs, "--out")!, `${JSON.stringify({
        protocol: "omega-terminal-bench-attempt-strategy-feedback/v0",
        feedbackId: "strict-bench-dashboard-attempt-feedback",
        fingerprint: "strict-bench-dashboard-attempt-feedback",
        createdAt: "2026-06-06T00:00:00.000Z",
        recommendedStrategyIds: ["test-first", "adversarial-verifier"],
        metrics: {},
        findings: [],
        sourceOfficialFailureFeedbackIds: [],
        sourceRepairRunIds: [],
        sourcePatchCaptureIds: [],
        sourcePatchPolicyEvalIds: [],
        summary: "test first"
      }, null, 2)}\n`, "utf8");
      writes.length = 0;
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
      try {
        await expect(benchOfficialPlanCommand(feedbackPlanArgs)).resolves.toBe(0);
      } finally {
        process.stdout.write = originalWrite;
      }
      const feedbackManifestPath = valueAfter(feedbackPlanArgs, "--out");
      const feedbackManifest = JSON.parse(await readFile(feedbackManifestPath!, "utf8")) as any;
      expect(feedbackManifest).toMatchObject({
        runner: "harbor",
        model: "futureagi/omega-terminal",
        outputPath: path.join(tmp, ".omega"),
        runId: "strict bench dashboard.feedback-run",
        jobName: "strict bench dashboard.feedback-run"
      });
      expect(feedbackManifest.agentKwargs).toEqual(expect.arrayContaining(expectedBridgeControlAgentKwargs));
      expect(valuesAfter(feedbackPlanArgs, "--agent-kwarg")).toEqual(expect.arrayContaining(expectedBridgeControlAgentKwargs));
      expect(valuesAfter(feedbackPreflightArgs, "--agent-kwarg")).toEqual(expect.arrayContaining(expectedBridgeControlAgentKwargs));
      const expectedFeedbackRunDir = path.resolve(feedbackManifest.outputPath, feedbackManifest.jobName ?? feedbackManifest.runId);
      expect(valueAfter(feedbackPreflightArgs, "--run-id")).toBe(feedbackManifest.runId);
      expect(valueAfter(feedbackPreflightArgs, "--output-dir")).toBe(feedbackManifest.outputPath);
      expect(valueAfter(feedbackPreflightArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-official-preflight.json"));
      expect(feedbackPreflightArgs).toContain("--omega-agent");
      expect(feedbackPreflightArgs).toContain("--force");
      expect(feedbackPreflightArgs).toContain("--allow-not-due");
      expect(valueAfter(feedbackRunPreviewArgs, "--manifest")).toBe(feedbackManifestPath);
      expect(valueAfter(feedbackRunPreviewArgs, "--run-dir")).toBe(expectedFeedbackRunDir);
      expect(feedbackRunPreviewArgs).toContain("--dry-run");
      expect(feedbackRunPreviewArgs).not.toContain("--import");
      expect(valueAfter(feedbackRunArgs, "--manifest")).toBe(feedbackManifestPath);
      expect(valueAfter(feedbackRunArgs, "--run-dir")).toBe(expectedFeedbackRunDir);
      expect(valueAfter(feedbackRunArgs, "--receipt-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-official-run-receipt.json"));
      expect(feedbackImportArgs[0]).toBe(expectedFeedbackRunDir);
      expect(valueAfter(feedbackImportArgs, "--manifest")).toBe(feedbackManifestPath);
      expect(valueAfter(feedbackImportArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-official-evidence.json"));
      expect(valueAfter(feedbackImportArgs, "--feedback-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-official-failure-feedback.json"));
      expect(feedbackRunArgs).toContain("--import");
      expect(valueAfter(feedbackRunArgs, "--evidence-out")).toBe(valueAfter(feedbackImportArgs, "--out"));
      expect(valueAfter(feedbackRunArgs, "--feedback-out")).toBe(valueAfter(feedbackImportArgs, "--feedback-out"));
      expect(feedbackGateArgs[0]).toBe(valueAfter(feedbackImportArgs, "--out"));
      expect(valueAfter(feedbackGateArgs, "--preset")).toBe("leaderboard-top5");
      expect(valueAfter(feedbackGateArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-official-gate.json"));
      expect(feedbackGateArgs).toContain("--require-bridge-verification");
      expect(feedbackGateArgs).toContain("--require-bridge-executed-command");
      expect(valueAfter(feedbackDashboardArgs, "--official-evidence")).toBe(valueAfter(feedbackImportArgs, "--out"));
      expect(valueAfter(feedbackDashboardArgs, "--gate-result")).toBe(valueAfter(feedbackGateArgs, "--out"));
      expect(valueAfter(feedbackDashboardArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.feedback-dashboard.json"));
      expect(valueAfter(submissionPackageArgs, "--evidence")).toBe(valueAfter(importArgs, "--out"));
      expect(valueAfter(submissionPackageArgs, "--manifest")).toBe(manifestPath);
      expect(valueAfter(submissionPackageArgs, "--gate-result")).toBe(path.join(tmp, ".omega", "strict bench dashboard.official-gate.json"));
      expect(valueAfter(submissionPackageArgs, "--dashboard")).toBe(path.join(tmp, ".omega", "strict bench dashboard.json"));
      expect(valueAfter(submissionPackageArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.submission-package.json"));
      expect(valueAfter(submissionPackageArgs, "--metadata-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.submission-metadata.yaml"));
      expect(valueAfter(submissionPackageArgs, "--config-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.submission-config.json"));
      expect(valueAfter(submissionPackageArgs, "--materialization-out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.submission-materialization.json"));
      expect(valueAfter(submissionPackageArgs, "--destination-root")).toBe(path.join(tmp, ".omega", "strict bench dashboard.leaderboard-submission"));
      expect(submissionPackageArgs).toContain("--materialize");
      expect(submissionPackageArgs).toContain("--public-required-only");
      expect(valueAfter(submissionTransportArgs, "--package")).toBe(valueAfter(submissionPackageArgs, "--out"));
      expect(valueAfter(submissionTransportArgs, "--materialization")).toBe(valueAfter(submissionPackageArgs, "--materialization-out"));
      expect(valueAfter(submissionTransportArgs, "--repo-path")).toBe(path.join(tmp, ".omega", "strict bench dashboard.leaderboard-repo"));
      expect(valueAfter(submissionTransportArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.submission-transport.json"));
      expect(valueAfter(submissionRemoteArgs, "--package")).toBe(valueAfter(submissionPackageArgs, "--out"));
      expect(valueAfter(submissionRemoteArgs, "--materialization")).toBe(valueAfter(submissionPackageArgs, "--materialization-out"));
      expect(valueAfter(submissionRemoteArgs, "--repository-id")).toBe("harborframework/terminal-bench-2-leaderboard");
      expect(valueAfter(submissionRemoteArgs, "--allow-repository-id")).toBe("harborframework/terminal-bench-2-leaderboard");
      expect(valueAfter(submissionRemoteArgs, "--out")).toBe(path.join(tmp, ".omega", "strict bench dashboard.submission-remote.json"));
      expect(JSON.stringify({ commands, manifest, writes })).not.toContain("secret");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function argsFromOmegaBenchCommand(command: string, subcommand: string): string[] {
  const words = splitCommandWords(command);
  expect(words.slice(0, 3)).toEqual(["omega", "bench", subcommand]);
  return words.slice(3);
}

function argsFromOmegaDelegatedWorkCommand(command: string, subcommand: string): string[] {
  const words = splitCommandWords(command);
  expect(words.slice(0, 3)).toEqual(["omega", "delegated-work", subcommand]);
  return words.slice(3);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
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

function splitCommandWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | "\"" | undefined;
  let inWord = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
        inWord = true;
        continue;
      }
      if (quote === "'" && char === "\\" && command[index + 1] === "'") {
        current += "'";
        index += 1;
        inWord = true;
        continue;
      }
      current += char;
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      inWord = true;
      continue;
    }
    current += char;
    inWord = true;
  }
  if (quote !== undefined) {
    throw new Error(`Unclosed quote in command: ${command}`);
  }
  if (inWord) {
    words.push(current);
  }
  return words;
}
