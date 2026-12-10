import { describe, expect, it } from "vitest";
import {
  codeWorkerPatchIntegrationNextCommands,
  codeWorkerProofPrototypeReadinessNextCommands
} from "./code-worker-prototype-readiness-next-commands.js";

describe("code-worker prototype readiness next commands", () => {
  it("builds local strict prototype-readiness replay commands", () => {
    const next = codeWorkerProofPrototypeReadinessNextCommands({
      baseDir: "/tmp/omega-prototype",
      codeWorkerProofPath: "/tmp/omega-prototype/.omega/code-worker-proof.json",
      proofReleaseEvidencePath: "/tmp/omega-prototype/.omega/code-worker-proof-release-evidence.json",
      prototypeReadinessPath: "/tmp/omega-prototype/.omega/no-ui-prototype-readiness.json",
      storePath: "/tmp/omega-prototype/.omega/delegated-work.json",
      mailboxStorePath: "/tmp/omega-prototype/.omega/agent-mailboxes.json",
      sessionId: "omega-code-worker-continuity",
      proofRecordId: "proof-record",
      proofPassed: false,
      proofSource: "omega-cli:code-worker-proof",
      proofTags: ["code-worker-proof", "code-worker-proof", "prototype"],
      benchmarkDashboardPath: "/tmp/omega-prototype/.omega/bench-dashboard.json",
      benchmarkTop5PriorityPlanPath: "/tmp/omega-prototype/.omega/bench-dashboard.top5-priority-plan.json",
      benchmarkTop5PriorityRunNextReceiptPath: "/tmp/omega-prototype/.omega/bench-dashboard.top5-priority-run-next.receipt.json",
      benchmarkEnvFilePath: "/tmp/omega-prototype/.omega/terminal-bench.env",
      speechProviderArgs: " --speech-provider audio-compatible --speech-api-key-env OMEGA_SPEECH_KEY",
      speechProviderConformancePath: "/tmp/omega-prototype/.omega/speech-provider-conformance.json",
      agentOrchestrationReceiptPath: "/tmp/omega-prototype/.omega/agent-orchestration.receipt.json",
      dispatchRunEvalPath: "/tmp/omega-prototype/.omega/dispatch-run.eval.json",
      workerSupervisorPoolEvalPath: "/tmp/omega-prototype/.omega/worker-pool.eval.json",
      workerRecoveryExecutionPath: "/tmp/omega-prototype/.omega/worker-recovery-execution.json",
      requireNoUiPrototypeReady: true,
      requireReplSession: true,
      requirePatchIntegration: true,
      requirePatchLifecycle: true,
      patchIntegration: {
        capturedPatchRecordRefs: ["omega://delegated-work-artifact-records/patch-record"],
        patchPolicyRecordRefs: ["omega://delegated-work-artifact-records/policy-record"],
        codeReviewRecordRefs: ["omega://delegated-work-artifact-records/review-record"],
        mergeRecordRefs: ["omega://delegated-work-artifact-records/merge-record"],
        restCycleRecordRefs: ["omega://delegated-work-artifact-records/rest-record"],
        patchReleaseGateRecordRefs: ["omega://delegated-work-artifact-records/patch-release-record"]
      },
      requireBenchmarkReady: true,
      requireBenchmarkLeaderboardReady: true,
      benchmarkScoreLadderRunChainReceiptPath: "/tmp/omega-prototype/.omega/bench-score-ladder-run-chain.receipt.json",
      benchmarkScoreLadderCycleRunReceiptPath: "/tmp/omega-prototype/.omega/bench-score-ladder-cycle-run.receipt.json",
      benchmarkScoreLoopRunNextReceiptPath: "/tmp/omega-prototype/.omega/bench-score-loop-run-next.receipt.json",
      benchmarkScoreLoopRunChainReceiptPath: "/tmp/omega-prototype/.omega/bench-score-loop-run-chain.receipt.json",
      benchmarkScoreLoopRepairChainReceiptPath: "/tmp/omega-prototype/.omega/bench-score-loop-repair-chain.receipt.json",
      benchmarkScoreLoopRepairCycleRunReceiptPath: "/tmp/omega-prototype/.omega/bench-score-loop-repair-cycle-run.receipt.json",
      benchmarkScoreLoopRepairCycleCompareReceiptPath: "/tmp/omega-prototype/.omega/bench-score-loop-repair-cycle-compare.receipt.json",
      benchmarkScoreLoopCycleRunReceiptPath: "/tmp/omega-prototype/.omega/bench-score-loop-cycle-run.receipt.json",
      requireRealtimeSpeech: true,
      requireSpeechProviderConformanceReady: true,
      requireAgentOrchestrationReady: true,
      requireDispatchRunEvalReady: true,
      requireWorkerSupervisorPoolEvalReady: true,
      requireWorkerRecoveryExecutionReady: true,
      releaseServerUrl: "http://release.local",
      releaseServerApiKeyEnv: "OMEGA_RELEASE_KEY"
    }) as any;

    expect(next.codeWorkerProofCommand).toContain("--proof-record-id proof-record-retry");
    expect(next.codeWorkerProofCommand).toContain("--proof-tag code-worker-proof --proof-tag prototype");
    expect(next.prototypeReadinessCommand).toContain("--require-code-worker-repl-session-ready");
    expect(next.prototypeReadinessCommand).toContain("--require-code-worker-patch-integration-ready");
    expect(next.prototypeReadinessCommand).toContain("--require-code-worker-patch-lifecycle-ready");
    expect(next.prototypeReadinessCommand).toContain("--require-benchmark-leaderboard-ready");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-top5-priority-plan /tmp/omega-prototype/.omega/bench-dashboard.top5-priority-plan.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-top5-priority-run-next-receipt /tmp/omega-prototype/.omega/bench-dashboard.top5-priority-run-next.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-top5-priority-plan /tmp/omega-prototype/.omega/bench-dashboard.top5-priority-plan.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-top5-priority-run-next-receipt /tmp/omega-prototype/.omega/bench-dashboard.top5-priority-run-next.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-ladder-run-chain-receipt /tmp/omega-prototype/.omega/bench-score-ladder-run-chain.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-ladder-cycle-run-receipt /tmp/omega-prototype/.omega/bench-score-ladder-cycle-run.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-loop-run-next-receipt /tmp/omega-prototype/.omega/bench-score-loop-run-next.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-loop-run-chain-receipt /tmp/omega-prototype/.omega/bench-score-loop-run-chain.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-loop-repair-chain-receipt /tmp/omega-prototype/.omega/bench-score-loop-repair-chain.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-loop-repair-cycle-run-receipt /tmp/omega-prototype/.omega/bench-score-loop-repair-cycle-run.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-loop-repair-cycle-compare-receipt /tmp/omega-prototype/.omega/bench-score-loop-repair-cycle-compare.receipt.json");
    expect(next.codeWorkerProofCommand).toContain("--benchmark-score-loop-cycle-run-receipt /tmp/omega-prototype/.omega/bench-score-loop-cycle-run.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-ladder-run-chain-receipt /tmp/omega-prototype/.omega/bench-score-ladder-run-chain.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-ladder-cycle-run-receipt /tmp/omega-prototype/.omega/bench-score-ladder-cycle-run.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-loop-run-next-receipt /tmp/omega-prototype/.omega/bench-score-loop-run-next.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-loop-run-chain-receipt /tmp/omega-prototype/.omega/bench-score-loop-run-chain.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-chain-receipt /tmp/omega-prototype/.omega/bench-score-loop-repair-chain.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-cycle-run-receipt /tmp/omega-prototype/.omega/bench-score-loop-repair-cycle-run.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-loop-repair-cycle-compare-receipt /tmp/omega-prototype/.omega/bench-score-loop-repair-cycle-compare.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--benchmark-score-loop-cycle-run-receipt /tmp/omega-prototype/.omega/bench-score-loop-cycle-run.receipt.json");
    expect(next.prototypeReadinessCommand).toContain("--require-speech-provider-conformance-ready");
    expect(next.patchIntegrationWorkerCommand).toContain("--patch-record-id patch-record");
    expect(next.patchPolicyEvalCommand).toContain("patch-policy-eval patch-record");
    expect(next.codeReviewCommand).toContain("--review-record-id review-record");
    expect(next.mergeReconciliationCommand).toContain("--merge-record-id merge-record");
    expect(next.restCycleConsolidationCommand).toContain("--rest-record-id rest-record");
    expect(next.patchReleaseGateCommand).toContain("--record-id patch-release-record");
    expect(next.benchmarkRepairQueueWorkerPoolRecordId).toBe("bench-dashboard-score-loop-worker-pool-record");
    expect(next.benchmarkOfficialPreflightCommand).toContain("omega bench schedule-preflight");
    expect(next.benchmarkOfficialPreflightCommand).toContain("--omega-agent");
    expect(next.benchmarkOfficialPreflightCommand).toContain("bench-dashboard.official-preflight.json");
    expect(next.benchmarkOfficialPreflightCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkOfficialRunPreviewCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkOfficialRunCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkScoreLoopCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.workerSupervisorPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
    expect(next.workerSupervisorPoolEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
    expect(next.workerSupervisorPoolEvalCommand).toContain("--store /tmp/omega-prototype/.omega/delegated-work.json");
    expect(next.workerSupervisorPoolEvalCommand).not.toContain("<workerPoolRecordId>");
    expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--parallel");
    expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--retry-failed");
    expect(next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("omega delegated-work worker-pool-optimize");
    expect(next.benchmarkRepairQueueWorkerPoolOptimizeCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval");
    expect(next.benchmarkRepairQueueTeamOptimizationMemoryCommand).toContain("omega delegated-work team-optimization-memory bench-dashboard-score-loop-worker-pool-team-optimization-record");
    expect(next.benchmarkScoreLoopDispatchCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkScoreLadderPlanCommand).toContain("omega bench score-ladder-plan");
    expect(next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-loop.json");
    expect(next.benchmarkScoreLadderPlanCommand).toContain("bench-dashboard.score-ladder.json");
    expect(next.benchmarkScoreLadderPlanCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkTop5PriorityPlanCommand).toContain("omega bench top5-priority-plan");
    expect(next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.score-loop.json");
    expect(next.benchmarkTop5PriorityPlanCommand).toContain("bench-dashboard.top5-priority-plan.json");
    expect(next.benchmarkTop5PriorityPlanCommand).not.toContain("--runner-env-file");
    expect(next.benchmarkTop5PriorityRunNextCommand).toContain("omega bench top5-priority-run-next");
    expect(next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-plan.json");
    expect(next.benchmarkTop5PriorityRunNextCommand).toContain("bench-dashboard.top5-priority-run-next.receipt.json");
    expect(next.benchmarkTop5PriorityRunNextCommand).toContain("--execute");
    expect(next.benchmarkScoreLadderRunChainCommand).toContain("omega bench score-ladder-run-chain");
    expect(next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder.json");
    expect(next.benchmarkScoreLadderRunChainCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
    expect(next.benchmarkScoreLadderRunChainCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkScoreLadderCycleRunCommand).toContain("omega bench score-ladder-cycle-run");
    expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder.json");
    expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-run-chain.receipt.json");
    expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.next-score-ladder.json");
    expect(next.benchmarkScoreLadderCycleRunCommand).toContain("bench-dashboard.score-ladder-cycle-run.receipt.json");
    expect(next.benchmarkScoreLadderCycleRunCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
    expect(next.benchmarkScoreLoopDispatchWithTeamMemoryCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkRepairQueueDispatchWithTeamMemoryCommand).toContain("bench-dashboard.score-loop-dispatch.with-team-memory.json");
    expect(next.benchmarkRepairQueueWorkerPoolCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkRepairQueueWorkerPoolEvalCommand).toContain("omega delegated-work worker-pool-eval bench-dashboard-score-loop-worker-pool-record");
    expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--team-optimization-memory latest");
    expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand).toContain("--record-id bench-dashboard-score-loop-worker-pool-record-with-team-memory");
    expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand).toContain("--eval-record-id bench-dashboard-score-loop-worker-pool-record-eval-with-team-memory");
    expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("omega delegated-work worker-pool-eval-compare");
    expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand).toContain("--require-improvement");
    expect(next.benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand).toContain("--tag learned-worker-pool");
    expect(next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("bench-dashboard-score-loop-worker-pool-team-optimization-record-with-team-memory");
    expect(next.benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand).toContain("--promotion-compare");
    expect(next.benchmarkRepairQueueRunChainCommand).toContain("omega bench score-loop-repair-chain");
    expect(next.benchmarkRepairQueueRunChainCommand).toContain("bench-dashboard.score-loop-dispatch.json");
    expect(next.benchmarkRepairQueueRunChainCommand).toContain("bench-dashboard.score-loop-repair-chain.receipt.json");
    expect(next.benchmarkRepairQueueRunChainCommand).toContain("bench-dashboard.score-loop-worker-pool.eval.json");
    expect(next.benchmarkRepairQueueRunChainCommand).toContain("--include-learned-policy");
    expect(next.benchmarkRepairQueueRunChainCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkRepairQueueRunCycleCommand).toContain("omega bench score-loop-repair-cycle-run");
    expect(next.benchmarkRepairQueueRunCycleCommand).toContain("bench-dashboard.score-loop-repair-chain.receipt.json");
    expect(next.benchmarkRepairQueueRunCycleCommand).toContain("bench-dashboard.feedback-score-loop.json");
    expect(next.benchmarkRepairQueueRunCycleCommand).toContain("bench-dashboard.score-loop-repair-cycle-run.receipt.json");
    expect(next.benchmarkRepairQueueRunCycleCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkRepairQueueRunCompareCommand).toContain("omega bench score-loop-repair-cycle-compare");
    expect(next.benchmarkRepairQueueRunCompareCommand).toContain("bench-dashboard.score-loop-repair-cycle-run.receipt.json");
    expect(next.benchmarkRepairQueueRunCompareCommand).toContain("bench-dashboard.score-loop.json");
    expect(next.benchmarkRepairQueueRunCompareCommand).toContain("bench-dashboard.feedback-score-loop.json");
    expect(next.benchmarkRepairQueueRunCompareCommand).toContain("bench-dashboard.score-loop-repair-cycle-compare.receipt.json");
    expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("omega bench schedule-preflight");
    expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("bench-dashboard.feedback-official-preflight.json");
    expect(next.benchmarkOfficialPreflightWithAttemptFeedbackCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkOfficialRunWithAttemptFeedbackCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkScoreLoopRunChainCommand).toContain("omega bench score-loop-run-chain");
    expect(next.benchmarkScoreLoopRunChainCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
    expect(next.benchmarkScoreLoopRunChainCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkScoreLoopCycleCommand).toContain("omega bench score-loop-cycle");
    expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop.json");
    expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
    expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.feedback-score-loop.json");
    expect(next.benchmarkScoreLoopCycleCommand).toContain("bench-dashboard.score-loop-cycle.json");
    expect(next.benchmarkScoreLoopCycleCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkScoreLoopCycleRunCommand).toContain("omega bench score-loop-cycle-run");
    expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop.json");
    expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-run-chain.receipt.json");
    expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.feedback-score-loop.json");
    expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle.json");
    expect(next.benchmarkScoreLoopCycleRunCommand).toContain("bench-dashboard.score-loop-cycle-run.receipt.json");
    expect(next.benchmarkScoreLoopCycleRunCommand).toContain("--runner-env-file /tmp/omega-prototype/.omega/terminal-bench.env");
    expect(next.benchmarkSubmissionPackageCommand).toContain("omega bench submission-package");
    expect(next.benchmarkSubmissionPackageCommand).toContain("bench-dashboard.submission-package.json");
    expect(next.benchmarkSubmissionPackageCommand).toContain("bench-dashboard.submission-materialization.json");
    expect(next.benchmarkSubmissionPackageCommand).toContain("--materialize");
    expect(next.benchmarkSubmissionPackageCommand).toContain("--public-required-only");
    expect(next.benchmarkSubmissionTransportCommand).toContain("omega bench submission-transport");
    expect(next.benchmarkSubmissionTransportCommand).toContain("bench-dashboard.submission-package.json");
    expect(next.benchmarkSubmissionTransportCommand).toContain("bench-dashboard.submission-materialization.json");
    expect(next.benchmarkSubmissionTransportCommand).toContain("bench-dashboard.submission-transport.json");
    expect(next.benchmarkSubmissionRemoteCommand).toContain("omega bench submission-remote");
    expect(next.benchmarkSubmissionRemoteCommand).toContain("bench-dashboard.submission-package.json");
    expect(next.benchmarkSubmissionRemoteCommand).toContain("bench-dashboard.submission-materialization.json");
    expect(next.benchmarkSubmissionRemoteCommand).toContain("bench-dashboard.submission-remote.json");
    expect(next.artifactProducerPlan).toMatchObject({
      protocol: "omega-no-ui-artifact-producer-plan/v0",
      requiredCount: expect.any(Number)
    });
    expect(next.artifactProducerPlan.required).toEqual(expect.arrayContaining([
      expect.objectContaining({
        gateId: "benchmark_score_ladder_cycle_run_receipt",
        commandKey: "benchmarkScoreLadderCycleRunCommand",
        command: expect.stringContaining("omega bench score-ladder-cycle-run")
      })
    ]));
    expect(next.artifactProducerPlan.required.map((entry: any) => entry.commandKey)).toEqual(expect.arrayContaining([
      "replSessionCommand",
      "patchIntegrationWorkerCommand",
      "benchmarkOfficialPreflightCommand",
      "benchmarkOfficialGateCommand",
      "benchmarkTop5PriorityPlanCommand",
      "benchmarkTop5PriorityRunNextCommand",
      "benchmarkScoreLadderPlanCommand",
      "benchmarkScoreLadderRunChainCommand",
      "benchmarkScoreLadderCycleRunCommand",
      "benchmarkScoreLoopNextCommand",
      "benchmarkScoreLoopRunNextCommand",
      "benchmarkScoreLoopRunChainCommand",
      "benchmarkRepairQueueRunChainCommand",
      "benchmarkRepairQueueRunCycleCommand",
      "benchmarkRepairQueueRunCompareCommand",
      "benchmarkScoreLoopCycleCommand",
      "benchmarkScoreLoopCycleRunCommand",
      "speechProviderConformanceCommand",
      "workerRecoveryExecutionCommand"
    ]));
    const requiredCommandKeys = next.artifactProducerPlan.required.map((entry: any) => entry.commandKey);
    expect(requiredCommandKeys.indexOf("benchmarkTop5PriorityPlanCommand")).toBeGreaterThan(requiredCommandKeys.indexOf("benchmarkScoreLoopCommand"));
    expect(requiredCommandKeys.indexOf("benchmarkTop5PriorityRunNextCommand")).toBeGreaterThan(requiredCommandKeys.indexOf("benchmarkTop5PriorityPlanCommand"));
    expect(requiredCommandKeys.indexOf("benchmarkScoreLadderPlanCommand")).toBeGreaterThan(requiredCommandKeys.indexOf("benchmarkTop5PriorityRunNextCommand"));
    expect(requiredCommandKeys.indexOf("benchmarkRepairQueueRunCycleCommand")).toBeGreaterThan(requiredCommandKeys.indexOf("benchmarkRepairQueueRunChainCommand"));
    expect(requiredCommandKeys.indexOf("benchmarkRepairQueueRunCompareCommand")).toBeGreaterThan(requiredCommandKeys.indexOf("benchmarkRepairQueueRunCycleCommand"));
    expect(next.artifactProducerPlan.optional).toEqual(expect.arrayContaining([
      expect.objectContaining({
        commandKey: "benchmarkScoreLoopDispatchWithTeamMemoryCommand",
        branch: {
          type: "score-loop-decision",
          action: "repair",
          selectedBy: "omega bench score-loop-next"
        }
      }),
      expect.objectContaining({
        commandKey: "benchmarkOfficialPreflightWithAttemptFeedbackCommand",
        branch: {
          type: "score-loop-decision",
          action: "rerun-feedback",
          selectedBy: "omega bench score-loop-next"
        }
      }),
      expect.objectContaining({
        commandKey: "benchmarkSubmissionPackageCommand",
        branch: {
          type: "score-loop-decision",
          action: "submission-dry-run",
          selectedBy: "omega bench score-loop-next"
        }
      }),
      expect.objectContaining({
        commandKey: "benchmarkSubmissionTransportCommand",
        branch: {
          type: "score-loop-decision",
          action: "submission-dry-run",
          selectedBy: "omega bench score-loop-next"
        }
      }),
      expect.objectContaining({
        commandKey: "benchmarkSubmissionRemoteCommand",
        branch: {
          type: "score-loop-decision",
          action: "submission-dry-run",
          selectedBy: "omega bench score-loop-next"
        }
      })
    ]));
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkScoreLoopDispatchWithTeamMemoryCommand")?.summary).toBe(
      "Repair-branch command: create the candidate-policy Terminal-Bench repair queue in an isolated mailbox session."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkRepairQueueDispatchWithTeamMemoryCommand")?.summary).toBe(
      "Repair-branch command: dispatch the candidate-policy repair queue without contaminating the baseline mailbox session."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkRepairQueueTeamOptimizationMemoryCommand")?.summary).toBe(
      "Repair-branch command: materialize the candidate Terminal-Bench team policy into dispatch memory."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkRepairQueueWorkerPoolWithTeamMemoryCommand")?.summary).toBe(
      "Repair-branch command: rerun the Terminal-Bench repair worker pool with candidate team memory in an isolated session."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkRepairQueueWorkerPoolWithTeamMemoryEvalCommand")?.summary).toBe(
      "Repair-branch command: score the candidate-policy Terminal-Bench repair worker pool as a separate candidate."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkRepairQueueWorkerPoolWithTeamMemoryCompareCommand")?.summary).toBe(
      "Repair-branch command: compare candidate-policy repair evidence against the baseline and require improvement."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkRepairQueueWorkerPoolWithTeamMemoryOptimizeCommand")?.summary).toBe(
      "Repair-branch command: convert comparison-passing candidate-policy evidence into the next team optimization profile."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkRepairQueueTeamOptimizationMemoryWithTeamMemoryCommand")?.summary).toBe(
      "Repair-branch command: promote candidate Terminal-Bench team memory only after the worker-pool comparison improves."
    );
    expect(next.artifactProducerPlan.optional.find((entry: any) => entry.commandKey === "benchmarkOfficialPlanWithAttemptFeedbackCommand")?.summary).toBe(
      "Rerun-feedback branch command: regenerate an official benchmark manifest with candidate attempt strategies."
    );
    expect(JSON.stringify(next)).not.toContain("omega-secret-env-file-value");
  });

  it("builds hosted prototype-readiness commands with auth env handles but no literal secrets", () => {
    const next = codeWorkerProofPrototypeReadinessNextCommands({
      baseDir: "/tmp/omega-hosted",
      codeWorkerProofPath: "/tmp/omega-hosted/.omega/code-worker-proof.json",
      proofReleaseEvidencePath: "/tmp/omega-hosted/.omega/code-worker-proof-release-evidence.json",
      prototypeReadinessPath: "/tmp/omega-hosted/.omega/no-ui-prototype-readiness.json",
      storePath: "/tmp/omega-hosted/.omega/delegated-work.json",
      mailboxStorePath: "/tmp/omega-hosted/.omega/agent-mailboxes.json",
      sessionId: "hosted-session",
      proofServerUrl: "http://127.0.0.1:8787",
      proofServerApiKeyEnv: "OMEGA_SERVER_KEY",
      requireNoUiPrototypeReady: false,
      requireReplSession: false,
      requirePatchIntegration: true,
      requirePatchLifecycle: false,
      requireBenchmarkReady: false,
      requireBenchmarkLeaderboardReady: false,
      requireRealtimeSpeech: false,
      requireSpeechProviderConformanceReady: false,
      requireAgentOrchestrationReady: false,
      requireDispatchRunEvalReady: false,
      requireWorkerSupervisorPoolEvalReady: false,
      requireWorkerRecoveryExecutionReady: false
    }) as any;

    expect(next.codeWorkerProofCommand).toContain("--server http://127.0.0.1:8787");
    expect(next.codeWorkerProofCommand).toContain("--server-api-key-env OMEGA_SERVER_KEY");
    expect(next.patchIntegrationWorkerCommand).toContain("--server http://127.0.0.1:8787");
    expect(next.patchIntegrationWorkerCommand).toContain("--server-api-key-env OMEGA_SERVER_KEY");
    expect(next.workerRecoveryPlanCommand).toContain("--server http://127.0.0.1:8787");
    expect(next.prototypeReadinessCommand).toContain("--code-worker-server-api-key-env OMEGA_SERVER_KEY");
    expect(JSON.stringify(next)).not.toContain("secret-value");
  });

  it("builds standalone patch integration commands from fallback ids", () => {
    const commands = codeWorkerPatchIntegrationNextCommands({
      baseDir: "/tmp/omega-patch",
      storePath: "/tmp/omega-patch/.omega/delegated-work.json",
      mailboxStorePath: "/tmp/omega-patch/.omega/agent-mailboxes.json",
      sessionId: "patch-session",
      providerArgs: "--provider echo"
    });

    expect(commands.patchIntegrationWorkerCommand).toContain("--provider echo");
    expect(commands.patchIntegrationWorkerCommand).toContain("--patch-record-id code-worker-patch-capture");
    expect(commands.patchPolicyEvalCommand).toContain("patch-policy-eval code-worker-patch-capture");
    expect(commands.codeReviewCommand).toContain("--patch-ref omega://delegated-work-artifact-records/code-worker-patch-capture");
  });
});
