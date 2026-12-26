import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { releaseGateExitCode, releaseGateExitReason } from "./release-gate-exit.js";
import { createPrefixedIdentifier } from "./identifiers.js";
import {
  FileAgentReleaseA2ATrustRemediationRecoveryStore,
  FileAgentReleaseScorecardAlertDispatchStore,
  FileLearningArtifactReviewStore,
  FileAgentReleaseRegistry,
  SqliteAgentReleaseRegistry,
  FileModelRoutePolicyStore,
  FileOmegaRuntimeAdapterRegistry,
  FileWorkflowCommunicationPolicyStore,
  FilePromptRegistry,
  FileRegressionPackStore,
  ProviderRegistry,
  compareAgentReleaseScorecards,
  createAgentContractVersion,
  createAgentOnlineEvalObservationFromDurableRun,
  createAgentReleaseScorecardAlertDeliveryPlan,
  createAgentReleaseScorecard,
  createAgentReleaseScorecardHistory,
  createAgentReleaseA2ATrustRemediationPlan,
  createAgentReleaseA2ATrustRepairQualityPolicyPlan,
  createAgentReleaseA2ATrustRepairQualityTrend,
  createAgentReleaseContextDriftRemediationPlan,
  createAgentReleaseA2ATrustRemediationRecovery,
  createAgentReleaseOperationalTradeoffRemediationPlan,
  createAgentReleaseSharedMemoryLeaseRemediationPlan,
  createAgentReleaseShipCockpitRouteDispatchRemediationPlan,
  createAgentReleaseSocietyGovernanceRemediationPlan,
  createAgentReleaseTeamProtocolRemediationPlan,
  createLearningArtifactPlanFromSharedMemoryLeaseRemediationPlan,
  createAgentReleaseRecordWithModelRoutePolicies,
  createAgentReleaseRecordWithWorkflowCommunicationPolicies,
  createDeploymentAdapterReadinessFromRuntimeAdapter,
  isAgentReleaseWorkflowRoomProofLink,
  isAgentReleaseWorkflowRoomProofRepairExecution,
  isAgentReleaseShipCockpitRouteDispatch,
  OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL,
  OMEGA_WORKFLOW_ROOM_PROOF_REPAIR_EXECUTION_PROTOCOL,
  OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_PROTOCOL,
  agentReleaseWorkflowRoomProofRepairExecutionFromProofReceipt,
  agentReleaseShipCockpitRouteDispatchFromProofReceipt,
  agentReleaseAgentOrchestrationReceiptToEvidence,
  agentReleaseLaunchEvidenceCommandCenterEvidenceFromProofReceipt,
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  agentReleaseDelegatedWorkArtifactToEvidence,
  agentReleaseEvidenceFromLiveProofSuite,
  agentReleaseModelProviderSmokeEvidenceFromProofReceipt,
  agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt,
  agentReleaseRoboticsProviderConformanceEvidenceFromProofReceipt,
  agentReleaseSubagentReplayComparisonToEvidence,
  agentReleaseWorkflowRuntimeProviderConformanceEvidenceFromProofReceipt,
  createPromptVersionFromAgentSpec,
  createOmegaDelegatedWorkArtifactRecord,
  assertAgentReleaseReady,
  createPromotedAgentReleaseRecord,
  createRolledBackAgentReleaseRecord,
  applyAgentReleaseA2ATrustRemediationRecoveryRollback,
  applyAgentReleaseA2ATrustRepairQualityPolicyPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  deploymentTargetWithAdapterReadiness,
  evaluateAgentReleaseOnlineEvalWindow,
  evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal,
  evaluateAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal,
  formatAgentRelease,
  formatAgentReleaseA2ATrustRemediationPlan,
  formatAgentReleaseA2ATrustRepairQualityPolicyApplication,
  formatAgentReleaseA2ATrustRepairQualityPolicyPlan,
  formatAgentReleaseA2ATrustRepairQualityPolicyRollback,
  formatAgentReleaseA2ATrustRepairQualityTrend,
  formatAgentReleaseContextDriftRemediationPlan,
  formatAgentReleaseA2ATrustRemediationRecovery,
  formatAgentReleaseA2ATrustRemediationRecoveryRehearsal,
  formatAgentReleaseA2ATrustRemediationRecoveryRollbackApplication,
  formatAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal,
  formatAgentReleaseOnlineEvalWindow,
  formatAgentReleaseOnlineEvalWorkerRun,
  formatAgentReleaseOperationalTradeoffRemediationPlan,
  formatAgentReleaseSharedMemoryLeaseRemediationPlan,
  formatAgentReleaseShipCockpitRouteDispatchRemediationPlan,
  formatAgentReleaseSocietyGovernanceRemediationPlan,
  formatAgentReleaseScorecard,
  formatAgentReleaseScorecardAlertDispatchResult,
  formatAgentReleaseScorecardAlertDeliveryPlan,
  formatAgentReleaseScorecardComparison,
  formatAgentReleaseScorecardHistory,
  formatAgentReleaseTeamProtocolRemediationPlan,
  planWorkflowCommunicationPolicyMaterialization,
  learningArtifactPlanToJson,
  learningArtifactMaterializationToJson,
  learningArtifactReviewRecordToJson,
  materializeLearningArtifactPlan,
  parseAgentContractPolicy,
  parseAgentSpec,
  queueLearningArtifactReviews,
  resolveAgentReleasePolicy,
  runAgentReleaseOnlineEvalWorkerCycle,
  rollbackAgentReleaseA2ATrustRepairQualityPolicyApplication,
  agentReleaseRecordToJson,
  summarizeAgentReleaseScorecardComparison,
  summarizeAgentReleaseOnlineEvalWorkerRun,
  summarizeAgentReleaseOnlineEvalWindow,
  summarizeAgentReleaseScorecardAlertDispatchResult,
  summarizeAgentReleaseScorecardAlertDeliveryPlan,
  summarizeAgentReleaseA2ATrustRemediationPlan,
  summarizeAgentReleaseA2ATrustRepairQualityPolicyApplication,
  summarizeAgentReleaseA2ATrustRepairQualityPolicyPlan,
  summarizeAgentReleaseA2ATrustRepairQualityPolicyRollback,
  summarizeAgentReleaseA2ATrustRepairQualityTrend,
  summarizeAgentReleaseContextDriftRemediationPlan,
  summarizeAgentReleaseA2ATrustRemediationRecovery,
  summarizeAgentReleaseA2ATrustRemediationRecoveryRehearsal,
  summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackApplication,
  summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal,
  summarizeAgentReleaseOperationalTradeoffRemediationPlan,
  summarizeAgentReleaseSharedMemoryLeaseRemediationPlan,
  summarizeAgentReleaseShipCockpitRouteDispatchRemediationPlan,
  summarizeAgentReleaseSocietyGovernanceRemediationPlan,
  summarizeAgentReleaseScorecardHistory,
  summarizeAgentReleaseScorecard,
  summarizeAgentReleaseTeamProtocolRemediationPlan,
  summarizeAgentContractReadiness,
  summarizeAgentReleaseRecord,
  summarizeModelRoutePolicyRecord,
  summarizeWorkflowCommunicationPolicyRecord,
  isOmegaDelegatedWorkArtifactRecord,
  isOmegaNoUiPrototypeReadiness,
  omegaNoUiPrototypeReadinessConsistencyBlockers,
  modelRoutePolicyRecordToJson,
  parseOmegaDelegatedWorkArtifact,
  workflowCommunicationPolicyRecordToJson,
  type AgentOptimizationResult,
  type AgentDeploymentTarget,
  type AgentDeploymentTargetKind,
  type AgentDeploymentTargetStatus,
  type AgentReleaseArtifact,
  type AgentReleaseApproval,
  type AgentReleaseCreateInput,
  type AgentReleaseEvidence,
  type AgentReleaseWorkflowRoomProofLink,
  type AgentReleaseWorkflowRoomProofRepairExecution,
  type AgentReleaseShipCockpitRouteDispatch,
  type AgentOrchestrationReceipt,
  type AgentContractReadinessReason,
  type AgentContractReadinessReasonCode,
  type AgentReleaseEnvironment,
  type AgentReleaseFilter,
  type AgentReleasePolicy,
  type AgentReleaseRecord,
  type AgentReleaseRegistry,
  type A2AAgentCardTrustProviderRotationAlertDispatchResult,
  type AgentReleaseA2ATrustRemediationRecovery,
  type AgentReleaseA2ATrustRemediationRecoveryRehearsal,
  type AgentReleaseA2ATrustRepairQualityPolicyApplication,
  type AgentReleaseA2ATrustRepairQualityPolicyPlan,
  type AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication,
  type AgentReleaseScorecardAlertDeliveryCadence,
  type AgentReleaseScorecardAlertDispatchStatus,
  type AgentReleaseScorecardAlertSink,
  type AgentReleaseScorecardAlertSinkKind,
  type AgentReleaseScorecardHistoryAlertKind,
  type AgentReleaseScorecardHistoryAlertSeverity,
  type AgentOnlineEvalObservation,
  type AgentOnlineEvalPolicy,
  type AgentReleaseOnlineEvalWorkerRunStatus,
  type EvalSuiteResult,
  type FrameworkBundleCheckResult,
  type JsonObject,
  type OmegaEvidenceProofReceipt,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaLiveProofSuite,
  type OmegaSdkConformanceReport,
  type PromptVersion,
  type SimulationResult,
  type SubagentSessionReplayComparison,
  type AdaptiveWorkflowCommunicationOptimizationResult,
  type WorkflowCommunicationOptimizationProfile,
  type WorkflowCommunicationPolicyRecord,
  type ModelRoutePolicyRecord,
  type WorkflowEvalSuiteResult,
  type WorkflowOptimizationResult
} from "@omega/core";
import { evaluateSpecContractReadiness, projectRuntimeCapabilities, releaseContractProviders } from "./contract-registries.js";
import {
  createRemoteAgentRelease,
  getRemoteDelegatedWorkArtifactRecord,
  type OmegaCliServerAuth
} from "./omega-server-client.js";
import { isSqliteStorePath, withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { withEvalRegistry } from "./eval-registry-store.js";
import { withDurableRunStore } from "./run-stores.js";
import { withAgentReleaseOnlineEvalWorkerRunStore } from "./worker-run-stores.js";
import { requestsHelp } from "./cli-command-help.js";

export interface ReleaseCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
}

const DEFAULT_RELEASE_STORE = ".omega/releases.json";
const DEFAULT_RUN_STORE = ".omega/runs.json";
const DEFAULT_PROMPT_STORE = ".omega/prompts.json";
const DEFAULT_EVAL_STORE = ".omega/evals.json";
const DEFAULT_REGRESSION_STORE = ".omega/regression-packs.json";
const DEFAULT_LEARNING_REVIEW_STORE = ".omega/learning-reviews.json";
const DEFAULT_ALERT_DISPATCH_STORE = ".omega/release-alert-dispatches.json";
const DEFAULT_ONLINE_EVAL_WORKER_RUN_STORE = ".omega/release-online-eval-worker-runs.json";
const DEFAULT_A2A_TRUST_RECOVERY_STORE = ".omega/release-a2a-trust-recoveries.json";
const DEFAULT_MODEL_ROUTE_POLICY_STORE = ".omega/model-route-policies.json";
const DEFAULT_WORKFLOW_COMMUNICATION_POLICY_STORE = ".omega/workflow-communication-policies.json";
const DEFAULT_RUNTIME_ADAPTER_STORE = ".omega/runtime-adapters.json";
const DEFAULT_DELEGATED_WORK_STORE = ".omega/delegated-work.json";
const RELEASE_POLICIES = ["development", "release", "enterprise"] as const;
const RELEASE_STATUSES = ["ready", "review_required", "blocked", "promoted", "rolled_back", "archived"] as const;
const RELEASE_ARTIFACT_KINDS = ["agent_spec", "blueprint", "workflow", "prompt", "eval", "trace", "container", "deployment", "custom"] as const;
const DEPLOYMENT_TARGET_KINDS = ["local_server", "docker", "kubernetes", "serverless", "browser", "telephony", "custom"] as const;
const DEPLOYMENT_TARGET_STATUSES = ["planned", "ready", "degraded", "failed"] as const;

type Mutable<T> = {
  -readonly [Key in keyof T]: T[Key];
};

export async function releaseCommand(args: string[], io: ReleaseCommandIo = { stdout: process.stdout, stdin: process.stdin }): Promise<number> {
  const command = args[0];
  const strict = (await import("./release-subcommand-flags.js")).parseReleaseSubcommandFlags(command, args.slice(1)); // only the flags this subcommand reads
  if (!command || command === "help" || command === "--help") {
    printReleaseHelp(io);
    return 0;
  }
  // `omega release <subcommand> --help` must show help, never execute: `online-eval-worker --help`
  // used to run the worker and write .omega/release-online-eval-worker-runs.json.
  if (requestsHelp(args.slice(1))) {
    printReleaseHelp((await import("./release-subcommand-flags.js")).releaseSubcommandHelpIo(command, io)); // its usage and exactly its flags
    return 0;
  }
  if (!strict.ok) return (await import("./strict-flags.js")).refuseStrictFlags(io.stdout, args.includes("--json"), strict); // `create --polcy release` used to record `ready` under `development`
  const commandArgs = strict.args; // each `--flag=value` reaches the flag readers as `--flag value`
  // A blocked release (or a failed online-eval window) exits 1 so CI cannot
  // read a blocked record as success; the record is still written either way.
  if (command === "create") {
    return await releaseCreate(commandArgs, io);
  }

  if (command === "list" || command === "ls") {
    await releaseList(commandArgs, io);
    return 0;
  }

  if (command === "get") {
    await releaseGet(commandArgs, io);
    return 0;
  }

  if (command === "report" || command === "scorecard") {
    await releaseReport(commandArgs, io);
    return 0;
  }

  if (command === "online-evals" || command === "online-eval") {
    return await releaseOnlineEvals(commandArgs, io);
  }

  if (command === "online-eval-worker" || command === "online-evals-worker") {
    await releaseOnlineEvalWorker(commandArgs, io);
    return 0;
  }

  if (command === "online-eval-worker-runs" || command === "online-evals-worker-runs") {
    await releaseOnlineEvalWorkerRuns(commandArgs, io);
    return 0;
  }

  if (command === "compare" || command === "diff") {
    await releaseCompare(commandArgs, io);
    return 0;
  }

  if (command === "history" || command === "drift") {
    await releaseHistory(commandArgs, io);
    return 0;
  }

  if (command === "alerts" || command === "notify") {
    await releaseAlerts(commandArgs, io);
    return 0;
  }

  if (command === "alert-dispatches" || command === "dispatches") {
    await releaseAlertDispatches(commandArgs, io);
    return 0;
  }

  if (command === "a2a-trust-remediation" || command === "agent-trust-remediation" || command === "trust-remediation") {
    await releaseA2ATrustRemediation(commandArgs, io);
    return 0;
  }

  if (command === "a2a-trust-recoveries" || command === "agent-trust-recoveries" || command === "trust-recoveries") {
    await releaseA2ATrustRecoveries(commandArgs, io);
    return 0;
  }

  if (command === "a2a-trust-recovery-rehearse" || command === "agent-trust-recovery-rehearse" || command === "trust-recovery-rehearse") {
    await releaseA2ATrustRecoveryRehearse(commandArgs, io);
    return 0;
  }

  if (command === "a2a-trust-recovery-rollback-rehearse" || command === "agent-trust-recovery-rollback-rehearse" || command === "trust-recovery-rollback-rehearse") {
    await releaseA2ATrustRecoveryRollbackRehearse(commandArgs, io);
    return 0;
  }

  if (command === "a2a-trust-recovery-rollback" || command === "agent-trust-recovery-rollback" || command === "trust-recovery-rollback") {
    await releaseA2ATrustRecoveryRollback(commandArgs, io);
    return 0;
  }

  if (command === "a2a-trust-repair-policy-plan" || command === "agent-trust-repair-policy-plan" || command === "trust-repair-policy-plan") {
    await releaseA2ATrustRepairPolicyPlan(commandArgs, io);
    return 0;
  }

  if (command === "a2a-trust-repair-policy-apply" || command === "agent-trust-repair-policy-apply" || command === "trust-repair-policy-apply") {
    // The application's own verdict reaches the exit code: a blocked --execute
    // (and a --check preview that did not pass) is nonzero. See release-gate-exit.ts.
    const application = await releaseA2ATrustRepairPolicyApply(commandArgs, io);
    return releaseGateExit(application, commandArgs, io);
  }

  if (command === "a2a-trust-repair-policy-rollback" || command === "agent-trust-repair-policy-rollback" || command === "trust-repair-policy-rollback") {
    const rollback = await releaseA2ATrustRepairPolicyRollback(commandArgs, io);
    return releaseGateExit(rollback, commandArgs, io);
  }

  if (command === "promote") {
    return releasePromote(commandArgs, io);
  }

  if (command === "rollback") {
    await releaseRollback(commandArgs, io);
    return 0;
  }

  throw new Error(`Unknown release command: ${command}`);
}

function printReleaseHelp(io: ReleaseCommandIo = { stdout: process.stdout, stdin: process.stdin }): void {
  io.stdout.write(`omega release

Commands:
  omega release create --spec omega.agent.json [--release-server http://127.0.0.1:8787] [--policy development|release|enterprise] [--environment production] [--capture-prompt] [--app-proof-evidence proof.json] [--workflow-room-proof-link room-proof.json] [--workflow-room-proof-repair-execution repair.json] [--require-workflow-room-proof-repair-execution] [--ship-cockpit-route-dispatch ship.dispatch.json] [--require-ship-cockpit-route-dispatch] [--launch-evidence-command-center-proof-receipt evidence-command.receipt.json] [--require-launch-evidence-command-center-ready] [--live-proof-suite live-smoke.suite.json] [--model-provider-smoke model.provider.proof.json] [--require-model-provider-smoke-ready] [--require-model-provider-smoke-challenge] [--model-provider-smoke-max-age-ms 3600000] [--realtime-provider-conformance realtime.provider.json] [--require-realtime-provider-ready] [--robotics-provider-conformance robotics.provider.json] [--require-robotics-provider-ready] [--workflow-runtime-provider-conformance workflow.provider.json] [--require-workflow-runtime-provider-ready] [--agent-orchestration-receipt orchestration.receipt.json] [--require-agent-orchestration-receipt-ready] [--subagent-replay-comparison subagent-replay.comparison.json] [--require-subagent-replay-comparison-no-regression] [--prototype-readiness no-ui-prototype-readiness.json --require-prototype-ready|--require-no-ui-prototype-ready] [--delegated-work-release-evidence proof.release-evidence.json|--delegated-work-artifact receipt.json|--delegated-work-record record.json|--delegated-work-record-id id (--delegated-work-store .omega/delegated-work.json|--delegated-work-server http://127.0.0.1:8787)] [--require-delegated-work-ready] [--shared-memory-lease-learning-proof lease-learning.proof.json] [--require-shared-memory-lease-learning-applied] [--require-app-proof-promotion-delta] [--require-app-proof-promotion-no-regression] [--sdk-conformance-report sdk.report.json] [--require-sdk-conformance] [--framework-check-result framework.check.json] [--deployment-target deployment.json] [--deployment-endpoint https://agent.example/run] [--runtime-adapter adapterId --runtime-adapter-store .omega/runtime-adapters.json] [--eval-result eval.json] [--require-benchmark-evidence] [--require-benchmark-gate-pass] [--simulation-result simulation.json] [--workflow-eval-result workflow.eval.json] [--runtime-session-communication-eval runtime-session.communication.json] [--release-artifact artifact.json] [--optimization-result agent.opt.json] [--workflow-optimization-result workflow.opt.json] [--model-route-policy model-route.policy.json|--model-route-policy-id latest] [--require-model-route-policy] [--workflow-communication-adaptation communication.adapt.json] [--workflow-communication-profile communication.profile.json] [--workflow-communication-policy communication.policy.json|--auto-workflow-communication-policy] [--workflow-communication-policy-store .omega/workflow-communication-policies.json] [--a2a-trust-dispatch trust.dispatch.json] [--a2a-trust-recovery trust.recovery.json] [--a2a-trust-recovery-rehearsal trust.rehearsal.json] [--a2a-trust-repair-policy trust.policy.json] [--a2a-trust-repair-policy-rollback trust.policy.rollback.json] [--require-a2a-trust-ready] [--require-a2a-trust-recovery-rehearsal] [--require-a2a-trust-recovery-freshness] [--require-a2a-trust-recovery-no-drift] [--json]
      create also takes [--contract-policy development|release|enterprise] (default development; strict is an
      alias of enterprise): the AgentContract policy the spec's contract readiness is evaluated under. --policy
      picks the release gate policy only: --policy release makes the contract-policy gate required but does
      not change which contract policy that gate reports, so pass --contract-policy release as well to hold the
      spec to the release contract policy.
      create also reads these JSON evidence files, which no omega command writes in this release: you write them,
      by hand or from your own program. Each require flag named with a file makes that evidence a required gate.
      --workflow-room-proof-link <file>: workflow-room proof links (omega-workflow-room-proof-link/v0).
      --workflow-room-proof-repair-execution <file>: repair execution records or omega-evidence-proof/v0 receipts,
      required by --require-workflow-room-proof-repair-execution, --require-workflow-room-proof-repair-execution-evidence
      or --require-workflow-proof-repair-execution.
      --launch-evidence-command-center-proof-receipt <file>: a launch evidence command center record or proof receipt,
      required by --require-launch-evidence-command-center, --require-launch-evidence-command-center-evidence,
      --require-evidence-command-center or --require-builder-evidence-command-center; required ready by
      --require-launch-evidence-command-center-ready, --require-evidence-command-center-ready or
      --require-builder-evidence-command-center-ready.
      --shared-memory-lease-learning-proof <file>: shared memory lease learning proof records, required by
      --require-shared-memory-lease-learning or --require-shared-memory-lease-learning-evidence; required applied by
      --require-shared-memory-lease-learning-applied or --require-shared-memory-lease-learning-ready.
      --ship-cockpit-route-dispatch <file>: ship cockpit route dispatch records (omega-ship-cockpit-route-dispatch/v0)
      or proof receipts, required by --require-ship-cockpit-route-dispatch, --require-ship-cockpit-route-dispatch-evidence
      or --require-ship-route-dispatch. Files like these record no sha256 digest yet: create reads them and lists them as unverified. It refuses an edited file for any flag, and a file with no digest for --eval-result, --simulation-result, --optimization-result, --workflow-eval-result, --workflow-optimization-result, --framework-check-result, --app-proof-evidence, --proof-evidence, the model provider smoke and proof flags and the realtime, robotics and workflow runtime conformance flags unless --allow-unverified-evidence.
  omega release list [--store .omega/releases.json] [--agent-id agent] [--environment production] [--status ready] [--json]
  omega release get <releaseId> [--store .omega/releases.json] [--json]
  omega release report <releaseId> [--store .omega/releases.json] [--ship-cockpit-target-closure-latency-ms 300] [--learning-owner-id ops] [--include-optional-learning-artifacts] [--materialize-learning] [--queue-learning-reviews] [--out release.scorecard.json] [--json]
      report's --ship-cockpit-target-closure-latency-ms <ms> is a closure latency target you choose: when the average
      route-dispatch closure latency is over it, the scorecard's ship cockpit route-dispatch plan adds a step to cut it.
  omega release online-evals <releaseId> [--store .omega/releases.json] [--run-store .omega/runs.json|.omega/runs.sqlite] [--min-observations 1] [--min-pass-rate 0.95] [--min-average-score 0.8] [--max-observation-age-ms 3600000] [--tag release-smoke] [--required-tag release-smoke] [--json]
  omega release online-eval-worker [--schedule-id production-online-eval] [--interval-ms 300000] [--worker-run-store .omega/release-online-eval-worker-runs.json] [--store .omega/releases.json] [--run-store .omega/runs.json|.omega/runs.sqlite] [--agent-id agent] [--environment production] [--status ready] [--auto-promote|--gate-promotion] [--promoted-by worker] [--json]
      online-evals and online-eval-worker also take [--include-unpinned|--include-unpinned-agent-observations].
      Online evals count only run-store observations pinned to the release (a run whose metadata carries its
      releaseId). omega run does not pin runs to a release, so for CLI-recorded runs pass --include-unpinned
      to also count the agent's unpinned runs.
  omega release online-eval-worker-runs [--worker-run-store .omega/release-online-eval-worker-runs.json] [--schedule-id production-online-eval] [--status promoted|promotion_blocked|attention_required] [--limit 25] [--json]
  omega release compare <baselineReleaseId> <candidateReleaseId> [--store .omega/releases.json] [--out release.compare.json] [--json]
  omega release history [--store .omega/releases.json] [--agent-id agent] [--environment production] [--limit 25] [--out release.history.json] [--json]
  omega release alerts [--store .omega/releases.json] [--agent-id agent] [--environment production] [--sink console|webhook:https://ops.example] [--alert-kind workflow_room_proof_link_regression] [--min-severity warning|critical] [--cadence hourly] [--dispatch] [--execute] [--dispatch-store .omega/release-alert-dispatches.json] [--out release.alerts.json] [--json]
  omega release alert-dispatches [--dispatch-store .omega/release-alert-dispatches.json] [--plan-id plan] [--status delivered|failed|skipped|dry_run] [--json]
  omega release a2a-trust-remediation <releaseId> [--recovered-a2a-trust-dispatch trust.dispatch.json] [--execute --approved --approval-id id --approved-by user] [--owner-id user --team-id team --priority urgent] [--record --recovery-store .omega/release-a2a-trust-recoveries.json] [--out trust.recovery.json] [--json]
  omega release a2a-trust-recoveries [--recovery-store .omega/release-a2a-trust-recoveries.json] [--release-id release] [--status ready|blocked|pending_approval|rolled_back] [--owner-id user] [--limit 25] [--json]
  omega release a2a-trust-recovery-rehearse <recoveryId> [--recovery-store .omega/release-a2a-trust-recoveries.json] [--recovered-a2a-trust-dispatch trust.dispatch.json] [--allow-unapproved] [--allow-missing-evidence] [--out trust.rehearsal.json] [--json]
  omega release a2a-trust-recovery-rollback-rehearse <recoveryId> --recovery-rehearsal trust.rehearsal.json [--action-id id] [--allow-missing-rehearsal] [--out trust.rollback-rehearsal.json] [--json]
  omega release a2a-trust-recovery-rollback <recoveryId> --recovery-rehearsal trust.rehearsal.json [--execute --approved --approval-id id --approved-by user] [--action-id id] [--out trust.rollback.json] [--json]
  omega release a2a-trust-repair-policy-plan [--agent-id agent] [--environment production] [--base-policy release] [--min-rollbacks 2] [--out trust.policy-plan.json] [--json]
  omega release a2a-trust-repair-policy-apply --plan trust.policy-plan.json [--execute --approved --approval-id id --approved-by user] [--check] [--out trust.policy.json] [--json]
  omega release a2a-trust-repair-policy-rollback --application trust.policy.json [--execute --approved --approval-id id --approved-by user] [--check] [--out trust.policy.rollback.json] [--json]

Trust-repair policy apply/rollback exit 1 when an --execute did not pass (nothing was applied), and
with --check when a preview did not pass. A passing operation exits 0.
  omega release promote <releaseId> [--environment production] [--promoted-by user] [--reason "..."] [--json]
  omega release rollback <releaseId> [--rolled-back-by user] [--reason "..."] [--json]

Release records bind an AgentSpec, pinned PromptVersion(s), AgentContract policy evidence, framework bundle conformance, app proof artifacts and promotion-delta gates, deployment target readiness, agent/workflow eval evidence, benchmark gate evidence, live proof suite evidence, model-provider smoke evidence, realtime provider conformance evidence, workflow runtime provider conformance evidence, agent orchestration receipt evidence, delegated-work replay comparison and artifact receipt evidence, shared-memory lease learning proof, launch evidence command center proof, simulation evidence, optimization evidence, model-route policy evidence, adaptive communication-profile and policy evidence, agent-to-agent trust dispatch and recovery evidence, approvals, scorecard drift comparisons, alert delivery plans, and rollback refs into one gated artifact.
`);
}

async function releaseCreate(args: string[], io: ReleaseCommandIo, evidenceReader = releaseCreateEvidenceReader(args)): Promise<number> {
  if (releaseServerUrlFromArgs(args) !== undefined) {
    return await releaseCreateRemote(args, io, evidenceReader);
  }

  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  const agent = parseAgentSpec(await readJsonInput(specPath, "omega release"));
  const promptVersions = await promptVersionsFromArgs(args, agent);
  const contractPolicyName = valueAfter(args, "--contract-policy") ?? valueAfter(args, "--contractPolicy") ?? "development";
  // Same contract-readiness evaluation - and the same tool/skill registries -
  // that omega contract, omega run and release promote use. Without them a
  // spec the runtime refuses to start reads as a ready release (OMEGA-QA-017).
  const contractReadiness = evaluateSpecContractReadiness(agent, {
    providers: releaseContractProviders(agent.model),
    ...(await projectRuntimeCapabilities({ specPath, explicit: valueAfter(args, "--capabilities") })),
    contractPolicy: parseAgentContractPolicy(contractPolicyName)
  });
  const contract = contractReadiness.contract;
  const contractVersion = createAgentContractVersion(contract, {
    label: valueAfter(args, "--label") ?? valueAfter(args, "--environment") ?? "release"
  });
  const contractPolicy = contractReadiness.contractPolicy!;
  const workflowOptimizationResult = await workflowOptimizationResultFromArgs(args, evidenceReader);
  const workflowCommunicationProfile = await workflowCommunicationProfileFromArgs(args, evidenceReader);
  const workflowCommunicationAdaptation = await workflowCommunicationAdaptationFromArgs(args, evidenceReader);
  const appProofEvidence = await appProofReleaseEvidenceFromArgs(args, evidenceReader);
  const evalResults = [
    ...appProofEvidence.evalResults,
    ...await evalResultsFromArgs(args, evidenceReader)
  ];
  const simulationResults = [
    ...appProofEvidence.simulationResults,
    ...await simulationResultsFromArgs(args, evidenceReader)
  ];
  const artifacts = [
    ...appProofEvidence.artifacts,
    ...await releaseArtifactsFromArgs(args, evidenceReader)
  ];
  const workflowEvalResults = [
    ...appProofEvidence.workflowEvalResults,
    ...await workflowEvalResultsFromArgs(args, evidenceReader),
    ...await runtimeSessionCommunicationWorkflowEvalResultsFromArgs(args, evidenceReader)
  ];
  const workflowRoomProofLinks = [
    ...appProofEvidence.workflowRoomProofLinks,
    ...await workflowRoomProofLinksFromArgs(args, evidenceReader)
  ];
  const workflowRoomProofRepairExecutions = [
    ...appProofEvidence.workflowRoomProofRepairExecutions,
    ...await workflowRoomProofRepairExecutionsFromArgs(args, evidenceReader)
  ];
  const shipCockpitRouteDispatches = [
    ...appProofEvidence.shipCockpitRouteDispatches,
    ...await shipCockpitRouteDispatchesFromArgs(args, evidenceReader)
  ];
  let workflowCommunicationPolicies = await workflowCommunicationPoliciesFromArgs(args, evidenceReader, {
    workflowOptimizationResult,
    workflowCommunicationProfile,
    workflowCommunicationAdaptation,
    workflowId: valueAfter(args, "--workflow-id"),
    actor: valueAfter(args, "--created-by") ?? valueAfter(args, "--actor")
  });
  const modelRoutePolicies = await modelRoutePoliciesFromArgs(args, evidenceReader);
  const liveProofSuiteEvidence = await liveProofSuiteEvidenceFromArgs(args, evidenceReader);
  const modelProviderSmokeEvidence = [
    ...await modelProviderSmokeEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "model_provider_smoke")
  ];
  const realtimeProviderConformanceEvidence = [
    ...await realtimeProviderConformanceEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "realtime_provider_conformance")
  ];
  const roboticsProviderConformanceEvidence = [
    ...await roboticsProviderConformanceEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "robotics_provider_conformance")
  ];
  const workflowRuntimeProviderConformanceEvidence = [
    ...await workflowRuntimeProviderConformanceEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "workflow_runtime_provider_conformance")
  ];
  const agentOrchestrationReceiptEvidence = await agentOrchestrationReceiptEvidenceFromArgs(args, evidenceReader);
  const subagentReplayComparisonEvidence = await subagentReplayComparisonEvidenceFromArgs(args, evidenceReader);
  const delegatedWorkArtifactEvidence = [
    ...await delegatedWorkArtifactEvidenceFromArgs(args, io, evidenceReader),
    ...await prototypeReadinessDelegatedWorkArtifactEvidenceFromArgs(args, evidenceReader)
  ];
  const sharedMemoryLeaseLearningProofEvidence = await sharedMemoryLeaseLearningProofEvidenceFromArgs(args, evidenceReader);
  const launchEvidenceCommandCenterEvidence = await launchEvidenceCommandCenterEvidenceFromArgs(args, evidenceReader);
  const releaseStore = await releaseStoreFromArgs(args);
  let release = await releaseStore.createRelease(definedObject({
    agent,
    environment: environmentFromArgs(args),
    label: valueAfter(args, "--label"),
    createdBy: valueAfter(args, "--created-by") ?? valueAfter(args, "--actor"),
    policy: releasePolicyFromArgs(args),
    promptVersions,
    contractVersion,
    contractPolicy,
    sdkConformanceReports: await sdkConformanceReportsFromArgs(args, evidenceReader),
    frameworkCheckResult: await frameworkCheckResultFromArgs(args, evidenceReader),
    deploymentTargets: await deploymentTargetsFromArgs(args, evidenceReader),
    evalResults,
    simulationResults,
    workflowEvalResults,
    workflowRoomProofLinks,
    workflowRoomProofRepairExecutions,
    shipCockpitRouteDispatches,
    modelProviderSmokeEvidence,
    realtimeProviderConformanceEvidence,
    roboticsProviderConformanceEvidence,
    workflowRuntimeProviderConformanceEvidence,
    agentOrchestrationReceiptEvidence,
    subagentReplayComparisonEvidence,
    delegatedWorkArtifactEvidence,
    sharedMemoryLeaseLearningProofEvidence,
    launchEvidenceCommandCenterEvidence,
    optimizationResult: await optimizationResultFromArgs(args, evidenceReader),
    workflowOptimizationResult,
    modelRoutePolicies,
    workflowCommunicationProfile,
    workflowCommunicationAdaptation,
    workflowCommunicationPolicies,
    a2aTrustDispatches: await a2aTrustDispatchesFromArgs(args, evidenceReader),
    a2aTrustRecoveries: await a2aTrustRecoveriesFromArgs(args, evidenceReader),
    a2aTrustRecoveryRehearsals: await a2aTrustRecoveryRehearsalsFromArgs(args, evidenceReader),
    a2aTrustRepairQualityPolicyApplications: await a2aTrustRepairQualityPolicyApplicationsFromArgs(args, evidenceReader),
    a2aTrustRepairQualityPolicyRollbacks: await a2aTrustRepairQualityPolicyRollbacksFromArgs(args, evidenceReader),
    artifacts,
    approvals: approvalsFromArgs(args),
    rollbackOf: valueAfter(args, "--rollback-of"),
    metadata: releaseEvidenceIntegrityMetadata(evidenceReader, metadataFromArgs(args))
  }) as unknown as AgentReleaseCreateInput);
  const boundWorkflowCommunicationPolicies = await bindReleaseMaterializedWorkflowCommunicationPolicies(
    workflowCommunicationPolicies,
    release,
    args
  );
  if (boundWorkflowCommunicationPolicies !== workflowCommunicationPolicies) {
    workflowCommunicationPolicies = boundWorkflowCommunicationPolicies;
    release = await releaseStore.saveRelease(createAgentReleaseRecordWithWorkflowCommunicationPolicies(release, workflowCommunicationPolicies, {
      metadata: {
        workflowCommunicationPolicyBinding: "release_create"
      }
    }));
  }
  if (modelRoutePolicies.length > 0) {
    release = await releaseStore.saveRelease(createAgentReleaseRecordWithModelRoutePolicies(release, modelRoutePolicies, {
      metadata: {
        modelRoutePolicyBinding: "release_create"
      }
    }));
  }
  const scorecard = createAgentReleaseScorecard(release);
  output(io, args, withMaskedEvidenceIntegrity({
    store: releaseStorePathFromArgs(args), ...releaseEvidenceIntegrityOutput(evidenceReader),
    release: agentReleaseRecordToJson(release),
    scorecard,
    scorecardSummary: summarizeAgentReleaseScorecard(scorecard),
    ...(modelRoutePolicies.length > 0
      ? {
          modelRoutePolicyStore: modelRoutePolicyStorePathFromArgs(args),
          modelRoutePolicies: modelRoutePolicies.map((policy) => modelRoutePolicyRecordToJson(policy)),
          modelRoutePolicySummaries: modelRoutePolicies.map((policy) => summarizeModelRoutePolicyRecord(policy))
        }
      : {}),
    ...(workflowCommunicationPolicies.length > 0
      ? {
          workflowCommunicationPolicyStore: workflowCommunicationPolicyStorePathFromArgs(args),
          workflowCommunicationPolicies: workflowCommunicationPolicies.map((policy) => workflowCommunicationPolicyRecordToJson(policy)),
          workflowCommunicationPolicySummaries: workflowCommunicationPolicies.map((policy) => summarizeWorkflowCommunicationPolicyRecord(policy))
        }
      : {})
  }), [
    formatAgentRelease(release), ...releaseEvidenceIntegrityLines(evidenceReader),
    ...modelRoutePolicies.map(formatModelRoutePolicyLine),
    ...workflowCommunicationPolicies.map(formatWorkflowCommunicationPolicyLine)
  ]);
  return verdictCode(release.status === "blocked" ? 1 : 0);
}

async function releaseCreateRemote(args: string[], io: ReleaseCommandIo, evidenceReader: ReleaseEvidenceReader): Promise<number> {
  const serverUrl = releaseServerUrlFromArgs(args)!;
  const auth = releaseServerAuthFromArgs(args, io);
  const body = await releaseCreateServerBodyFromArgs(args, evidenceReader);
  const response = await createRemoteAgentRelease(serverUrl, auth, body, io.fetch ?? fetch);
  output(io, args, {
    server: serverUrl, ...releaseEvidenceIntegrityOutput(evidenceReader),
    ...response
  }, [...releaseEvidenceIntegrityLines(evidenceReader),
    typeof response.text === "string"
      ? response.text
      : `Created hosted release at ${serverUrl}.`
  ]);
  const remoteRelease = (response as { release?: unknown }).release;
  return typeof remoteRelease === "object" && remoteRelease !== null &&
    (remoteRelease as { status?: unknown }).status === "blocked" ? 1 : 0;
}

async function releaseCreateServerBodyFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<JsonObject> {
  const specPath = valueAfter(args, "--spec") ?? "omega.agent.json";
  const agent = parseAgentSpec(await readJsonInput(specPath, "omega release"));
  const appProofEvidence = await appProofReleaseEvidenceFromArgs(args, evidenceReader);
  const liveProofSuiteEvidence = await liveProofSuiteEvidenceFromArgs(args, evidenceReader);
  const prototypeReadinessPackets = await prototypeReadinessPacketsFromArgs(args, evidenceReader);
  const modelProviderSmokeEvidence = [
    ...await modelProviderSmokeEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "model_provider_smoke")
  ];
  const realtimeProviderConformanceEvidence = [
    ...await realtimeProviderConformanceEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "realtime_provider_conformance")
  ];
  const roboticsProviderConformanceEvidence = [
    ...await roboticsProviderConformanceEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "robotics_provider_conformance")
  ];
  const workflowRuntimeProviderConformanceEvidence = [
    ...await workflowRuntimeProviderConformanceEvidenceFromArgs(args, evidenceReader),
    ...liveProofSuiteEvidence.filter((item) => item.kind === "workflow_runtime_provider_conformance")
  ];
  const delegatedWorkArtifactEvidence = await delegatedWorkArtifactFileEvidenceFromArgs(args, evidenceReader);
  const delegatedWorkArtifactRecordIds = delegatedWorkArtifactRecordIdsFromArgs(args);
  const evalResults = [
    ...appProofEvidence.evalResults,
    ...await evalResultsFromArgs(args, evidenceReader)
  ];
  const simulationResults = [
    ...appProofEvidence.simulationResults,
    ...await simulationResultsFromArgs(args, evidenceReader)
  ];
  const workflowEvalResults = [
    ...appProofEvidence.workflowEvalResults,
    ...await workflowEvalResultsFromArgs(args, evidenceReader),
    ...await runtimeSessionCommunicationWorkflowEvalResultsFromArgs(args, evidenceReader)
  ];
  const workflowRoomProofLinks = [
    ...appProofEvidence.workflowRoomProofLinks,
    ...await workflowRoomProofLinksFromArgs(args, evidenceReader)
  ];
  const workflowRoomProofRepairExecutions = [
    ...appProofEvidence.workflowRoomProofRepairExecutions,
    ...await workflowRoomProofRepairExecutionsFromArgs(args, evidenceReader)
  ];
  const shipCockpitRouteDispatches = [
    ...appProofEvidence.shipCockpitRouteDispatches,
    ...await shipCockpitRouteDispatchesFromArgs(args, evidenceReader)
  ];
  const artifacts = [
    ...appProofEvidence.artifacts,
    ...await releaseArtifactsFromArgs(args, evidenceReader)
  ];
  const launchEvidenceCommandCenterEvidence = await launchEvidenceCommandCenterEvidenceFromArgs(args, evidenceReader);
  const sharedMemoryLeaseLearningProofEvidence = await sharedMemoryLeaseLearningProofEvidenceFromArgs(args, evidenceReader);
  const promptVersionIds = valuesAfter(args, "--prompt-version").concat(valuesAfter(args, "--prompt-version-id"));
  return definedObject({
    agent,
    environment: environmentFromArgs(args),
    label: valueAfter(args, "--label"),
    createdBy: valueAfter(args, "--created-by") ?? valueAfter(args, "--actor"),
    releasePolicy: releasePolicyFromArgs(args),
    contractPolicy: valueAfter(args, "--contract-policy") ?? valueAfter(args, "--contractPolicy") ?? "development",
    capturePrompt: hasFlag(args, "--capture-prompt") ? true : undefined,
    promptId: valueAfter(args, "--prompt-id"),
    promptVersionIds: promptVersionIds.length > 0 ? promptVersionIds : undefined,
    sdkConformanceReports: nonEmptyArray(await sdkConformanceReportsFromArgs(args, evidenceReader)),
    frameworkCheckResult: await frameworkCheckResultFromArgs(args, evidenceReader),
    deploymentTargets: nonEmptyArray(await deploymentTargetsFromArgs(args, evidenceReader)),
    evalResults: nonEmptyArray(evalResults),
    simulationResults: nonEmptyArray(simulationResults),
    workflowEvalResults: nonEmptyArray(workflowEvalResults),
    workflowRoomProofLinks: nonEmptyArray(workflowRoomProofLinks),
    workflowRoomProofRepairExecutions: nonEmptyArray(workflowRoomProofRepairExecutions),
    shipCockpitRouteDispatches: nonEmptyArray(shipCockpitRouteDispatches),
    modelProviderSmokeEvidence: nonEmptyArray(modelProviderSmokeEvidence),
    realtimeProviderConformanceEvidence: nonEmptyArray(realtimeProviderConformanceEvidence),
    roboticsProviderConformanceEvidence: nonEmptyArray(roboticsProviderConformanceEvidence),
    workflowRuntimeProviderConformanceEvidence: nonEmptyArray(workflowRuntimeProviderConformanceEvidence),
    agentOrchestrationReceiptEvidence: nonEmptyArray(await agentOrchestrationReceiptEvidenceFromArgs(args, evidenceReader)),
    subagentReplayComparisonEvidence: nonEmptyArray(await subagentReplayComparisonEvidenceFromArgs(args, evidenceReader)),
    delegatedWorkArtifactEvidence: nonEmptyArray(delegatedWorkArtifactEvidence),
    delegatedWorkArtifactRecordIds: nonEmptyArray(delegatedWorkArtifactRecordIds),
    prototypeReadiness: prototypeReadinessPackets.length === 1 ? prototypeReadinessPackets[0] : undefined,
    prototypeReadinesses: prototypeReadinessPackets.length > 1 ? prototypeReadinessPackets : undefined,
    requirePrototypeReady: requirePrototypeReadyFromArgs(args) ? true : undefined,
    requireNoUiPrototypeReady: requireNoUiPrototypeReadyFromArgs(args) ? true : undefined,
    sharedMemoryLeaseLearningProofEvidence: nonEmptyArray(sharedMemoryLeaseLearningProofEvidence),
    launchEvidenceCommandCenterEvidence: nonEmptyArray(launchEvidenceCommandCenterEvidence),
    optimizationResult: await optimizationResultFromArgs(args, evidenceReader),
    workflowOptimizationResult: await workflowOptimizationResultFromArgs(args, evidenceReader),
    modelRoutePolicies: nonEmptyArray((await modelRoutePoliciesFromArgs(args, evidenceReader)).map((policy) => modelRoutePolicyRecordToJson(policy))),
    workflowCommunicationProfile: await workflowCommunicationProfileFromArgs(args, evidenceReader),
    workflowCommunicationAdaptation: await workflowCommunicationAdaptationFromArgs(args, evidenceReader),
    a2aTrustDispatches: nonEmptyArray(await a2aTrustDispatchesFromArgs(args, evidenceReader)),
    a2aTrustRecoveries: nonEmptyArray(await a2aTrustRecoveriesFromArgs(args, evidenceReader)),
    a2aTrustRecoveryRehearsals: nonEmptyArray(await a2aTrustRecoveryRehearsalsFromArgs(args, evidenceReader)),
    a2aTrustRepairQualityPolicyApplications: nonEmptyArray(await a2aTrustRepairQualityPolicyApplicationsFromArgs(args, evidenceReader)),
    a2aTrustRepairQualityPolicyRollbacks: nonEmptyArray(await a2aTrustRepairQualityPolicyRollbacksFromArgs(args, evidenceReader)),
    artifacts: nonEmptyArray(artifacts),
    approvals: nonEmptyArray(approvalsFromArgs(args)),
    rollbackOf: valueAfter(args, "--rollback-of"),
    metadata: releaseEvidenceIntegrityMetadata(evidenceReader, metadataFromArgs(args))
  }) as JsonObject;
}

async function releaseList(args: string[], io: ReleaseCommandIo): Promise<void> {
  const releases = await (await releaseStoreFromArgs(args)).listReleases(definedObject({
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args),
    status: statusFromArgs(args),
    limit: optionalInt(args, "--limit")
  }) as AgentReleaseFilter);
  output(io, args, {
    store: releaseStorePathFromArgs(args),
    count: releases.length,
    releases: releases.map((release) => hasFlag(args, "--full") ? agentReleaseRecordToJson(release) : summarizeAgentReleaseRecord(release))
  }, releases.map((release) => `${release.id} ${release.status} ${release.environment} ${release.agentId}`));
}

async function releaseGet(args: string[], io: ReleaseCommandIo): Promise<void> {
  const id = firstPositionalArg(args, RELEASE_GET_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const release = await requiredRelease(args, id);
  output(io, args, { store: releaseStorePathFromArgs(args), release: agentReleaseRecordToJson(release) }, [formatAgentRelease(release)]);
}

async function releaseReport(args: string[], io: ReleaseCommandIo): Promise<void> {
  const id = firstPositionalArg(args, RELEASE_REPORT_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const release = await requiredRelease(args, id);
  const scorecard = createAgentReleaseScorecard(release, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const teamProtocolPlan = createAgentReleaseTeamProtocolRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const societyGovernancePlan = createAgentReleaseSocietyGovernanceRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const operationalTradeoffPlan = createAgentReleaseOperationalTradeoffRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const contextDriftPlan = createAgentReleaseContextDriftRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const sharedMemoryLeasePlan = createAgentReleaseSharedMemoryLeaseRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const sharedMemoryLeaseLearningPlan = createLearningArtifactPlanFromSharedMemoryLeaseRemediationPlan(release.agent, sharedMemoryLeasePlan, definedObject({
    releaseId: release.id,
    ownerId: valueAfter(args, "--learning-owner-id") ?? valueAfter(args, "--owner-id"),
    includeOptionalArtifacts: hasFlag(args, "--include-optional-learning-artifacts") ? true : undefined,
    metadata: definedObject({
      source: "omega_release_report",
      scorecardId: scorecard.id
    })
  }));
  const sharedMemoryLeaseLearningPlanOut = valueAfter(args, "--shared-memory-lease-learning-plan-out") ??
    valueAfter(args, "--learning-artifact-plan-out");
  if (sharedMemoryLeaseLearningPlanOut !== undefined) {
    await writeJsonFile(sharedMemoryLeaseLearningPlanOut, learningArtifactPlanToJson(sharedMemoryLeaseLearningPlan));
  }
  const materializeSharedMemoryLeaseLearning = hasFlag(args, "--materialize-learning") ||
    hasFlag(args, "--materialize-shared-memory-lease-learning") ||
    hasFlag(args, "--queue-learning-reviews") ||
    hasFlag(args, "--queue-reviews");
  const queueSharedMemoryLeaseLearningReviews = hasFlag(args, "--queue-learning-reviews") || hasFlag(args, "--queue-reviews");
  const sharedMemoryLeaseLearningOwnerId = valueAfter(args, "--learning-owner-id") ?? valueAfter(args, "--owner-id");
  const sharedMemoryLeaseLearningAuthorId = valueAfter(args, "--author-id");
  const sharedMemoryLeaseLearningReviewerId = valueAfter(args, "--reviewer-id");
  let sharedMemoryLeaseLearningMaterialization: Awaited<ReturnType<typeof materializeLearningArtifactPlan>> | undefined;
  let sharedMemoryLeaseLearningReviews: Awaited<ReturnType<typeof queueLearningArtifactReviews>> | undefined;
  if (materializeSharedMemoryLeaseLearning) {
    const evalStorePath = valueAfter(args, "--eval-store") ?? DEFAULT_EVAL_STORE;
    const regressionStorePath = valueAfter(args, "--regression-store") ?? DEFAULT_REGRESSION_STORE;
    sharedMemoryLeaseLearningMaterialization = await withEvalRegistry(evalStorePath, async (evalRegistry) =>
      materializeLearningArtifactPlan(sharedMemoryLeaseLearningPlan, {
        evalRegistry,
        regressionPackStore: new FileRegressionPackStore(regressionStorePath),
        ...(sharedMemoryLeaseLearningOwnerId !== undefined ? { ownerId: sharedMemoryLeaseLearningOwnerId } : {}),
        ...(sharedMemoryLeaseLearningAuthorId !== undefined ? { authorId: sharedMemoryLeaseLearningAuthorId } : {}),
        ...(sharedMemoryLeaseLearningReviewerId !== undefined ? { reviewerId: sharedMemoryLeaseLearningReviewerId } : {}),
        releaseId: release.id,
        environment: release.environment,
        forceNewVersion: hasFlag(args, "--force-new-version"),
        saveWithoutReview: hasFlag(args, "--save-without-review"),
        metadata: {
          source: "omega_release_report",
          scorecardId: scorecard.id,
          evalStore: evalStorePath,
          regressionStore: regressionStorePath
        }
      })
    );
    const materializationOut = valueAfter(args, "--shared-memory-lease-learning-materialization-out") ??
      valueAfter(args, "--learning-materialization-out");
    if (materializationOut !== undefined) {
      await writeJsonFile(materializationOut, learningArtifactMaterializationToJson(sharedMemoryLeaseLearningMaterialization));
    }
  }
  if (queueSharedMemoryLeaseLearningReviews && sharedMemoryLeaseLearningMaterialization !== undefined) {
    const reviewStorePath = valueAfter(args, "--learning-review-store") ?? valueAfter(args, "--review-store") ?? DEFAULT_LEARNING_REVIEW_STORE;
    sharedMemoryLeaseLearningReviews = await queueLearningArtifactReviews(
      sharedMemoryLeaseLearningMaterialization,
      new FileLearningArtifactReviewStore(reviewStorePath),
      {
        ...(sharedMemoryLeaseLearningOwnerId !== undefined ? { ownerId: sharedMemoryLeaseLearningOwnerId } : {}),
        metadata: {
          source: "omega_release_report",
          scorecardId: scorecard.id,
          releaseId: release.id
        }
      }
    );
  }
  const shipCockpitRouteDispatchPlan = createAgentReleaseShipCockpitRouteDispatchRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at"),
    targetClosureLatencyMs: optionalInt(args, "--ship-cockpit-target-closure-latency-ms")
  }));
  const a2aTrustPlan = createAgentReleaseA2ATrustRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const payload = {
    store: releaseStorePathFromArgs(args),
    release: summarizeAgentReleaseRecord(release),
    scorecard,
    summary: summarizeAgentReleaseScorecard(scorecard),
    teamProtocolPlan,
    teamProtocolPlanSummary: summarizeAgentReleaseTeamProtocolRemediationPlan(teamProtocolPlan),
    societyGovernancePlan,
    societyGovernancePlanSummary: summarizeAgentReleaseSocietyGovernanceRemediationPlan(societyGovernancePlan),
    operationalTradeoffPlan,
    operationalTradeoffPlanSummary: summarizeAgentReleaseOperationalTradeoffRemediationPlan(operationalTradeoffPlan),
    contextDriftPlan,
    contextDriftPlanSummary: summarizeAgentReleaseContextDriftRemediationPlan(contextDriftPlan),
    sharedMemoryLeasePlan,
    sharedMemoryLeasePlanSummary: summarizeAgentReleaseSharedMemoryLeaseRemediationPlan(sharedMemoryLeasePlan),
    sharedMemoryLeaseLearningPlan: learningArtifactPlanToJson(sharedMemoryLeaseLearningPlan),
    ...(sharedMemoryLeaseLearningMaterialization !== undefined
      ? { sharedMemoryLeaseLearningMaterialization: learningArtifactMaterializationToJson(sharedMemoryLeaseLearningMaterialization) }
      : {}),
    ...(sharedMemoryLeaseLearningReviews !== undefined
      ? { sharedMemoryLeaseLearningReviews: sharedMemoryLeaseLearningReviews.map((review) => learningArtifactReviewRecordToJson(review)) }
      : {}),
    shipCockpitRouteDispatchPlan,
    shipCockpitRouteDispatchPlanSummary: summarizeAgentReleaseShipCockpitRouteDispatchRemediationPlan(shipCockpitRouteDispatchPlan),
    a2aTrustPlan,
    a2aTrustPlanSummary: summarizeAgentReleaseA2ATrustRemediationPlan(a2aTrustPlan)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseScorecard(scorecard),
    formatAgentReleaseTeamProtocolRemediationPlan(teamProtocolPlan),
    formatAgentReleaseSocietyGovernanceRemediationPlan(societyGovernancePlan),
    formatAgentReleaseOperationalTradeoffRemediationPlan(operationalTradeoffPlan),
    formatAgentReleaseContextDriftRemediationPlan(contextDriftPlan),
    formatAgentReleaseSharedMemoryLeaseRemediationPlan(sharedMemoryLeasePlan),
    `Shared-memory lease learning plan: ${sharedMemoryLeaseLearningPlan.items.length} artifact${sharedMemoryLeaseLearningPlan.items.length === 1 ? "" : "s"} (${sharedMemoryLeaseLearningPlan.risk} risk)`,
    ...(sharedMemoryLeaseLearningMaterialization !== undefined
      ? [`Shared-memory lease learning materialized: ${sharedMemoryLeaseLearningMaterialization.records.length} record${sharedMemoryLeaseLearningMaterialization.records.length === 1 ? "" : "s"}`]
      : []),
    ...(sharedMemoryLeaseLearningReviews !== undefined
      ? [`Shared-memory lease learning reviews queued: ${sharedMemoryLeaseLearningReviews.length}`]
      : []),
    formatAgentReleaseShipCockpitRouteDispatchRemediationPlan(shipCockpitRouteDispatchPlan),
    formatAgentReleaseA2ATrustRemediationPlan(a2aTrustPlan)
  ]);
}

async function releaseA2ATrustRemediation(args: string[], io: ReleaseCommandIo): Promise<void> {
  const id = firstPositionalArg(args, RELEASE_REPORT_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const release = await requiredRelease(args, id);
  const scorecard = createAgentReleaseScorecard(release, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const plan = createAgentReleaseA2ATrustRemediationPlan(scorecard, definedObject({
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const recoveredDispatches = await recoveredA2ATrustDispatchesFromArgs(args, releaseEvidenceReportingReader());
  const recovery = createAgentReleaseA2ATrustRemediationRecovery(plan, recoveredDispatches, definedObject({
    generatedAt: valueAfter(args, "--generated-at"),
    mode: hasFlag(args, "--execute") || hasFlag(args, "--apply") ? "apply" : "dry_run",
    actor: valueAfter(args, "--actor"),
    approved: hasFlag(args, "--approved") || hasFlag(args, "--approve"),
    approvalId: valueAfter(args, "--approval-id"),
    approvedBy: valueAfter(args, "--approved-by") ?? valueAfter(args, "--actor"),
    approvedAt: valueAfter(args, "--approved-at"),
    approvalSummary: valueAfter(args, "--approval-summary") ?? valueAfter(args, "--summary") ?? valueAfter(args, "--reason"),
    route: a2aTrustRemediationRouteFromArgs(args)
  }));
  const recordedRecovery = hasFlag(args, "--record") || valueAfter(args, "--recovery-store") !== undefined
    ? await new FileAgentReleaseA2ATrustRemediationRecoveryStore(a2aTrustRecoveryStorePathFromArgs(args)).recordRecovery(recovery)
    : undefined;
  const payload = {
    store: releaseStorePathFromArgs(args),
    recoveryStore: a2aTrustRecoveryStorePathFromArgs(args),
    release: summarizeAgentReleaseRecord(release),
    scorecard,
    plan,
    planSummary: summarizeAgentReleaseA2ATrustRemediationPlan(plan),
    recovery,
    recoverySummary: summarizeAgentReleaseA2ATrustRemediationRecovery(recovery),
    recorded: recordedRecovery !== undefined
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseA2ATrustRemediationPlan(plan),
    formatAgentReleaseA2ATrustRemediationRecovery(recovery)
  ]);
}

async function releaseA2ATrustRecoveries(args: string[], io: ReleaseCommandIo): Promise<void> {
  const store = new FileAgentReleaseA2ATrustRemediationRecoveryStore(a2aTrustRecoveryStorePathFromArgs(args));
  const recoveries = await store.listRecoveries(definedObject({
    id: valueAfter(args, "--recovery-id") ?? valueAfter(args, "--id"),
    planId: valueAfter(args, "--plan-id"),
    releaseId: valueAfter(args, "--release-id"),
    agentId: valueAfter(args, "--agent-id"),
    environment: valueAfter(args, "--environment"),
    mode: a2aTrustRemediationModeFromArgs(args),
    status: a2aTrustRemediationStatusFromArgs(args),
    ownerId: valueAfter(args, "--owner-id") ?? valueAfter(args, "--owner"),
    teamId: valueAfter(args, "--team-id") ?? valueAfter(args, "--team"),
    queueId: valueAfter(args, "--queue-id") ?? valueAfter(args, "--queue"),
    priority: a2aTrustRemediationPriorityFromArgs(args),
    limit: optionalInt(args, "--limit")
  }));
  output(io, args, {
    recoveryStore: a2aTrustRecoveryStorePathFromArgs(args),
    count: recoveries.length,
    recoveries,
    summaries: recoveries.map(summarizeAgentReleaseA2ATrustRemediationRecovery)
  }, recoveries.length === 0
    ? [`No A2A trust recoveries found in ${a2aTrustRecoveryStorePathFromArgs(args)}.`]
    : recoveries.slice(-5).map(formatAgentReleaseA2ATrustRemediationRecovery));
}

async function releaseA2ATrustRecoveryRehearse(args: string[], io: ReleaseCommandIo): Promise<void> {
  const id = firstPositionalArg(args, RELEASE_A2A_TRUST_RECOVERY_REHEARSAL_VALUE_FLAGS) ??
    valueAfter(args, "--recovery-id") ??
    valueAfter(args, "--id");
  if (id === undefined) {
    throw new Error("A2A trust recovery rehearsal requires a recovery id.");
  }
  const store = new FileAgentReleaseA2ATrustRemediationRecoveryStore(a2aTrustRecoveryStorePathFromArgs(args));
  const recovery = await store.getRecovery(id);
  if (recovery === undefined) {
    throw new Error(`A2A trust recovery not found: ${id}`);
  }
  const rehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(recovery, definedObject({
    generatedAt: valueAfter(args, "--generated-at"),
    recoveredDispatches: await recoveredA2ATrustDispatchesFromArgs(args, releaseEvidenceReportingReader()),
    requireApproval: hasFlag(args, "--allow-unapproved") ? false : undefined,
    requireRecoveredEvidence: hasFlag(args, "--allow-missing-evidence") ? false : undefined
  }));
  const payload = {
    recoveryStore: a2aTrustRecoveryStorePathFromArgs(args),
    recovery: summarizeAgentReleaseA2ATrustRemediationRecovery(recovery),
    rehearsal,
    rehearsalSummary: summarizeAgentReleaseA2ATrustRemediationRecoveryRehearsal(rehearsal)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseA2ATrustRemediationRecovery(recovery),
    formatAgentReleaseA2ATrustRemediationRecoveryRehearsal(rehearsal)
  ]);
}

async function releaseA2ATrustRecoveryRollbackRehearse(args: string[], io: ReleaseCommandIo): Promise<void> {
  const id = firstPositionalArg(args, RELEASE_A2A_TRUST_RECOVERY_ROLLBACK_VALUE_FLAGS) ??
    valueAfter(args, "--recovery-id") ??
    valueAfter(args, "--id");
  if (id === undefined) {
    throw new Error("A2A trust recovery rollback rehearsal requires a recovery id.");
  }
  const store = new FileAgentReleaseA2ATrustRemediationRecoveryStore(a2aTrustRecoveryStorePathFromArgs(args));
  const recovery = await store.getRecovery(id);
  if (recovery === undefined) {
    throw new Error(`A2A trust recovery not found: ${id}`);
  }
  const actionIds = uniqueArgValues([
    ...csvValuesAfter(args, "--action-id"),
    ...csvValuesAfter(args, "--action")
  ]);
  const rollbackRehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(
    recovery,
    await a2aTrustRecoveryRehearsalFromArgs(args),
    definedObject({
      generatedAt: valueAfter(args, "--rehearsed-at") ?? valueAfter(args, "--generated-at") ?? valueAfter(args, "--at") ?? valueAfter(args, "--now"),
      actionIds: actionIds.length > 0 ? actionIds : undefined,
      requireRestorableRecoveryRehearsal: hasFlag(args, "--allow-missing-rehearsal") ? false : undefined
    })
  );
  const payload = {
    recoveryStore: a2aTrustRecoveryStorePathFromArgs(args),
    recovery: summarizeAgentReleaseA2ATrustRemediationRecovery(recovery),
    rollbackRehearsal,
    rollbackRehearsalSummary: summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(rollbackRehearsal)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseA2ATrustRemediationRecovery(recovery),
    formatAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(rollbackRehearsal)
  ]);
}

async function releaseA2ATrustRecoveryRollback(args: string[], io: ReleaseCommandIo): Promise<void> {
  const id = firstPositionalArg(args, RELEASE_A2A_TRUST_RECOVERY_ROLLBACK_VALUE_FLAGS) ??
    valueAfter(args, "--recovery-id") ??
    valueAfter(args, "--id");
  if (id === undefined) {
    throw new Error("A2A trust recovery rollback requires a recovery id.");
  }
  const store = new FileAgentReleaseA2ATrustRemediationRecoveryStore(a2aTrustRecoveryStorePathFromArgs(args));
  const recovery = await store.getRecovery(id);
  if (recovery === undefined) {
    throw new Error(`A2A trust recovery not found: ${id}`);
  }
  const actionIds = uniqueArgValues([
    ...csvValuesAfter(args, "--action-id"),
    ...csvValuesAfter(args, "--action")
  ]);
  const rollback = await applyAgentReleaseA2ATrustRemediationRecoveryRollback(
    store,
    recovery,
    await a2aTrustRecoveryRehearsalFromArgs(args),
    definedObject({
      mode: hasFlag(args, "--execute") || hasFlag(args, "--apply") ? "apply" : "dry_run",
      actor: valueAfter(args, "--actor"),
      at: valueAfter(args, "--rolled-back-at") ?? valueAfter(args, "--at") ?? valueAfter(args, "--now"),
      approved: hasFlag(args, "--approved") || hasFlag(args, "--approve"),
      approvalId: valueAfter(args, "--approval-id"),
      approvedBy: valueAfter(args, "--approved-by") ?? valueAfter(args, "--actor"),
      approvedAt: valueAfter(args, "--approved-at"),
      approvalSummary: valueAfter(args, "--approval-summary") ?? valueAfter(args, "--summary") ?? valueAfter(args, "--reason"),
      actionIds: actionIds.length > 0 ? actionIds : undefined,
      requireRestorableRecoveryRehearsal: hasFlag(args, "--allow-missing-rehearsal") ? false : undefined
    })
  );
  const payload = {
    recoveryStore: a2aTrustRecoveryStorePathFromArgs(args),
    recovery: summarizeAgentReleaseA2ATrustRemediationRecovery(recovery),
    rollback,
    rollbackSummary: summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackApplication(rollback)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseA2ATrustRemediationRecovery(recovery),
    formatAgentReleaseA2ATrustRemediationRecoveryRollbackApplication(rollback)
  ]);
}

async function releaseA2ATrustRepairPolicyPlan(args: string[], io: ReleaseCommandIo): Promise<void> {
  const releases = await (await releaseStoreFromArgs(args)).listReleases(definedObject({
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args),
    limit: optionalInt(args, "--release-limit") ?? optionalInt(args, "--limit")
  }) as AgentReleaseFilter);
  const trend = createAgentReleaseA2ATrustRepairQualityTrend(releases, definedObject({
    generatedAt: valueAfter(args, "--generated-at"),
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args),
    limit: optionalInt(args, "--limit"),
    minRollbacks: optionalInt(args, "--min-rollbacks") ?? optionalInt(args, "--min-reversals"),
    maxGroups: optionalInt(args, "--max-groups")
  }));
  const basePolicy = await a2aTrustRepairQualityBasePolicyFromArgs(args, releases);
  const plan = createAgentReleaseA2ATrustRepairQualityPolicyPlan(trend, definedObject({
    generatedAt: valueAfter(args, "--generated-at"),
    ...(basePolicy !== undefined ? { basePolicy } : {}),
    minSeverity: alertSeverityFromArgs(args),
    maxRecommendations: optionalInt(args, "--max-recommendations"),
    minRecoveryMaxAgeMs: optionalInt(args, "--min-recovery-max-age-ms"),
    minRehearsalMaxAgeMs: optionalInt(args, "--min-rehearsal-max-age-ms")
  }));
  const payload = {
    store: releaseStorePathFromArgs(args),
    count: releases.length,
    trend,
    trendSummary: summarizeAgentReleaseA2ATrustRepairQualityTrend(trend),
    plan,
    summary: summarizeAgentReleaseA2ATrustRepairQualityPolicyPlan(plan)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseA2ATrustRepairQualityTrend(trend),
    formatAgentReleaseA2ATrustRepairQualityPolicyPlan(plan)
  ]);
}

async function releaseA2ATrustRepairPolicyApply(
  args: string[],
  io: ReleaseCommandIo
): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication> {
  const planPath = valueAfter(args, "--plan") ??
    valueAfter(args, "--policy-plan") ??
    firstPositionalArg(args, RELEASE_A2A_TRUST_REPAIR_POLICY_APPLY_VALUE_FLAGS);
  if (planPath === undefined) {
    throw new Error("A2A trust repair policy apply requires --plan trust.policy-plan.json.");
  }
  const plan = a2aTrustRepairQualityPolicyPlanFromJson(await readJsonInput(planPath, "omega release"), planPath);
  const application = applyAgentReleaseA2ATrustRepairQualityPolicyPlan(plan, definedObject({
    mode: hasFlag(args, "--execute") || hasFlag(args, "--apply") ? "apply" : "dry_run",
    actor: valueAfter(args, "--actor"),
    at: valueAfter(args, "--applied-at") ?? valueAfter(args, "--at") ?? valueAfter(args, "--now"),
    approved: hasFlag(args, "--approved") || hasFlag(args, "--approve"),
    approvalId: valueAfter(args, "--approval-id"),
    approvedBy: valueAfter(args, "--approved-by") ?? valueAfter(args, "--actor"),
    approvedAt: valueAfter(args, "--approved-at"),
    approvalSummary: valueAfter(args, "--approval-summary") ?? valueAfter(args, "--summary") ?? valueAfter(args, "--reason"),
    requireRecommendations: hasFlag(args, "--allow-empty-policy") ? false : undefined,
    metadata: jsonMetadataFromArgs(args)
  }));
  const payload = {
    planPath,
    plan: summarizeAgentReleaseA2ATrustRepairQualityPolicyPlan(plan),
    application,
    applicationSummary: summarizeAgentReleaseA2ATrustRepairQualityPolicyApplication(application)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseA2ATrustRepairQualityPolicyPlan(plan),
    formatAgentReleaseA2ATrustRepairQualityPolicyApplication(application)
  ]);
  return application;
}

async function releaseA2ATrustRepairPolicyRollback(
  args: string[],
  io: ReleaseCommandIo
): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication> {
  const applicationPath = valueAfter(args, "--application") ??
    valueAfter(args, "--policy-application") ??
    valueAfter(args, "--a2a-trust-repair-policy") ??
    firstPositionalArg(args, RELEASE_A2A_TRUST_REPAIR_POLICY_ROLLBACK_VALUE_FLAGS);
  if (applicationPath === undefined) {
    throw new Error("A2A trust repair policy rollback requires --application trust.policy.json.");
  }
  const application = a2aTrustRepairQualityPolicyApplicationFromJson(
    await readJsonInput(applicationPath, "omega release"),
    applicationPath
  );
  const rollback = rollbackAgentReleaseA2ATrustRepairQualityPolicyApplication(application, definedObject({
    mode: hasFlag(args, "--execute") || hasFlag(args, "--apply") ? "apply" : "dry_run",
    actor: valueAfter(args, "--actor"),
    at: valueAfter(args, "--rolled-back-at") ?? valueAfter(args, "--at") ?? valueAfter(args, "--now"),
    approved: hasFlag(args, "--approved") || hasFlag(args, "--approve"),
    approvalId: valueAfter(args, "--approval-id"),
    approvedBy: valueAfter(args, "--approved-by") ?? valueAfter(args, "--actor"),
    approvedAt: valueAfter(args, "--approved-at"),
    approvalSummary: valueAfter(args, "--approval-summary") ?? valueAfter(args, "--summary") ?? valueAfter(args, "--reason"),
    metadata: jsonMetadataFromArgs(args)
  }));
  const payload = {
    applicationPath,
    application: summarizeAgentReleaseA2ATrustRepairQualityPolicyApplication(application),
    rollback,
    rollbackSummary: summarizeAgentReleaseA2ATrustRepairQualityPolicyRollback(rollback)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseA2ATrustRepairQualityPolicyApplication(application),
    formatAgentReleaseA2ATrustRepairQualityPolicyRollback(rollback)
  ]);
  return rollback;
}

async function releaseOnlineEvals(args: string[], io: ReleaseCommandIo): Promise<number> {
  const id = firstPositionalArg(args, RELEASE_ONLINE_EVAL_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const release = await requiredRelease(args, id);
  const runStorePath = runStorePathFromArgs(args);
  const tags = uniqueArgValues([
    ...csvValuesAfter(args, "--tag"),
    ...csvValuesAfter(args, "--tags")
  ]);
  const runs = await withDurableRunStore(runStorePath, (runStore) => runStore.list());
  const observations = runs
    .map((run) => createAgentOnlineEvalObservationFromDurableRun(run, {
      tags: tags.length > 0 ? tags : undefined,
      metadata: {
        source: "cli-release-online-eval"
      }
    }))
    .filter((observation): observation is AgentOnlineEvalObservation => observation !== undefined);
  const window = evaluateAgentReleaseOnlineEvalWindow(
    release,
    observations,
    releaseOnlineEvalPolicyFromArgs(args),
    definedObject({
      evaluatedAt: valueAfter(args, "--evaluated-at") ?? valueAfter(args, "--evaluatedAt")
    })
  );
  const payload = {
    store: releaseStorePathFromArgs(args),
    runStore: runStorePath,
    release: summarizeAgentReleaseRecord(release),
    onlineEval: window,
    summary: summarizeAgentReleaseOnlineEvalWindow(window)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [formatAgentReleaseOnlineEvalWindow(window)]);
  return verdictCode(window.status === "failed" ? 1 : 0);
}

async function releaseOnlineEvalWorker(args: string[], io: ReleaseCommandIo): Promise<void> {
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--id") ?? "release-online-eval";
  const store = await releaseStoreFromArgs(args);
  const releases = await store.listReleases(definedObject({
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args)
  }) as AgentReleaseFilter);
  const workerRunStorePath = onlineEvalWorkerRunStorePathFromArgs(args);
  const durableRunStorePath = runStorePathFromArgs(args);
  const tags = uniqueArgValues([
    ...csvValuesAfter(args, "--tag"),
    ...csvValuesAfter(args, "--tags")
  ]);
  const durableRuns = await withDurableRunStore(durableRunStorePath, (durableRunStore) => durableRunStore.list());
  const observations = durableRuns
    .map((run) => createAgentOnlineEvalObservationFromDurableRun(run, {
      tags: tags.length > 0 ? tags : undefined,
      metadata: {
        source: "cli-release-online-eval-worker",
        scheduleId
      }
    }))
    .filter((observation): observation is AgentOnlineEvalObservation => observation !== undefined);
  const workerRun = await withAgentReleaseOnlineEvalWorkerRunStore(workerRunStorePath, (runStore) => runAgentReleaseOnlineEvalWorkerCycle({
    schedule: {
      id: scheduleId,
      intervalMs: intervalMsFromArgs(args),
      agentId: valueAfter(args, "--agent-id"),
      environment: environmentFromArgs(args),
      statuses: valuesAfter(args, "--status").length > 0
        ? valuesAfter(args, "--status").map((status) => statusFromValue(status))
        : undefined,
      maxReleases: optionalInt(args, "--limit") ?? optionalInt(args, "--max-releases"),
      policy: releaseOnlineEvalPolicyFromArgs(args),
      tags: tags.length > 0 ? tags : undefined,
      promotionGate: releaseOnlineEvalPromotionGateFromArgs(args)
    },
    releases,
    observations,
    now: valueAfter(args, "--now") ?? valueAfter(args, "--evaluated-at") ?? valueAfter(args, "--evaluatedAt"),
    force: hasFlag(args, "--force"),
    releaseStore: store,
    runStore,
    recordSkippedRuns: hasFlag(args, "--record-skipped")
  }));
  const payload = {
    store: releaseStorePathFromArgs(args),
    runStore: runStorePathFromArgs(args),
    workerRunStore: workerRunStorePath,
    workerRun,
    summary: summarizeAgentReleaseOnlineEvalWorkerRun(workerRun)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [formatAgentReleaseOnlineEvalWorkerRun(workerRun)]);
}

async function releaseOnlineEvalWorkerRuns(args: string[], io: ReleaseCommandIo): Promise<void> {
  const workerRunStorePath = onlineEvalWorkerRunStorePathFromArgs(args);
  const runs = await withAgentReleaseOnlineEvalWorkerRunStore(workerRunStorePath, (store) => store.listRuns(definedObject({
    scheduleId: valueAfter(args, "--schedule-id") ?? valueAfter(args, "--id"),
    status: onlineEvalWorkerStatusFromArgs(args),
    limit: optionalInt(args, "--limit")
  })));
  output(io, args, {
    workerRunStore: workerRunStorePath,
    count: runs.length,
    runs,
    summaries: runs.map((run) => summarizeAgentReleaseOnlineEvalWorkerRun(run))
  }, runs.map((run) => `${run.id} ${run.scheduleId} ${run.status} ${run.startedAt}`));
}

async function releaseCompare(args: string[], io: ReleaseCommandIo): Promise<void> {
  const positional = positionalArgs(args, RELEASE_COMPARE_VALUE_FLAGS);
  const baselineId = valueAfter(args, "--baseline") ?? valueAfter(args, "--from") ?? positional[0];
  const candidateId = valueAfter(args, "--candidate") ?? valueAfter(args, "--to") ?? positional[1];
  const baseline = await requiredRelease(args, baselineId);
  const candidate = await requiredRelease(args, candidateId);
  const generatedAt = valueAfter(args, "--generated-at");
  const baselineScorecard = createAgentReleaseScorecard(baseline, definedObject({ generatedAt }));
  const candidateScorecard = createAgentReleaseScorecard(candidate, definedObject({ generatedAt }));
  const comparison = compareAgentReleaseScorecards(baselineScorecard, candidateScorecard, definedObject({ generatedAt }));
  const payload = {
    store: releaseStorePathFromArgs(args),
    baseline: summarizeAgentReleaseRecord(baseline),
    candidate: summarizeAgentReleaseRecord(candidate),
    baselineScorecard: summarizeAgentReleaseScorecard(baselineScorecard),
    candidateScorecard: summarizeAgentReleaseScorecard(candidateScorecard),
    comparison,
    summary: summarizeAgentReleaseScorecardComparison(comparison)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [formatAgentReleaseScorecardComparison(comparison)]);
}

async function releaseHistory(args: string[], io: ReleaseCommandIo): Promise<void> {
  const releases = await (await releaseStoreFromArgs(args)).listReleases(definedObject({
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args)
  }) as AgentReleaseFilter);
  const history = createAgentReleaseScorecardHistory(releases, definedObject({
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args),
    limit: optionalInt(args, "--limit"),
    minScoreRegression: optionalNumber(args, "--min-score-regression"),
    maxBlockingRegressions: optionalInt(args, "--max-blocking-regressions"),
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const payload = {
    store: releaseStorePathFromArgs(args),
    history,
    summary: summarizeAgentReleaseScorecardHistory(history)
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [formatAgentReleaseScorecardHistory(history)]);
}

async function releaseAlerts(args: string[], io: ReleaseCommandIo): Promise<void> {
  const releases = await (await releaseStoreFromArgs(args)).listReleases(definedObject({
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args)
  }) as AgentReleaseFilter);
  const history = createAgentReleaseScorecardHistory(releases, definedObject({
    agentId: valueAfter(args, "--agent-id"),
    environment: environmentFromArgs(args),
    limit: optionalInt(args, "--limit"),
    minScoreRegression: optionalNumber(args, "--min-score-regression"),
    maxBlockingRegressions: optionalInt(args, "--max-blocking-regressions"),
    generatedAt: valueAfter(args, "--generated-at")
  }));
  const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, definedObject({
    generatedAt: valueAfter(args, "--generated-at"),
    cadence: alertCadenceFromArgs(args),
    minSeverity: alertSeverityFromArgs(args),
    maxDeliveries: optionalInt(args, "--max-deliveries"),
    sinks: alertSinksFromArgs(args)
  }));
  const dispatchResult = hasFlag(args, "--dispatch") || hasFlag(args, "--send")
    ? await dispatchAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan, {
      dispatchedAt: valueAfter(args, "--dispatched-at") ?? valueAfter(args, "--generated-at"),
      dryRun: !hasFlag(args, "--execute"),
      maxDeliveries: optionalInt(args, "--max-deliveries"),
      store: new FileAgentReleaseScorecardAlertDispatchStore(alertDispatchStorePathFromArgs(args))
    })
    : undefined;
  const payload = {
    store: releaseStorePathFromArgs(args),
    dispatchStore: alertDispatchStorePathFromArgs(args),
    history,
    deliveryPlan,
    ...(dispatchResult !== undefined ? { dispatchResult } : {}),
    summary: summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan),
    ...(dispatchResult !== undefined ? { dispatchSummary: summarizeAgentReleaseScorecardAlertDispatchResult(dispatchResult) } : {})
  };
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, payload);
  }
  output(io, args, payload, [
    formatAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan),
    ...(dispatchResult !== undefined ? [formatAgentReleaseScorecardAlertDispatchResult(dispatchResult)] : [])
  ]);
}

async function releaseAlertDispatches(args: string[], io: ReleaseCommandIo): Promise<void> {
  const store = new FileAgentReleaseScorecardAlertDispatchStore(alertDispatchStorePathFromArgs(args));
  const dispatches = await store.listDispatches(definedObject({
    planId: valueAfter(args, "--plan-id"),
    deliveryId: valueAfter(args, "--delivery-id"),
    sinkId: valueAfter(args, "--sink-id"),
    status: alertDispatchStatusFromArgs(args),
    limit: optionalInt(args, "--limit")
  }));
  const payload = {
    dispatchStore: alertDispatchStorePathFromArgs(args),
    count: dispatches.length,
    dispatches,
    summaries: dispatches.map(summarizeAgentReleaseScorecardAlertDispatchResult)
  };
  output(io, args, payload, dispatches.length === 0
    ? [`No release alert dispatches found in ${alertDispatchStorePathFromArgs(args)}.`]
    : dispatches.slice(-5).map(formatAgentReleaseScorecardAlertDispatchResult));
}

async function releasePromote(args: string[], io: ReleaseCommandIo): Promise<number> {
  const id = firstPositionalArg(args, RELEASE_MUTATION_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const store = await releaseStoreFromArgs(args);
  const release = await requiredRelease(args, id);
  const environment = environmentFromArgs(args);

  const refusal = await agentReleasePromotionRefusal(release, environment ?? release.environment, valueAfter(args, "--capabilities"));
  if (refusal !== undefined) {
    output(io, args, refusal.payload, [...refusal.lines, ...promotionCapabilitiesHint(refusal.payload, args)]);
    return 1;
  }

  const promoted = await store.saveRelease(createPromotedAgentReleaseRecord(release, definedObject({
    environment,
    promotedBy: valueAfter(args, "--promoted-by") ?? valueAfter(args, "--actor"),
    reason: valueAfter(args, "--reason"),
    metadata: metadataFromArgs(args)
  }) as Parameters<typeof createPromotedAgentReleaseRecord>[1]));
  output(io, args, {
    store: releaseStorePathFromArgs(args),
    promoted: true,
    release: agentReleaseRecordToJson(promoted)
  }, [formatAgentRelease(promoted)]);
  return 0;
}

/**
 * Refuses a promotion the release record or the bound agent spec cannot carry.
 *
 * Two independent checks, both re-run at promotion time:
 * 1. the record's own gates - a blocked or review_required release never promotes;
 * 2. the bound AgentSpec's contract readiness, re-evaluated against the same
 *    registries `omega contract` and `omega run` use, so a record created
 *    before the readiness fix cannot cross an environment boundary either.
 */
/**
 * Contract reasons that travel with the spec rather than with this machine.
 *
 * A declared tool or skill nothing registers makes the agent unrunnable
 * wherever it is deployed, so it must block promotion. Model resolution and
 * contract-policy evaluation depend on the provider registry the CLI happens to
 * hold, which is not the deployment's; the release record's own gates already
 * settled those when the release was created.
 */
const PROMOTION_BLOCKING_CONTRACT_REASON_CODES = new Set<AgentContractReadinessReasonCode>([
  "tool.unregistered",
  "skill.unregistered",
  "handoff.unregistered"
]);

function isPromotionBlockingContractReason(reason: AgentContractReadinessReason): boolean {
  return reason.severity === "error" && PROMOTION_BLOCKING_CONTRACT_REASON_CODES.has(reason.code);
}

async function agentReleasePromotionRefusal(
  release: AgentReleaseRecord,
  environment: AgentReleaseEnvironment, capabilitiesFile?: string
): Promise<{ readonly payload: JsonObject; readonly lines: string[] } | undefined> {
  const reasons: JsonObject[] = [];

  try {
    assertAgentReleaseReady(release);
  } catch (error) {
    reasons.push({
      code: "release.not_ready",
      path: "$.gates",
      message: maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))
    });
  }

  // Promote runs in the project directory: the project's declared capabilities
  // (omega.capabilities.json in cwd, or the --capabilities file) count here as they
  // do for `contract`, `run` and `release create` (OMEGA-QA-006 / OMEGA-QA-017).
  const contractReadiness = evaluateSpecContractReadiness(release.agent, {
    providers: releaseContractProviders(release.agent.model),
    ...(await projectRuntimeCapabilities({ explicit: capabilitiesFile }))
  });
  for (const reason of contractReadiness.reasons.filter(isPromotionBlockingContractReason)) {
    reasons.push({ code: reason.code, path: reason.path, message: reason.message });
  }

  if (reasons.length === 0) {
    return undefined;
  }
  return {
    payload: {
      promoted: false,
      releaseId: release.id,
      environment,
      releaseStatus: release.status,
      contractReadiness: summarizeAgentContractReadiness(contractReadiness),
      reasonCount: reasons.length,
      reasons
    },
    lines: [
      `Promotion refused: ${release.id} -> ${environment}`,
      `Release status: ${release.status}`,
      `Contract readiness: ${contractReadiness.status} (runnable: ${contractReadiness.runnable ? "yes" : "no"})`,
      "Reasons:",
      ...reasons.map((reason) => `- ${String(reason.code)} ${String(reason.path)}: ${String(reason.message)}`)
    ]
  };
}

async function releaseRollback(args: string[], io: ReleaseCommandIo): Promise<void> {
  const id = firstPositionalArg(args, RELEASE_MUTATION_VALUE_FLAGS) ?? valueAfter(args, "--id");
  const store = await releaseStoreFromArgs(args);
  const release = await requiredRelease(args, id);
  const rolledBack = await store.saveRelease(createRolledBackAgentReleaseRecord(release, definedObject({
    rolledBackBy: valueAfter(args, "--rolled-back-by") ?? valueAfter(args, "--actor"),
    reason: valueAfter(args, "--reason"),
    metadata: metadataFromArgs(args)
  }) as Parameters<typeof createRolledBackAgentReleaseRecord>[1]));
  output(io, args, { store: releaseStorePathFromArgs(args), release: agentReleaseRecordToJson(rolledBack) }, [formatAgentRelease(rolledBack)]);
}

async function promptVersionsFromArgs(args: string[], agent: Parameters<typeof createPromptVersionFromAgentSpec>[0]): Promise<PromptVersion[]> {
  const promptStore = new FilePromptRegistry(promptStorePathFromArgs(args));
  const versions: PromptVersion[] = [];
  for (const id of valuesAfter(args, "--prompt-version")) {
    const version = await promptStore.getVersion(id);
    if (version === undefined) {
      throw new Error(`Prompt version not found: ${id}`);
    }
    versions.push(version);
  }
  const promptId = valueAfter(args, "--prompt-id");
  if (promptId !== undefined) {
    const latest = await promptStore.latestVersion(promptId);
    if (latest === undefined) {
      throw new Error(`Prompt not found: ${promptId}`);
    }
    versions.push(latest);
  }
  if (hasFlag(args, "--capture-prompt")) {
    versions.push(await promptStore.createVersion(createPromptVersionFromAgentSpec(agent, definedObject({
      promptId,
      label: valueAfter(args, "--label"),
      authorId: valueAfter(args, "--created-by") ?? valueAfter(args, "--actor"),
      tags: ["release"]
    }))));
  }
  return uniqueBy(versions, (version) => version.id);
}

async function evalResultsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<EvalSuiteResult[]> {
  const results: EvalSuiteResult[] = [];
  for (const [flag, filePath] of flaggedValuesAfter(args, "--eval-result")) {
    results.push(evalResultFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return results;
}

async function simulationResultsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<SimulationResult[]> {
  const results: SimulationResult[] = [];
  for (const [flag, filePath] of flaggedValuesAfter(args, "--simulation-result")) {
    results.push(simulationResultFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return results;
}

async function releaseArtifactsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseArtifact[]> {
  const artifacts: AgentReleaseArtifact[] = [];
  for (const [flag, filePath] of flaggedValuesAfter(args, "--release-artifact").concat(flaggedValuesAfter(args, "--artifact"))) {
    artifacts.push(...releaseArtifactsFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return artifacts;
}

interface ImportedAppProofEvidence {
  readonly evalResults: readonly EvalSuiteResult[];
  readonly workflowEvalResults: readonly WorkflowEvalSuiteResult[];
  readonly simulationResults: readonly SimulationResult[];
  readonly artifacts: readonly AgentReleaseArtifact[];
  readonly workflowRoomProofLinks: readonly AgentReleaseWorkflowRoomProofLink[];
  readonly workflowRoomProofRepairExecutions: readonly AgentReleaseWorkflowRoomProofRepairExecution[];
  readonly shipCockpitRouteDispatches: readonly AgentReleaseShipCockpitRouteDispatch[];
}

async function appProofReleaseEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<ImportedAppProofEvidence> {
  const evidence: Mutable<ImportedAppProofEvidence> = {
    evalResults: [],
    workflowEvalResults: [],
    simulationResults: [],
    artifacts: [],
    workflowRoomProofLinks: [],
    workflowRoomProofRepairExecutions: [],
    shipCockpitRouteDispatches: []
  };
  for (const [flag, filePath] of flaggedValuesAfter(args, "--app-proof-evidence").concat(flaggedValuesAfter(args, "--proof-evidence"))) {
    const imported = appProofReleaseEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath);
    evidence.evalResults = [...evidence.evalResults, ...imported.evalResults];
    evidence.workflowEvalResults = [...evidence.workflowEvalResults, ...imported.workflowEvalResults];
    evidence.simulationResults = [...evidence.simulationResults, ...imported.simulationResults];
    evidence.artifacts = [...evidence.artifacts, ...imported.artifacts];
    evidence.workflowRoomProofLinks = [...evidence.workflowRoomProofLinks, ...imported.workflowRoomProofLinks];
    evidence.workflowRoomProofRepairExecutions = [...evidence.workflowRoomProofRepairExecutions, ...imported.workflowRoomProofRepairExecutions];
    evidence.shipCockpitRouteDispatches = [...evidence.shipCockpitRouteDispatches, ...imported.shipCockpitRouteDispatches];
  }
  return evidence;
}

async function workflowEvalResultsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<WorkflowEvalSuiteResult[]> {
  const results: WorkflowEvalSuiteResult[] = [];
  for (const [flag, filePath] of flaggedValuesAfter(args, "--workflow-eval-result")) {
    results.push(workflowEvalResultFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return results;
}

async function runtimeSessionCommunicationWorkflowEvalResultsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<WorkflowEvalSuiteResult[]> {
  const results: WorkflowEvalSuiteResult[] = [];
  const files = flaggedValuesAfter(args, "--runtime-session-communication-eval")
    .concat(flaggedValuesAfter(args, "--runtime-session-communication-eval-result"));
  for (const [flag, filePath] of files) {
    results.push(workflowEvalResultFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return results;
}

async function workflowRoomProofLinksFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseWorkflowRoomProofLink[]> {
  const links: AgentReleaseWorkflowRoomProofLink[] = [];
  for (const [flag, filePath] of flaggedValuesAfter(args, "--workflow-room-proof-link")) {
    links.push(...workflowRoomProofLinksFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return links;
}

async function workflowRoomProofRepairExecutionsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseWorkflowRoomProofRepairExecution[]> {
  const executions: AgentReleaseWorkflowRoomProofRepairExecution[] = [];
  for (const [flag, filePath] of flaggedValuesAfter(args, "--workflow-room-proof-repair-execution").concat(flaggedValuesAfter(args, "--workflow-room-proof-repair-receipt"))) {
    executions.push(...workflowRoomProofRepairExecutionsFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return executions;
}

async function shipCockpitRouteDispatchesFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseShipCockpitRouteDispatch[]> {
  const dispatches: AgentReleaseShipCockpitRouteDispatch[] = [];
  const files = flaggedValuesAfter(args, "--ship-cockpit-route-dispatch")
    .concat(flaggedValuesAfter(args, "--ship-cockpit-route-dispatch-receipt"))
    .concat(flaggedValuesAfter(args, "--ship-route-dispatch"));
  for (const [flag, filePath] of files) {
    dispatches.push(...shipCockpitRouteDispatchesFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return dispatches;
}

async function frameworkCheckResultFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<FrameworkBundleCheckResult | undefined> {
  const files = flaggedValuesAfter(args, "--framework-check-result");
  if (files.length === 0) {
    return undefined;
  }
  if (files.length > 1) {
    throw new Error("Only one --framework-check-result can be attached to a release.");
  }
  return frameworkCheckResultFromJson(await readReleaseEvidenceJson(evidenceReader, ...files[0]!), files[0]![1]);
}

async function sdkConformanceReportsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<OmegaSdkConformanceReport[]> {
  const reports: OmegaSdkConformanceReport[] = [];
  const files = flaggedValuesAfter(args, "--sdk-conformance-report")
    .concat(flaggedValuesAfter(args, "--sdk-conformance"))
    .concat(flaggedValuesAfter(args, "--sdk-conformance-result"));
  for (const [flag, filePath] of files) {
    reports.push(sdkConformanceReportFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return reports;
}

async function deploymentTargetsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentDeploymentTarget[]> {
  const targets: AgentDeploymentTarget[] = [];
  for (const [flag, filePath] of flaggedValuesAfter(args, "--deployment-target")) {
    targets.push(...deploymentTargetsFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  const endpoint = valueAfter(args, "--deployment-endpoint") ?? valueAfter(args, "--deployment-url");
  const kind = valueAfter(args, "--deployment-kind");
  const status = valueAfter(args, "--deployment-status");
  if (endpoint !== undefined || kind !== undefined || status !== undefined) {
    const target: Mutable<AgentDeploymentTarget> = {
      id: valueAfter(args, "--deployment-id") ?? deploymentTargetIdFromValue(endpoint ?? kind ?? "target"),
      kind: deploymentTargetKindFromValue(kind ?? "local_server"),
      // Nothing probes the endpoint here, so a flag-built target is only
      // `planned` until --deployment-status says otherwise.
      status: deploymentTargetStatusFromValue(status ?? "planned")
    };
    const name = valueAfter(args, "--deployment-name");
    if (name !== undefined) target.name = name;
    const environment = environmentFromArgs(args);
    if (environment !== undefined) target.environment = environment;
    if (endpoint !== undefined) target.endpoint = endpoint;
    const healthUrl = valueAfter(args, "--deployment-health-url");
    if (healthUrl !== undefined) target.healthUrl = healthUrl;
    const adapter = valueAfter(args, "--deployment-adapter");
    if (adapter !== undefined) target.adapter = adapter;
    const version = valueAfter(args, "--deployment-version");
    if (version !== undefined) target.version = version;
    targets.push(target);
  }
  return runtimeAdapterDeploymentTargetsFromArgs(args, uniqueBy(targets, (target) => target.id));
}

async function runtimeAdapterDeploymentTargetsFromArgs(
  args: string[],
  targets: AgentDeploymentTarget[]
): Promise<AgentDeploymentTarget[]> {
  const adapterSelectors = valuesAfter(args, "--runtime-adapter")
    .concat(valuesAfter(args, "--deployment-runtime-adapter"));
  if (adapterSelectors.length === 0) {
    return targets;
  }
  const store = new FileOmegaRuntimeAdapterRegistry(valueAfter(args, "--runtime-adapter-store") ?? DEFAULT_RUNTIME_ADAPTER_STORE);
  const nextTargets = [...targets];
  for (const selector of adapterSelectors) {
    const manifestRecord = await store.getManifest(selector);
    if (manifestRecord === undefined) {
      throw new Error(`Runtime adapter manifest not found: ${selector}`);
    }
    const readinessRecord = await store.latestReadiness(manifestRecord.adapterId);
    if (readinessRecord === undefined) {
      throw new Error(`Runtime adapter readiness not found for ${manifestRecord.adapterId}`);
    }
    const explicitTargetId = valueAfter(args, "--runtime-adapter-target") ??
      valueAfter(args, "--runtime-adapter-target-id") ??
      valueAfter(args, "--deployment-id");
    const targetIndex = explicitTargetId !== undefined
      ? nextTargets.findIndex((target) => target.id === explicitTargetId)
      : nextTargets.findIndex((target) => target.adapter === manifestRecord.adapterId || target.id === manifestRecord.adapterId);
    const fallbackTarget: Mutable<AgentDeploymentTarget> = {
      id: explicitTargetId ?? manifestRecord.adapterId,
      kind: deploymentTargetKindFromValue(valueAfter(args, "--deployment-kind") ?? "custom"),
      status: deploymentTargetStatusFromValue(valueAfter(args, "--deployment-status") ?? "planned"),
      adapter: manifestRecord.adapterId
    };
    const environment = environmentFromArgs(args);
    if (environment !== undefined) {
      fallbackTarget.environment = environment;
    }
    if (manifestRecord.manifest.endpoint !== undefined) {
      fallbackTarget.endpoint = manifestRecord.manifest.endpoint;
    }
    const target = targetIndex >= 0 ? nextTargets[targetIndex]! : nextTargets.length === 1 && explicitTargetId === undefined ? nextTargets[0]! : fallbackTarget;
    const targetWithReadiness = deploymentTargetWithAdapterReadiness(
      { ...target, adapter: manifestRecord.adapterId },
      createDeploymentAdapterReadinessFromRuntimeAdapter(target, manifestRecord.manifest, readinessRecord.readiness)
    );
    if (targetIndex >= 0) {
      nextTargets[targetIndex] = targetWithReadiness;
    } else if (nextTargets.length === 1 && explicitTargetId === undefined) {
      nextTargets[0] = targetWithReadiness;
    } else {
      nextTargets.push(targetWithReadiness);
    }
  }
  return uniqueBy(nextTargets, (target) => target.id);
}

async function workflowOptimizationResultFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<WorkflowOptimizationResult | undefined> {
  const files = flaggedValuesAfter(args, "--workflow-optimization-result");
  if (files.length === 0) {
    return undefined;
  }
  if (files.length > 1) {
    throw new Error("Only one --workflow-optimization-result can be attached to a release.");
  }
  return workflowOptimizationResultFromJson(await readReleaseEvidenceJson(evidenceReader, ...files[0]!), files[0]![1]);
}

async function workflowCommunicationProfileFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<WorkflowCommunicationOptimizationProfile | undefined> {
  const files = flaggedValuesAfter(args, "--workflow-communication-profile").concat(flaggedValuesAfter(args, "--communication-profile"));
  if (files.length === 0) {
    return undefined;
  }
  if (files.length > 1) {
    throw new Error("Only one --workflow-communication-profile can be attached to a release.");
  }
  return workflowCommunicationProfileFromJson(await readReleaseEvidenceJson(evidenceReader, ...files[0]!), files[0]![1]);
}

async function workflowCommunicationAdaptationFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AdaptiveWorkflowCommunicationOptimizationResult | undefined> {
  const files = flaggedValuesAfter(args, "--workflow-communication-adaptation").concat(flaggedValuesAfter(args, "--communication-adaptation"));
  if (files.length === 0) {
    return undefined;
  }
  if (files.length > 1) {
    throw new Error("Only one --workflow-communication-adaptation can be attached to a release.");
  }
  return workflowCommunicationAdaptationFromJson(await readReleaseEvidenceJson(evidenceReader, ...files[0]!), files[0]![1]);
}

async function workflowCommunicationPoliciesFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader, options: {
  readonly workflowOptimizationResult?: WorkflowOptimizationResult | undefined;
  readonly workflowCommunicationProfile?: WorkflowCommunicationOptimizationProfile | undefined;
  readonly workflowCommunicationAdaptation?: AdaptiveWorkflowCommunicationOptimizationResult | undefined;
  readonly workflowId?: string | undefined;
  readonly actor?: string | undefined;
} = {}): Promise<WorkflowCommunicationPolicyRecord[]> {
  const files = flaggedValuesAfter(args, "--workflow-communication-policy").concat(flaggedValuesAfter(args, "--communication-policy"));
  const records: WorkflowCommunicationPolicyRecord[] = [];
  for (const [flag, file] of files) {
    records.push(workflowCommunicationPolicyFromJson(await readReleaseEvidenceJson(evidenceReader, flag, file), file));
  }
  if (records.length === 0 && (hasFlag(args, "--auto-workflow-communication-policy") || hasFlag(args, "--auto-communication-policy"))) {
    const policyId = valueAfter(args, "--workflow-communication-policy-id");
    const plan = planWorkflowCommunicationPolicyMaterialization({
      ...(options.workflowOptimizationResult !== undefined ? { workflowOptimizationResult: options.workflowOptimizationResult } : {}),
      ...(options.workflowCommunicationAdaptation !== undefined ? { adaptation: options.workflowCommunicationAdaptation } : {}),
      ...(options.workflowCommunicationProfile !== undefined ? { profile: options.workflowCommunicationProfile } : {}),
      ...(policyId !== undefined ? { policyId } : {}),
      ...(options.workflowId !== undefined ? { workflowId: options.workflowId } : {}),
      status: workflowCommunicationPolicyPromotionStatusFromArgs(args) ?? "accepted",
      ...(options.actor !== undefined ? { ownerId: options.actor, reviewerId: options.actor } : {}),
      reviewNotes: "Release creation materialized Team Protocol policy evidence.",
      tags: ["release-bound", "release-automation"],
      metadata: {
        source: "release_create",
        materializedForRelease: true
      }
    });
    if (!plan.ready || plan.createInput === undefined) {
      throw new Error(`Cannot materialize workflow communication policy: ${plan.reasons.join("; ") || "missing communication evidence"}.`);
    }
    records.push(await new FileWorkflowCommunicationPolicyStore(workflowCommunicationPolicyStorePathFromArgs(args)).save(plan.createInput));
  }
  return records;
}

async function modelRoutePoliciesFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<ModelRoutePolicyRecord[]> {
  const files = flaggedValuesAfter(args, "--model-route-policy").concat(
    flaggedValuesAfter(args, "--model-route-policy-file"),
    flaggedValuesAfter(args, "--model-routing-policy")
  );
  const records: ModelRoutePolicyRecord[] = [];
  for (const [flag, file] of files) {
    records.push(modelRoutePolicyFromJson(await readReleaseEvidenceJson(evidenceReader, flag, file), file));
  }
  const selectors = uniqueArgValues([
    ...valuesAfter(args, "--model-route-policy-id"),
    ...valuesAfter(args, "--model-route-policy-record"),
    ...valuesAfter(args, "--model-route-policy-record-id")
  ]);
  if (selectors.length > 0) {
    const store = new FileModelRoutePolicyStore(modelRoutePolicyStorePathFromArgs(args));
    for (const selector of selectors) {
      const record = selector === "latest"
        ? await store.latest(modelRoutePolicyFilterFromArgs(args))
        : ((await store.get(selector)) ?? (await store.latest(selector)));
      if (record === undefined) {
        throw new Error(`Model route policy not found: ${selector}`);
      }
      records.push(record);
    }
  }
  return uniqueModelRoutePolicies(records);
}

async function bindReleaseMaterializedWorkflowCommunicationPolicies(
  records: readonly WorkflowCommunicationPolicyRecord[],
  release: AgentReleaseRecord,
  args: string[]
): Promise<WorkflowCommunicationPolicyRecord[]> {
  if (!records.some(isReleaseCreateMaterializedWorkflowCommunicationPolicy)) {
    return records as WorkflowCommunicationPolicyRecord[];
  }
  const store = new FileWorkflowCommunicationPolicyStore(workflowCommunicationPolicyStorePathFromArgs(args));
  const reviewerId = valueAfter(args, "--created-by") ?? valueAfter(args, "--actor");
  const bound: WorkflowCommunicationPolicyRecord[] = [];
  for (const record of records) {
    if (!isReleaseCreateMaterializedWorkflowCommunicationPolicy(record)) {
      bound.push(record);
      continue;
    }
    bound.push(await store.review(record.id, {
      status: record.status,
      releaseId: release.id,
      ...(reviewerId !== undefined ? { reviewerId } : {}),
      reviewNotes: "Release creation bound Team Protocol policy evidence to the final release id.",
      metadata: {
        boundReleaseId: release.id,
        boundReleaseFingerprint: release.fingerprint
      }
    }));
  }
  return bound;
}

function isReleaseCreateMaterializedWorkflowCommunicationPolicy(record: WorkflowCommunicationPolicyRecord): boolean {
  return record.releaseId === undefined &&
    record.metadata?.source === "release_create" &&
    record.metadata.materializedForRelease === true;
}

async function a2aTrustDispatchesFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult[]> {
  const files = flaggedValuesAfter(args, "--a2a-trust-dispatch")
    .concat(flaggedValuesAfter(args, "--agent-trust-dispatch"))
    .concat(flaggedValuesAfter(args, "--trust-dispatch"));
  const dispatches: A2AAgentCardTrustProviderRotationAlertDispatchResult[] = [];
  for (const [flag, filePath] of files) {
    dispatches.push(...a2aTrustDispatchesFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return dispatches;
}

async function recoveredA2ATrustDispatchesFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<A2AAgentCardTrustProviderRotationAlertDispatchResult[]> {
  const files = flaggedValuesAfter(args, "--recovered-a2a-trust-dispatch")
    .concat(flaggedValuesAfter(args, "--recovered-agent-trust-dispatch"))
    .concat(flaggedValuesAfter(args, "--recovered-trust-dispatch"));
  const dispatches: A2AAgentCardTrustProviderRotationAlertDispatchResult[] = [];
  for (const [flag, filePath] of files) {
    dispatches.push(...a2aTrustDispatchesFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return dispatches;
}

async function a2aTrustRecoveriesFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseA2ATrustRemediationRecovery[]> {
  const files = flaggedValuesAfter(args, "--a2a-trust-recovery")
    .concat(flaggedValuesAfter(args, "--agent-trust-recovery"))
    .concat(flaggedValuesAfter(args, "--trust-recovery"));
  const recoveries: AgentReleaseA2ATrustRemediationRecovery[] = [];
  for (const [flag, filePath] of files) {
    recoveries.push(...a2aTrustRecoveriesFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return recoveries;
}

async function a2aTrustRecoveryRehearsalsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseA2ATrustRemediationRecoveryRehearsal[]> {
  const files = flaggedValuesAfter(args, "--a2a-trust-recovery-rehearsal")
    .concat(flaggedValuesAfter(args, "--agent-trust-recovery-rehearsal"))
    .concat(flaggedValuesAfter(args, "--trust-recovery-rehearsal"));
  const rehearsals: AgentReleaseA2ATrustRemediationRecoveryRehearsal[] = [];
  for (const [flag, filePath] of files) {
    rehearsals.push(...a2aTrustRecoveryRehearsalsFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return rehearsals;
}

async function a2aTrustRepairQualityPolicyApplicationsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseA2ATrustRepairQualityPolicyApplication[]> {
  const files = flaggedValuesAfter(args, "--a2a-trust-repair-policy")
    .concat(flaggedValuesAfter(args, "--a2a-trust-repair-policy-application"))
    .concat(flaggedValuesAfter(args, "--trust-repair-policy"))
    .concat(flaggedValuesAfter(args, "--trust-repair-policy-application"));
  const applications: AgentReleaseA2ATrustRepairQualityPolicyApplication[] = [];
  for (const [flag, filePath] of files) {
    applications.push(...a2aTrustRepairQualityPolicyApplicationsFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return applications;
}

async function a2aTrustRepairQualityPolicyRollbacksFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[]> {
  const files = flaggedValuesAfter(args, "--a2a-trust-repair-policy-rollback")
    .concat(flaggedValuesAfter(args, "--trust-repair-policy-rollback"));
  const rollbacks: AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[] = [];
  for (const [flag, filePath] of files) {
    rollbacks.push(...a2aTrustRepairQualityPolicyRollbacksFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return rollbacks;
}

function a2aTrustRemediationRouteFromArgs(args: string[]): {
  readonly ownerId?: string;
  readonly teamId?: string;
  readonly queueId?: string;
  readonly channel?: string;
  readonly priority?: "normal" | "high" | "urgent";
} | undefined {
  const priority = a2aTrustRemediationPriorityFromArgs(args);
  const route = definedObject({
    ownerId: valueAfter(args, "--owner-id") ?? valueAfter(args, "--owner"),
    teamId: valueAfter(args, "--team-id") ?? valueAfter(args, "--team"),
    queueId: valueAfter(args, "--queue-id") ?? valueAfter(args, "--queue"),
    channel: valueAfter(args, "--channel"),
    priority
  });
  return Object.keys(route).length > 0 ? route as {
    readonly ownerId?: string;
    readonly teamId?: string;
    readonly queueId?: string;
    readonly channel?: string;
    readonly priority?: "normal" | "high" | "urgent";
  } : undefined;
}

function a2aTrustRemediationPriorityFromArgs(args: string[]): "normal" | "high" | "urgent" | undefined {
  const value = valueAfter(args, "--priority");
  if (value === undefined) {
    return undefined;
  }
  if (value === "normal" || value === "high" || value === "urgent") {
    return value;
  }
  throw new Error(`Invalid A2A trust remediation priority: ${value}`);
}

function a2aTrustRemediationModeFromArgs(args: string[]): "dry_run" | "apply" | undefined {
  const value = valueAfter(args, "--mode");
  if (value === undefined) {
    return undefined;
  }
  if (value === "dry_run" || value === "apply") {
    return value;
  }
  if (value === "dry-run") {
    return "dry_run";
  }
  if (value === "execute") {
    return "apply";
  }
  throw new Error(`Invalid A2A trust remediation mode: ${value}`);
}

function a2aTrustRemediationStatusFromArgs(args: string[]): "ready" | "pending_approval" | "pending_evidence" | "blocked" | "dry_run" | "rolled_back" | undefined {
  const value = valueAfter(args, "--status");
  if (value === undefined) {
    return undefined;
  }
  if (value === "ready" || value === "pending_approval" || value === "pending_evidence" || value === "blocked" || value === "dry_run" || value === "rolled_back") {
    return value;
  }
  if (value === "pending-approval") {
    return "pending_approval";
  }
  if (value === "pending-evidence") {
    return "pending_evidence";
  }
  if (value === "dry-run") {
    return "dry_run";
  }
  if (value === "rolled-back") {
    return "rolled_back";
  }
  throw new Error(`Invalid A2A trust remediation status: ${value}`);
}

async function optimizationResultFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentOptimizationResult | undefined> {
  const files = flaggedValuesAfter(args, "--optimization-result");
  if (files.length === 0) {
    return undefined;
  }
  if (files.length > 1) {
    throw new Error("Only one --optimization-result can be attached to a release.");
  }
  return optimizationResultFromJson(await readReleaseEvidenceJson(evidenceReader, ...files[0]!), files[0]![1]);
}

function evalResultFromJson(value: unknown, source: string): EvalSuiteResult {
  const raw = isJsonObject(value) && isJsonObject(value.result)
    ? value.result
    : isJsonObject(value) && isJsonObject(value.evalResult)
      ? value.evalResult
      : value;
  if (!isJsonObject(raw) || typeof raw.id !== "string" || typeof raw.passed !== "boolean" || typeof raw.score !== "number") {
    throw new Error(`Eval result file must contain id, passed, and score: ${source}`);
  }
  return {
    id: raw.id,
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    passed: raw.passed && (listedResultCounts(raw, ["caseResults", "cases"])?.failed ?? 0) === 0,
    score: raw.score,
    passedCases: listedResultCounts(raw, ["caseResults", "cases"])?.passed ?? (typeof raw.passedCases === "number" ? raw.passedCases : 0),
    failedCases: listedResultCounts(raw, ["caseResults", "cases"])?.failed ?? (typeof raw.failedCases === "number" ? raw.failedCases : 0),
    caseResults: [],
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  };
}

function simulationResultFromJson(value: unknown, source: string): SimulationResult {
  const raw = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (!isJsonObject(raw) || typeof raw.id !== "string" || typeof raw.passed !== "boolean" || typeof raw.score !== "number") {
    throw new Error(`Simulation result file must contain id, passed, and score: ${source}`);
  }
  return {
    id: raw.id,
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    passed: raw.passed && (listedResultCounts(raw, ["turnResults", "turns"])?.failed ?? 0) === 0,
    score: raw.score,
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : `imported-${raw.id}`,
    passedTurns: listedResultCounts(raw, ["turnResults", "turns"])?.passed ?? (typeof raw.passedTurns === "number" ? raw.passedTurns : 0),
    failedTurns: listedResultCounts(raw, ["turnResults", "turns"])?.failed ?? (typeof raw.failedTurns === "number" ? raw.failedTurns : 0),
    turnResults: [],
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  };
}

function appProofReleaseEvidenceFromJson(value: unknown, source: string): ImportedAppProofEvidence {
  const raw = appProofEvidenceObject(value);
  if (!isJsonObject(raw)) {
    throw new Error(`App proof evidence must be an object: ${source}`);
  }
  const proof = isJsonObject(raw.proof) ? raw.proof : undefined;
  const evalValues = Array.isArray(raw.evalResults)
    ? raw.evalResults
    : proof !== undefined && Array.isArray(proof.evalResults)
      ? proof.evalResults
      : [];
  const simulationValues = Array.isArray(raw.simulationResults)
    ? raw.simulationResults
    : proof !== undefined && Array.isArray(proof.simulationResults)
      ? proof.simulationResults
      : [];
  const workflowEvalValues = Array.isArray(raw.workflowEvalResults)
    ? raw.workflowEvalResults
    : proof !== undefined && Array.isArray(proof.workflowEvalResults)
      ? proof.workflowEvalResults
      : [];
  const workflowRoomProofLinkValues = workflowRoomProofLinkValuesFromEvidence(raw, proof);
  const workflowRoomProofRepairExecutionValues = workflowRoomProofRepairExecutionValuesFromEvidence(raw, proof);
  const shipCockpitRouteDispatchValues = shipCockpitRouteDispatchValuesFromEvidence(raw, proof);
  const artifacts = [
    ...releaseArtifactsFromJson(raw.artifact, `${source}.artifact`),
    ...releaseArtifactsFromJson(raw.artifacts, `${source}.artifacts`)
  ];
  return {
    evalResults: evalValues.map((item, index) => evalResultFromJson(item, `${source}.evalResults[${index}]`)),
    workflowEvalResults: workflowEvalValues.map((item, index) => workflowEvalResultFromJson(item, `${source}.workflowEvalResults[${index}]`)),
    simulationResults: simulationValues.map((item, index) => simulationResultFromJson(item, `${source}.simulationResults[${index}]`)),
    artifacts,
    workflowRoomProofLinks: workflowRoomProofLinkValues.map((item, index) =>
      workflowRoomProofLinkFromJson(item, `${source}.workflowRoomProofLinks[${index}]`)
    ),
    workflowRoomProofRepairExecutions: workflowRoomProofRepairExecutionValues.map((item, index) =>
      workflowRoomProofRepairExecutionFromJson(item, `${source}.workflowRoomProofRepairExecutions[${index}]`)
    ),
    shipCockpitRouteDispatches: shipCockpitRouteDispatchValues.map((item, index) =>
      shipCockpitRouteDispatchFromJson(item, `${source}.shipCockpitRouteDispatches[${index}]`)
    )
  };
}

function workflowRoomProofLinkValuesFromEvidence(raw: JsonObject, proof: JsonObject | undefined): unknown[] {
  if (Array.isArray(raw.workflowRoomProofLinks)) {
    return raw.workflowRoomProofLinks;
  }
  if (isJsonObject(raw.workflowRoomProofLink)) {
    return [raw.workflowRoomProofLink];
  }
  if (proof !== undefined && Array.isArray(proof.workflowRoomProofLinks)) {
    return proof.workflowRoomProofLinks;
  }
  if (proof !== undefined && isJsonObject(proof.workflowRoomProofLink)) {
    return [proof.workflowRoomProofLink];
  }
  return [];
}

function workflowRoomProofLinksFromJson(value: unknown, source: string): AgentReleaseWorkflowRoomProofLink[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.workflowRoomProofLinks)) {
    raw = value.workflowRoomProofLinks;
  } else if (isJsonObject(value) && isJsonObject(value.workflowRoomProofLink)) {
    raw = value.workflowRoomProofLink;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => workflowRoomProofLinkFromJson(item, `${source}[${index}]`));
}

function workflowRoomProofLinkFromJson(value: unknown, source: string): AgentReleaseWorkflowRoomProofLink {
  if (!isAgentReleaseWorkflowRoomProofLink(value)) {
    throw new Error(`${source} must match ${OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL} with workflowId, status, releasePinned, route, metrics, and rows.`);
  }
  return value;
}

function workflowRoomProofRepairExecutionValuesFromEvidence(raw: JsonObject, proof: JsonObject | undefined): unknown[] {
  if (Array.isArray(raw.workflowRoomProofRepairExecutions)) {
    return raw.workflowRoomProofRepairExecutions;
  }
  if (isJsonObject(raw.workflowRoomProofRepairExecution)) {
    return [raw.workflowRoomProofRepairExecution];
  }
  if (Array.isArray(raw.workflowRoomProofRepairExecutionReceipts)) {
    return raw.workflowRoomProofRepairExecutionReceipts;
  }
  if (isJsonObject(raw.workflowRoomProofRepairExecutionReceipt)) {
    return [raw.workflowRoomProofRepairExecutionReceipt];
  }
  if (proof !== undefined && Array.isArray(proof.workflowRoomProofRepairExecutions)) {
    return proof.workflowRoomProofRepairExecutions;
  }
  if (proof !== undefined && isJsonObject(proof.workflowRoomProofRepairExecution)) {
    return [proof.workflowRoomProofRepairExecution];
  }
  if (proof !== undefined && Array.isArray(proof.workflowRoomProofRepairExecutionReceipts)) {
    return proof.workflowRoomProofRepairExecutionReceipts;
  }
  if (proof !== undefined && isJsonObject(proof.workflowRoomProofRepairExecutionReceipt)) {
    return [proof.workflowRoomProofRepairExecutionReceipt];
  }
  return [];
}

function workflowRoomProofRepairExecutionsFromJson(value: unknown, source: string): AgentReleaseWorkflowRoomProofRepairExecution[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.workflowRoomProofRepairExecutions)) {
    raw = value.workflowRoomProofRepairExecutions;
  } else if (isJsonObject(value) && isJsonObject(value.workflowRoomProofRepairExecution)) {
    raw = value.workflowRoomProofRepairExecution;
  } else if (isJsonObject(value) && Array.isArray(value.workflowRoomProofRepairExecutionReceipts)) {
    raw = value.workflowRoomProofRepairExecutionReceipts;
  } else if (isJsonObject(value) && isJsonObject(value.workflowRoomProofRepairExecutionReceipt)) {
    raw = value.workflowRoomProofRepairExecutionReceipt;
  } else if (isJsonObject(value) && Array.isArray(value.records)) {
    raw = value.records;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => workflowRoomProofRepairExecutionFromJson(item, `${source}[${index}]`));
}

function workflowRoomProofRepairExecutionFromJson(value: unknown, source: string): AgentReleaseWorkflowRoomProofRepairExecution {
  const raw = workflowRoomProofRepairExecutionObject(value);
  if (isAgentReleaseWorkflowRoomProofRepairExecution(raw)) {
    return raw;
  }
  if (isJsonObject(raw) && raw.protocol === "omega-evidence-proof/v0") {
    try {
      return agentReleaseWorkflowRoomProofRepairExecutionFromProofReceipt(raw as unknown as OmegaEvidenceProofReceipt);
    } catch (error) {
      throw new Error(`${source} is not a valid workflow-room proof repair execution receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`${source} must match ${OMEGA_WORKFLOW_ROOM_PROOF_REPAIR_EXECUTION_PROTOCOL} or an omega-evidence-proof/v0 workflow_room_proof_repair_execution receipt.`);
}

function workflowRoomProofRepairExecutionObject(value: unknown): unknown {
  if (isJsonObject(value) && isJsonObject(value.workflowRoomProofRepairExecution)) {
    return value.workflowRoomProofRepairExecution;
  }
  if (isJsonObject(value) && isJsonObject(value.workflowRoomProofRepairExecutionReceipt)) {
    return value.workflowRoomProofRepairExecutionReceipt;
  }
  if (isJsonObject(value) && isJsonObject(value.receipt)) {
    return value.receipt;
  }
  return value;
}

function shipCockpitRouteDispatchValuesFromEvidence(raw: JsonObject, proof: JsonObject | undefined): unknown[] {
  if (Array.isArray(raw.shipCockpitRouteDispatches)) {
    return raw.shipCockpitRouteDispatches;
  }
  if (isJsonObject(raw.shipCockpitRouteDispatch)) {
    return [raw.shipCockpitRouteDispatch];
  }
  if (Array.isArray(raw.shipCockpitRouteDispatchReceipts)) {
    return raw.shipCockpitRouteDispatchReceipts;
  }
  if (isJsonObject(raw.shipCockpitRouteDispatchReceipt)) {
    return [raw.shipCockpitRouteDispatchReceipt];
  }
  if (proof !== undefined && Array.isArray(proof.shipCockpitRouteDispatches)) {
    return proof.shipCockpitRouteDispatches;
  }
  if (proof !== undefined && isJsonObject(proof.shipCockpitRouteDispatch)) {
    return [proof.shipCockpitRouteDispatch];
  }
  if (proof !== undefined && Array.isArray(proof.shipCockpitRouteDispatchReceipts)) {
    return proof.shipCockpitRouteDispatchReceipts;
  }
  if (proof !== undefined && isJsonObject(proof.shipCockpitRouteDispatchReceipt)) {
    return [proof.shipCockpitRouteDispatchReceipt];
  }
  return [];
}

function shipCockpitRouteDispatchesFromJson(value: unknown, source: string): AgentReleaseShipCockpitRouteDispatch[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.shipCockpitRouteDispatches)) {
    raw = value.shipCockpitRouteDispatches;
  } else if (isJsonObject(value) && isJsonObject(value.shipCockpitRouteDispatch)) {
    raw = value.shipCockpitRouteDispatch;
  } else if (isJsonObject(value) && Array.isArray(value.shipCockpitRouteDispatchReceipts)) {
    raw = value.shipCockpitRouteDispatchReceipts;
  } else if (isJsonObject(value) && isJsonObject(value.shipCockpitRouteDispatchReceipt)) {
    raw = value.shipCockpitRouteDispatchReceipt;
  } else if (isJsonObject(value) && Array.isArray(value.records)) {
    raw = value.records;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => shipCockpitRouteDispatchFromJson(item, `${source}[${index}]`));
}

function shipCockpitRouteDispatchFromJson(value: unknown, source: string): AgentReleaseShipCockpitRouteDispatch {
  const raw = shipCockpitRouteDispatchObject(value);
  if (isAgentReleaseShipCockpitRouteDispatch(raw)) {
    return raw;
  }
  if (isJsonObject(raw) && raw.protocol === "omega-evidence-proof/v0") {
    try {
      return agentReleaseShipCockpitRouteDispatchFromProofReceipt(raw as unknown as OmegaEvidenceProofReceipt);
    } catch (error) {
      throw new Error(`${source} is not a valid Ship cockpit route dispatch receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`${source} must match ${OMEGA_SHIP_COCKPIT_ROUTE_DISPATCH_PROTOCOL} or an omega-evidence-proof/v0 ship_cockpit_route_dispatch receipt.`);
}

function shipCockpitRouteDispatchObject(value: unknown): unknown {
  if (isJsonObject(value) && isJsonObject(value.shipCockpitRouteDispatch)) {
    return value.shipCockpitRouteDispatch;
  }
  if (isJsonObject(value) && isJsonObject(value.shipCockpitRouteDispatchReceipt)) {
    return value.shipCockpitRouteDispatchReceipt;
  }
  if (isJsonObject(value) && isJsonObject(value.receipt)) {
    return value.receipt;
  }
  return value;
}

async function realtimeProviderConformanceEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--realtime-provider-conformance"),
    ...flaggedValuesAfter(args, "--realtime-provider-evidence"),
    ...flaggedValuesAfter(args, "--realtime-provider-conformance-evidence")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...realtimeProviderConformanceEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

async function liveProofSuiteEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--live-proof-suite"),
    ...flaggedValuesAfter(args, "--live-proof-suite-evidence"),
    ...flaggedValuesAfter(args, "--provider-live-proof-suite"),
    ...flaggedValuesAfter(args, "--model-provider-smoke-suite")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...liveProofSuiteEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function liveProofSuiteEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => liveProofSuiteEvidenceFromJson(item, `${source}[${index}]`));
  }
  const suite = liveProofSuiteJsonValue(value);
  if (suite === undefined) {
    throw new Error(`${source} must be an omega-live-proof-suite/v0 artifact or an object with a suite property.`);
  }
  return agentReleaseEvidenceFromLiveProofSuite(suite);
}

function liveProofSuiteJsonValue(value: unknown): OmegaLiveProofSuite | undefined {
  if (isJsonObject(value) && value.protocol === "omega-live-proof-suite/v0") {
    return value as unknown as OmegaLiveProofSuite;
  }
  if (isJsonObject(value) && isJsonObject(value.suite) && value.suite.protocol === "omega-live-proof-suite/v0") {
    return value.suite as unknown as OmegaLiveProofSuite;
  }
  return undefined;
}

async function modelProviderSmokeEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--model-provider-smoke"),
    ...flaggedValuesAfter(args, "--model-provider-smoke-evidence"),
    ...flaggedValuesAfter(args, "--model-provider-proof"),
    ...flaggedValuesAfter(args, "--model-provider-proof-receipt")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...modelProviderSmokeEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function modelProviderSmokeEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.modelProviderSmokeEvidence)) {
    raw = value.modelProviderSmokeEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  } else if (liveProofSuiteJsonValue(value) !== undefined) {
    return agentReleaseEvidenceFromLiveProofSuite(liveProofSuiteJsonValue(value)!)
      .filter((item) => item.kind === "model_provider_smoke");
  } else if (isJsonObject(value) && isJsonObject(value.receipt)) {
    raw = value.receipt;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.flatMap((item, index) => {
    const suite = liveProofSuiteJsonValue(item);
    if (suite !== undefined) {
      return agentReleaseEvidenceFromLiveProofSuite(suite).filter((evidence) => evidence.kind === "model_provider_smoke");
    }
    return [modelProviderSmokeEvidenceRecordFromJson(item, `${source}[${index}]`)];
  });
}

function modelProviderSmokeEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a model_provider_smoke release evidence object.`);
  }
  if (value.protocol === "omega-evidence-proof/v0") {
    try {
      return agentReleaseModelProviderSmokeEvidenceFromProofReceipt(value as unknown as OmegaEvidenceProofReceipt);
    } catch (error) {
      throw new Error(`${source} is not a valid model provider smoke proof receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (value.kind !== "model_provider_smoke") {
    throw new Error(`${source}.kind must be model_provider_smoke.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

function realtimeProviderConformanceEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.realtimeProviderConformanceEvidence)) {
    raw = value.realtimeProviderConformanceEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => realtimeProviderConformanceEvidenceRecordFromJson(item, `${source}[${index}]`));
}

function realtimeProviderConformanceEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a realtime_provider_conformance release evidence object.`);
  }
  if (value.protocol === "omega-evidence-proof/v0") {
    try {
      return agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt(value as unknown as OmegaEvidenceProofReceipt);
    } catch (error) {
      throw new Error(`${source} is not a valid realtime provider proof receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (value.kind !== "realtime_provider_conformance") {
    throw new Error(`${source}.kind must be realtime_provider_conformance.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

async function roboticsProviderConformanceEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--robotics-provider-conformance"),
    ...flaggedValuesAfter(args, "--robotics-provider-evidence"),
    ...flaggedValuesAfter(args, "--robotics-provider-conformance-evidence"),
    ...flaggedValuesAfter(args, "--robot-provider-conformance"),
    ...flaggedValuesAfter(args, "--robotics-adapter-conformance")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...roboticsProviderConformanceEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function roboticsProviderConformanceEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  if (liveProofSuiteJsonValue(value) !== undefined) {
    return agentReleaseEvidenceFromLiveProofSuite(liveProofSuiteJsonValue(value)!)
      .filter((item) => item.kind === "robotics_provider_conformance");
  }
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.roboticsProviderConformanceEvidence)) {
    raw = value.roboticsProviderConformanceEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  } else if (isJsonObject(value) && isJsonObject(value.proofReceipt)) {
    raw = value.proofReceipt;
  } else if (isJsonObject(value) && isJsonObject(value.receipt)) {
    raw = value.receipt;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.flatMap((item, index) => {
    const suite = liveProofSuiteJsonValue(item);
    if (suite !== undefined) {
      return agentReleaseEvidenceFromLiveProofSuite(suite).filter((evidence) => evidence.kind === "robotics_provider_conformance");
    }
    return [roboticsProviderConformanceEvidenceRecordFromJson(item, `${source}[${index}]`)];
  });
}

function roboticsProviderConformanceEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a robotics_provider_conformance release evidence object.`);
  }
  if (value.protocol === "omega-evidence-proof/v0") {
    try {
      return agentReleaseRoboticsProviderConformanceEvidenceFromProofReceipt(value as unknown as OmegaEvidenceProofReceipt);
    } catch (error) {
      throw new Error(`${source} is not a valid robotics provider proof receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (value.kind !== "robotics_provider_conformance") {
    throw new Error(`${source}.kind must be robotics_provider_conformance.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

async function workflowRuntimeProviderConformanceEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--workflow-runtime-provider-conformance"),
    ...flaggedValuesAfter(args, "--workflow-runtime-provider-evidence"),
    ...flaggedValuesAfter(args, "--workflow-runtime-provider-conformance-evidence")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...workflowRuntimeProviderConformanceEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function workflowRuntimeProviderConformanceEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.workflowRuntimeProviderConformanceEvidence)) {
    raw = value.workflowRuntimeProviderConformanceEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => workflowRuntimeProviderConformanceEvidenceRecordFromJson(item, `${source}[${index}]`));
}

function workflowRuntimeProviderConformanceEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a workflow_runtime_provider_conformance release evidence object.`);
  }
  if (value.protocol === "omega-evidence-proof/v0") {
    try {
      return agentReleaseWorkflowRuntimeProviderConformanceEvidenceFromProofReceipt(value as unknown as OmegaEvidenceProofReceipt);
    } catch (error) {
      throw new Error(`${source} is not a valid workflow runtime provider proof receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (value.kind !== "workflow_runtime_provider_conformance") {
    throw new Error(`${source}.kind must be workflow_runtime_provider_conformance.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

async function agentOrchestrationReceiptEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--agent-orchestration-receipt"),
    ...flaggedValuesAfter(args, "--agent-orchestration-receipt-evidence"),
    ...flaggedValuesAfter(args, "--orchestration-receipt"),
    ...flaggedValuesAfter(args, "--runtime-session-orchestration-receipt")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...agentOrchestrationReceiptEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function agentOrchestrationReceiptEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.agentOrchestrationReceiptEvidence)) {
    raw = value.agentOrchestrationReceiptEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.agentOrchestrationReceipts)) {
    raw = value.agentOrchestrationReceipts;
  } else if (isJsonObject(value) && Array.isArray(value.orchestrationReceipts)) {
    raw = value.orchestrationReceipts;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  } else if (isJsonObject(value) && isJsonObject(value.agentOrchestrationReceipt)) {
    raw = value.agentOrchestrationReceipt;
  } else if (isJsonObject(value) && isJsonObject(value.orchestrationReceipt)) {
    raw = value.orchestrationReceipt;
  } else if (isJsonObject(value) && isJsonObject(value.receipt) && value.protocol !== "omega-evidence-proof/v0") {
    raw = value.receipt;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => agentOrchestrationReceiptEvidenceRecordFromJson(item, `${source}[${index}]`));
}

function agentOrchestrationReceiptEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be an agent orchestration receipt or agent_orchestration_receipt release evidence object.`);
  }
  if (isAgentOrchestrationReceiptJson(value)) {
    return agentReleaseAgentOrchestrationReceiptToEvidence(value as unknown as AgentOrchestrationReceipt);
  }
  if (value.protocol === "omega-evidence-proof/v0") {
    const proofReceipt = value as unknown as OmegaEvidenceProofReceipt;
    const metadata = isJsonObject(value.metadata) ? value.metadata : {};
    const subject = isJsonObject(value.subject) ? value.subject : {};
    const subjectMetadata = isJsonObject(subject.metadata) ? subject.metadata : {};
    const embeddedReceipt = [metadata.receipt, metadata.agentOrchestrationReceipt, subjectMetadata.receipt]
      .find(isAgentOrchestrationReceiptJson);
    if (embeddedReceipt !== undefined) {
      return agentReleaseAgentOrchestrationReceiptToEvidence(embeddedReceipt as unknown as AgentOrchestrationReceipt);
    }
    const embeddedEvidence = [metadata.releaseEvidence, metadata.agentOrchestrationReceiptEvidence, subjectMetadata.releaseEvidence]
      .find((item) => isJsonObject(item) && item.kind === "agent_orchestration_receipt");
    if (embeddedEvidence !== undefined) {
      return agentOrchestrationReceiptEvidenceRecordFromJson(embeddedEvidence, `${source}.metadata.releaseEvidence`);
    }
    if (subject.kind !== "agent_orchestration_receipt") {
      throw new Error(`${source} proof receipt subject.kind must be agent_orchestration_receipt.`);
    }
    const receiptId = jsonString(subjectMetadata, "receiptId") ?? (typeof subject.id === "string" ? subject.id : "agent-orchestration-receipt");
    const status = proofReceipt.status === "passed"
      ? "ready"
      : proofReceipt.status === "warning" || proofReceipt.status === "skipped"
        ? "needs_review"
        : "blocked";
    return definedObject({
      id: `agent_orchestration_receipt_${slugEvidenceId(receiptId)}`,
      kind: "agent_orchestration_receipt",
      status,
      passed: proofReceipt.status === "passed",
      score: proofReceipt.status === "passed" ? 1 : proofReceipt.status === "failed" ? 0 : 0.5,
      fingerprint: jsonString(subjectMetadata, "fingerprint") ?? jsonString(metadata, "fingerprint"),
      summary: jsonString(metadata, "summary") ?? `${receiptId} agent orchestration receipt proof imported.`,
      metadata: definedObject({
        protocol: "omega-agent-orchestration-receipt/v0",
        receiptId,
        planId: jsonString(subjectMetadata, "planId") ?? jsonString(metadata, "planId"),
        generatedAt: proofReceipt.generatedAt,
        status,
        traceId: jsonString(subjectMetadata, "traceId") ?? jsonString(metadata, "traceId"),
        conversationId: jsonString(subjectMetadata, "conversationId") ?? jsonString(metadata, "conversationId"),
        workItemCount: jsonNumber(metadata, "workItemCount"),
        completedWorkItems: jsonNumber(metadata, "completedWorkItems"),
        reviewedWorkItems: jsonNumber(metadata, "reviewedWorkItems"),
        mergedWorkItems: jsonNumber(metadata, "mergedWorkItems"),
        consolidatedWorkItems: jsonNumber(metadata, "consolidatedWorkItems"),
        blockers: jsonNumber(metadata, "blockers") ?? (proofReceipt.status === "failed" ? 1 : 0),
        warnings: jsonNumber(metadata, "warnings") ?? (proofReceipt.status === "warning" ? 1 : 0),
        nextActions: jsonStringArray(metadata, "nextActions"),
        evidenceRefs: isJsonObject(proofReceipt.evidenceRefs)
          ? Object.values(proofReceipt.evidenceRefs).flatMap((refs) => Array.isArray(refs) ? refs.filter((item): item is string => typeof item === "string") : [])
          : undefined,
        receipt: value
      })
    }) as unknown as AgentReleaseEvidence;
  }
  if (value.kind !== "agent_orchestration_receipt") {
    throw new Error(`${source}.kind must be agent_orchestration_receipt or ${source}.protocol must be omega-agent-orchestration-receipt/v0.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

function isAgentOrchestrationReceiptJson(value: unknown): boolean {
  return isJsonObject(value) &&
    value.protocol === "omega-agent-orchestration-receipt/v0" &&
    typeof value.receiptId === "string" &&
    typeof value.planId === "string" &&
    typeof value.generatedAt === "string" &&
    typeof value.status === "string" &&
    isJsonObject(value.metrics) &&
    Array.isArray(value.gates) &&
    Array.isArray(value.issues);
}

async function subagentReplayComparisonEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--subagent-replay-comparison"),
    ...flaggedValuesAfter(args, "--subagent-replay-comparison-evidence"),
    ...flaggedValuesAfter(args, "--delegated-work-replay-comparison"),
    ...flaggedValuesAfter(args, "--delegated-work-evidence")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...subagentReplayComparisonEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function subagentReplayComparisonEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.subagentReplayComparisonEvidence)) {
    raw = value.subagentReplayComparisonEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.delegatedWorkEvidence)) {
    raw = value.delegatedWorkEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.subagentReplayComparisons)) {
    raw = value.subagentReplayComparisons;
  } else if (isJsonObject(value) && Array.isArray(value.delegatedWorkReplayComparisons)) {
    raw = value.delegatedWorkReplayComparisons;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  } else if (isJsonObject(value) && isJsonObject(value.subagentReplayComparison)) {
    raw = value.subagentReplayComparison;
  } else if (isJsonObject(value) && isJsonObject(value.delegatedWorkReplayComparison)) {
    raw = value.delegatedWorkReplayComparison;
  } else if (isJsonObject(value) && isJsonObject(value.comparison)) {
    raw = value.comparison;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => subagentReplayComparisonEvidenceRecordFromJson(item, `${source}[${index}]`));
}

function subagentReplayComparisonEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a subagent replay comparison or subagent_replay_comparison release evidence object.`);
  }
  if (isSubagentSessionReplayComparisonJson(value)) {
    return agentReleaseSubagentReplayComparisonToEvidence(value as unknown as SubagentSessionReplayComparison);
  }
  if (value.kind !== "subagent_replay_comparison") {
    throw new Error(`${source}.kind must be subagent_replay_comparison or ${source}.protocol must be omega-subagent-session-replay-comparison/v0.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

async function delegatedWorkArtifactEvidenceFromArgs(args: string[], io: ReleaseCommandIo, evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence = await delegatedWorkArtifactFileEvidenceFromArgs(args, evidenceReader);
  const recordIds = delegatedWorkArtifactRecordIdsFromArgs(args);
  if (recordIds.length > 0) {
    const serverUrl = delegatedWorkArtifactServerUrlFromArgs(args);
    const storePath = serverUrl === undefined ? delegatedWorkArtifactStorePathFromArgs(args) : undefined;
    const auth = serverUrl !== undefined ? delegatedWorkArtifactServerAuthFromArgs(args, io) : undefined;
    for (const recordId of recordIds) {
      const record = serverUrl !== undefined && auth !== undefined
        ? await getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId, io.fetch ?? fetch)
        : await withDelegatedWorkArtifactStore(storePath!, (store) => store.get(recordId));
      if (!record) {
        throw new Error(`Delegated-work artifact record not found: ${recordId}`);
      }
      evidence.push(agentReleaseDelegatedWorkArtifactRecordToEvidence(record));
    }
  }
  return evidence;
}

async function delegatedWorkArtifactFileEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--delegated-work-artifact"),
    ...flaggedValuesAfter(args, "--delegated-work-receipt"),
    ...flaggedValuesAfter(args, "--delegated-work-artifact-evidence"),
    ...flaggedValuesAfter(args, "--delegated-work-artifacts-evidence"),
    ...flaggedValuesAfter(args, "--delegated-work-release-evidence"),
    ...flaggedValuesAfter(args, "--delegated-work-record"),
    ...flaggedValuesAfter(args, "--delegated-work-artifact-record")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...delegatedWorkArtifactEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function delegatedWorkArtifactRecordIdsFromArgs(args: string[]): string[] {
  return [
    ...valuesAfter(args, "--delegated-work-record-id"),
    ...valuesAfter(args, "--delegated-work-artifact-record-id")
  ];
}

async function prototypeReadinessDelegatedWorkArtifactEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const packets = await prototypeReadinessPacketsFromArgs(args, evidenceReader);
  const evidence: AgentReleaseEvidence[] = [];
  for (const value of packets) {
    if (isJsonObject(value.proofReleaseEvidence)) {
      evidence.push(...delegatedWorkArtifactEvidenceFromJson(value.proofReleaseEvidence, `${value.readinessId ?? "prototypeReadiness"}.proofReleaseEvidence`));
    } else if (requirePrototypeReadyFromArgs(args)) {
      throw new Error(`${value.readinessId ?? "prototypeReadiness"}.proofReleaseEvidence is required when --require-prototype-ready is set.`);
    }
  }
  return evidence;
}

async function prototypeReadinessPacketsFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<JsonObject[]> {
  const files = prototypeReadinessFilePathsFromArgs(args);
  const requireReady = requirePrototypeReadyFromArgs(args);
  const requireNoUiPrototypeReady = requireNoUiPrototypeReadyFromArgs(args);
  if (requireReady && files.length === 0) {
    throw new Error("--require-prototype-ready requires --prototype-readiness <readiness.json>.");
  }

  const packets: JsonObject[] = [];
  for (const [flag, filePath] of files) {
    const value = await readReleaseEvidenceJson(evidenceReader, flag, filePath);
    if (!isOmegaNoUiPrototypeReadiness(value)) {
      throw new Error(`${filePath} must be an omega-no-ui-prototype-readiness/v0 packet.`);
    }
    if (requireReady && value.ready !== true) {
      const blockers = Array.isArray(value.blockers) ? value.blockers.filter((item): item is string => typeof item === "string") : [];
      throw new Error(`Prototype readiness is not ready: ${value.status}${blockers.length > 0 ? ` (${blockers.join("; ")})` : ""}`);
    }
    if (requireReady) {
      const consistencyBlockers = omegaNoUiPrototypeReadinessConsistencyBlockers(value, {
        requireNoUiPrototypeReady
      });
      if (consistencyBlockers.length > 0) {
        throw new Error(`Prototype readiness evidence is inconsistent: ${consistencyBlockers.join("; ")}`);
      }
    }
    packets.push(value as unknown as JsonObject);
  }
  return packets;
}

function prototypeReadinessFilePathsFromArgs(args: string[]): Array<readonly [string, string]> {
  return [
    ...flaggedValuesAfter(args, "--prototype-readiness"),
    ...flaggedValuesAfter(args, "--no-ui-prototype-readiness"),
    ...flaggedValuesAfter(args, "--no-ui-readiness"),
    ...flaggedValuesAfter(args, "--prototype-readiness-proof")
  ];
}

function requirePrototypeReadyFromArgs(args: string[]): boolean {
  return hasFlag(args, "--require-prototype-ready") ||
    requireNoUiPrototypeReadyFromArgs(args) ||
    hasFlag(args, "--require-prototype-readiness");
}

function requireNoUiPrototypeReadyFromArgs(args: string[]): boolean {
  return hasFlag(args, "--require-no-ui-prototype-ready") ||
    hasFlag(args, "--require-full-no-ui-prototype-ready") ||
    hasFlag(args, "--require-working-prototype-ready") ||
    hasFlag(args, "--strict-no-ui-prototype");
}

function delegatedWorkArtifactEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  if (isJsonObject(value) && Array.isArray(value.delegatedWorkArtifactEvidence)) {
    return value.delegatedWorkArtifactEvidence.map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}.delegatedWorkArtifactEvidence[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.delegatedWorkArtifactsEvidence)) {
    return value.delegatedWorkArtifactsEvidence.map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}.delegatedWorkArtifactsEvidence[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.delegatedWorkArtifactRecords)) {
    return value.delegatedWorkArtifactRecords.map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}.delegatedWorkArtifactRecords[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.records)) {
    return value.records.map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}.records[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.delegatedWorkArtifacts)) {
    return value.delegatedWorkArtifacts.map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}.delegatedWorkArtifacts[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.artifacts)) {
    return value.artifacts.map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}.artifacts[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.evidence)) {
    return value.evidence
      .filter((item) => isJsonObject(item) && item.kind === "delegated_work_artifact")
      .map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}.evidence[${index}]`));
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => delegatedWorkArtifactEvidenceRecordFromJson(item, `${source}[${index}]`));
  }
  return [delegatedWorkArtifactEvidenceRecordFromJson(value, source)];
}

function delegatedWorkArtifactEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a delegated-work artifact, delegated-work artifact record, or delegated_work_artifact release evidence object.`);
  }
  if (isOmegaDelegatedWorkArtifactRecord(value)) {
    return agentReleaseDelegatedWorkArtifactRecordToEvidence(value as unknown as OmegaDelegatedWorkArtifactRecord);
  }
  if (value.kind === "delegated_work_artifact") {
    if (typeof value.id !== "string" || !value.id.trim()) {
      throw new Error(`${source}.id is required.`);
    }
    return value as unknown as AgentReleaseEvidence;
  }
  if (isJsonObject(value.record)) {
    return delegatedWorkArtifactEvidenceRecordFromJson(value.record, `${source}.record`);
  }
  if (isJsonObject(value.delegatedWorkArtifactRecord)) {
    return delegatedWorkArtifactEvidenceRecordFromJson(value.delegatedWorkArtifactRecord, `${source}.delegatedWorkArtifactRecord`);
  }
  if (isJsonObject(value.releaseEvidence)) {
    return delegatedWorkArtifactEvidenceRecordFromJson(value.releaseEvidence, `${source}.releaseEvidence`);
  }
  if (isJsonObject(value.artifact) && (typeof value.id === "string" || typeof value.source === "string" || Array.isArray(value.tags))) {
    return agentReleaseDelegatedWorkArtifactRecordToEvidence(
      createOmegaDelegatedWorkArtifactRecord(value as unknown as Parameters<typeof createOmegaDelegatedWorkArtifactRecord>[0])
    );
  }
  if (isJsonObject(value.artifact)) {
    return agentReleaseDelegatedWorkArtifactToEvidence(parseOmegaDelegatedWorkArtifact(value.artifact));
  }
  if (isJsonObject(value.delegatedWorkArtifact)) {
    return agentReleaseDelegatedWorkArtifactToEvidence(parseOmegaDelegatedWorkArtifact(value.delegatedWorkArtifact));
  }
  try {
    return agentReleaseDelegatedWorkArtifactToEvidence(parseOmegaDelegatedWorkArtifact(value));
  } catch (error) {
    throw new Error(`${source} must be a delegated-work artifact, artifact record, or delegated_work_artifact release evidence object: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function sharedMemoryLeaseLearningProofEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--shared-memory-lease-learning-proof"),
    ...flaggedValuesAfter(args, "--shared-memory-lease-learning-evidence"),
    ...flaggedValuesAfter(args, "--shared-memory-lease-learning-proof-evidence")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...sharedMemoryLeaseLearningProofEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function sharedMemoryLeaseLearningProofEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.sharedMemoryLeaseLearningProofEvidence)) {
    raw = value.sharedMemoryLeaseLearningProofEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.sharedMemoryLeaseLearningEvidence)) {
    raw = value.sharedMemoryLeaseLearningEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => sharedMemoryLeaseLearningProofEvidenceRecordFromJson(item, `${source}[${index}]`));
}

function sharedMemoryLeaseLearningProofEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a shared_memory_lease_learning_proof release evidence object.`);
  }
  if (value.kind !== "shared_memory_lease_learning_proof") {
    throw new Error(`${source}.kind must be shared_memory_lease_learning_proof.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

async function launchEvidenceCommandCenterEvidenceFromArgs(args: string[], evidenceReader: ReleaseEvidenceReader): Promise<AgentReleaseEvidence[]> {
  const evidence: AgentReleaseEvidence[] = [];
  const files = [
    ...flaggedValuesAfter(args, "--launch-evidence-command-center"),
    ...flaggedValuesAfter(args, "--launch-evidence-command-center-evidence"),
    ...flaggedValuesAfter(args, "--launch-evidence-command-center-proof"),
    ...flaggedValuesAfter(args, "--launch-evidence-command-center-proof-receipt"),
    ...flaggedValuesAfter(args, "--evidence-command-center-proof"),
    ...flaggedValuesAfter(args, "--evidence-command-center-proof-receipt")
  ];
  for (const [flag, filePath] of files) {
    evidence.push(...launchEvidenceCommandCenterEvidenceFromJson(await readReleaseEvidenceJson(evidenceReader, flag, filePath), filePath));
  }
  return evidence;
}

function launchEvidenceCommandCenterEvidenceFromJson(value: unknown, source: string): AgentReleaseEvidence[] {
  let raw = value;
  if (isJsonObject(value) && Array.isArray(value.launchEvidenceCommandCenterEvidence)) {
    raw = value.launchEvidenceCommandCenterEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.evidence)) {
    raw = value.evidence;
  } else if (isJsonObject(value) && isJsonObject(value.releaseEvidence)) {
    raw = value.releaseEvidence;
  } else if (isJsonObject(value) && Array.isArray(value.launchEvidenceCommandCenterProofReceipts)) {
    raw = value.launchEvidenceCommandCenterProofReceipts;
  } else if (isJsonObject(value) && isJsonObject(value.launchEvidenceCommandCenterProofReceipt)) {
    raw = value.launchEvidenceCommandCenterProofReceipt;
  } else if (isJsonObject(value) && Array.isArray(value.evidenceCommandCenterProofReceipts)) {
    raw = value.evidenceCommandCenterProofReceipts;
  } else if (isJsonObject(value) && isJsonObject(value.evidenceCommandCenterProofReceipt)) {
    raw = value.evidenceCommandCenterProofReceipt;
  } else if (isJsonObject(value) && isJsonObject(value.receipt)) {
    raw = value.receipt;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  return values.map((item, index) => launchEvidenceCommandCenterEvidenceRecordFromJson(item, `${source}[${index}]`));
}

function launchEvidenceCommandCenterEvidenceRecordFromJson(value: unknown, source: string): AgentReleaseEvidence {
  if (!isJsonObject(value)) {
    throw new Error(`${source} must be a launch_evidence_command_center release evidence object or omega-evidence-proof/v0 receipt.`);
  }
  if (value.protocol === "omega-evidence-proof/v0") {
    try {
      return agentReleaseLaunchEvidenceCommandCenterEvidenceFromProofReceipt(value as unknown as OmegaEvidenceProofReceipt);
    } catch (error) {
      throw new Error(`${source} is not a valid launch evidence command center proof receipt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (value.kind !== "launch_evidence_command_center") {
    throw new Error(`${source}.kind must be launch_evidence_command_center.`);
  }
  if (typeof value.id !== "string" || !value.id.trim()) {
    throw new Error(`${source}.id is required.`);
  }
  return value as unknown as AgentReleaseEvidence;
}

function isSubagentSessionReplayComparisonJson(value: unknown): boolean {
  return isJsonObject(value) &&
    value.protocol === "omega-subagent-session-replay-comparison/v0" &&
    typeof value.id === "string" &&
    typeof value.generatedAt === "string" &&
    isJsonObject(value.baseline) &&
    typeof value.baseline.sessionId === "string" &&
    typeof value.baseline.replayId === "string" &&
    isJsonObject(value.candidate) &&
    typeof value.candidate.sessionId === "string" &&
    typeof value.candidate.replayId === "string" &&
    typeof value.passed === "boolean" &&
    typeof value.regressed === "boolean" &&
    typeof value.improved === "boolean" &&
    typeof value.score === "number" &&
    typeof value.summary === "string" &&
    isJsonObject(value.metrics) &&
    Array.isArray(value.changes);
}

function appProofEvidenceObject(value: unknown): unknown {
  if (isJsonObject(value) && isJsonObject(value.appProofEvidence)) {
    return value.appProofEvidence;
  }
  if (isJsonObject(value) && isJsonObject(value.proofEvidence)) {
    return value.proofEvidence;
  }
  return value;
}

function releaseArtifactsFromJson(value: unknown, source: string): AgentReleaseArtifact[] {
  if (value === undefined) {
    return [];
  }
  const values = Array.isArray(value) ? value : [value];
  return values.map((item, index) => releaseArtifactFromJson(item, `${source}[${index}]`));
}

function releaseArtifactFromJson(value: unknown, source: string): AgentReleaseArtifact {
  const raw = isJsonObject(value) && isJsonObject(value.artifact) ? value.artifact : value;
  if (!isJsonObject(raw) || typeof raw.id !== "string" || typeof raw.uri !== "string") {
    throw new Error(`Release artifact must contain id and uri: ${source}`);
  }
  const kind = releaseArtifactKindFromValue(raw.kind, source);
  return {
    id: raw.id,
    kind,
    uri: raw.uri,
    ...(typeof raw.fingerprint === "string" ? { fingerprint: raw.fingerprint } : {}),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  };
}

function releaseArtifactKindFromValue(value: unknown, source: string): AgentReleaseArtifact["kind"] {
  const kind = typeof value === "string" ? value : "custom";
  if (RELEASE_ARTIFACT_KINDS.includes(kind as AgentReleaseArtifact["kind"])) {
    return kind as AgentReleaseArtifact["kind"];
  }
  throw new Error(`Unsupported release artifact kind in ${source}: ${kind}`);
}

function workflowEvalResultFromJson(value: unknown, source: string): WorkflowEvalSuiteResult {
  const raw = workflowEvalResultPayloadFromJson(value);
  if (!isJsonObject(raw) || typeof raw.id !== "string" || typeof raw.workflowId !== "string" || typeof raw.passed !== "boolean" || typeof raw.score !== "number") {
    throw new Error(`Workflow eval result file must contain id, workflowId, passed, and score: ${source}`);
  }
  return {
    id: raw.id,
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    workflowId: raw.workflowId,
    passed: raw.passed && (listedResultCounts(raw, ["caseResults", "cases"])?.failed ?? 0) === 0,
    score: raw.score,
    passedCases: listedResultCounts(raw, ["caseResults", "cases"])?.passed ?? (typeof raw.passedCases === "number" ? raw.passedCases : workflowPassedCasesFromSummary(raw)),
    failedCases: listedResultCounts(raw, ["caseResults", "cases"])?.failed ?? (typeof raw.failedCases === "number" ? raw.failedCases : workflowFailedCasesFromSummary(raw)),
    caseResults: workflowEvalCaseResultsFromJson(raw),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  };
}

function workflowEvalResultPayloadFromJson(value: unknown): unknown {
  if (!isJsonObject(value)) {
    return value;
  }
  if (value.protocol === "omega-evidence-proof/v0") {
    const metadata = isJsonObject(value.metadata) ? value.metadata : undefined;
    const metrics = isJsonObject(value.metrics) ? value.metrics : undefined;
    const subject = isJsonObject(value.subject) ? value.subject : undefined;
    const subjectMetadata = isJsonObject(subject?.metadata) ? subject.metadata : undefined;
    if (isJsonObject(value.workflowEvalResult)) {
      return value.workflowEvalResult;
    }
    if (isJsonObject(metadata?.workflowEvalResult)) {
      return metadata.workflowEvalResult;
    }
    if (isJsonObject(metrics?.workflowEvalResult)) {
      return metrics.workflowEvalResult;
    }
    if (isJsonObject(subjectMetadata?.workflowEvalResult)) {
      return subjectMetadata.workflowEvalResult;
    }
  }
  if (isJsonObject(value.workflowEvalResult)) {
    return value.workflowEvalResult;
  }
  if (isJsonObject(value.result) && isJsonObject(value.result.workflowEvalResult)) {
    return value.result.workflowEvalResult;
  }
  if (isJsonObject(value.result)) {
    return value.result;
  }
  return value;
}

function workflowEvalCaseResultsFromJson(raw: JsonObject): WorkflowEvalSuiteResult["caseResults"] {
  return Array.isArray(raw.caseResults)
    ? raw.caseResults as unknown as WorkflowEvalSuiteResult["caseResults"]
    : [];
}

function frameworkCheckResultFromJson(value: unknown, source: string): FrameworkBundleCheckResult {
  const raw = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (!isJsonObject(raw) || typeof raw.passed !== "boolean" || typeof raw.files !== "number" || typeof raw.errors !== "number" || typeof raw.warnings !== "number") {
    throw new Error(`Framework check result file must contain passed, files, errors, and warnings: ${source}`);
  }
  const result: Mutable<FrameworkBundleCheckResult> = {
    passed: raw.passed && (listedIssueCounts(raw)?.errors ?? 0) === 0,
    files: raw.files,
    errors: listedIssueCounts(raw)?.errors ?? raw.errors,
    warnings: listedIssueCounts(raw)?.warnings ?? raw.warnings,
    counts: frameworkCheckCountsFromJson(raw.counts),
    issues: Array.isArray(raw.issues) ? raw.issues.filter(isJsonObject).map(frameworkCheckIssueFromJson) : []
  };
  if (isJsonObject(raw.manifest)) {
    result.manifest = raw.manifest as unknown as NonNullable<FrameworkBundleCheckResult["manifest"]>;
  }
  return result;
}

function frameworkCheckCountsFromJson(value: unknown): FrameworkBundleCheckResult["counts"] {
  const raw = isJsonObject(value) ? value : {};
  return {
    manifest: numberValue(raw.manifest) ?? 0,
    agent_spec: numberValue(raw.agent_spec) ?? 0,
    workflow: numberValue(raw.workflow) ?? 0,
    eval_suite: numberValue(raw.eval_suite) ?? 0,
    workflow_eval_suite: numberValue(raw.workflow_eval_suite) ?? 0,
    agent_optimization_plan: numberValue(raw.agent_optimization_plan) ?? 0,
    workflow_optimization_plan: numberValue(raw.workflow_optimization_plan) ?? 0
  };
}

function frameworkCheckIssueFromJson(value: JsonObject): FrameworkBundleCheckResult["issues"][number] {
  const issue: Mutable<FrameworkBundleCheckResult["issues"][number]> = {
    severity: value.severity === "warning" ? "warning" : "error",
    path: typeof value.path === "string" ? value.path : "$",
    message: typeof value.message === "string" ? value.message : "Framework bundle issue."
  };
  if (typeof value.filePath === "string") issue.filePath = value.filePath;
  if (typeof value.kind === "string") issue.kind = value.kind as NonNullable<FrameworkBundleCheckResult["issues"][number]["kind"]>;
  if (typeof value.id === "string") issue.id = value.id;
  return issue;
}

function sdkConformanceReportFromJson(value: unknown, source: string): OmegaSdkConformanceReport {
  const raw = isJsonObject(value) && isJsonObject(value.report) ? value.report : value;
  if (!isJsonObject(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.sourcePlanId !== "string" ||
    typeof raw.schemaVersion !== "string" ||
    (raw.status !== "passed" && raw.status !== "failed") ||
    typeof raw.fixtureCount !== "number" ||
    !Array.isArray(raw.languageReports) ||
    !Array.isArray(raw.issues)) {
    throw new Error(`SDK conformance report must contain id, sourcePlanId, schemaVersion, status, fixtureCount, languageReports, and issues: ${source}`);
  }
  return raw as unknown as OmegaSdkConformanceReport;
}

function deploymentTargetsFromJson(value: unknown, source: string): AgentDeploymentTarget[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => deploymentTargetFromJson(item, `${source}[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.deploymentTargets)) {
    return value.deploymentTargets.map((item, index) => deploymentTargetFromJson(item, `${source}.deploymentTargets[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.targets)) {
    return value.targets.map((item, index) => deploymentTargetFromJson(item, `${source}.targets[${index}]`));
  }
  if (isJsonObject(value) && value.deploymentTarget !== undefined) {
    return [deploymentTargetFromJson(value.deploymentTarget, `${source}.deploymentTarget`)];
  }
  if (isJsonObject(value) && value.target !== undefined) {
    return [deploymentTargetFromJson(value.target, `${source}.target`)];
  }
  return [deploymentTargetFromJson(value, source)];
}

function deploymentTargetFromJson(value: unknown, source: string): AgentDeploymentTarget {
  if (typeof value === "string" && value.trim()) {
    return {
      id: deploymentTargetIdFromValue(value),
      kind: "local_server",
      status: "ready",
      endpoint: value
    };
  }
  if (!isJsonObject(value)) {
    throw new Error(`Deployment target must be an object or endpoint string: ${source}`);
  }
  const endpoint = optionalString(value.endpoint) ?? optionalString(value.url) ?? optionalString(value.deploymentEndpoint);
  const id = optionalString(value.id) ?? optionalString(value.targetId) ?? optionalString(value.deploymentTargetId) ??
    (endpoint !== undefined ? deploymentTargetIdFromValue(endpoint) : undefined);
  if (id === undefined) {
    throw new Error(`Deployment target must include id or endpoint: ${source}`);
  }
  const target: Mutable<AgentDeploymentTarget> = {
    id,
    kind: deploymentTargetKindFromValue(optionalString(value.kind) ?? optionalString(value.deploymentKind) ?? "local_server"),
    status: deploymentTargetStatusFromValue(optionalString(value.status) ?? optionalString(value.deploymentStatus) ?? "ready")
  };
  const name = optionalString(value.name);
  if (name !== undefined) target.name = name;
  const environment = optionalString(value.environment);
  if (environment !== undefined) target.environment = environment as AgentReleaseEnvironment;
  if (endpoint !== undefined) target.endpoint = endpoint;
  const healthUrl = optionalString(value.healthUrl) ?? optionalString(value.healthURL) ?? optionalString(value.health);
  if (healthUrl !== undefined) target.healthUrl = healthUrl;
  const adapter = optionalString(value.adapter) ?? optionalString(value.deploymentAdapter);
  if (adapter !== undefined) target.adapter = adapter;
  const version = optionalString(value.version);
  if (version !== undefined) target.version = version;
  if (isJsonObject(value.metadata)) target.metadata = value.metadata;
  return target;
}

function deploymentTargetKindFromValue(value: string): AgentDeploymentTargetKind {
  if (DEPLOYMENT_TARGET_KINDS.includes(value as AgentDeploymentTargetKind)) {
    return value as AgentDeploymentTargetKind;
  }
  throw new Error(`Unsupported deployment target kind: ${value}`);
}

function deploymentTargetStatusFromValue(value: string): AgentDeploymentTargetStatus {
  if (DEPLOYMENT_TARGET_STATUSES.includes(value as AgentDeploymentTargetStatus)) {
    return value as AgentDeploymentTargetStatus;
  }
  throw new Error(`Unsupported deployment target status: ${value}`);
}

function deploymentTargetIdFromValue(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug ? `deployment-${slug.slice(0, 64)}` : "deployment-target";
}

function workflowCommunicationProfileFromJson(value: unknown, source: string): WorkflowCommunicationOptimizationProfile {
  const raw = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  const profile = isJsonObject(raw) && isJsonObject(raw.profile) ? raw.profile : raw;
  if (!isJsonObject(profile)) {
    throw new Error(`Workflow communication profile file must contain a JSON object profile: ${source}`);
  }
  return profile as unknown as WorkflowCommunicationOptimizationProfile;
}

function workflowCommunicationAdaptationFromJson(value: unknown, source: string): AdaptiveWorkflowCommunicationOptimizationResult {
  const raw = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (!isJsonObject(raw) || typeof raw.id !== "string" || !isJsonObject(raw.profile) || !Array.isArray(raw.recommendations)) {
    throw new Error(`Workflow communication adaptation file must contain id, profile, and recommendations: ${source}`);
  }
  return raw as unknown as AdaptiveWorkflowCommunicationOptimizationResult;
}

function workflowCommunicationPolicyFromJson(value: unknown, source: string): WorkflowCommunicationPolicyRecord {
  const raw = isJsonObject(value) && isJsonObject(value.policy) ? value.policy : value;
  if (
    !isJsonObject(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.policyId !== "string" ||
    typeof raw.status !== "string" ||
    !isJsonObject(raw.profile)
  ) {
    throw new Error(`Workflow communication policy file must contain id, policyId, status, and profile: ${source}`);
  }
  return raw as unknown as WorkflowCommunicationPolicyRecord;
}

function modelRoutePolicyFromJson(value: unknown, source: string): ModelRoutePolicyRecord {
  const raw = isJsonObject(value) &&
    isJsonObject(value.policy) &&
    typeof value.policy.policyId === "string" &&
    typeof value.policy.routerId === "string"
    ? value.policy
    : value;
  if (
    !isJsonObject(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.policyId !== "string" ||
    typeof raw.status !== "string" ||
    typeof raw.routerId !== "string" ||
    !isJsonObject(raw.policy) ||
    !Array.isArray(raw.routePriorities)
  ) {
    throw new Error(`Model route policy file must contain id, policyId, status, routerId, policy, and routePriorities: ${source}`);
  }
  return raw as unknown as ModelRoutePolicyRecord;
}

function a2aTrustDispatchesFromJson(value: unknown, source: string): A2AAgentCardTrustProviderRotationAlertDispatchResult[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => a2aTrustDispatchFromJson(item, `${source}[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.dispatches)) {
    return value.dispatches.map((item, index) => a2aTrustDispatchFromJson(item, `${source}.dispatches[${index}]`));
  }
  if (isJsonObject(value) && value.dispatchResult !== undefined) {
    return [a2aTrustDispatchFromJson(value.dispatchResult, `${source}.dispatchResult`)];
  }
  if (isJsonObject(value) && value.a2aTrustDispatch !== undefined) {
    return [a2aTrustDispatchFromJson(value.a2aTrustDispatch, `${source}.a2aTrustDispatch`)];
  }
  return [a2aTrustDispatchFromJson(value, source)];
}

function a2aTrustDispatchFromJson(value: unknown, source: string): A2AAgentCardTrustProviderRotationAlertDispatchResult {
  if (
    !isJsonObject(value) ||
    typeof value.id !== "string" ||
    typeof value.planId !== "string" ||
    typeof value.dispatchedAt !== "string" ||
    typeof value.dryRun !== "boolean" ||
    !Array.isArray(value.records) ||
    !isJsonObject(value.summary)
  ) {
    throw new Error(`Agent-to-agent trust dispatch file must contain id, planId, dispatchedAt, dryRun, records, and summary: ${source}`);
  }
  return {
    ...value,
    planFingerprint: typeof value.planFingerprint === "string" ? value.planFingerprint : `${value.planId}:unknown`,
    fingerprint: typeof value.fingerprint === "string" ? value.fingerprint : `${value.id}:unknown`
  } as unknown as A2AAgentCardTrustProviderRotationAlertDispatchResult;
}

function a2aTrustRecoveriesFromJson(value: unknown, source: string): AgentReleaseA2ATrustRemediationRecovery[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => a2aTrustRecoveryFromJson(item, `${source}[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.recoveries)) {
    return value.recoveries.map((item, index) => a2aTrustRecoveryFromJson(item, `${source}.recoveries[${index}]`));
  }
  if (isJsonObject(value) && value.recovery !== undefined) {
    return [a2aTrustRecoveryFromJson(value.recovery, `${source}.recovery`)];
  }
  if (isJsonObject(value) && value.a2aTrustRecovery !== undefined) {
    return [a2aTrustRecoveryFromJson(value.a2aTrustRecovery, `${source}.a2aTrustRecovery`)];
  }
  return [a2aTrustRecoveryFromJson(value, source)];
}

function a2aTrustRecoveryFromJson(value: unknown, source: string): AgentReleaseA2ATrustRemediationRecovery {
  if (
    !isJsonObject(value) ||
    typeof value.id !== "string" ||
    typeof value.planId !== "string" ||
    typeof value.releaseId !== "string" ||
    typeof value.agentId !== "string" ||
    typeof value.environment !== "string" ||
    typeof value.status !== "string" ||
    typeof value.ready !== "boolean" ||
    typeof value.generatedAt !== "string" ||
    typeof value.fingerprint !== "string" ||
    !Array.isArray(value.recoveredDispatchIds) ||
    !Array.isArray(value.recoveredEvidenceIds) ||
    !Array.isArray(value.failedRecoveredEvidenceIds) ||
    !Array.isArray(value.actions) ||
    typeof value.summary !== "string"
  ) {
    throw new Error(`Agent-to-agent trust recovery file must contain id, planId, releaseId, agentId, environment, status, ready, generatedAt, fingerprint, recovered evidence arrays, actions, and summary: ${source}`);
  }
  return value as unknown as AgentReleaseA2ATrustRemediationRecovery;
}

function a2aTrustRecoveryRehearsalsFromJson(value: unknown, source: string): AgentReleaseA2ATrustRemediationRecoveryRehearsal[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => a2aTrustRecoveryRehearsalFromJson(item, `${source}[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.rehearsals)) {
    return value.rehearsals.map((item, index) => a2aTrustRecoveryRehearsalFromJson(item, `${source}.rehearsals[${index}]`));
  }
  if (isJsonObject(value) && value.rehearsal !== undefined) {
    return [a2aTrustRecoveryRehearsalFromJson(value.rehearsal, `${source}.rehearsal`)];
  }
  if (isJsonObject(value) && value.a2aTrustRecoveryRehearsal !== undefined) {
    return [a2aTrustRecoveryRehearsalFromJson(value.a2aTrustRecoveryRehearsal, `${source}.a2aTrustRecoveryRehearsal`)];
  }
  return [a2aTrustRecoveryRehearsalFromJson(value, source)];
}

function a2aTrustRecoveryRehearsalFromJson(value: unknown, source: string): AgentReleaseA2ATrustRemediationRecoveryRehearsal {
  if (
    !isJsonObject(value) ||
    typeof value.id !== "string" ||
    typeof value.recoveryId !== "string" ||
    typeof value.planId !== "string" ||
    typeof value.releaseId !== "string" ||
    typeof value.agentId !== "string" ||
    typeof value.environment !== "string" ||
    typeof value.generatedAt !== "string" ||
    typeof value.fingerprint !== "string" ||
    typeof value.status !== "string" ||
    typeof value.restorable !== "boolean" ||
    !Array.isArray(value.checks) ||
    typeof value.summary !== "string"
  ) {
    throw new Error(`Agent-to-agent trust recovery rehearsal file must contain id, recoveryId, planId, releaseId, agentId, environment, generatedAt, fingerprint, status, restorable, checks, and summary: ${source}`);
  }
  return value as unknown as AgentReleaseA2ATrustRemediationRecoveryRehearsal;
}

function a2aTrustRepairQualityPolicyPlanFromJson(value: unknown, source: string): AgentReleaseA2ATrustRepairQualityPolicyPlan {
  const raw = isJsonObject(value) && isJsonObject(value.plan) ? value.plan : value;
  if (
    !isJsonObject(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.generatedAt !== "string" ||
    typeof raw.fingerprint !== "string" ||
    typeof raw.trendId !== "string" ||
    typeof raw.basePolicyId !== "string" ||
    typeof raw.recommendationCount !== "number" ||
    typeof raw.criticalRecommendations !== "number" ||
    !isJsonObject(raw.recommendedPolicy) ||
    !isJsonObject(raw.policyPatch) ||
    !Array.isArray(raw.recommendations) ||
    !isJsonObject(raw.summary)
  ) {
    throw new Error(`Agent-to-agent trust repair policy plan file must contain id, generatedAt, fingerprint, trendId, basePolicyId, recommendedPolicy, policyPatch, recommendations, and summary: ${source}`);
  }
  return raw as unknown as AgentReleaseA2ATrustRepairQualityPolicyPlan;
}

function a2aTrustRepairQualityPolicyApplicationsFromJson(value: unknown, source: string): AgentReleaseA2ATrustRepairQualityPolicyApplication[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => a2aTrustRepairQualityPolicyApplicationFromJson(item, `${source}[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.applications)) {
    return value.applications.map((item, index) => a2aTrustRepairQualityPolicyApplicationFromJson(item, `${source}.applications[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.policyApplications)) {
    return value.policyApplications.map((item, index) => a2aTrustRepairQualityPolicyApplicationFromJson(item, `${source}.policyApplications[${index}]`));
  }
  if (isJsonObject(value) && value.application !== undefined) {
    return [a2aTrustRepairQualityPolicyApplicationFromJson(value.application, `${source}.application`)];
  }
  if (isJsonObject(value) && value.a2aTrustRepairQualityPolicyApplication !== undefined) {
    return [a2aTrustRepairQualityPolicyApplicationFromJson(value.a2aTrustRepairQualityPolicyApplication, `${source}.a2aTrustRepairQualityPolicyApplication`)];
  }
  return [a2aTrustRepairQualityPolicyApplicationFromJson(value, source)];
}

function a2aTrustRepairQualityPolicyApplicationFromJson(value: unknown, source: string): AgentReleaseA2ATrustRepairQualityPolicyApplication {
  const raw = isJsonObject(value) && isJsonObject(value.application) ? value.application : value;
  if (
    !isJsonObject(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.planId !== "string" ||
    typeof raw.trendId !== "string" ||
    typeof raw.generatedAt !== "string" ||
    typeof raw.mode !== "string" ||
    typeof raw.status !== "string" ||
    typeof raw.approved !== "boolean" ||
    typeof raw.passed !== "boolean" ||
    typeof raw.fingerprint !== "string" ||
    typeof raw.basePolicyId !== "string" ||
    !isJsonObject(raw.previousPolicy) ||
    !isJsonObject(raw.recommendedPolicy) ||
    !isJsonObject(raw.policyPatch) ||
    !Array.isArray(raw.recommendationIds) ||
    !isJsonObject(raw.approval) ||
    typeof raw.summary !== "string"
  ) {
    throw new Error(`Agent-to-agent trust repair policy application file must contain id, planId, trendId, generatedAt, mode, status, approved, passed, fingerprint, base policy, policies, policyPatch, recommendationIds, approval, and summary: ${source}`);
  }
  return raw as unknown as AgentReleaseA2ATrustRepairQualityPolicyApplication;
}

function a2aTrustRepairQualityPolicyRollbacksFromJson(value: unknown, source: string): AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => a2aTrustRepairQualityPolicyRollbackFromJson(item, `${source}[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.rollbacks)) {
    return value.rollbacks.map((item, index) => a2aTrustRepairQualityPolicyRollbackFromJson(item, `${source}.rollbacks[${index}]`));
  }
  if (isJsonObject(value) && Array.isArray(value.policyRollbacks)) {
    return value.policyRollbacks.map((item, index) => a2aTrustRepairQualityPolicyRollbackFromJson(item, `${source}.policyRollbacks[${index}]`));
  }
  if (isJsonObject(value) && value.rollback !== undefined) {
    return [a2aTrustRepairQualityPolicyRollbackFromJson(value.rollback, `${source}.rollback`)];
  }
  if (isJsonObject(value) && value.a2aTrustRepairQualityPolicyRollback !== undefined) {
    return [a2aTrustRepairQualityPolicyRollbackFromJson(value.a2aTrustRepairQualityPolicyRollback, `${source}.a2aTrustRepairQualityPolicyRollback`)];
  }
  return [a2aTrustRepairQualityPolicyRollbackFromJson(value, source)];
}

function a2aTrustRepairQualityPolicyRollbackFromJson(value: unknown, source: string): AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication {
  if (
    !isJsonObject(value) ||
    typeof value.id !== "string" ||
    typeof value.policyApplicationId !== "string" ||
    typeof value.planId !== "string" ||
    typeof value.trendId !== "string" ||
    typeof value.generatedAt !== "string" ||
    typeof value.mode !== "string" ||
    typeof value.status !== "string" ||
    typeof value.approved !== "boolean" ||
    typeof value.passed !== "boolean" ||
    typeof value.fingerprint !== "string" ||
    !isJsonObject(value.restoredPolicy) ||
    !isJsonObject(value.approval) ||
    typeof value.summary !== "string"
  ) {
    throw new Error(`Agent-to-agent trust repair policy rollback file must contain id, policyApplicationId, planId, trendId, generatedAt, mode, status, approved, passed, fingerprint, restoredPolicy, approval, and summary: ${source}`);
  }
  return value as unknown as AgentReleaseA2ATrustRepairQualityPolicyRollbackApplication;
}

async function a2aTrustRecoveryRehearsalFromArgs(args: string[]): Promise<AgentReleaseA2ATrustRemediationRecoveryRehearsal | undefined> {
  const file = valueAfter(args, "--recovery-rehearsal") ??
    valueAfter(args, "--a2a-trust-recovery-rehearsal") ??
    valueAfter(args, "--agent-trust-recovery-rehearsal") ??
    valueAfter(args, "--trust-recovery-rehearsal") ??
    valueAfter(args, "--rehearsal-file") ??
    valueAfter(args, "--rehearsal");
  if (file === undefined) {
    return undefined;
  }
  return a2aTrustRecoveryRehearsalsFromJson(await readJsonInput(file, "omega release"), file)[0];
}

function workflowOptimizationResultFromJson(value: unknown, source: string): WorkflowOptimizationResult {
  const raw = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (!isJsonObject(raw) || typeof raw.id !== "string" || typeof raw.accepted !== "boolean") {
    throw new Error(`Workflow optimization result file must contain id and accepted: ${source}`);
  }
  if (isJsonObject(raw.selected) && isJsonObject(raw.baseline) && Array.isArray(raw.candidates)) {
    return raw as unknown as WorkflowOptimizationResult;
  }

  const selectedCandidateId = requiredString(raw.selectedCandidateId, `workflow optimization selectedCandidateId: ${source}`);
  const selectedWorkflowId = requiredString(raw.selectedWorkflowId, `workflow optimization selectedWorkflowId: ${source}`);
  const baselineCandidateId = requiredString(raw.baselineCandidateId, `workflow optimization baselineCandidateId: ${source}`);
  const baselineWorkflowId = requiredString(raw.baselineWorkflowId, `workflow optimization baselineWorkflowId: ${source}`);
  const candidateSummaries = Array.isArray(raw.candidates) ? raw.candidates.filter(isJsonObject) : [];
  const selectedSummary = candidateSummaries.find((item) => item.id === selectedCandidateId);
  const baselineSummary = candidateSummaries.find((item) => item.id === baselineCandidateId);
  const selectedScore = numberValue(raw.selectedScore) ?? numberValue(selectedSummary?.score) ?? 0;
  const baselineScore = numberValue(raw.baselineScore) ?? numberValue(baselineSummary?.score) ?? 0;
  const selected = workflowOptimizationCandidateResult(
    selectedCandidateId,
    selectedWorkflowId,
    selectedScore,
    booleanValue(selectedSummary?.passed) ?? true,
    stringArray(selectedSummary?.violations)
  );
  const baseline = workflowOptimizationCandidateResult(
    baselineCandidateId,
    baselineWorkflowId,
    baselineScore,
    booleanValue(baselineSummary?.passed) ?? true,
    stringArray(baselineSummary?.violations)
  );
  const candidates = candidateSummaries.length
    ? candidateSummaries.map((item) => workflowOptimizationCandidateResult(
      typeof item.id === "string" ? item.id : "candidate",
      typeof item.workflowId === "string" ? item.workflowId : selectedWorkflowId,
      numberValue(item.score) ?? 0,
      booleanValue(item.passed) ?? false,
      stringArray(item.violations)
    ))
    : [baseline, selected];
  return {
    id: raw.id,
    accepted: raw.accepted,
    selected,
    baseline,
    candidates,
    ...knownOptimizationLimits(raw, selectedSummary, baselineSummary, workflowOptimizationConstraintsFromJson(raw.constraints)),
    ...(isJsonObject(raw.communicationProfile) ? { communicationProfile: raw.communicationProfile as unknown as WorkflowCommunicationOptimizationProfile } : {}),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  } as WorkflowOptimizationResult;
}

function optimizationResultFromJson(value: unknown, source: string): AgentOptimizationResult {
  const raw = isJsonObject(value) && isJsonObject(value.result) ? value.result : value;
  if (!isJsonObject(raw) || typeof raw.id !== "string" || typeof raw.accepted !== "boolean") {
    throw new Error(`Optimization result file must contain id and accepted: ${source}`);
  }
  if (isJsonObject(raw.selected) && isJsonObject(raw.baseline) && Array.isArray(raw.candidates)) {
    return raw as unknown as AgentOptimizationResult;
  }

  const selectedCandidateId = requiredString(raw.selectedCandidateId, `optimization selectedCandidateId: ${source}`);
  const selectedAgentId = requiredString(raw.selectedAgentId, `optimization selectedAgentId: ${source}`);
  const baselineCandidateId = requiredString(raw.baselineCandidateId, `optimization baselineCandidateId: ${source}`);
  const baselineAgentId = requiredString(raw.baselineAgentId ?? raw.selectedAgentId, `optimization baselineAgentId: ${source}`);
  const candidateSummaries = Array.isArray(raw.candidates) ? raw.candidates.filter(isJsonObject) : [];
  const selectedSummary = candidateSummaries.find((item) => item.id === selectedCandidateId);
  const baselineSummary = candidateSummaries.find((item) => item.id === baselineCandidateId);
  const selectedScore = numberValue(raw.selectedScore) ?? numberValue(selectedSummary?.score) ?? 0;
  const baselineScore = numberValue(raw.baselineScore) ?? numberValue(baselineSummary?.score) ?? 0;
  const selected = optimizationCandidateResult(
    selectedCandidateId,
    selectedAgentId,
    selectedScore,
    booleanValue(selectedSummary?.passed) ?? true,
    stringArray(selectedSummary?.violations)
  );
  const baseline = optimizationCandidateResult(
    baselineCandidateId,
    baselineAgentId,
    baselineScore,
    booleanValue(baselineSummary?.passed) ?? true,
    stringArray(baselineSummary?.violations)
  );
  const candidates = candidateSummaries.length
    ? candidateSummaries.map((item) => optimizationCandidateResult(
      typeof item.id === "string" ? item.id : "candidate",
      typeof item.agentId === "string" ? item.agentId : selectedAgentId,
      numberValue(item.score) ?? 0,
      booleanValue(item.passed) ?? false,
      stringArray(item.violations)
    ))
    : [baseline, selected];
  return {
    id: raw.id,
    accepted: raw.accepted,
    selected,
    baseline,
    candidates,
    ...knownOptimizationLimits(raw, selectedSummary, baselineSummary, optimizationConstraintsFromJson(raw.constraints)),
    ...(isJsonObject(raw.metadata) ? { metadata: raw.metadata } : {})
  } as AgentOptimizationResult;
}

function optimizationCandidateResult(
  candidateId: string,
  agentId: string,
  score: number,
  passed: boolean,
  violations: readonly string[]
): AgentOptimizationResult["selected"] {
  return {
    candidate: {
      id: candidateId,
      agent: {
        id: agentId,
        name: agentId,
        instructions: "Imported optimization candidate placeholder.",
        model: "imported"
      }
    },
    score,
    passed,
    evalResults: [],
    simulationResults: [],
    violations: [...violations]
  };
}

function optimizationConstraintsFromJson(value: unknown): AgentOptimizationResult["constraints"] {
  const raw = isJsonObject(value) ? value : {};
  return {
    minScore: numberValue(raw.minScore) ?? 0,
    minImprovement: numberValue(raw.minImprovement) ?? 0,
    requireAllPassed: booleanValue(raw.requireAllPassed) ?? true,
    maxFailedSuites: numberValue(raw.maxFailedSuites) ?? 0,
    maxFailedScenarios: numberValue(raw.maxFailedScenarios) ?? 0
  };
}

function workflowOptimizationCandidateResult(
  candidateId: string,
  workflowId: string,
  score: number,
  passed: boolean,
  violations: readonly string[]
): WorkflowOptimizationResult["selected"] {
  return {
    candidate: {
      id: candidateId,
      workflow: {
        id: workflowId,
        name: workflowId,
        nodes: [],
        edges: []
      }
    },
    score,
    passed,
    evalResults: [],
    violations: [...violations]
  };
}

function workflowOptimizationConstraintsFromJson(value: unknown): WorkflowOptimizationResult["constraints"] {
  const raw = isJsonObject(value) ? value : {};
  return {
    minScore: numberValue(raw.minScore) ?? 0,
    minImprovement: numberValue(raw.minImprovement) ?? 0,
    requireAllPassed: booleanValue(raw.requireAllPassed) ?? true,
    maxFailedSuites: numberValue(raw.maxFailedSuites) ?? 0
  };
}

function workflowPassedCasesFromSummary(raw: JsonObject): number {
  const cases = workflowCaseResultsFromSummary(raw);
  return cases.filter((item) => item.passed === true).length;
}

function workflowFailedCasesFromSummary(raw: JsonObject): number {
  const cases = workflowCaseResultsFromSummary(raw);
  return cases.filter((item) => item.passed === false).length;
}

function workflowCaseResultsFromSummary(raw: JsonObject): JsonObject[] {
  const values = Array.isArray(raw.caseResults)
    ? raw.caseResults
    : Array.isArray(raw.cases)
      ? raw.cases
      : [];
  return values.filter(isJsonObject);
}

async function requiredRelease(args: string[], id: string | undefined): Promise<AgentReleaseRecord> {
  if (!id) {
    throw new Error("Expected release id.");
  }
  const release = await (await releaseStoreFromArgs(args)).getRelease(id);
  if (release === undefined) {
    throw new Error(`Release not found: ${id}`);
  }
  return release;
}

async function releaseStoreFromArgs(args: string[]): Promise<AgentReleaseRegistry> {
  const storePath = releaseStorePathFromArgs(args);
  return isSqliteStorePath(storePath)
    ? SqliteAgentReleaseRegistry.open(storePath)
    : new FileAgentReleaseRegistry(storePath);
}

function releaseStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--store") ?? valueAfter(args, "--release-store") ?? DEFAULT_RELEASE_STORE;
}

function releaseServerUrlFromArgs(args: string[]): string | undefined {
  const serverUrl = valueAfter(args, "--release-server") ??
    valueAfter(args, "--release-api-server") ??
    valueAfter(args, "--release-control-plane");
  return serverUrl !== undefined ? normalizeReleaseServerUrl(serverUrl) : undefined;
}

function releaseServerAuthFromArgs(args: string[], io: ReleaseCommandIo): OmegaCliServerAuth {
  const envName = valueAfter(args, "--release-server-api-key-env") ??
    valueAfter(args, "--release-api-key-env") ??
    valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = (io.env ?? process.env)[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --release-server-api-key-env.`);
  }
  return { enabled: true, headers: { authorization: `Bearer ${apiKey}` } };
}

function runStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--run-store") ?? DEFAULT_RUN_STORE;
}

function promptStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--prompt-store") ?? DEFAULT_PROMPT_STORE;
}

function workflowCommunicationPolicyStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--workflow-communication-policy-store") ??
    valueAfter(args, "--communication-policy-store") ??
    DEFAULT_WORKFLOW_COMMUNICATION_POLICY_STORE;
}

function modelRoutePolicyStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--model-route-policy-store") ??
    valueAfter(args, "--model-routing-policy-store") ??
    DEFAULT_MODEL_ROUTE_POLICY_STORE;
}

function delegatedWorkArtifactStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--delegated-work-store") ??
    valueAfter(args, "--delegated-work-artifact-store") ??
    DEFAULT_DELEGATED_WORK_STORE;
}

function delegatedWorkArtifactServerUrlFromArgs(args: string[]): string | undefined {
  const serverUrl = valueAfter(args, "--delegated-work-server") ??
    valueAfter(args, "--delegated-work-artifact-server") ??
    valueAfter(args, "--server");
  return serverUrl !== undefined ? normalizeReleaseServerUrl(serverUrl) : undefined;
}

function delegatedWorkArtifactServerAuthFromArgs(args: string[], io: ReleaseCommandIo): OmegaCliServerAuth {
  const envName = valueAfter(args, "--delegated-work-server-api-key-env") ??
    valueAfter(args, "--delegated-work-artifact-server-api-key-env") ??
    valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = (io.env ?? process.env)[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`);
  }
  return { enabled: true, headers: { authorization: `Bearer ${apiKey}` } };
}

function normalizeReleaseServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function alertDispatchStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--dispatch-store") ?? valueAfter(args, "--alert-dispatch-store") ?? DEFAULT_ALERT_DISPATCH_STORE;
}

function onlineEvalWorkerRunStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--worker-run-store") ??
    valueAfter(args, "--online-eval-worker-run-store") ??
    DEFAULT_ONLINE_EVAL_WORKER_RUN_STORE;
}

function a2aTrustRecoveryStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--recovery-store") ??
    valueAfter(args, "--a2a-trust-recovery-store") ??
    valueAfter(args, "--agent-trust-recovery-store") ??
    DEFAULT_A2A_TRUST_RECOVERY_STORE;
}

async function a2aTrustRepairQualityBasePolicyFromArgs(
  args: string[],
  releases: readonly AgentReleaseRecord[]
): Promise<AgentReleasePolicy | "development" | "release" | "enterprise" | undefined> {
  const policyFile = valueAfter(args, "--base-policy-file") ?? valueAfter(args, "--policy-file");
  if (policyFile !== undefined) {
    const parsed = await readJsonInput(policyFile, "omega release");
    if (!isJsonObject(parsed)) {
      throw new Error(`A2A trust repair base policy file must contain a JSON object: ${policyFile}`);
    }
    return parsed as unknown as AgentReleasePolicy;
  }
  const policy = valueAfter(args, "--base-policy");
  if (policy !== undefined) {
    if (RELEASE_POLICIES.includes(policy as "development" | "release" | "enterprise")) {
      return policy as "development" | "release" | "enterprise";
    }
    const parsed = JSON.parse(policy) as unknown;
    if (!isJsonObject(parsed)) {
      throw new Error("--base-policy must be development, release, enterprise, or a JSON object.");
    }
    return parsed as unknown as AgentReleasePolicy;
  }
  return releases.at(-1)?.policy;
}

function releasePolicyFromArgs(args: string[]): AgentReleasePolicy | "development" | "release" | "enterprise" {
  const policy = valueAfter(args, "--policy") ?? "development";
  const requireSdkConformance =
    hasFlag(args, "--require-sdk-conformance") ||
    hasFlag(args, "--require-sdk-conformance-report");
  const requireAppProofPromotionDelta =
    hasFlag(args, "--require-app-proof-promotion-delta") ||
    hasFlag(args, "--require-proof-promotion-delta") ||
    hasFlag(args, "--require-app-proof-promotion-no-regression") ||
    hasFlag(args, "--require-proof-promotion-no-regression");
  const requireAppProofPromotionNoRegression =
    hasFlag(args, "--require-app-proof-promotion-no-regression") ||
    hasFlag(args, "--require-proof-promotion-no-regression");
  const requireModelRoutePolicyEvidence =
    hasFlag(args, "--require-model-route-policy") ||
    hasFlag(args, "--require-model-route-policy-evidence") ||
    hasFlag(args, "--require-model-routing-policy");
  const requireBenchmarkEvidence =
    hasFlag(args, "--require-benchmark") ||
    hasFlag(args, "--require-benchmark-evidence") ||
    hasFlag(args, "--require-benchmark-gate") ||
    hasFlag(args, "--require-benchmark-gate-pass") ||
    hasFlag(args, "--require-benchmark-pass") ||
    hasFlag(args, "--require-terminal-bench") ||
    hasFlag(args, "--require-terminal-bench-pass") ||
    hasFlag(args, "--require-self-improvement-benchmark") ||
    hasFlag(args, "--require-self-improvement-benchmark-pass") ||
    hasFlag(args, "--require-tau-bench") ||
    hasFlag(args, "--require-tau-bench-pass");
  const requireBenchmarkGatePass =
    hasFlag(args, "--require-benchmark-gate-pass") ||
    hasFlag(args, "--require-benchmark-pass") ||
    hasFlag(args, "--require-terminal-bench-pass") ||
    hasFlag(args, "--require-self-improvement-benchmark-pass") ||
    hasFlag(args, "--require-tau-bench-pass");
  const requireWorkflowRoomProofRepairExecutionEvidence =
    hasFlag(args, "--require-workflow-room-proof-repair-execution") ||
    hasFlag(args, "--require-workflow-room-proof-repair-execution-evidence") ||
    hasFlag(args, "--require-workflow-proof-repair-execution");
  const requireShipCockpitRouteDispatchEvidence =
    hasFlag(args, "--require-ship-cockpit-route-dispatch") ||
    hasFlag(args, "--require-ship-cockpit-route-dispatch-evidence") ||
    hasFlag(args, "--require-ship-route-dispatch");
  const requireLaunchEvidenceCommandCenterEvidence =
    hasFlag(args, "--require-launch-evidence-command-center") ||
    hasFlag(args, "--require-launch-evidence-command-center-evidence") ||
    hasFlag(args, "--require-evidence-command-center") ||
    hasFlag(args, "--require-builder-evidence-command-center") ||
    hasFlag(args, "--require-launch-evidence-command-center-ready");
  const requireLaunchEvidenceCommandCenterReady =
    hasFlag(args, "--require-launch-evidence-command-center-ready") ||
    hasFlag(args, "--require-evidence-command-center-ready") ||
    hasFlag(args, "--require-builder-evidence-command-center-ready");
  const requireRealtimeProviderEvidence =
    hasFlag(args, "--require-realtime-provider-evidence") ||
    hasFlag(args, "--require-realtime-provider-conformance") ||
    hasFlag(args, "--require-realtime-provider-ready");
  const requireRealtimeProviderReady =
    hasFlag(args, "--require-realtime-provider-ready") ||
    hasFlag(args, "--require-realtime-provider-conformance-ready");
  const requireRoboticsProviderEvidence =
    hasFlag(args, "--require-robotics-provider-evidence") ||
    hasFlag(args, "--require-robotics-provider-conformance") ||
    hasFlag(args, "--require-robotics-provider-ready") ||
    hasFlag(args, "--require-robot-provider-evidence") ||
    hasFlag(args, "--require-robotics-adapter-conformance");
  const requireRoboticsProviderReady =
    hasFlag(args, "--require-robotics-provider-ready") ||
    hasFlag(args, "--require-robotics-provider-conformance-ready") ||
    hasFlag(args, "--require-robot-provider-ready");
  const requireWorkflowRuntimeProviderEvidence =
    hasFlag(args, "--require-workflow-runtime-provider-evidence") ||
    hasFlag(args, "--require-workflow-runtime-provider-conformance") ||
    hasFlag(args, "--require-workflow-runtime-provider-ready");
  const requireWorkflowRuntimeProviderReady =
    hasFlag(args, "--require-workflow-runtime-provider-ready") ||
    hasFlag(args, "--require-workflow-runtime-provider-conformance-ready");
  const requireAgentOrchestrationReceiptEvidence =
    hasFlag(args, "--require-agent-orchestration-receipt") ||
    hasFlag(args, "--require-agent-orchestration-receipt-evidence") ||
    hasFlag(args, "--require-orchestration-receipt") ||
    hasFlag(args, "--require-runtime-session-orchestration-receipt") ||
    hasFlag(args, "--require-agent-orchestration-receipt-ready");
  const requireAgentOrchestrationReceiptReady =
    hasFlag(args, "--require-agent-orchestration-receipt-ready") ||
    hasFlag(args, "--require-orchestration-receipt-ready") ||
    hasFlag(args, "--require-runtime-session-orchestration-receipt-ready");
  const requirePrototypeReady = requirePrototypeReadyFromArgs(args);
  const requireDelegatedWorkEvidence =
    hasFlag(args, "--require-delegated-work-evidence") ||
    hasFlag(args, "--require-delegated-work-artifact-evidence") ||
    hasFlag(args, "--require-delegated-work-artifacts") ||
    hasFlag(args, "--require-delegated-work-ready") ||
    hasFlag(args, "--require-delegated-work-artifacts-ready") ||
    requirePrototypeReady;
  const requireDelegatedWorkReady =
    hasFlag(args, "--require-delegated-work-ready") ||
    hasFlag(args, "--require-delegated-work-artifacts-ready") ||
    requirePrototypeReady;
  const requireSubagentReplayComparisonEvidence =
    hasFlag(args, "--require-subagent-replay-comparison") ||
    hasFlag(args, "--require-subagent-replay-comparison-evidence") ||
    hasFlag(args, "--require-delegated-work-replay-comparison") ||
    hasFlag(args, "--require-subagent-replay-comparison-no-regression") ||
    hasFlag(args, "--require-delegated-work-no-regression");
  const requireSubagentReplayComparisonNoRegression =
    hasFlag(args, "--require-subagent-replay-comparison-no-regression") ||
    hasFlag(args, "--require-delegated-work-no-regression");
  const requireSharedMemoryLeaseLearningEvidence =
    hasFlag(args, "--require-shared-memory-lease-learning") ||
    hasFlag(args, "--require-shared-memory-lease-learning-evidence") ||
    hasFlag(args, "--require-shared-memory-lease-learning-applied");
  const requireSharedMemoryLeaseLearningApplied =
    hasFlag(args, "--require-shared-memory-lease-learning-applied") ||
    hasFlag(args, "--require-shared-memory-lease-learning-ready");
  const requireModelProviderSmokeEvidence =
    hasFlag(args, "--require-model-provider-smoke") ||
    hasFlag(args, "--require-model-provider-smoke-evidence") ||
    hasFlag(args, "--require-model-provider-ready");
  const requireModelProviderSmokeReady =
    hasFlag(args, "--require-model-provider-ready") ||
    hasFlag(args, "--require-model-provider-smoke-ready");
  const requireModelProviderSmokeChallenge =
    hasFlag(args, "--require-model-provider-smoke-challenge") ||
    hasFlag(args, "--require-model-provider-challenge");
  const modelProviderSmokeMaxAgeMs =
    optionalInt(args, "--model-provider-smoke-max-age-ms") ??
    optionalInt(args, "--model-provider-max-age-ms");
  if (modelProviderSmokeMaxAgeMs !== undefined && modelProviderSmokeMaxAgeMs <= 0) {
    throw new Error("--model-provider-smoke-max-age-ms must be a positive integer.");
  }
  const requireA2ATrustEvidence =
    hasFlag(args, "--require-a2a-trust-evidence") ||
    hasFlag(args, "--require-agent-trust-evidence") ||
    hasFlag(args, "--require-a2a-trust-ready") ||
    hasFlag(args, "--require-agent-trust-ready");
  const requireA2ATrustReady =
    hasFlag(args, "--require-a2a-trust-ready") ||
    hasFlag(args, "--require-agent-trust-ready");
  const requireA2ATrustRecoveryClosure =
    hasFlag(args, "--require-a2a-trust-recovery-closure") ||
    hasFlag(args, "--require-agent-trust-recovery-closure") ||
    hasFlag(args, "--require-a2a-trust-recovery-rehearsal") ||
    hasFlag(args, "--require-agent-trust-recovery-rehearsal");
  const requireA2ATrustRecoveryRehearsal =
    hasFlag(args, "--require-a2a-trust-recovery-rehearsal") ||
    hasFlag(args, "--require-agent-trust-recovery-rehearsal");
  const requireA2ATrustRecoveryFreshness =
    hasFlag(args, "--require-a2a-trust-recovery-freshness") ||
    hasFlag(args, "--require-agent-trust-recovery-freshness");
  const requireA2ATrustRecoveryNoDrift =
    hasFlag(args, "--require-a2a-trust-recovery-no-drift") ||
    hasFlag(args, "--require-agent-trust-recovery-no-drift");
  const a2aTrustRecoveryMaxAgeMs =
    optionalInt(args, "--a2a-trust-recovery-max-age-ms") ??
    optionalInt(args, "--agent-trust-recovery-max-age-ms");
  const a2aTrustRecoveryRehearsalMaxAgeMs =
    optionalInt(args, "--a2a-trust-recovery-rehearsal-max-age-ms") ??
    optionalInt(args, "--agent-trust-recovery-rehearsal-max-age-ms");
  const withProofPromotionPolicy = (
    base: AgentReleasePolicy | "development" | "release" | "enterprise"
  ): AgentReleasePolicy | "development" | "release" | "enterprise" => {
    if (!requireSdkConformance &&
      !requireAppProofPromotionDelta &&
      !requireAppProofPromotionNoRegression &&
      !requireModelRoutePolicyEvidence &&
      !requireBenchmarkEvidence &&
      !requireBenchmarkGatePass &&
      !requireWorkflowRoomProofRepairExecutionEvidence &&
      !requireShipCockpitRouteDispatchEvidence &&
      !requireLaunchEvidenceCommandCenterEvidence &&
      !requireLaunchEvidenceCommandCenterReady &&
      !requireRealtimeProviderEvidence &&
      !requireRealtimeProviderReady &&
      !requireRoboticsProviderEvidence &&
      !requireRoboticsProviderReady &&
      !requireWorkflowRuntimeProviderEvidence &&
      !requireWorkflowRuntimeProviderReady &&
      !requireAgentOrchestrationReceiptEvidence &&
      !requireAgentOrchestrationReceiptReady &&
      !requireDelegatedWorkEvidence &&
      !requireDelegatedWorkReady &&
      !requireSubagentReplayComparisonEvidence &&
      !requireSubagentReplayComparisonNoRegression &&
      !requireSharedMemoryLeaseLearningEvidence &&
      !requireSharedMemoryLeaseLearningApplied &&
      !requireModelProviderSmokeEvidence &&
      !requireModelProviderSmokeReady &&
      !requireModelProviderSmokeChallenge &&
      modelProviderSmokeMaxAgeMs === undefined &&
      !requireA2ATrustEvidence &&
      !requireA2ATrustReady &&
      !requireA2ATrustRecoveryClosure &&
      !requireA2ATrustRecoveryRehearsal &&
      !requireA2ATrustRecoveryFreshness &&
      !requireA2ATrustRecoveryNoDrift &&
      a2aTrustRecoveryMaxAgeMs === undefined &&
      a2aTrustRecoveryRehearsalMaxAgeMs === undefined) {
      return base;
    }
    // Flags only ADD requirements: a flag that was not passed must not clear a
    // requirement the base policy (a named preset or a JSON --policy) set.
    const flagRequirements: Partial<Record<keyof AgentReleasePolicy, boolean>> = {
      requireSdkConformance,
      requireAppProofPromotionDelta,
      requireAppProofPromotionNoRegression,
      requireModelRoutePolicyEvidence,
      requireBenchmarkEvidence,
      requireBenchmarkGatePass,
      requireWorkflowRoomProofRepairExecutionEvidence,
      requireShipCockpitRouteDispatchEvidence,
      requireLaunchEvidenceCommandCenterEvidence,
      requireLaunchEvidenceCommandCenterReady,
      requireRealtimeProviderEvidence,
      requireRealtimeProviderReady,
      requireRoboticsProviderEvidence,
      requireRoboticsProviderReady,
      requireWorkflowRuntimeProviderEvidence,
      requireWorkflowRuntimeProviderReady,
      requireAgentOrchestrationReceiptEvidence,
      requireAgentOrchestrationReceiptReady,
      requireDelegatedWorkEvidence,
      requireDelegatedWorkReady,
      requireSubagentReplayComparisonEvidence,
      requireSubagentReplayComparisonNoRegression,
      requireSharedMemoryLeaseLearningEvidence,
      requireSharedMemoryLeaseLearningApplied,
      requireModelProviderSmokeEvidence,
      requireModelProviderSmokeReady,
      requireModelProviderSmokeChallenge,
      requireA2ATrustEvidence,
      requireA2ATrustReady,
      requireA2ATrustRecoveryClosure,
      requireA2ATrustRecoveryRehearsal,
      requireA2ATrustRecoveryFreshness,
      requireA2ATrustRecoveryNoDrift,
    };
    return {
      ...resolveAgentReleasePolicy(base),
      ...Object.fromEntries(Object.entries(flagRequirements).filter(([, required]) => required === true)),
      ...(modelProviderSmokeMaxAgeMs !== undefined ? { modelProviderSmokeMaxAgeMs } : {}),
      ...(a2aTrustRecoveryMaxAgeMs !== undefined ? { a2aTrustRecoveryMaxAgeMs } : {}),
      ...(a2aTrustRecoveryRehearsalMaxAgeMs !== undefined ? { a2aTrustRecoveryRehearsalMaxAgeMs } : {})
    };
  };
  if (RELEASE_POLICIES.includes(policy as "development" | "release" | "enterprise")) {
    return withProofPromotionPolicy(policy as "development" | "release" | "enterprise");
  }
  const parsed = JSON.parse(policy) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--policy must be development, release, enterprise, or a JSON object.");
  }
  return withProofPromotionPolicy(parsed as unknown as AgentReleasePolicy);
}

function environmentFromArgs(args: string[]): AgentReleaseEnvironment | undefined {
  return valueAfter(args, "--environment") as AgentReleaseEnvironment | undefined;
}

function statusFromArgs(args: string[]): AgentReleaseRecord["status"] | undefined {
  const status = valueAfter(args, "--status");
  if (status === undefined) {
    return undefined;
  }
  return statusFromValue(status);
}

function statusFromValue(status: string): AgentReleaseRecord["status"] {
  if (RELEASE_STATUSES.includes(status as AgentReleaseRecord["status"])) {
    return status as AgentReleaseRecord["status"];
  }
  throw new Error(`Unsupported release status: ${status}`);
}

function onlineEvalWorkerStatusFromArgs(args: string[]): AgentReleaseOnlineEvalWorkerRunStatus | undefined {
  const value = valueAfter(args, "--status");
  if (value === undefined) {
    return undefined;
  }
  if (
    value === "completed" ||
    value === "attention_required" ||
    value === "promotion_blocked" ||
    value === "promoted" ||
    value === "failed" ||
    value === "skipped"
  ) {
    return value;
  }
  throw new Error(`Unsupported online eval worker status: ${value}`);
}

function workflowCommunicationPolicyPromotionStatusFromArgs(args: string[]): "accepted" | "promoted" | undefined {
  const status = valueAfter(args, "--workflow-communication-policy-status") ?? valueAfter(args, "--communication-policy-status");
  if (status === undefined) {
    return undefined;
  }
  if (status === "accepted" || status === "promoted") {
    return status;
  }
  throw new Error(`Unsupported workflow communication policy status: ${status}`);
}

function modelRoutePolicyFilterFromArgs(args: string[]): {
  readonly routerId?: string;
  readonly statuses?: readonly ("accepted" | "promoted")[];
  readonly tag?: string;
} {
  return definedObject({
    routerId: valueAfter(args, "--model-route-router-id") ?? valueAfter(args, "--router-id"),
    statuses: ["accepted", "promoted"],
    tag: valueAfter(args, "--model-route-policy-tag")
  });
}

function approvalsFromArgs(args: string[]): AgentReleaseApproval[] {
  if (!hasFlag(args, "--approve")) {
    return [];
  }
  const reviewerId = valueAfter(args, "--reviewer") ?? valueAfter(args, "--created-by") ?? valueAfter(args, "--actor") ?? "omega-cli";
  const reason = valueAfter(args, "--approval-reason") ?? valueAfter(args, "--reason");
  return [{
    id: createPrefixedIdentifier("approval"),
    reviewerId,
    status: "approved",
    ...(reason !== undefined ? { reason } : {})
  }];
}

function metadataFromArgs(args: string[]): JsonObject | undefined {
  const raw = valueAfter(args, "--metadata");
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--metadata must be a JSON object.");
  }
  return parsed;
}

function alertSinksFromArgs(args: string[]): AgentReleaseScorecardAlertSink[] {
  const values = valuesAfter(args, "--sink");
  const sinkValues = values.length > 0 ? values : ["console"];
  const minSeverity = alertSeverityFromArgs(args);
  const cadence = alertCadenceFromArgs(args);
  const alertKinds = valuesAfter(args, "--alert-kind").map(alertKindFromValue);
  return sinkValues.map((value, index) => {
    const separator = value.indexOf(":");
    const rawKind = separator >= 0 ? value.slice(0, separator) : value;
    const rawTarget = separator >= 0 ? value.slice(separator + 1) : undefined;
    const kind = alertSinkKindFromValue(rawKind);
    return definedObject({
      id: valueAfter(args, "--sink-id") ?? `${kind}_${index + 1}`,
      kind,
      target: rawTarget,
      minSeverity,
      cadence,
      alertKinds: alertKinds.length > 0 ? alertKinds : undefined
    }) as unknown as AgentReleaseScorecardAlertSink;
  });
}

function alertSinkKindFromValue(value: string): AgentReleaseScorecardAlertSinkKind {
  if (value === "console" || value === "webhook" || value === "team_chat" || value === "email" || value === "file" || value === "ticket" || value === "custom") {
    return value;
  }
  return "custom";
}

function alertKindFromValue(value: string): AgentReleaseScorecardHistoryAlertKind {
  if (
    value === "score_regression" ||
    value === "readiness_regression" ||
    value === "blocking_regression" ||
    value === "multi_agent_regression" ||
    value === "workflow_room_proof_link_regression" ||
    value === "ship_cockpit_route_dispatch_regression" ||
    value === "benchmark_regression" ||
    value === "model_provider_smoke_regression" ||
    value === "realtime_provider_regression" ||
    value === "workflow_runtime_provider_regression" ||
    value === "delegated_work_regression" ||
    value === "communication_efficiency_regression" ||
    value === "communication_topology_regression" ||
    value === "shared_memory_lease_regression" ||
    value === "coordination_quality_regression" ||
    value === "society_governance_regression" ||
    value === "business_outcome_regression" ||
    value === "tradeoff_regression" ||
    value === "context_drift_regression" ||
    value === "team_protocol_regression" ||
    value === "a2a_trust_regression" ||
    value === "a2a_trust_recovery_freshness" ||
    value === "a2a_trust_recovery_drift" ||
    value === "a2a_trust_recovery_rollback" ||
    value === "deployment_regression"
  ) {
    return value;
  }
  throw new Error(`Unsupported release alert kind: ${value}`);
}

function alertCadenceFromArgs(args: string[]): AgentReleaseScorecardAlertDeliveryCadence | undefined {
  const value = valueAfter(args, "--cadence");
  if (value === undefined) {
    return undefined;
  }
  if (value === "manual" || value === "on_change" || value === "hourly" || value === "daily" || value === "weekly") {
    return value;
  }
  throw new Error(`Unsupported release alert cadence: ${value}`);
}

function alertSeverityFromArgs(args: string[]): AgentReleaseScorecardHistoryAlertSeverity | undefined {
  const value = valueAfter(args, "--min-severity") ?? valueAfter(args, "--severity");
  if (value === undefined) {
    return undefined;
  }
  if (value === "info" || value === "warning" || value === "critical") {
    return value;
  }
  throw new Error(`Unsupported release alert severity: ${value}`);
}

function alertDispatchStatusFromArgs(args: string[]): AgentReleaseScorecardAlertDispatchStatus | undefined {
  const value = valueAfter(args, "--status");
  if (value === undefined) {
    return undefined;
  }
  if (value === "delivered" || value === "failed" || value === "skipped" || value === "dry_run") {
    return value;
  }
  throw new Error(`Unsupported release alert dispatch status: ${value}`);
}

function releaseOnlineEvalPolicyFromArgs(args: string[]): AgentOnlineEvalPolicy {
  const requiredTags = uniqueArgValues([
    ...csvValuesAfter(args, "--required-tag"),
    ...csvValuesAfter(args, "--required-tags")
  ]);
  return definedObject({
    id: valueAfter(args, "--policy-id") ?? valueAfter(args, "--policy") ?? "release-online-eval-policy",
    minObservations: optionalInt(args, "--min-observations") ?? optionalInt(args, "--minObservations"),
    minPassRate: optionalNumber(args, "--min-pass-rate") ?? optionalNumber(args, "--minPassRate"),
    minAverageScore: optionalNumber(args, "--min-average-score") ?? optionalNumber(args, "--minAverageScore"),
    maxObservationAgeMs: optionalInt(args, "--max-observation-age-ms") ?? optionalInt(args, "--maxObservationAgeMs"),
    includeUnpinnedAgentObservations: hasFlag(args, "--include-unpinned-agent-observations") || hasFlag(args, "--include-unpinned")
      ? true
      : undefined,
    failOnStale: hasFlag(args, "--warn-on-stale") ? false : undefined,
    requiredTags: requiredTags.length > 0 ? requiredTags : undefined
  }) as unknown as AgentOnlineEvalPolicy;
}

function releaseOnlineEvalPromotionGateFromArgs(args: string[]): Parameters<typeof runAgentReleaseOnlineEvalWorkerCycle>[0]["schedule"]["promotionGate"] {
  const mode = hasFlag(args, "--auto-promote")
    ? "auto_promote"
    : hasFlag(args, "--gate-promotion") || hasFlag(args, "--require-online-eval")
      ? "gate"
      : "observe";
  return definedObject({
    id: valueAfter(args, "--promotion-gate-id") ?? valueAfter(args, "--gate-id") ?? "online-eval-promotion-gate",
    mode,
    targetEnvironment: valueAfter(args, "--target-environment") ?? valueAfter(args, "--promote-environment") ?? environmentFromArgs(args),
    promotedBy: valueAfter(args, "--promoted-by") ?? valueAfter(args, "--actor"),
    reason: valueAfter(args, "--reason"),
    attachWindowEvidence: hasFlag(args, "--no-attach-window") ? false : undefined
  }) as Parameters<typeof runAgentReleaseOnlineEvalWorkerCycle>[0]["schedule"]["promotionGate"];
}

function definedObject(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function nonEmptyArray<T>(value: readonly T[]): readonly T[] | undefined {
  return value.length > 0 ? value : undefined;
}

function jsonString(value: JsonObject, key: string): string | undefined {
  const item = value[key];
  return typeof item === "string" ? item : undefined;
}

function jsonNumber(value: JsonObject, key: string): number | undefined {
  const item = value[key];
  return typeof item === "number" && Number.isFinite(item) ? item : undefined;
}

function jsonStringArray(value: JsonObject, key: string): string[] {
  const item = value[key];
  return Array.isArray(item) ? item.filter((entry): entry is string => typeof entry === "string") : [];
}

function slugEvidenceId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "receipt";
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function csvValuesAfter(args: string[], flag: string): string[] {
  return valuesAfter(args, flag).flatMap((value) => value.split(",").map((item) => item.trim()).filter(Boolean));
}

function uniqueArgValues(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function positionalArgs(args: string[], valueFlags: readonly string[]): string[] {
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    positional.push(arg);
  }
  return positional;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Expected integer for ${flag}: ${value}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Expected integer for ${flag}: ${value}`);
  }
  return parsed;
}

function optionalNumber(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected number for ${flag}: ${value}`);
  }
  return parsed;
}

function jsonMetadataFromArgs(args: string[]): JsonObject | undefined {
  const raw = valueAfter(args, "--metadata-json");
  if (raw === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--metadata-json must be a JSON object.");
  }
  return parsed;
}

function intervalMsFromArgs(args: string[]): number {
  const explicit = optionalInt(args, "--interval-ms") ?? optionalInt(args, "--every-ms");
  if (explicit !== undefined) {
    return explicit;
  }
  const seconds = optionalInt(args, "--interval-seconds") ?? optionalInt(args, "--every-seconds");
  if (seconds !== undefined) {
    return seconds * 1000;
  }
  const minutes = optionalInt(args, "--interval-minutes") ?? optionalInt(args, "--every-minutes");
  if (minutes !== undefined) {
    return minutes * 60_000;
  }
  return 300_000;
}

/**
 * Turn a trust-repair application/rollback verdict into this command's exit
 * code, and say why on the human output path. The law itself lives in
 * `release-gate-exit.ts` so apply and rollback cannot drift apart.
 */
function releaseGateExit(
  outcome: { readonly mode: "dry_run" | "apply"; readonly status: string; readonly passed: boolean },
  args: string[],
  io: ReleaseCommandIo
): number {
  const options = { check: hasFlag(args, "--check") };
  const code = releaseGateExitCode(outcome, options);
  const reason = releaseGateExitReason(outcome, options);
  if (reason !== undefined && !hasFlag(args, "--json")) {
    io.stdout.write(`${reason}\n`);
  }
  return code;
}

function output(io: ReleaseCommandIo, args: string[], json: unknown, humanLines: string[]): void {
  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  io.stdout.write(`${humanLines.join("\n")}\n`);
}

function formatWorkflowCommunicationPolicyLine(policy: WorkflowCommunicationPolicyRecord): string {
  return `Workflow communication policy: ${policy.policyId} v${policy.version} ${policy.status} (${policy.id})`;
}

function formatModelRoutePolicyLine(policy: ModelRoutePolicyRecord): string {
  return `Model route policy: ${policy.policyId} v${policy.version} ${policy.status} for ${policy.routerId} (${policy.id})`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Expected ${label}.`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const output: T[] = [];
  for (const item of items) {
    const itemKey = key(item);
    if (!seen.has(itemKey)) {
      seen.add(itemKey);
      output.push(item);
    }
  }
  return output;
}

function uniqueModelRoutePolicies(records: readonly ModelRoutePolicyRecord[]): ModelRoutePolicyRecord[] {
  return uniqueBy(records, (record) => record.id);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

const RELEASE_GET_VALUE_FLAGS = ["--store", "--release-store", "--id"] as const;
const RELEASE_REPORT_VALUE_FLAGS = [
  "--store",
  "--release-store",
  "--id",
  "--out",
  "--generated-at",
  "--ship-cockpit-target-closure-latency-ms",
  "--learning-owner-id",
  "--owner-id",
  "--author-id",
  "--reviewer-id",
  "--eval-store",
  "--regression-store",
  "--learning-review-store",
  "--review-store",
  "--shared-memory-lease-learning-plan-out",
  "--learning-artifact-plan-out",
  "--shared-memory-lease-learning-materialization-out",
  "--learning-materialization-out"
] as const;
const RELEASE_A2A_TRUST_RECOVERY_REHEARSAL_VALUE_FLAGS = [
  "--recovery-store",
  "--recovered-a2a-trust-dispatch",
  "--recovered-agent-trust-dispatch",
  "--recovered-trust-dispatch",
  "--id",
  "--recovery-id",
  "--out",
  "--generated-at"
] as const;
const RELEASE_A2A_TRUST_RECOVERY_ROLLBACK_VALUE_FLAGS = [
  "--recovery-store",
  "--recovery-rehearsal",
  "--a2a-trust-recovery-rehearsal",
  "--agent-trust-recovery-rehearsal",
  "--trust-recovery-rehearsal",
  "--rehearsal-file",
  "--rehearsal",
  "--id",
  "--recovery-id",
  "--action-id",
  "--action",
  "--out",
  "--generated-at",
  "--rehearsed-at",
  "--rolled-back-at",
  "--at",
  "--now",
  "--approval-id",
  "--approved-by",
  "--actor",
  "--approved-at",
  "--approval-summary",
  "--summary",
  "--reason"
] as const;
const RELEASE_A2A_TRUST_REPAIR_POLICY_APPLY_VALUE_FLAGS = [
  "--plan",
  "--policy-plan",
  "--out",
  "--generated-at",
  "--applied-at",
  "--at",
  "--now",
  "--approval-id",
  "--approved-by",
  "--actor",
  "--approved-at",
  "--approval-summary",
  "--summary",
  "--reason",
  "--metadata-json"
] as const;
const RELEASE_A2A_TRUST_REPAIR_POLICY_ROLLBACK_VALUE_FLAGS = [
  "--application",
  "--policy-application",
  "--a2a-trust-repair-policy",
  "--out",
  "--generated-at",
  "--rolled-back-at",
  "--at",
  "--now",
  "--approval-id",
  "--approved-by",
  "--actor",
  "--approved-at",
  "--approval-summary",
  "--summary",
  "--reason",
  "--metadata-json"
] as const;
const RELEASE_ONLINE_EVAL_VALUE_FLAGS = [
  "--store",
  "--release-store",
  "--run-store",
  "--id",
  "--out",
  "--policy",
  "--policy-id",
  "--min-observations",
  "--minObservations",
  "--min-pass-rate",
  "--minPassRate",
  "--min-average-score",
  "--minAverageScore",
  "--max-observation-age-ms",
  "--maxObservationAgeMs",
  "--tag",
  "--tags",
  "--required-tag",
  "--required-tags",
  "--evaluated-at",
  "--evaluatedAt"
] as const;
const RELEASE_COMPARE_VALUE_FLAGS = [
  "--store",
  "--release-store",
  "--baseline",
  "--from",
  "--candidate",
  "--to",
  "--out",
  "--generated-at"
] as const;
const RELEASE_MUTATION_VALUE_FLAGS = [
  "--store",
  "--release-store",
  "--id",
  "--environment",
  "--promoted-by",
  "--rolled-back-by",
  "--actor",
  "--reason",
  "--metadata",
  "--capabilities"
] as const;

/**
 * Promote checks the agent's tools and skills against omega.capabilities.json in the working directory
 * unless --capabilities names a file. A release created with --capabilities elsewhere needs the same file here.
 */
function promotionCapabilitiesHint(refusal: JsonObject, args: string[]): string[] {
  const reasons = Array.isArray(refusal.reasons) ? refusal.reasons : [];
  const unregistered = reasons.some((reason) => isJsonObject(reason) && (reason.code === "tool.unregistered" || reason.code === "skill.unregistered"));
  return unregistered && valueAfter(args, "--capabilities") === undefined
    ? ["Promote looked for tools and skills in omega.capabilities.json in this directory. If you created the release with --capabilities <file>, run promote again with --capabilities <file>."]
    : [];
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage, maskCaughtErrorText } from "./environment-variable-name.js";

// Known issue #80: release create verifies the evidence it reads instead of trusting it. Each evidence file's
// sha256 digest is checked: a file that changed after it was written is always refused. One with no digest
// (stripped, null, never written) is refused for the flags in DIGEST_REQUIRED_EVIDENCE_FLAGS unless
// --allow-unverified-evidence is passed; for every other flag it is read. Either way the output and the record list
// it. Counts are recomputed from the results a file lists. Nothing here re-runs what produced the evidence. One
// reader per command run collects what was read. Kept at the end so the cited line numbers hold.

/**
 * The evidence flags whose producers record a sha256 digest (`omega eval`, `simulate`, `optimize`, `workflow eval`,
 * `workflow optimize`, `framework check`, bench gate --out, createOmegaAppProofReleaseEvidence, `model smoke`,
 * `smoke-suite`, `conformance`, `kit`, and the model, realtime, robotics and workflow runtime kits): a file with no digest
 * is refused unless --allow-unverified-evidence. Other flags' files (a deployment target is often hand-written): reported, not yet enforced.
 */
export const DIGEST_REQUIRED_EVIDENCE_FLAGS: ReadonlySet<string> = new Set([
  "--eval-result", "--simulation-result", "--optimization-result", "--workflow-eval-result", "--workflow-optimization-result",
  "--framework-check-result", "--app-proof-evidence", "--proof-evidence", "--model-provider-smoke", "--model-provider-smoke-evidence",
  "--realtime-provider-conformance", "--realtime-provider-conformance-evidence", "--realtime-provider-evidence",
  "--robotics-provider-conformance", "--robotics-provider-conformance-evidence", "--robotics-provider-evidence",
  "--robot-provider-conformance", "--robotics-adapter-conformance", "--model-provider-proof", "--model-provider-proof-receipt",
  "--workflow-runtime-provider-conformance", "--workflow-runtime-provider-conformance-evidence", "--workflow-runtime-provider-evidence"
]);
interface ReleaseEvidenceIntegrityEntry {
  readonly flag: string;
  readonly path: string;
  readonly state: OmegaEvidenceIntegrityState;
  /** Whether the flag's evidence must carry a digest (DIGEST_REQUIRED_EVIDENCE_FLAGS). */
  readonly enforced: boolean;
}

interface ReleaseEvidenceReader {
  /** Whether a file with no digest is read (and listed) instead of refused, for the flags whose evidence must carry one. */
  readonly allowUnverified: boolean;
  readonly entries: ReleaseEvidenceIntegrityEntry[];
}

/** The reader for one release create run: an enforced flag's unverified file is refused unless --allow-unverified-evidence. */
function releaseCreateEvidenceReader(args: string[]): ReleaseEvidenceReader {
  return { allowUnverified: hasFlag(args, "--allow-unverified-evidence"), entries: [] };
}

/** The reader for the A2A trust remediation commands: an edited file is refused, one with no digest is read. */
function releaseEvidenceReportingReader(): ReleaseEvidenceReader {
  return { allowUnverified: true, entries: [] };
}

/** `valuesAfter`, with the flag each value was passed to. */
function flaggedValuesAfter(args: string[], flag: string): Array<readonly [string, string]> {
  return valuesAfter(args, flag).map((value) => [flag, value] as const);
}

async function readReleaseEvidenceJson(reader: ReleaseEvidenceReader, flag: string, filePath: string): Promise<unknown> {
  const value = await readJsonInput(filePath, "omega release");
  const check = verifyOmegaEvidenceIntegrity(value);
  if (check.state === "mismatch") {
    throw new Error(`Evidence file ${filePath} (${flag}) failed its integrity check: ${check.summary}. Produce it again; a release is not created from edited evidence.`);
  }
  const enforced = DIGEST_REQUIRED_EVIDENCE_FLAGS.has(flag);
  if (check.state === "unverified" && enforced && !reader.allowUnverified) {
    throw new Error(`Evidence file ${filePath} (${flag}) is unverified: it records no sha256 digest, so release create refuses it. Produce it with a command that records one, or pass --allow-unverified-evidence to accept it; the release record then lists it.`);
  }
  if (!reader.entries.some((entry) => entry.flag === flag && entry.path === filePath)) {
    reader.entries.push({ flag, path: filePath, state: check.state, enforced });
  }
  return value;
}

function releaseEvidenceIntegritySummary(reader: ReleaseEvidenceReader): JsonObject | undefined {
  if (reader.entries.length === 0) {
    return undefined;
  }
  return {
    allowUnverified: reader.allowUnverified,
    files: reader.entries.map((entry) => ({ flag: entry.flag, path: entry.path, state: entry.state })),
    unverified: reader.entries.filter((entry) => entry.state === "unverified").map((entry) => ({ flag: entry.flag, path: entry.path }))
  };
}

function releaseEvidenceIntegrityMetadata(reader: ReleaseEvidenceReader, metadata: JsonObject | undefined): JsonObject | undefined {
  const summary = releaseEvidenceIntegritySummary(reader);
  return summary === undefined ? metadata : { ...(metadata ?? {}), evidenceIntegrity: summary };
}

function releaseEvidenceIntegrityOutput(reader: ReleaseEvidenceReader): JsonObject {
  const summary = releaseEvidenceIntegritySummary(reader);
  return summary === undefined ? {} : { evidenceIntegrity: summary };
}

function releaseEvidenceIntegrityLines(reader: ReleaseEvidenceReader): string[] {
  return reader.entries
    .filter((entry) => entry.state === "unverified")
    .map((entry) => entry.enforced
      ? `Unverified evidence: ${entry.path} (${entry.flag}): no sha256 digest, accepted by --allow-unverified-evidence; its results are read as written`
      : `Unverified evidence: ${entry.path} (${entry.flag}): no sha256 digest; reported, not yet enforced for this flag; its results are read as written`);
}

// Counts from the results a file lists, when it lists them and each says whether it passed; otherwise undefined,
// and the file's summary counts are used. A listed failure only ever turns a claimed pass into a fail.
function listedResultCounts(raw: JsonObject, keys: readonly string[]): { readonly passed: number; readonly failed: number } | undefined {
  for (const key of keys) {
    const items = raw[key];
    if (Array.isArray(items) && items.length > 0 && items.every((item) => isJsonObject(item) && typeof item.passed === "boolean")) {
      const passed = items.filter((item) => isJsonObject(item) && item.passed === true).length;
      return { passed, failed: items.length - passed };
    }
  }
  return undefined;
}

function listedIssueCounts(raw: JsonObject): { readonly errors: number; readonly warnings: number } | undefined {
  if (!Array.isArray(raw.issues) || raw.issues.length === 0) {
    return undefined;
  }
  const issues = raw.issues.filter(isJsonObject);
  const warnings = issues.filter((issue) => issue.severity === "warning").length;
  return { errors: issues.length - warnings, warnings };
}

// The limits of a short-form optimizer file, only when the file itself holds both limits and both scores. The readers
// above fill a missing number in as 0; a release built from that 0 would record a bar or a win that nobody measured.
function knownOptimizationLimits<Limits>(
  raw: JsonObject,
  selectedSummary: JsonObject | undefined,
  baselineSummary: JsonObject | undefined,
  limits: Limits
): { readonly constraints?: Limits } {
  const given = isJsonObject(raw.constraints) ? raw.constraints : {};
  const known = [
    numberValue(ownField(given, "minScore")),
    numberValue(ownField(given, "minImprovement")),
    numberValue(raw.selectedScore) ?? numberValue(selectedSummary?.score),
    numberValue(raw.baselineScore) ?? numberValue(baselineSummary?.score)
  ];
  return known.every((value) => value !== undefined) ? { constraints: limits } : {};
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { verifyOmegaEvidenceIntegrity, type OmegaEvidenceIntegrityState } from "@omega/core";
import { withMaskedEvidenceIntegrity } from "./environment-variable-name.js";
import { ownField } from "./own-fields.js";
import { verdictCode } from "./telemetry/exit-reason.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
