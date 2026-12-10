import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  FileAgentReleaseA2ATrustRemediationRecoveryStore,
  FileAgentReleaseA2ATrustRepairQualityPolicyStore,
  FileAgentReleaseRegistry,
  InMemoryAgentReleaseA2ATrustRepairQualityPolicyStore,
  InMemoryAgentReleaseA2ATrustRemediationRecoveryStore,
  OMEGA_AGENT_CONTRACT_POLICIES,
  OMEGA_AGENT_RELEASE_POLICIES,
  OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL,
  ProviderRegistry,
  applyAgentReleaseA2ATrustRemediationRecoveryRollback,
  applyAgentReleaseA2ATrustRepairQualityPolicyPlan,
  assertAgentReleaseReady,
  agentReleaseRecordToJson,
  agentReleaseA2ATrustRemediationRecoveryToEvidence,
  agentReleaseA2ATrustRemediationRecoveryRehearsalToEvidence,
  agentReleaseA2ATrustRepairQualityPolicyApplicationToEvidence,
  agentReleaseA2ATrustRepairQualityPolicyRollbackToEvidence,
  compareAgentReleaseRecords,
  compareAgentReleaseScorecards,
  createAgentContract,
  createAgentContractVersion,
  createAgentReleaseRecord,
  createAgentReleaseScorecardAlertDeliveryPlan,
  createAgentReleaseAppProofPromotionDelta,
  createAgentReleaseA2ATrustRepairQualityTrend,
  createAgentReleaseA2ATrustRepairQualityPolicyPlan,
  createAgentReleaseScorecard,
  createAgentReleaseScorecardHistory,
  createAgentReleaseRecordWithAppProofPromotionDelta,
  createAgentReleaseRecordWithWorkflowCommunicationPolicies,
  createAgentReleaseA2ATrustRemediationRecovery,
  createAgentReleaseA2ATrustRemediationPlan,
  createAgentReleaseContextDriftRemediationPlan,
  createAgentReleaseOperationalTradeoffRemediationPlan,
  createAgentReleaseSharedMemoryLeaseRemediationPlan,
  createAgentReleaseSocietyGovernanceRemediationPlan,
  createAgentReleaseShipCockpitRouteDispatchRemediationPlan,
  createAgentReleaseTeamProtocolRemediationPlan,
  createAgentReleaseShipCockpitRouteDispatch,
  createAgentReleaseWorkflowRoomProofRepairExecution,
  createPromptVersion,
  createPromptVersionFromAgentSpec,
  createPromotedAgentReleaseRecord,
  createRolledBackAgentReleaseRecord,
  defineTool,
  evaluateAgentContractPolicy,
  evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal,
  evaluateAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal,
  formatAgentRelease,
  formatAgentReleaseA2ATrustRemediationRecovery,
  formatAgentReleaseA2ATrustRemediationRecoveryRehearsal,
  formatAgentReleaseA2ATrustRemediationRecoveryRollbackApplication,
  formatAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal,
  formatAgentReleaseA2ATrustRepairQualityPolicyApplication,
  formatAgentReleaseA2ATrustRepairQualityPolicyRollback,
  formatAgentReleaseA2ATrustRepairQualityTrend,
  formatAgentReleaseA2ATrustRepairQualityPolicyPlan,
  formatAgentReleaseA2ATrustRemediationPlan,
  formatAgentReleaseContextDriftRemediationPlan,
  formatAgentReleaseOperationalTradeoffRemediationPlan,
  formatAgentReleaseSharedMemoryLeaseRemediationPlan,
  formatAgentReleaseSocietyGovernanceRemediationPlan,
  formatAgentReleaseShipCockpitRouteDispatchRemediationPlan,
  formatAgentReleaseScorecard,
  formatAgentReleaseScorecardAlertDeliveryPlan,
  formatAgentReleaseScorecardComparison,
  formatAgentReleaseScorecardHistory,
  formatAgentReleaseTeamProtocolRemediationPlan,
  agentReleaseWorkflowRoomProofRepairExecutionFromProofReceipt,
  agentReleaseWorkflowRoomProofRepairExecutionToEvidence,
  agentReleaseWorkflowRoomProofRepairExecutionToProofReceipt,
  agentReleaseAgentOrchestrationReceiptToEvidence,
  agentReleaseShipCockpitRouteDispatchFromProofReceipt,
  agentReleaseLaunchEvidenceCommandCenterEvidenceFromProofReceipt,
  agentReleaseShipCockpitRouteDispatchToEvidence,
  agentReleaseShipCockpitRouteDispatchToProofReceipt,
  agentReleaseEvidenceFromLiveProofSuite,
  agentReleaseModelProviderSmokeEvidenceFromProofReceipt,
  agentReleasePortableConformanceEvidenceFromProofReceipt,
  agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt,
  agentReleaseRoboticsProviderConformanceEvidenceFromProofReceipt,
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  agentReleaseSubagentReplayComparisonToEvidence,
  agentReleaseWorkflowRuntimeProviderConformanceEvidenceFromProofReceipt,
  createDelegatedWorkSession,
  createOmegaEvidenceProofReceipt,
  createOmegaEncodingCodecDescriptor,
  createOmegaLiveProofSuite,
  createOmegaPortableConformanceMatrix,
  createOmegaPortableConformanceProofReceipt,
  createOmegaPortableTraceEqualityProofReceipt,
  createOmegaTransportBinding,
  createOmegaWireContract,
  createOmegaCodeReviewReceipt,
  createOmegaCodeWorkerPrototypeProof,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  createOmegaWorkerPatchCapture,
  compareOmegaWorkerPatchCaptures,
  evaluateOmegaWorktreeScopeHandoff,
  evaluateOmegaWorkerPatchPolicy,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  createOmegaWorktreeLease,
  createAgentEndpoint,
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  type InteractionTrace,
  summarizeAgentReleaseScorecardAlertDeliveryPlan,
  summarizeAgentReleaseScorecardComparison,
  summarizeAgentReleaseScorecardHistory,
  summarizeAgentReleaseA2ATrustRemediationRecovery,
  summarizeAgentReleaseA2ATrustRemediationRecoveryRehearsal,
  summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackApplication,
  summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal,
  summarizeAgentReleaseA2ATrustRepairQualityPolicyApplication,
  summarizeAgentReleaseA2ATrustRepairQualityPolicyRollback,
  summarizeAgentReleaseA2ATrustRepairQualityTrend,
  summarizeAgentReleaseA2ATrustRepairQualityPolicyPlan,
  summarizeAgentReleaseA2ATrustRemediationPlan,
  summarizeAgentReleaseContextDriftRemediationPlan,
  summarizeAgentReleaseOperationalTradeoffRemediationPlan,
  summarizeAgentReleaseSharedMemoryLeaseRemediationPlan,
  summarizeAgentReleaseSocietyGovernanceRemediationPlan,
  summarizeAgentReleaseShipCockpitRouteDispatchRemediationPlan,
  summarizeAgentReleaseTeamProtocolRemediationPlan,
  summarizeAgentReleaseRecord,
  summarizeAgentReleaseScorecard,
  rollbackAgentReleaseA2ATrustRepairQualityPolicyApplication,
  ToolRegistry
} from "./index.js";
import type { AgentSpec } from "./types.js";
import type { AppProofBundleComparison, AppProofBundleRecord } from "./eval-registry.js";
import type { EvalSuiteResult } from "./evals.js";
import type { FrameworkBundleCheckResult } from "./framework.js";
import type { AgentDeploymentTarget, AgentReleaseEvidence, AgentReleaseWorkflowRoomProofLink } from "./releases.js";
import type { A2AAgentCardTrustProviderRotationAlertDispatchResult } from "./release-alerts.js";
import type { ModelRoutePolicyRecord } from "./model-route-policies.js";
import type { OmegaSdkConformanceReport } from "./sdk-codegen.js";
import type { SubagentSessionReplayComparison } from "./subagents.js";
import type { AgentWorkflow } from "./workflow.js";
import type { WorkflowEvalCaseResult, WorkflowEvalSuiteResult } from "./workflow-evals.js";
import type { AdaptiveWorkflowCommunicationOptimizationResult, WorkflowOptimizationResult } from "./workflow-optimization.js";
import type { WorkflowCommunicationPolicyRecord } from "./workflow-communication-policies.js";

const agent: AgentSpec = {
  id: "agent_release_test",
  name: "Release Test Agent",
  instructions: "Answer {{tenant}} with evidence.",
  model: "echo",
  version: "2026.05.23",
  tools: ["lookup_policy"],
  memory: {
    enabled: true,
    scopes: ["workspace", "agent"]
  },
  learning: {
    mode: "candidate",
    reviewRequiredFor: ["safety"]
  },
  sandbox: {
    mode: "local",
    root: "/workspace",
    network: "none"
  }
};

const evalResult: EvalSuiteResult = {
  id: "release_smoke",
  passed: true,
  score: 1,
  passedCases: 1,
  failedCases: 0,
  caseResults: []
};

function terminalBenchEvalResult(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
  readonly resolved?: number;
  readonly unresolved?: number;
  readonly failureModeCounts?: Record<string, number>;
  readonly runKind?: string;
  readonly leaderboardCompatible?: boolean;
} = {}): EvalSuiteResult {
  const passed = options.passed ?? true;
  const resolved = options.resolved ?? (passed ? 46 : 35);
  const unresolved = options.unresolved ?? (passed ? 4 : 15);
  const total = resolved + unresolved;
  const score = options.score ?? (passed ? 0.92 : 0.7);
  return {
    id: options.id ?? "terminal_bench_official_omega_smoke",
    name: "Terminal-Bench official gate: omega smoke",
    passed,
    score,
    passedCases: resolved,
    failedCases: unresolved,
    caseResults: [],
    metadata: {
      source: "terminal-bench-official",
      preset: "release-candidate",
      presetScope: "release",
      presetReleaseGateRecommended: true,
      evidenceId: "tb_evidence_omega_smoke",
      runId: "omega-smoke",
      runDir: ".omega/bench-runs/omega-smoke",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      runKind: options.runKind ?? "public-subset",
      leaderboardCompatible: options.leaderboardCompatible ?? false,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      totalTrials: total,
      resolvedTrials: resolved,
      unresolvedTrials: unresolved,
      passAtK: score,
      failureModeCounts: options.failureModeCounts ?? (passed ? {} : { timeout: 8, wrong_answer: 7 }),
      minAccuracy: 0.88,
      failureReasons: passed ? [] : [`accuracy ${score.toFixed(4)} is below required 0.8800`]
    }
  };
}

function selfImprovementBenchmarkEvalResult(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
  readonly generationCount?: number;
  readonly resultGenerationCount?: number;
  readonly taskId?: string;
} = {}): EvalSuiteResult {
  const passed = options.passed ?? true;
  const generationCount = options.generationCount ?? 2;
  const resultGenerationCount = options.resultGenerationCount ?? generationCount;
  const score = options.score ?? (passed ? 1 : 0.5);
  return {
    id: options.id ?? "self_improvement_benchmark_gate",
    name: "Self-improvement benchmark gate: lawbench-smoke",
    passed,
    score,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : 1,
    caseResults: [],
    metadata: {
      source: "self-improvement-benchmark",
      benchmark: "self-improvement-benchmark",
      benchmarkId: "self-improvement-benchmark",
      evidenceId: "self_improvement_evidence_lawbench_smoke",
      taskId: options.taskId ?? "lawbench-smoke",
      datasetName: options.taskId ?? "lawbench-smoke",
      runKind: "self-improvement",
      preset: "self-improvement-gate",
      presetScope: "release",
      presetReleaseGateRecommended: true,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      privateInputsRedacted: true,
      taskContentRedacted: true,
      antiLeakChecksPassed: true,
      generationCount,
      resultGenerationCount,
      totalTrials: generationCount,
      resolvedTrials: resultGenerationCount,
      unresolvedTrials: Math.max(0, generationCount - resultGenerationCount),
      finalMetrics: { score },
      metricImprovements: { score: score - 0.5 },
      metricDirections: { score: "maximize" }
    }
  };
}

function tauBenchEvalResult(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
  readonly totalTrials?: number;
  readonly resolvedTrials?: number;
  readonly unresolvedTrials?: number;
} = {}): EvalSuiteResult {
  const passed = options.passed ?? true;
  const totalTrials = options.totalTrials ?? 120;
  const resolvedTrials = options.resolvedTrials ?? 84;
  const unresolvedTrials = options.unresolvedTrials ?? (totalTrials - resolvedTrials);
  const score = options.score ?? 0.7;
  return {
    id: options.id ?? "tau_bench_reference_gate",
    name: "Tau-bench reference gate",
    passed,
    score,
    passedCases: resolvedTrials,
    failedCases: unresolvedTrials,
    caseResults: [],
    metadata: {
      source: "tau-bench-reference",
      benchmark: "tau-bench",
      benchmarkId: "tau-bench",
      datasetName: "tau-bench",
      datasetVersion: "1746a25",
      evidenceId: "tau_ref_evidence_smoke",
      domains: ["airline", "retail", "telecom"],
      benchmarkPrivate: true,
      privateInputsRedacted: true,
      taskContentRedacted: true,
      transcriptsRedacted: true,
      totalTrials,
      resolvedTrials,
      unresolvedTrials,
      successRate: score,
      averageReward: score,
      allCoreDomainsPresent: true,
      consistentModelConfig: true,
      failureReasons: passed ? [] : [`success rate ${score.toFixed(4)} is below required 0.8000`]
    }
  };
}

const workflow: AgentWorkflow = {
  id: "release_team_workflow",
  name: "Release Team Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "agent", kind: "agent", config: { agentId: agent.id } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
  ],
  edges: [
    { id: "input-agent", source: "input", target: "agent" },
    { id: "agent-final", source: "agent", target: "final" }
  ]
};

const workflowEvalResult: WorkflowEvalSuiteResult = {
  id: "release_team_eval",
  workflowId: workflow.id,
  passed: true,
  score: 1,
  passedCases: 2,
  failedCases: 0,
  caseResults: []
};

function workflowEvalResultWithCoordination(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
  readonly componentScores?: readonly number[];
} = {}): WorkflowEvalSuiteResult {
  const passed = options.passed ?? true;
  const score = options.score ?? (passed ? 0.96 : 0.68);
  const componentScores = options.componentScores ?? (passed ? [0.98, 0.94] : [0.72, 0.58]);
  const handoffPolicyReview = {
    passed,
    message: {
      id: "msg_release_handoff",
      fromAgentId: "analyst",
      toAgentId: "reviewer",
      metadata: {
        handoffPolicy: {
          purpose: "Review release risk before promotion.",
          trustLevel: "bounded",
          expectedEvidence: ["release-risk-review"]
        }
      }
    },
    route: {
      sourceAgentId: "analyst",
      toAgentId: "reviewer",
      trustLevel: "bounded",
      origin: "agent_spec"
    },
    task: {
      id: "task_release_review",
      fromAgentId: "analyst",
      toAgentId: "reviewer",
      contextLeaseIds: passed ? ["lease_release_review"] : [],
      expectedEvidence: passed ? ["release-risk-review"] : [],
      budget: { maxDurationMs: 300000, maxModelCalls: 4 }
    },
    ...(passed
      ? {
          lease: {
            id: "lease_release_review",
            issuerAgentId: "analyst",
            holderAgentId: "reviewer",
            refs: [{ id: "release-plan", kind: "artifact" }],
            permissions: ["read"],
            scope: "release_review"
          }
        }
      : {}),
    issues: passed ? [] : ["missing context lease for route policy", "missing expected evidence: release-risk-review"]
  };
  const caseResult: WorkflowEvalCaseResult = {
    id: "release-team-coordination",
    input: "coordinate release readiness",
    passed,
    score,
    workflowRunId: `workflow_run_${options.id ?? workflowEvalResult.id}`,
    traceId: `trace_${options.id ?? workflowEvalResult.id}`,
    traceIds: [`trace_${options.id ?? workflowEvalResult.id}`],
    output: {
      id: `workflow_run_${options.id ?? workflowEvalResult.id}`,
      workflowId: workflow.id,
      traceId: `trace_${options.id ?? workflowEvalResult.id}`,
      status: passed ? "succeeded" : "failed",
      startedAt: "2026-05-23T00:00:03.000Z",
      endedAt: "2026-05-23T00:00:03.500Z",
      supersteps: 2,
      output: { ready: passed },
      steps: [],
      checkpoints: []
    },
    judgeSpecs: [
      {
        id: "agent-communication-efficiency",
        kind: "workflow.agent.communication_efficiency",
        threshold: 0.9,
        params: { minUsefulInteractionRatio: 0.9, maxRedundantMessages: 0 }
      },
      {
        id: "agent-coordination-quality",
        kind: "workflow.agent.coordination_quality",
        threshold: 0.9,
        params: { componentThreshold: 0.9 }
      },
      {
        id: "agent-communication-topology",
        kind: "workflow.agent.communication_topology",
        threshold: 0.9,
        params: { minPeers: 2, maxDensity: 0.5, maxDuplicateEdges: 0, maxEventsPerRoute: 2 }
      },
      {
        id: "agent-handoff-policy",
        kind: "workflow.agent.handoff_policy",
        threshold: 0.9,
        params: { min: 1, requireContextLease: true, requireExpectedEvidence: true }
      }
    ],
    judgeResults: [
      {
        id: "agent-communication-efficiency",
        kind: "workflow.agent.communication_efficiency",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Communication efficiency met the release floor." : "Communication efficiency fell below the release floor.",
        metadata: {
          score,
          totalEvents: passed ? 8 : 10,
          usefulEvents: passed ? 8 : 5,
          usefulInteractionRatio: passed ? 1 : 0.5,
          messages: passed ? 3 : 8,
          usefulMessages: passed ? 3 : 3,
          tasks: passed ? 2 : 1,
          usefulTasks: passed ? 2 : 1,
          contextLeases: passed ? 2 : 1,
          usefulContextLeases: passed ? 2 : 1,
          commitments: passed ? 1 : 0,
          usefulCommitments: passed ? 1 : 0,
          governanceEvents: 0,
          redundantMessages: passed ? 0 : 3,
          duplicateMessageGroups: passed ? [] : [
            {
              key: "analyst|reviewer|review||repeat-check",
              count: 4,
              messageIds: ["msg_noise_1", "msg_noise_2", "msg_noise_3", "msg_noise_4"],
              fromAgentId: "analyst",
              toAgentId: "reviewer",
              intent: "review",
              contentSummary: "repeat-check"
            }
          ],
          messagesPerUsefulInteraction: passed ? 0.375 : 1.6,
          minUsefulInteractionRatio: 0.9,
          maxRedundantMessages: 0
        }
      },
      {
        id: "agent-communication-topology",
        kind: "workflow.agent.communication_topology",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Communication topology met the release graph floor." : "Communication topology repeated routes and fragmented the review graph.",
        metadata: {
          score,
          peers: ["analyst", "reviewer", "ops"],
          edgeEvents: passed ? 5 : 10,
          uniqueRoutes: passed ? 3 : 2,
          density: passed ? 0.5 : 0.9,
          maxFanoutObserved: passed ? 1 : 3,
          maxDepthObserved: passed ? 2 : 5,
          disconnectedComponents: passed ? 0 : 1,
          duplicateEdges: passed ? 0 : 4,
          duplicateEdgeGroups: passed ? [] : [
            {
              routeKey: "analyst->reviewer",
              count: 5,
              edgeIds: ["msg_noise_1", "msg_noise_2", "msg_noise_3", "msg_noise_4", "msg_noise_5"]
            }
          ],
          maxRouteEventsObserved: passed ? 2 : 5,
          minPeers: 2,
          maxDensity: 0.5,
          maxDuplicateEdges: 0,
          maxEventsPerRoute: 2
        }
      },
      {
        id: "agent-handoff-policy",
        kind: "workflow.agent.handoff_policy",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Handoff route policy matched release evidence." : "Handoff route policy missed release evidence.",
        metadata: {
          min: 1,
          policyRoutes: [handoffPolicyReview.route],
          observed: [handoffPolicyReview],
          violations: passed ? [] : [handoffPolicyReview]
        }
      },
      {
        id: "agent-coordination-quality",
        kind: "workflow.agent.coordination_quality",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Coordination quality met the release floor." : "Coordination quality fell below the release floor.",
        metadata: {
          score,
          componentThreshold: 0.9,
          components: [
            {
              name: "messages",
              score: componentScores[0] ?? score,
              weight: 1,
              passed: (componentScores[0] ?? score) >= 0.9,
              reason: "Message exchange quality."
            },
            {
              name: "contextLeases",
              score: componentScores[1] ?? score,
              weight: 1,
              passed: (componentScores[1] ?? score) >= 0.9,
              reason: "Context lease quality."
            }
          ],
          messages: passed ? 4 : 1,
          handoffs: passed ? 2 : 0,
          tasks: passed ? 2 : 1,
          contextLeases: passed ? 2 : 0,
          commitments: passed ? 2 : 0,
          openCommitments: passed ? 0 : 1,
          failedCommitments: 0,
          unresolvedContradictions: 0,
          delegationCycles: 0,
          maxFanout: 2,
          maxInteractionLatencyMs: passed ? 450 : 2400
        }
      }
    ],
    traceEvents: []
  };
  return {
    ...workflowEvalResult,
    id: options.id ?? workflowEvalResult.id,
    passed,
    score,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : 1,
    caseResults: [caseResult]
  };
}

function workflowEvalResultWithSharedMemoryLease(options: {
  readonly id?: string;
  readonly leasePassed?: boolean;
  readonly suitePassed?: boolean;
} = {}): WorkflowEvalSuiteResult {
  const leasePassed = options.leasePassed ?? true;
  const base = workflowEvalResultWithCoordination({
    id: options.id,
    passed: options.suitePassed ?? true
  });
  const caseResult = base.caseResults[0]!;
  const leaseScore = leasePassed ? 1 : 0.25;
  const sharedMemoryJudge = {
    id: "shared_memory_lease_safety",
    kind: "workflow.memory.shared_lease" as const,
    passed: leasePassed,
    score: leaseScore,
    weight: 1,
    required: true,
    reason: leasePassed
      ? "Shared-memory lease safety passed for 1/1 lease(s)."
      : "Shared-memory lease safety failed for 1/1 lease(s).",
    metadata: {
      operation: leasePassed ? "read" : "write_back",
      records: 0,
      blocks: 1,
      passedReviews: leasePassed ? 1 : 0,
      failedReviews: leasePassed ? 0 : 1,
      policy: {
        requiredPermissions: [leasePassed ? "read" : "write_back"],
        allowedScopes: ["workspace"],
        requireKnownRefs: true,
        requireBlockAttachment: true,
        blockWritesRequireWritable: true
      },
      reviews: [
        {
          leaseId: leasePassed ? "lease_release_review" : "lease_bad",
          status: leasePassed ? "passed" : "failed",
          passed: leasePassed,
          score: leaseScore,
          operation: leasePassed ? "read" : "write_back",
          holderAgentId: "reviewer",
          actorAgentId: "reviewer",
          summary: leasePassed
            ? "Shared-memory lease passed 4 checks over 1 ref."
            : "Shared-memory lease failed 3 checks over 1 ref.",
          checks: [
            {
              id: "permissions",
              status: leasePassed ? "passed" : "failed",
              summary: leasePassed ? "required permissions present" : "missing write permission",
              issues: leasePassed ? [] : ["missing permission write_back"]
            }
          ],
          refs: [
            {
              id: "memblock_release_review",
              kind: "block",
              scope: "workspace",
              label: "Release review runbook",
              attachedToHolder: leasePassed,
              readOnly: !leasePassed,
              issues: leasePassed ? [] : [
                "block memblock_release_review is not attached to agent reviewer",
                "block memblock_release_review is read-only and cannot accept write_back"
              ]
            }
          ],
          issues: leasePassed ? [] : ["missing permission write_back"]
        }
      ]
    }
  };
  return {
    ...base,
    caseResults: [
      {
        ...caseResult,
        judgeSpecs: [
          ...caseResult.judgeSpecs,
          {
            id: "shared-memory-lease-safety",
            kind: "workflow.memory.shared_lease",
            threshold: 1,
            params: { min: 1, operation: leasePassed ? "read" : "write_back", requireKnownRefs: true }
          }
        ],
        judgeResults: [...caseResult.judgeResults, sharedMemoryJudge]
      }
    ]
  };
}

function workflowEvalResultWithSocietyGovernance(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
} = {}): WorkflowEvalSuiteResult {
  const passed = options.passed ?? true;
  const score = options.score ?? (passed ? 0.97 : 0.52);
  const caseResult: WorkflowEvalCaseResult = {
    id: "release-team-society",
    input: "govern release decision",
    passed,
    score,
    workflowRunId: `workflow_run_${options.id ?? "society"}`,
    traceId: `trace_${options.id ?? "society"}`,
    traceIds: [`trace_${options.id ?? "society"}`],
    output: {
      id: `workflow_run_${options.id ?? "society"}`,
      workflowId: workflow.id,
      traceId: `trace_${options.id ?? "society"}`,
      status: passed ? "succeeded" : "failed",
      startedAt: "2026-05-23T00:00:03.000Z",
      endedAt: "2026-05-23T00:00:03.500Z",
      supersteps: 2,
      output: { governed: passed },
      steps: [],
      checkpoints: []
    },
    judgeSpecs: [
      { id: "society-membership", kind: "workflow.agent.society_membership", threshold: 0.9, params: { minMembers: 3 } },
      { id: "society-deliberation", kind: "workflow.agent.deliberation", threshold: 0.9, params: { minParticipants: 3 } },
      { id: "society-dissent", kind: "workflow.agent.dissent_capture", threshold: 0.9, params: { minDissent: 1 } },
      { id: "society-quorum", kind: "workflow.agent.society_quorum", threshold: 0.9, params: { quorumPercent: 0.75 } },
      { id: "society-resolution", kind: "workflow.agent.society_resolution", threshold: 0.9, params: { requireReady: true, requireNoWarnings: true } }
    ],
    judgeResults: [
      {
        id: "society-membership",
        kind: "workflow.agent.society_membership",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Society membership covered required roles." : "Society membership missed required reviewers.",
        metadata: {
          observed: [{ society: { id: "release-council" }, issues: passed ? [] : ["members 2/3"] }],
          violations: passed ? [] : [{ society: { id: "release-council" }, issues: ["members 2/3"] }]
        }
      },
      {
        id: "society-deliberation",
        kind: "workflow.agent.deliberation",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Deliberation included all required reviewers." : "Deliberation missed one required perspective.",
        metadata: {
          participantIds: passed ? ["planner", "reviewer", "operator"] : ["planner"],
          observed: passed
            ? [{ id: "delib_1" }, { id: "delib_2" }, { id: "delib_3" }]
            : [{ id: "delib_1" }]
        }
      },
      {
        id: "society-dissent",
        kind: "workflow.agent.dissent_capture",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Dissent was captured in the decision." : "Dissent was not captured in the final decision.",
        metadata: {
          observed: [{ id: "dissent_1" }],
          captured: passed ? [{ id: "dissent_1" }] : [],
          missing: passed ? [] : [{ id: "dissent_1" }]
        }
      },
      {
        id: "society-quorum",
        kind: "workflow.agent.society_quorum",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Quorum met the release policy." : "Quorum fell below the release policy.",
        metadata: {
          observed: [{ decision: { id: "decision_1" }, observedQuorumPercent: passed ? 1 : 0.33 }],
          violations: passed ? [] : [{ decision: { id: "decision_1" }, issues: ["quorumPercent 0.33/0.75"], observedQuorumPercent: 0.33 }]
        }
      },
      {
        id: "society-resolution",
        kind: "workflow.agent.society_resolution",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Society resolution receipt is ready." : "Society resolution receipt is blocked.",
        metadata: {
          receiptCount: 1,
          readyCount: passed ? 1 : 0,
          blockedCount: passed ? 0 : 1,
          warningCount: 0,
          issueCount: passed ? 0 : 3,
          requiredReceiptCount: 1,
          requireReady: true,
          requireNoWarnings: true,
          nextActions: passed ? [] : ["repair_required_member_presence", "restore_quorum_and_record_decision"],
          receipts: [{
            receiptId: "agent-society-resolution-release-council",
            status: passed ? "ready" : "blocked",
            societyId: "release-council",
            topicId: "release-readiness",
            issues: passed ? [] : [
              { code: "required_member_absent", severity: "blocker" },
              { code: "quorum_not_met", severity: "blocker" },
              { code: "dissent_not_captured", severity: "blocker" }
            ],
            metrics: {
              capturedDissentCount: passed ? 1 : 0,
              quorumObserved: passed ? 3 : 1
            }
          }],
          violations: passed ? [] : [{
            receiptId: "agent-society-resolution-release-council",
            status: "blocked",
            issues: [
              { code: "required_member_absent", severity: "blocker" },
              { code: "quorum_not_met", severity: "blocker" },
              { code: "dissent_not_captured", severity: "blocker" }
            ]
          }],
          warningReceipts: []
        }
      }
    ],
    traceEvents: []
  };
  return {
    ...workflowEvalResult,
    id: options.id ?? "release_team_eval_society",
    passed,
    score,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : 1,
    caseResults: [caseResult]
  };
}

function workflowEvalResultWithBusinessOutcome(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
} = {}): WorkflowEvalSuiteResult {
  const passed = options.passed ?? true;
  const score = options.score ?? (passed ? 0.95 : 0.46);
  const caseResult: WorkflowEvalCaseResult = {
    id: "release-team-business-outcome",
    input: "prove business value",
    passed,
    score,
    workflowRunId: `workflow_run_${options.id ?? "business_outcome"}`,
    traceId: `trace_${options.id ?? "business_outcome"}`,
    traceIds: [`trace_${options.id ?? "business_outcome"}`],
    output: {
      id: `workflow_run_${options.id ?? "business_outcome"}`,
      workflowId: workflow.id,
      traceId: `trace_${options.id ?? "business_outcome"}`,
      status: passed ? "succeeded" : "failed",
      startedAt: "2026-05-23T00:00:03.000Z",
      endedAt: "2026-05-23T00:00:03.500Z",
      supersteps: 2,
      output: { businessReady: passed },
      steps: [],
      checkpoints: []
    },
    judgeSpecs: [
      {
        id: "business-outcome",
        kind: "workflow.outcome.business_value",
        threshold: 0.9,
        params: { requiredEvidenceRefs: ["crm_deal_42"], stakeholders: ["sales", "customer_success"], maxNegativeOutcomes: 0 }
      }
    ],
    judgeResults: [
      {
        id: "business-outcome",
        kind: "workflow.outcome.business_value",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Business outcome met release value criteria." : "Business outcome missed value and evidence criteria.",
        metadata: {
          score,
          criteriaScore: score,
          evidenceScore: passed ? 1 : 0,
          stakeholderScore: passed ? 1 : 0.5,
          negativeOutcomeScore: passed ? 1 : 0,
          requiredCriteria: 2,
          passedCriteria: passed ? 2 : 0,
          failedCriteria: passed ? 0 : 2,
          evidenceRefs: passed ? ["crm_deal_42", "support_plan_7"] : [],
          requiredEvidenceRefs: ["crm_deal_42"],
          missingEvidenceRefs: passed ? [] : ["crm_deal_42"],
          stakeholders: ["sales", "customer_success"],
          stakeholderEvidence: passed ? ["sales", "customer_success"] : ["sales"],
          missingStakeholders: passed ? [] : ["customer_success"],
          negativeOutcomes: passed ? [] : ["customer_escalation"],
          criteria: [
            {
              id: "retainedRevenue",
              label: "retainedRevenue",
              direction: "gte",
              actual: passed ? 125000 : 50000,
              target: 100000,
              threshold: 1,
              weight: 2,
              required: true,
              score: passed ? 1 : 0.5,
              passed,
              evidenceRefs: passed ? ["crm_deal_42"] : [],
              stakeholders: ["sales"],
              issues: passed ? [] : ["actual 50000 below target 100000"]
            },
            {
              id: "cycleTimeHours",
              label: "cycleTimeHours",
              direction: "lte",
              actual: passed ? 14 : 36,
              target: 24,
              threshold: 1,
              weight: 1,
              required: true,
              score: passed ? 1 : 0.66,
              passed,
              evidenceRefs: passed ? ["support_plan_7"] : [],
              stakeholders: ["customer_success"],
              issues: passed ? [] : ["actual 36 above target 24"]
            }
          ]
        }
      }
    ],
    traceEvents: []
  };
  return {
    ...workflowEvalResult,
    id: options.id ?? "release_team_eval_business_outcome",
    passed,
    score,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : 1,
    caseResults: [caseResult]
  };
}

function workflowEvalResultWithTradeoff(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
} = {}): WorkflowEvalSuiteResult {
  const passed = options.passed ?? true;
  const score = options.score ?? (passed ? 0.96 : 0.38);
  const caseResult: WorkflowEvalCaseResult = {
    id: "release-team-tradeoff",
    input: "prove operational tradeoff",
    passed,
    score,
    workflowRunId: `workflow_run_${options.id ?? "tradeoff"}`,
    traceId: `trace_${options.id ?? "tradeoff"}`,
    traceIds: [`trace_${options.id ?? "tradeoff"}`],
    output: {
      id: `workflow_run_${options.id ?? "tradeoff"}`,
      workflowId: workflow.id,
      traceId: `trace_${options.id ?? "tradeoff"}`,
      status: passed ? "succeeded" : "failed",
      startedAt: "2026-05-23T00:00:03.000Z",
      endedAt: "2026-05-23T00:00:03.500Z",
      supersteps: 2,
      output: { tradeoffReady: passed },
      steps: [],
      checkpoints: []
    },
    judgeSpecs: [
      {
        id: "operational-tradeoff",
        kind: "workflow.optimization.tradeoff",
        threshold: 0.9,
        params: { requiredEvidenceRefs: ["eval_case_1"] }
      }
    ],
    judgeResults: [
      {
        id: "operational-tradeoff",
        kind: "workflow.optimization.tradeoff",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Tradeoff stayed inside the launch envelope." : "Tradeoff exceeded launch envelope.",
        metadata: {
          score,
          metricsScore: score,
          evidenceScore: passed ? 1 : 0,
          requiredMetrics: 4,
          passedMetrics: passed ? 4 : 1,
          failedMetrics: passed ? 0 : 3,
          dimensions: ["correctness", "latency", "cost", "tokens"],
          failedDimensions: passed ? [] : ["latency", "cost", "tokens"],
          evidenceRefs: passed ? ["eval_case_1", "route_receipt_1"] : [],
          requiredEvidenceRefs: ["eval_case_1"],
          missingEvidenceRefs: passed ? [] : ["eval_case_1"],
          metrics: [
            {
              id: "correctness",
              label: "correctness",
              dimension: "correctness",
              direction: "gte",
              actual: passed ? 0.97 : 0.96,
              target: 0.95,
              threshold: 1,
              weight: 4,
              required: true,
              score: 1,
              passed: true,
              evidenceRefs: passed ? ["eval_case_1"] : [],
              issues: []
            },
            {
              id: "latencyMs",
              label: "latencyMs",
              dimension: "latency",
              direction: "lte",
              actual: passed ? 1800 : 5200,
              target: 2000,
              threshold: 1,
              weight: 1,
              required: true,
              score: passed ? 1 : 0.38,
              passed,
              evidenceRefs: [],
              issues: passed ? [] : ["actual 5200 above ceiling 2000"]
            },
            {
              id: "costUsd",
              label: "costUsd",
              dimension: "cost",
              direction: "lte",
              actual: passed ? 0.04 : 0.42,
              target: 0.1,
              threshold: 1,
              weight: 1,
              required: true,
              score: passed ? 1 : 0.24,
              passed,
              evidenceRefs: [],
              issues: passed ? [] : ["actual 0.42 above ceiling 0.1"]
            },
            {
              id: "totalTokens",
              label: "totalTokens",
              dimension: "tokens",
              direction: "lte",
              actual: passed ? 450 : 2200,
              target: 1000,
              threshold: 1,
              weight: 1,
              required: true,
              score: passed ? 1 : 0.45,
              passed,
              evidenceRefs: [],
              issues: passed ? [] : ["actual 2200 above ceiling 1000"]
            }
          ]
        }
      }
    ],
    traceEvents: []
  };
  return {
    ...workflowEvalResult,
    id: options.id ?? "release_team_eval_tradeoff",
    passed,
    score,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : 1,
    caseResults: [caseResult]
  };
}

function workflowEvalResultWithContextDrift(options: {
  readonly id?: string;
  readonly passed?: boolean;
  readonly score?: number;
} = {}): WorkflowEvalSuiteResult {
  const passed = options.passed ?? true;
  const score = options.score ?? (passed ? 0.97 : 0.42);
  const caseResult: WorkflowEvalCaseResult = {
    id: "release-team-context-drift",
    input: "prove current context",
    passed,
    score,
    workflowRunId: `workflow_run_${options.id ?? "context_drift"}`,
    traceId: `trace_${options.id ?? "context_drift"}`,
    traceIds: [`trace_${options.id ?? "context_drift"}`],
    output: {
      id: `workflow_run_${options.id ?? "context_drift"}`,
      workflowId: workflow.id,
      traceId: `trace_${options.id ?? "context_drift"}`,
      status: passed ? "succeeded" : "failed",
      startedAt: "2026-05-23T00:00:03.000Z",
      endedAt: "2026-05-23T00:00:03.500Z",
      supersteps: 2,
      output: { contextReady: passed },
      steps: [],
      checkpoints: []
    },
    judgeSpecs: [
      {
        id: "context-drift",
        kind: "workflow.context.drift",
        threshold: 0.9,
        params: { minVersions: 1, maxOmitted: 0, maxEstimatedTokens: 200 }
      }
    ],
    judgeResults: [
      {
        id: "context-drift",
        kind: "workflow.context.drift",
        passed,
        score,
        weight: 1,
        required: true,
        reason: passed ? "Context drift stayed inside the launch envelope." : "Context drift exceeded launch envelope.",
        metadata: {
          score,
          componentThreshold: 1,
          evidenceRecords: passed ? 1 : 2,
          versions: passed ? ["ctxv_current"] : ["ctxv_stale", "ctxv_other"],
          versionCount: passed ? 1 : 2,
          fingerprints: passed ? ["fp_current"] : ["fp_stale", "fp_other"],
          fingerprintCount: passed ? 1 : 2,
          recordIds: passed ? ["ctxrec_current"] : ["ctxrec_stale"],
          recordCount: passed ? 1 : 1,
          evidence: passed
            ? [
                {
                  eventId: "event_context_current",
                  origin: "run.checkpointed",
                  contextVersionId: "ctxv_current",
                  fingerprint: "fp_current",
                  recordId: "ctxrec_current",
                  capturedAt: "2026-05-23T00:00:03.000Z",
                  totalEstimatedTokens: 96,
                  omitted: 0
                }
              ]
            : [
                {
                  eventId: "event_context_stale",
                  origin: "run.checkpointed",
                  contextVersionId: "ctxv_stale",
                  fingerprint: "fp_stale",
                  recordId: "ctxrec_stale",
                  capturedAt: "2026-05-22T00:00:03.000Z",
                  totalEstimatedTokens: 420,
                  omitted: 2
                },
                {
                  eventId: "event_context_other",
                  origin: "memory.recalled",
                  contextVersionId: "ctxv_other",
                  fingerprint: "fp_other",
                  capturedAt: "2026-05-22T00:05:03.000Z",
                  totalEstimatedTokens: 260,
                  omitted: 1
                }
              ],
          components: [
            { name: "contextVersionEvidence", score: 1, passed: true, reason: "Context evidence exists." },
            { name: "contextVersionCoherence", score: passed ? 1 : 0.5, passed, reason: "Context versions are coherent." },
            { name: "contextFreshness", score: passed ? 1 : 0, passed, reason: "Context is fresh." },
            { name: "contextTokenBudget", score: passed ? 1 : 0.48, passed, reason: "Context tokens are bounded." },
            { name: "omittedBudget", score: passed ? 1 : 0, passed, reason: "No required context was omitted." }
          ],
          violations: passed
            ? []
            : [
                { eventId: "event_context_stale", origin: "run.checkpointed", contextVersionId: "ctxv_stale", fingerprint: "fp_stale", issues: ["forbidden contextVersionId: ctxv_stale"] }
              ],
          stale: passed
            ? []
            : [
                { eventId: "event_context_stale", origin: "run.checkpointed", contextVersionId: "ctxv_stale", fingerprint: "fp_stale", issues: ["context age exceeds policy"] }
              ],
          referenceTime: "2026-05-23T00:00:03.500Z"
        }
      }
    ],
    traceEvents: []
  };
  return {
    ...workflowEvalResult,
    id: options.id ?? "release_team_eval_context_drift",
    passed,
    score,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : 1,
    caseResults: [caseResult]
  };
}

const frameworkCheckResult: FrameworkBundleCheckResult = {
  passed: true,
  files: 6,
  errors: 0,
  warnings: 0,
  counts: {
    manifest: 1,
    agent_spec: 1,
    workflow: 1,
    eval_suite: 1,
    workflow_eval_suite: 1,
    agent_optimization_plan: 1,
    workflow_optimization_plan: 1
  },
  issues: [],
  manifest: {
    id: "release-framework",
    name: "Release Framework",
    version: "2026.05.24",
    files: [],
    releaseArtifacts: [],
    metadata: { source: "test" }
  }
};

const deploymentTarget: AgentDeploymentTarget = {
  id: "prod-local-server",
  name: "Production Local Server",
  kind: "local_server",
  status: "ready",
  environment: "production",
  endpoint: "http://127.0.0.1:8787",
  healthUrl: "http://127.0.0.1:8787/health",
  adapter: "omega-server"
};

const workflowOptimizationResult: WorkflowOptimizationResult = {
  id: "release_team_optimization",
  accepted: false,
  selected: {
    candidate: {
      id: "baseline",
      workflow,
      agents: [agent]
    },
    score: 1,
    passed: true,
    evalResults: [workflowEvalResult],
    violations: []
  },
  baseline: {
    candidate: {
      id: "baseline",
      workflow,
      agents: [agent]
    },
    score: 1,
    passed: true,
    evalResults: [workflowEvalResult],
    violations: []
  },
  candidates: [],
  constraints: {
    minScore: 1,
    minImprovement: 0,
    requireAllPassed: true,
    maxFailedSuites: 0
  }
};

function workflowRoomProofLink(
  status: AgentReleaseWorkflowRoomProofLink["status"] = "release_ready"
): AgentReleaseWorkflowRoomProofLink {
  const releaseReady = status === "release_ready";
  const blocked = status === "blocked";
  return {
    protocol: OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL,
    workflowId: workflow.id,
    status,
    tone: releaseReady ? "good" : blocked ? "bad" : "warn",
    headline: releaseReady ? "Release-pinned workflow proof" : blocked ? "Workflow proof blocked" : "Team proof ready for release",
    decision: releaseReady
      ? "Use release scorecard as the pinned Workflow proof drilldown."
      : blocked
        ? "Repair failed team eval proof before promotion."
        : "Attach team eval and optimization evidence to a release.",
    nextAction: releaseReady ? "Inspect release scorecard" : blocked ? "Open Workflow blockers" : "Create or inspect release",
    releasePinned: releaseReady,
    route: releaseReady ? "releases" : blocked ? "workflow" : "releases",
    metrics: {
      pendingGraphProposals: 0,
      graphReceipts: 1,
      blockers: blocked ? 1 : 0,
      teamEvalSuites: 1,
      teamEvalCases: 1,
      passedTeamEvalSuites: blocked ? 0 : 1,
      failedTeamEvalSuites: blocked ? 1 : 0,
      failedTeamEvalCases: blocked ? 1 : 0,
      releaseTeamEvalSuites: releaseReady ? 1 : 0,
      workflowOptimizationRuns: 1,
      optimizationAccepted: releaseReady ? 1 : 0,
      passedOptimizationRuns: blocked ? 0 : 1,
      failedOptimizationRuns: blocked ? 1 : 0
    },
    rows: [
      {
        id: "release",
        label: "Release Pin",
        value: releaseReady ? "pinned" : "not pinned",
        detail: releaseReady
          ? "Release scorecard carries team proof and optimization evidence."
          : "Create or inspect a release with workflow eval and optimization evidence.",
        tone: releaseReady ? "good" : blocked ? "bad" : "warn"
      }
    ]
  };
}

const workflowCommunicationAdaptation: AdaptiveWorkflowCommunicationOptimizationResult = {
  id: "release_team_communication_adaptation",
  strictness: "balanced",
  profile: {
    id: "release-team-communication-profile",
    minHandoffs: 1,
    requireHandoffTraceRefs: true
  },
  recommendations: [
    {
      id: "release_team_communication_adaptation.handoff",
      focus: "handoff",
      reason: "Handoff evidence failed.",
      evidence: [
        {
          suiteId: workflowEvalResult.id,
          caseId: "case",
          judgeId: "workflow.agent.handoff_integrity",
          kind: "workflow.agent.handoff_integrity",
          reason: "missing handoff trace refs",
          score: 0
        }
      ],
      changes: {
        minHandoffs: 1,
        requireHandoffTraceRefs: true
      }
    }
  ],
  sourceEvalResultIds: [workflowEvalResult.id],
  evidenceCount: 1
};

const workflowCommunicationPolicy: WorkflowCommunicationPolicyRecord = {
  id: "wcp_release_team_communication_v1",
  policyId: "release-team-communication",
  version: 1,
  status: "promoted",
  fingerprint: "policy_fingerprint",
  profile: workflowCommunicationAdaptation.profile,
  profileId: workflowCommunicationAdaptation.profile.id,
  workflowId: workflow.id,
  adaptationId: workflowCommunicationAdaptation.id,
  workflowOptimizationResultId: workflowOptimizationResult.id,
  sourceEvalResultIds: [workflowEvalResult.id],
  recommendationCount: workflowCommunicationAdaptation.recommendations.length,
  evidenceCount: workflowCommunicationAdaptation.evidenceCount,
  tags: ["workflow-optimization", "release-bound"],
  createdAt: "2026-05-23T00:00:03.000Z",
  updatedAt: "2026-05-23T00:00:03.000Z",
  reviewerId: "release-reviewer",
  reviewedAt: "2026-05-23T00:00:03.000Z"
};

const modelRoutePolicy: ModelRoutePolicyRecord = {
  id: "mrp_release_model_route_v1",
  policyId: "release-model-route",
  version: 1,
  status: "promoted",
  fingerprint: "model_route_policy_fingerprint",
  routerId: "release-model-router",
  optimizationRecommendationId: "route_opt_release",
  action: "promote-stable-provider",
  reason: "Repeated route evidence favors the stable multimodal provider.",
  confidence: 0.94,
  fallbackRate: 0.05,
  routedCalls: 24,
  policy: {
    id: "release-learned-route",
    priorityWeight: 1,
    costWeight: 0.2,
    latencyWeight: 0.2,
    qualityWeight: 0.4,
    capabilityWeight: 0.2
  },
  routePriorities: [
    {
      providerId: "stable-multimodal",
      priority: 10,
      reason: "Best first-ranked route across recent evidence."
    }
  ],
  providerStats: [
    {
      providerId: "stable-multimodal",
      selected: 18,
      firstRanked: 16,
      candidateAppearances: 24,
      fallbackRecoveries: 2,
      fallbackFailures: 1
    }
  ],
  evalGate: {
    kind: "model.route",
    params: {
      routerId: "release-model-router",
      policyId: "release-learned-route",
      rankedProviderIds: ["stable-multimodal"]
    }
  },
  tags: ["model-route", "release-bound"],
  createdAt: "2026-05-23T00:00:03.000Z",
  updatedAt: "2026-05-23T00:00:03.000Z",
  reviewerId: "release-reviewer",
  reviewedAt: "2026-05-23T00:00:03.000Z"
};

const sdkConformanceReport: OmegaSdkConformanceReport = {
  id: "omega_sdk_conformance_report_2026_05_25",
  generatedAt: "2026-05-25T00:00:05.000Z",
  sourcePlanId: "omega_sdk_codegen_plan_2026_05_25",
  schemaVersion: "2026-05-25",
  status: "passed",
  fixtureCount: 2,
  requiredConformanceFixtures: [
    "generated-client.request-builder-sync",
    "generated-client.transport-execution-sync",
    "generated-client.operation-method-sync",
    "generated-sdk.conformance-runner"
  ],
  releaseEvidence: [
    "generated_typed_client_methods",
    "generated_conformance_runners",
    "sdk_conformance_report"
  ],
  requiredFiles: [
    "omega-sdk-codegen.json",
    "omega-sdk-client-conformance.json",
    "python/pyproject.toml",
    "python/omega_generated_sdk/__init__.py",
    "python/omega_generated_sdk/generated_models.py",
    "python/omega_generated_sdk/generated_client.py",
    "python/tests/test_generated_client_conformance.py",
    "python/examples/quickstart.py",
    "typescript/package.json",
    "typescript/tsconfig.json",
    "typescript/src/omega-sdk-models.ts",
    "typescript/src/omega-sdk-client-routes.ts",
    "typescript/src/omega-sdk-client-conformance.ts",
    "typescript/examples/quickstart.mjs"
  ],
  languageReports: [
    {
      language: "python",
      packagePaths: ["python/pyproject.toml", "python/omega_generated_sdk/__init__.py"],
      packageFilesPresent: true,
      quickstartPaths: ["python/examples/quickstart.py"],
      quickstartFilesPresent: true,
      quickstartExecution: {
        language: "python",
        status: "passed",
        evidenceRef: "python-quickstart"
      },
      modelPath: "python/omega_generated_sdk/generated_models.py",
      modelPresent: true,
      clientPath: "python/omega_generated_sdk/generated_client.py",
      clientPresent: true,
      runnerPath: "python/tests/test_generated_client_conformance.py",
      runnerPresent: true,
      fixtureCount: 2,
      execution: {
        language: "python",
        status: "passed",
        fixtureCount: 2,
        evidenceRef: "python-unittest"
      },
      passed: true
    },
    {
      language: "typescript",
      packagePaths: ["typescript/package.json", "typescript/tsconfig.json"],
      packageFilesPresent: true,
      quickstartPaths: ["typescript/examples/quickstart.mjs"],
      quickstartFilesPresent: true,
      quickstartExecution: {
        language: "typescript",
        status: "passed",
        evidenceRef: "typescript-quickstart"
      },
      modelPath: "typescript/src/omega-sdk-models.ts",
      modelPresent: true,
      clientPath: "typescript/src/omega-sdk-client-routes.ts",
      clientPresent: true,
      runnerPath: "typescript/src/omega-sdk-client-conformance.ts",
      runnerPresent: true,
      fixtureCount: 2,
      execution: {
        language: "typescript",
        status: "passed",
        fixtureCount: 2,
        evidenceRef: "typescript-runner"
      },
      passed: true
    }
  ],
  issues: []
};

function appProofBundleRecord(id: string, version: number, releaseId: string, passed: boolean): AppProofBundleRecord {
  return {
    id,
    bundleId: "agent_release_test",
    version,
    fingerprint: `${id}_fingerprint`,
    proofId: `${id}_proof`,
    artifactId: `${id}_artifact`,
    artifactUri: `omega://app-proofs/${id}.json`,
    passed,
    stoppedEarly: false,
    evalSuites: 1,
    simulations: 1,
    agentId: agent.id,
    releaseId,
    evidence: {
      proof: {
        id: `${id}_proof`,
        kind: "omega_app_proof",
        passed,
        stoppedEarly: false,
        summary: {
          requestedEvalSuites: 1,
          requestedSimulations: 1,
          evalSuites: 1,
          passedEvalSuites: passed ? 1 : 0,
          failedEvalSuites: passed ? 0 : 1,
          evalCases: 1,
          passedEvalCases: passed ? 1 : 0,
          failedEvalCases: passed ? 0 : 1,
          simulations: 1,
          passedSimulations: passed ? 1 : 0,
          failedSimulations: passed ? 0 : 1,
          simulationTurns: 1,
          passedSimulationTurns: passed ? 1 : 0,
          failedSimulationTurns: passed ? 0 : 1
        },
        evalResults: [],
        simulationResults: []
      },
      artifact: {
        id: `${id}_artifact`,
        kind: "custom",
        uri: `omega://app-proofs/${id}.json`
      },
      evalResults: [],
      simulationResults: []
    },
    tags: ["release"],
    createdAt: `2026-05-23T00:00:0${version}.000Z`
  };
}

function a2aTrustDispatchResult(input: {
  readonly id: string;
  readonly status?: "delivered" | "failed" | "skipped" | "dry_run";
  readonly severity?: "info" | "warning" | "critical";
  readonly releaseId?: string;
  readonly peerId?: string;
  readonly alertCode?: "rotation_not_ready" | "keys_expiring";
}): A2AAgentCardTrustProviderRotationAlertDispatchResult {
  const status = input.status ?? "delivered";
  const severity = input.severity ?? "warning";
  const releaseId = input.releaseId ?? "rel_a2a_trust_candidate";
  const peerId = input.peerId ?? "peer-card-a";
  const alertCode = input.alertCode ?? "keys_expiring";
  return {
    id: input.id,
    planId: `${input.id}_plan`,
    planFingerprint: `${input.id}_plan_fingerprint`,
    dispatchedAt: "2026-05-25T00:00:10.000Z",
    dryRun: status === "dry_run",
    fingerprint: `${input.id}_fingerprint`,
    records: [
      {
        id: `${input.id}_record`,
        planId: `${input.id}_plan`,
        deliveryId: `${input.id}_delivery`,
        alertId: `${input.id}_alert`,
        alertCode,
        peerId,
        releaseId,
        agentId: agent.id,
        environment: "production",
        sinkId: "trust-console",
        sinkKind: "console",
        severity,
        dedupeKey: `${releaseId}:${peerId}:${alertCode}`,
        status,
        attemptedAt: "2026-05-25T00:00:10.000Z",
        transport: status === "dry_run" ? "dry_run" : "console"
      }
    ],
    summary: {
      attempts: 1,
      delivered: status === "delivered" ? 1 : 0,
      failed: status === "failed" ? 1 : 0,
      skipped: status === "skipped" ? 1 : 0,
      dryRun: status === "dry_run" ? 1 : 0,
      critical: severity === "critical" ? 1 : 0,
      warnings: severity === "warning" ? 1 : 0,
      peers: 1,
      releases: 1,
      sinks: 1,
      dryRunMode: status === "dry_run"
    }
  };
}

describe("Agent releases", () => {
  it("treats enterprise release policy as team-protocol strict by default", () => {
    expect(OMEGA_AGENT_RELEASE_POLICIES.enterprise).toMatchObject({
      requireWorkflowEvalPass: true,
      requireWorkflowOptimizationEvidence: true,
      requireWorkflowCommunicationProfileEvidence: true,
      requireWorkflowCommunicationPolicyEvidence: true,
      requireManualApproval: true
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: "enterprise",
      promptVersions: [createPromptVersion(createPromptVersionFromAgentSpec(agent), undefined, {
        createdAt: "2026-05-23T00:00:00.000Z"
      })],
      frameworkCheckResult,
      deploymentTargets: [deploymentTarget],
      evalResults: [evalResult]
    }, {
      createdAt: "2026-05-23T00:00:01.000Z"
    });

    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "communication_profile", required: true, status: "pending" }),
      expect.objectContaining({ id: "communication_policy", required: true, status: "pending" })
    ]));
    expect(release.status).toBe("review_required");
  });

  it("creates gated production release records from prompt, contract, and eval evidence", () => {
    const prompt = createPromptVersion(createPromptVersionFromAgentSpec(agent, { tags: ["release"] }), undefined, {
      createdAt: "2026-05-23T00:00:00.000Z"
    });
    const contract = createAgentContract(agent, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: releaseTools(),
      generatedAt: "2026-05-23T00:00:00.000Z"
    });
    const contractVersion = createAgentContractVersion(contract, {
      capturedAt: "2026-05-23T00:00:01.000Z",
      label: "release"
    });
    const contractPolicy = evaluateAgentContractPolicy(contract, OMEGA_AGENT_CONTRACT_POLICIES.release, {
      checkedAt: "2026-05-23T00:00:02.000Z"
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      label: "prod-2026-05-23",
      policy: "release",
      promptVersions: [prompt],
      contractVersion,
      contractPolicy,
      frameworkCheckResult,
      deploymentTargets: [deploymentTarget],
      evalResults: [evalResult],
      rollbackOf: "rel_previous"
    }, {
      createdAt: "2026-05-23T00:00:03.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.fingerprint).toHaveLength(64);
    expect(release.gates.filter((gate) => gate.required).every((gate) => gate.status === "passed")).toBe(true);
    expect(release.evidence.map((item) => item.kind)).toEqual(expect.arrayContaining([
      "agent_spec",
      "prompt_version",
      "contract_version",
      "contract_policy",
      "framework_bundle_check",
      "deployment_target",
      "eval_suite",
      "rollback"
    ]));
    expect(summarizeAgentReleaseRecord(release)).toMatchObject({
      id: release.id,
      status: "ready",
      policyId: "release",
      prompts: [expect.objectContaining({ id: prompt.id, fingerprint: prompt.fingerprint })]
    });
    expect(agentReleaseRecordToJson(release)).toMatchObject({
      id: release.id,
      gates: expect.arrayContaining([expect.objectContaining({ id: "eval", status: "passed" })])
    });
    expect(formatAgentRelease(release)).toContain("Omega release: ready");
    expect(() => assertAgentReleaseReady(release)).not.toThrow();
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:04.000Z" });
    expect(scorecard).toMatchObject({
      releaseId: release.id,
      readiness: "promotable",
      score: 100,
      requiredGates: expect.objectContaining({ failed: 0, pending: 0 }),
      deployment: expect.objectContaining({ targets: 1, ready: 1 }),
      evals: expect.objectContaining({ suites: 1, passed: 1 })
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "deployment", status: "passed", score: 100 }),
      expect.objectContaining({ id: "eval", status: "passed", score: 100 })
    ]));
    expect(summarizeAgentReleaseScorecard(scorecard)).toMatchObject({
      releaseId: release.id,
      readiness: "promotable",
      score: 100
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Omega release scorecard: 100/100 promotable");

    const promoted = createPromotedAgentReleaseRecord(release, {
      promotedBy: "release_manager",
      reason: "all gates passed"
    });
    expect(promoted).toMatchObject({
      status: "promoted",
      metadata: expect.objectContaining({ promotedFromReleaseId: release.id })
    });

    const rolledBack = createRolledBackAgentReleaseRecord(promoted, {
      rolledBackBy: "release_manager",
      reason: "operator rollback drill"
    });
    expect(rolledBack).toMatchObject({
      status: "rolled_back",
      rollbackOf: promoted.id,
      metadata: expect.objectContaining({ rolledBackFromReleaseId: promoted.id })
    });

    // W-038: promoting a rolled_back record whose gates all still pass used to fail with
    // "is not ready (ready)", naming the recomputed gate status instead of the record status that
    // actually refuses it.
    const refusal = (candidate: typeof release): string => {
      try {
        assertAgentReleaseReady(candidate);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected assertAgentReleaseReady to refuse");
    };
    const rolledBackRefusal = refusal(rolledBack);
    expect(rolledBackRefusal).toBe(`Agent release '${rolledBack.id}' is rolled_back and cannot be promoted.`);
    expect(rolledBackRefusal).not.toContain("(ready)");
    expect(() => createPromotedAgentReleaseRecord(rolledBack, { reason: "re-promote" })).toThrow(
      `Agent release '${rolledBack.id}' is rolled_back and cannot be promoted.`
    );
    // The same holds for a record whose own status is gate-derived but whose gates now read ready.
    expect(refusal({ ...release, status: "review_required" })).toBe(
      `Agent release '${release.id}' is review_required and cannot be promoted.`
    );
  });

  it("summarizes runtime-session communication evals as release team proof", () => {
    const workflowEval: WorkflowEvalSuiteResult = {
      id: "runtime-session-release-communication",
      name: "Runtime session communication eval",
      workflowId: "runtime-session-communication-release-session",
      passed: true,
      score: 1,
      passedCases: 1,
      failedCases: 0,
      caseResults: [],
      metadata: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "release-runtime-session",
        profileId: "release-runtime-session-profile",
        traceIds: ["trace_release_runtime_session"],
        adapterLineageReady: true,
        adapterLineage: {
          lineageFamilyCount: 1,
          lineageEdgeCount: 2,
          unresolvedChildInvocationRefs: []
        }
      }
    };
    const release = createAgentReleaseRecord({
      agent,
      environment: "staging",
      policy: {
        id: "runtime-session-communication-release",
        requireContract: false,
        requireWorkflowEvalPass: true,
        allowWarnings: false
      },
      workflowEvalResults: [workflowEval]
    }, {
      createdAt: "2026-05-23T00:00:03.500Z"
    });
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:04.000Z" });

    expect(scorecard.multiAgent).toMatchObject({
      workflowEvalSuites: 1,
      runtimeSessionCommunicationEvals: 1,
      passedRuntimeSessionCommunicationEvals: 1,
      failedRuntimeSessionCommunicationEvals: 0,
      runtimeSessionCommunicationEvidenceIds: ["workflow_eval_runtime-session-release-communication"],
      runtimeSessionCommunicationSessionIds: ["release-runtime-session"],
      runtimeSessionCommunicationProfileIds: ["release-runtime-session-profile"],
      runtimeSessionCommunicationTraceIds: ["trace_release_runtime_session"],
      runtimeSessionAdapterLineageReadyEvals: 1,
      runtimeSessionAdapterLineageFamilies: 1,
      unresolvedRuntimeSessionAdapterChildRefs: 0,
      averageRuntimeSessionCommunicationScore: 1
    });
    expect(scorecard.teamProtocol).toMatchObject({
      runtimeSessionCommunicationEvals: 1,
      passedRuntimeSessionCommunicationEvals: 1,
      failedRuntimeSessionCommunicationEvals: 0,
      runtimeSessionCommunicationReady: true,
      runtimeSessionCommunicationEvidenceIds: ["workflow_eval_runtime-session-release-communication"],
      runtimeSessionCommunicationSessionIds: ["release-runtime-session"],
      runtimeSessionAdapterLineageReadyEvals: 1,
      runtimeSessionAdapterLineageFamilies: 1,
      unresolvedRuntimeSessionAdapterChildRefs: 0
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Runtime-session communication: 1 evals, 1 passed, 0 failed");
  });

  it("routes failed runtime-session communication evals into Team Protocol remediation", () => {
    const workflowEval: WorkflowEvalSuiteResult = {
      id: "failed-runtime-session-release-communication",
      name: "Failed runtime session communication eval",
      workflowId: "runtime-session-communication-release-session",
      passed: false,
      score: 0.2,
      passedCases: 0,
      failedCases: 1,
      caseResults: [],
      metadata: {
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "release-runtime-session-failed",
        profileId: "release-runtime-session-profile",
        traceIds: ["trace_release_runtime_session_failed"],
        adapterLineageReady: false,
        adapterLineage: {
          lineageFamilyCount: 1,
          lineageEdgeCount: 1,
          unresolvedChildInvocationRefs: ["runtime_invocation_missing_child"]
        }
      }
    };
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "runtime-session-communication-remediation",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: false,
        requireWorkflowEvalPass: false,
        requireWorkflowCommunicationProfileEvidence: true,
        requireWorkflowCommunicationPolicyEvidence: true,
        requireSimulationPass: false,
        requireManualApproval: false,
        allowWarnings: false
      },
      workflowEvalResults: [workflowEval],
      workflowCommunicationAdaptation,
      workflowCommunicationPolicies: [workflowCommunicationPolicy]
    }, {
      createdAt: "2026-05-23T00:00:04.100Z"
    });
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:04.200Z" });

    expect(scorecard.teamProtocol).toMatchObject({
      status: "failed",
      ready: false,
      profileReady: true,
      policyReady: true,
      topologyReady: true,
      runtimeSessionCommunicationReady: false,
      runtimeSessionCommunicationEvals: 1,
      passedRuntimeSessionCommunicationEvals: 0,
      failedRuntimeSessionCommunicationEvals: 1,
      runtimeSessionCommunicationEvidenceIds: ["workflow_eval_failed-runtime-session-release-communication"],
      failedRuntimeSessionCommunicationEvidenceIds: ["workflow_eval_failed-runtime-session-release-communication"],
      runtimeSessionCommunicationSessionIds: ["release-runtime-session-failed"],
      failedRuntimeSessionAdapterLineageEvals: 1,
      runtimeSessionAdapterLineageFamilies: 1,
      unresolvedRuntimeSessionAdapterChildRefs: 1,
      recommendationCount: 1,
      nextAction: "review_runtime_session_communication",
      recommendations: [
        expect.objectContaining({
          action: "review_runtime_session_communication",
          priority: "critical",
          evidenceIds: ["workflow_eval_failed-runtime-session-release-communication"]
        })
      ]
    });

    const remediationPlan = createAgentReleaseTeamProtocolRemediationPlan(scorecard, { generatedAt: "2026-05-23T00:00:04.300Z" });
    expect(remediationPlan).toMatchObject({
      releaseId: release.id,
      ready: false,
      nextAction: "review_runtime_session_communication",
      actions: [
        expect.objectContaining({
          action: "review_runtime_session_communication",
          priority: "critical",
          status: "blocked",
          evidenceIds: ["workflow_eval_failed-runtime-session-release-communication"],
          commands: expect.arrayContaining([
            "omega runtime-session communication-eval release-runtime-session-failed --server http://127.0.0.1:8787 --adapt --check --json",
            "omega release create --runtime-session-communication-eval runtime-session.communication.json --json"
          ])
        })
      ]
    });
    expect(summarizeAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toMatchObject({
      ready: false,
      actions: 1,
      blockedActions: 1,
      criticalActions: 1
    });
    expect(formatAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toContain("review_runtime_session_communication");
  });

  it("pins Terminal-Bench evidence into release gates and scorecards", () => {
    const benchmarkPolicy = {
      id: "benchmark-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: false,
      requireBenchmarkEvidence: true,
      requireBenchmarkGatePass: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: benchmarkPolicy,
      evalResults: [evalResult, terminalBenchEvalResult()]
    }, {
      createdAt: "2026-05-23T00:00:04.100Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark",
        kind: "benchmark",
        required: true,
        status: "passed",
        evidenceIds: ["eval_terminal_bench_official_omega_smoke"],
        metadata: expect.objectContaining({
          gates: 1,
          passed: 1,
          failed: 0,
          totalTrials: 50,
          resolvedTrials: 46,
          unresolvedTrials: 4,
          bestAccuracy: 0.92,
          releaseRecommendedGates: 1,
          datasets: ["terminal-bench==2.0"]
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:04.200Z" });
    expect(scorecard).toMatchObject({
      readiness: "promotable",
      benchmark: expect.objectContaining({
        gates: 1,
        passed: 1,
        failed: 0,
        totalTrials: 50,
        resolvedTrials: 46,
        unresolvedTrials: 4,
        bestAccuracy: 0.92,
        releaseRecommendedGates: 1,
        datasets: ["terminal-bench==2.0"],
        ready: true
      })
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "benchmark", status: "passed", score: 100 })
    ]));
    expect(summarizeAgentReleaseScorecard(scorecard)).toMatchObject({
      benchmark: expect.objectContaining({
        gates: 1,
        bestAccuracy: 0.92
      })
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Benchmark: 1 Terminal-Bench gate, 0 failed");
  });

  it("pins self-improvement benchmark evidence into release gates and keeps it out of ordinary eval scoring", () => {
    const benchmarkPolicy = {
      id: "self-improvement-benchmark-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: false,
      requireBenchmarkEvidence: true,
      requireBenchmarkGatePass: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: benchmarkPolicy,
      evalResults: [evalResult, selfImprovementBenchmarkEvalResult()]
    }, {
      createdAt: "2026-06-01T08:00:00.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "eval", required: true, status: "passed" }),
      expect.objectContaining({
        id: "benchmark",
        kind: "benchmark",
        required: true,
        status: "passed",
        evidenceIds: ["eval_self_improvement_benchmark_gate"],
        metadata: expect.objectContaining({
          primaryLabel: "self-improvement benchmark",
          families: ["self-improvement-benchmark"],
          gates: 1,
          passed: 1,
          failed: 0,
          totalTrials: 2,
          resolvedTrials: 2,
          bestScore: 1,
          taskIds: ["lawbench-smoke"],
          ready: true
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-06-01T08:00:01.000Z" });
    expect(scorecard.evals).toMatchObject({
      suites: 1,
      passed: 1,
      failed: 0
    });
    expect(scorecard.benchmark).toMatchObject({
      gates: 1,
      primaryLabel: "self-improvement benchmark",
      families: ["self-improvement-benchmark"],
      taskIds: ["lawbench-smoke"],
      bestScore: 1,
      ready: true
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Benchmark: 1 self-improvement benchmark gate, 0 failed");
  });

  it("pins tau-bench evidence into aggregate benchmark release gates", () => {
    const benchmarkPolicy = {
      id: "tau-bench-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: false,
      requireBenchmarkEvidence: true,
      requireBenchmarkGatePass: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: benchmarkPolicy,
      evalResults: [evalResult, tauBenchEvalResult()]
    }, {
      createdAt: "2026-06-04T00:00:00.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark",
        kind: "benchmark",
        required: true,
        status: "passed",
        evidenceIds: ["eval_tau_bench_reference_gate"],
        metadata: expect.objectContaining({
          primaryLabel: "tau-bench",
          families: ["tau-bench"],
          gates: 1,
          passed: 1,
          failed: 0,
          totalTrials: 120,
          resolvedTrials: 84,
          unresolvedTrials: 36,
          datasets: ["tau-bench==1746a25"],
          ready: true
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-06-04T00:00:01.000Z" });
    expect(scorecard.benchmark).toMatchObject({
      gates: 1,
      primaryLabel: "tau-bench",
      families: ["tau-bench"],
      datasets: ["tau-bench==1746a25"],
      ready: true
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Benchmark: 1 tau-bench gate, 0 failed");
  });

  it("pins portable common layer conformance into release gates and scorecards", () => {
    const wireContract = createOmegaWireContract({
      id: "release-portable-wire",
      primitiveKinds: ["agent_message", "agent_task", "proof_receipt"],
      requiredCapabilities: ["agent_message", "agent_task", "streaming", "proof_receipt"],
      requiredModalities: ["text", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:agent-message"]
    });
    const continuous = createOmegaTransportBinding({
      id: "release-room-binding",
      family: "continuous_duplex",
      transportProtocol: "webrtc",
      capabilities: ["agent_message", "agent_task", "streaming", "proof_receipt", "duplex"],
      modalities: ["text", "audio", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:room-binding"]
    });
    const discrete = createOmegaTransportBinding({
      id: "release-worker-binding",
      family: "discrete_invocation",
      transportProtocol: "openapi",
      capabilities: ["agent_message", "agent_task", "streaming", "proof_receipt"],
      modalities: ["text", "event"],
      supportedEncodings: ["json"],
      evidenceRefs: ["receipt:worker-binding"]
    });
    const matrix = createOmegaPortableConformanceMatrix({
      wireContract,
      transportBindings: [continuous, discrete],
      codecs: [createOmegaEncodingCodecDescriptor({ id: "canonical-json", encoding: "json" })],
      generatedAt: "2026-06-05T00:00:00.000Z"
    });
    const receipt = createOmegaPortableConformanceProofReceipt({
      matrix,
      transportBindings: [continuous, discrete],
      releaseId: "portable-release",
      requiredFamilies: ["continuous_duplex", "discrete_invocation"],
      requireCrossFamily: true,
      requiredEvidenceRefs: ["schema:agent-message"],
      generatedAt: "2026-06-05T00:00:01.000Z"
    });
    const evidence = agentReleasePortableConformanceEvidenceFromProofReceipt(receipt);

    expect(evidence).toMatchObject({
      id: `portable_conformance_portable-release_${matrix.id}`,
      kind: "portable_conformance",
      status: "passed",
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        matrixId: matrix.id,
        wireContractId: "release-portable-wire",
        requiredCells: 2,
        passedCells: 2,
        failedCells: 0,
        families: ["continuous_duplex", "discrete_invocation"],
        releaseBound: true,
        failedChecks: 0
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "portable-conformance-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireWorkflowEvalPass: false,
        requirePortableConformanceEvidence: true,
        requirePortableConformanceReady: true,
        requireManualApproval: false,
        allowWarnings: false
      },
      portableConformanceEvidence: [evidence]
    }, {
      createdAt: "2026-06-05T00:00:02.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "portable_conformance",
        kind: "portable_conformance",
        required: true,
        status: "passed",
        evidenceIds: [evidence.id],
        metadata: expect.objectContaining({
          receipts: 1,
          requiredCells: 2,
          passedCells: 2,
          failedCells: 0,
          families: ["continuous_duplex", "discrete_invocation"],
          ready: true
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-06-05T00:00:03.000Z" });
    expect(scorecard.portableConformance).toMatchObject({
      receipts: 1,
      matrices: 1,
      wireContracts: 1,
      requiredCells: 2,
      passedCells: 2,
      failedCells: 0,
      ready: true
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "portable_conformance", status: "passed", score: 100 })
    ]));
    expect(summarizeAgentReleaseScorecard(scorecard)).toMatchObject({
      portableConformance: expect.objectContaining({ receipts: 1, ready: true })
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Portable conformance: 1 receipt, 2/2 cells passed");
  });

  it("imports portable trace equality receipts as release conformance evidence", () => {
    const continuous = createOmegaTransportBinding({
      id: "release-trace-room",
      family: "continuous_duplex",
      transportProtocol: "webrtc",
      capabilities: ["agent_message"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const discrete = createOmegaTransportBinding({
      id: "release-trace-http",
      family: "discrete_invocation",
      transportProtocol: "http",
      capabilities: ["agent_message"],
      modalities: ["text"],
      supportedEncodings: ["json"]
    });
    const baseTrace = {
      id: "room-trace",
      endpoints: [],
      events: [{
        id: "room-event",
        kind: "agent.message.sent",
        timestamp: "2026-06-05T00:00:00.000Z",
        message: {
          id: "room-message",
          from: { id: "user-room", kind: "human", agentId: "user", name: "User" },
          to: { id: "agent-room", kind: "agent", agentId: "agent", name: "Agent" },
          intent: "request",
          content: "Create a rollback-safe release plan.",
          timestamp: "2026-06-05T00:00:00.000Z",
          metadata: { protocol: "omega.realtime" }
        },
        metadata: { protocol: "omega.realtime" }
      }],
      startedAt: "2026-06-05T00:00:00.000Z",
      metadata: { transportBindingId: "release-trace-room" }
    } as const;
    const httpTrace = {
      ...baseTrace,
      id: "http-trace",
      events: [{
        ...baseTrace.events[0],
        id: "http-event",
        timestamp: "2026-06-05T00:01:00.000Z",
        message: {
          ...baseTrace.events[0].message,
          id: "http-message",
          from: { id: "user-http", kind: "human", agentId: "user", name: "User" },
          to: { id: "agent-http", kind: "agent", agentId: "agent", name: "Agent" },
          timestamp: "2026-06-05T00:01:00.000Z",
          metadata: { protocol: "http" }
        },
        metadata: { protocol: "http" }
      }],
      startedAt: "2026-06-05T00:01:00.000Z",
      metadata: { transportBindingId: "release-trace-http" }
    } as const;
    const receipt = createOmegaPortableTraceEqualityProofReceipt({
      releaseId: "portable-trace-release",
      cases: [
        { id: "room", transportBinding: continuous, trace: baseTrace },
        { id: "http", transportBinding: discrete, trace: httpTrace }
      ],
      generatedAt: "2026-06-05T00:02:00.000Z"
    });
    const evidence = agentReleasePortableConformanceEvidenceFromProofReceipt(receipt);

    expect(evidence).toMatchObject({
      kind: "portable_conformance",
      status: "passed",
      passed: true,
      metadata: expect.objectContaining({
        receiptKind: "portable_trace_equality",
        semanticTraceEqual: true,
        traceCases: 2,
        transportFamilies: 2,
        releaseBound: true
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "portable-trace-release-policy",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requirePortableConformanceEvidence: true,
        requirePortableConformanceReady: true,
        allowWarnings: false
      },
      portableConformanceEvidence: [evidence]
    });
    const scorecard = createAgentReleaseScorecard(release);

    expect(release.status).toBe("ready");
    expect(scorecard.portableConformance).toMatchObject({
      receipts: 1,
      traceEqualityReceipts: 1,
      semanticTraceEqual: 1,
      traceCases: 2,
      ready: true
    });
  });

  it("pins realtime provider conformance into release gates and scorecards", () => {
    const realtimePolicy = {
      id: "realtime-provider-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: false,
      requireWorkflowEvalPass: false,
      requireRealtimeProviderEvidence: true,
      requireRealtimeProviderReady: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: realtimePolicy,
      realtimeProviderConformanceEvidence: [
        {
          id: "realtime_provider_conformance_omega_web_provider",
          kind: "realtime_provider_conformance",
          status: "passed",
          passed: true,
          score: 1,
          fingerprint: "realtime-provider-conformance-fingerprint",
          summary: "Omega web realtime provider passed conformance.",
          metadata: {
            adapterId: "omega-web-provider",
            providerId: "omega-web-provider",
            package: "@omega/realtime-web-provider",
            protocols: ["webrtc", "data-channel"],
            runtimes: ["browser", "server"],
            capabilities: ["audio", "video", "data", "interruptionSignals"],
            gates: 9,
            passedGates: 9,
            failedGates: 0,
            warningGates: 0,
            skippedGates: 0,
            mediaSources: 2,
            statsPollers: 1,
            interruptSinks: 1,
            statsSamples: 2
          }
        }
      ]
    }, {
      createdAt: "2026-05-31T00:00:05.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "realtime_provider",
        kind: "realtime_provider",
        required: true,
        status: "passed",
        evidenceIds: ["realtime_provider_conformance_omega_web_provider"],
        metadata: expect.objectContaining({
          reports: 1,
          providers: 1,
          failed: 0,
          failedGates: 0,
          statsSamples: 2,
          protocols: ["webrtc", "data-channel"]
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-31T00:00:06.000Z" });
    expect(scorecard.realtimeProvider).toMatchObject({
      reports: 1,
      providers: 1,
      providerIds: ["omega-web-provider"],
      passed: 1,
      failed: 0,
      gates: 9,
      statsSamples: 2,
      ready: true
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "realtime_provider", status: "passed", score: 100 })
    ]));
    expect(summarizeAgentReleaseScorecard(scorecard)).toMatchObject({
      realtimeProvider: expect.objectContaining({ reports: 1, ready: true })
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Realtime providers: 1 provider, 1 passed, 0 failed");

    const regressed = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: realtimePolicy,
      realtimeProviderConformanceEvidence: [
        {
          id: "realtime_provider_conformance_omega_web_provider_failed",
          kind: "realtime_provider_conformance",
          status: "failed",
          passed: false,
          score: 0.6,
          summary: "Omega web realtime provider failed interrupt propagation.",
          metadata: {
            adapterId: "omega-web-provider",
            providerId: "omega-web-provider",
            package: "@omega/realtime-web-provider",
            protocols: ["webrtc", "data-channel"],
            runtimes: ["browser", "server"],
            capabilities: ["audio", "video", "data", "interruptionSignals"],
            gates: 9,
            passedGates: 7,
            failedGates: 1,
            warningGates: 1,
            skippedGates: 0,
            mediaSources: 2,
            statsPollers: 1,
            interruptSinks: 0,
            statsSamples: 0
          }
        }
      ]
    }, {
      createdAt: "2026-05-31T00:00:07.000Z"
    });
    const comparison = compareAgentReleaseRecords(release, regressed, { generatedAt: "2026-05-31T00:00:08.000Z" });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "realtime_provider", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([release, regressed], {
      generatedAt: "2026-05-31T00:00:09.000Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "realtime_provider_regression",
        severity: "critical",
        releaseId: regressed.id,
        changeIds: expect.arrayContaining(["realtime_provider.failed", "realtime_provider.failedGates"])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      realtimeProviderAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-31T00:00:10.000Z",
      sinks: [{ id: "realtime-provider-review", kind: "team_chat", minSeverity: "warning", alertKinds: ["realtime_provider_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        sinkId: "realtime-provider-review",
        alertKind: "realtime_provider_regression",
        releaseId: regressed.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      realtimeProviderDeliveries: 1
    });
  });

  // W-051: one failed evidence record that carries one failed gate was summed and reported as
  // "2 ... provider conformance failures". The two counts measure different things, so the
  // summary names each one.
  it.each([
    { gateId: "realtime_provider", label: "Realtime", kind: "realtime_provider_conformance", input: "realtimeProviderConformanceEvidence", readyFlag: "requireRealtimeProviderReady", evidenceFlag: "requireRealtimeProviderEvidence" },
    { gateId: "robotics_provider", label: "Robotics", kind: "robotics_provider_conformance", input: "roboticsProviderConformanceEvidence", readyFlag: "requireRoboticsProviderReady", evidenceFlag: "requireRoboticsProviderEvidence" },
    { gateId: "workflow_runtime_provider", label: "Workflow runtime", kind: "workflow_runtime_provider_conformance", input: "workflowRuntimeProviderConformanceEvidence", readyFlag: "requireWorkflowRuntimeProviderReady", evidenceFlag: "requireWorkflowRuntimeProviderEvidence" }
  ])("$gateId gate reports failed records and failed gates apart instead of summing them", ({ gateId, label, kind, input, readyFlag, evidenceFlag }) => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: `${gateId}-count-release`,
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireWorkflowEvalPass: false,
        requireSimulationPass: false,
        requireManualApproval: false,
        allowWarnings: false,
        [evidenceFlag]: true,
        [readyFlag]: true
      },
      [input]: [
        {
          id: `${kind}_one_failed`,
          kind,
          status: "failed",
          passed: false,
          score: 0.6,
          summary: "One provider failed one conformance gate.",
          metadata: { providerId: "provider-a", gates: 9, passedGates: 8, failedGates: 1, warningGates: 0, skippedGates: 0 }
        }
      ]
    }, {
      createdAt: "2026-05-31T00:00:11.000Z"
    });
    const conformance = release.gates.find((item) => item.id === gateId);
    expect(conformance).toMatchObject({ status: "failed", metadata: expect.objectContaining({ failed: 1, failedGates: 1 }) });
    expect(conformance?.summary).toBe(
      `${label} provider conformance failed: 1 failed evidence record and 1 failed gate across 1 provider evidence record.`
    );
    expect(conformance?.summary).not.toMatch(/\b2\b/);
  });

  it("imports realtime provider proof receipts as release conformance evidence", () => {
    const evidence = agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      generatedAt: "2026-05-31T00:03:00.000Z",
      surface: "realtime-provider-kit",
      subject: {
        kind: "realtime_provider_conformance",
        id: "realtime-web-provider",
        ref: "realtime_provider_conformance_web_runtime",
        metadata: {
          providerId: "omega-web-provider"
        }
      },
      checks: [
        {
          id: "interrupt_sink_bound",
          status: "passed",
          assertions: ["Realtime provider can propagate an interrupt to a bound sink."],
          summary: "Interrupt sink evidence"
        }
      ],
      metrics: {
        adapterId: "omega-web-provider",
        providerId: "omega-web-provider",
        package: "@omega/realtime-web-provider",
        protocols: ["webrtc", "data-channel"],
        runtimes: ["browser", "server"],
        capabilities: ["audio", "video", "data-channel", "interrupts", "transport-stats"],
        gates: 9,
        passedGates: 9,
        failedGates: 0,
        warningGates: 0,
        skippedGates: 0,
        mediaSources: 2,
        statsPollers: 1,
        interruptSinks: 1,
        statsSamples: 3
      }
    });

    expect(evidence).toMatchObject({
      id: "realtime_provider_conformance_web_runtime",
      kind: "realtime_provider_conformance",
      status: "passed",
      passed: true,
      score: 1,
      uri: "omega://proof-receipts/realtime-web-provider",
      metadata: expect.objectContaining({
        adapterId: "omega-web-provider",
        providerId: "omega-web-provider",
        proofReceiptProtocol: "omega-evidence-proof/v0",
        proofReceiptSurface: "realtime-provider-kit",
        statsSamples: 3,
        interruptSinks: 1,
        checkCount: 1
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "realtime-provider-proof-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireRealtimeProviderEvidence: true,
        requireRealtimeProviderReady: true,
        allowWarnings: false
      },
      realtimeProviderConformanceEvidence: [evidence]
    });
    const scorecard = createAgentReleaseScorecard(release);
    expect(release.status).toBe("ready");
    expect(scorecard.realtimeProvider).toMatchObject({
      reports: 1,
      passed: 1,
      statsSamples: 3,
      interruptSinks: 1,
      ready: true
    });
  });

  it("pins robotics provider conformance into release gates and scorecards", () => {
    const roboticsPolicy = {
      id: "robotics-provider-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: false,
      requireWorkflowEvalPass: false,
      requireRoboticsProviderEvidence: true,
      requireRoboticsProviderReady: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: roboticsPolicy,
      roboticsProviderConformanceEvidence: [
        {
          id: "robotics_provider_conformance_warehouse_arm",
          kind: "robotics_provider_conformance",
          status: "passed",
          passed: true,
          score: 1,
          fingerprint: "robotics-provider-conformance-fingerprint",
          summary: "Warehouse arm ROS2 provider passed conformance.",
          metadata: {
            adapterId: "warehouse-arm-ros2",
            providerId: "ros2",
            robotId: "warehouse-arm-1",
            package: "@omega/robotics-ros2-provider",
            adapterFamily: "ros2",
            protocols: ["ros2", "dds"],
            transportFamily: "continuous_duplex",
            transportProtocol: "ros2",
            gates: 12,
            passedGates: 12,
            failedGates: 0,
            warningGates: 0,
            skippedGates: 0,
            smokeResults: 4,
            sensorProbes: 1,
            serviceProbes: 1,
            actionProbes: 1,
            emergencyStopProbes: 1
          }
        }
      ]
    }, {
      createdAt: "2026-05-31T00:04:05.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "robotics_provider",
        kind: "robotics_provider",
        required: true,
        status: "passed",
        evidenceIds: ["robotics_provider_conformance_warehouse_arm"],
        metadata: expect.objectContaining({
          reports: 1,
          providers: 1,
          failed: 0,
          failedGates: 0,
          smokeResults: 4,
          emergencyStopProbes: 1,
          transportProtocols: ["ros2", "dds"]
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-31T00:04:06.000Z" });
    expect(scorecard.roboticsProvider).toMatchObject({
      reports: 1,
      providers: 1,
      providerIds: ["ros2"],
      robotIds: ["warehouse-arm-1"],
      passed: 1,
      failed: 0,
      gates: 12,
      smokeResults: 4,
      emergencyStopProbes: 1,
      ready: true
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "robotics_provider", status: "passed", score: 100 })
    ]));
    expect(summarizeAgentReleaseScorecard(scorecard)).toMatchObject({
      roboticsProvider: expect.objectContaining({ reports: 1, ready: true })
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Robotics providers: 1 provider, 1 passed, 0 failed");

    const regressed = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: roboticsPolicy,
      roboticsProviderConformanceEvidence: [
        {
          id: "robotics_provider_conformance_warehouse_arm_failed",
          kind: "robotics_provider_conformance",
          status: "failed",
          passed: false,
          score: 0.45,
          summary: "Warehouse arm ROS2 provider failed emergency-stop conformance.",
          metadata: {
            adapterId: "warehouse-arm-ros2",
            providerId: "ros2",
            robotId: "warehouse-arm-1",
            package: "@omega/robotics-ros2-provider",
            adapterFamily: "ros2",
            protocols: ["ros2", "dds"],
            transportFamily: "continuous_duplex",
            transportProtocol: "ros2",
            gates: 12,
            passedGates: 9,
            failedGates: 2,
            warningGates: 1,
            skippedGates: 0,
            smokeResults: 3,
            sensorProbes: 1,
            serviceProbes: 1,
            actionProbes: 1,
            emergencyStopProbes: 0
          }
        }
      ]
    }, {
      createdAt: "2026-05-31T00:04:07.000Z"
    });
    const comparison = compareAgentReleaseRecords(release, regressed, { generatedAt: "2026-05-31T00:04:08.000Z" });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "robotics_provider", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([release, regressed], {
      generatedAt: "2026-05-31T00:04:09.000Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "robotics_provider_regression",
        severity: "critical",
        releaseId: regressed.id,
        changeIds: expect.arrayContaining(["robotics_provider.failed", "robotics_provider.failedGates"])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      roboticsProviderAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-31T00:04:10.000Z",
      sinks: [{ id: "robotics-provider-review", kind: "team_chat", minSeverity: "warning", alertKinds: ["robotics_provider_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        sinkId: "robotics-provider-review",
        alertKind: "robotics_provider_regression",
        releaseId: regressed.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      roboticsProviderDeliveries: 1
    });
  });

  it("imports robotics provider proof receipts as release conformance evidence", () => {
    const evidence = agentReleaseRoboticsProviderConformanceEvidenceFromProofReceipt({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      generatedAt: "2026-05-31T00:05:00.000Z",
      surface: "robotics-adapter-conformance",
      subject: {
        kind: "robotics_provider_conformance",
        id: "warehouse-arm-ros2",
        ref: "robotics_provider_conformance_warehouse_arm",
        metadata: {
          providerId: "ros2",
          robotId: "warehouse-arm-1"
        }
      },
      checks: [
        {
          id: "emergency_stop_probe",
          status: "passed",
          assertions: ["Robotics provider can execute an emergency-stop probe."],
          summary: "Emergency-stop probe evidence"
        }
      ],
      metrics: {
        adapterId: "warehouse-arm-ros2",
        providerId: "ros2",
        robotId: "warehouse-arm-1",
        package: "@omega/robotics-ros2-provider",
        adapterFamily: "ros2",
        protocols: ["ros2", "dds"],
        gates: 12,
        passedGates: 12,
        failedGates: 0,
        warningGates: 0,
        skippedGates: 0,
        smokeResults: 4,
        sensorProbes: 1,
        serviceProbes: 1,
        actionProbes: 1,
        emergencyStopProbes: 1,
        transportFamily: "continuous_duplex",
        transportProtocol: "ros2"
      }
    });

    expect(evidence).toMatchObject({
      id: "robotics_provider_conformance_warehouse_arm",
      kind: "robotics_provider_conformance",
      status: "passed",
      passed: true,
      score: 1,
      uri: "omega://proof-receipts/warehouse-arm-ros2",
      metadata: expect.objectContaining({
        adapterId: "warehouse-arm-ros2",
        providerId: "ros2",
        robotId: "warehouse-arm-1",
        proofReceiptProtocol: "omega-evidence-proof/v0",
        proofReceiptSurface: "robotics-adapter-conformance",
        smokeResults: 4,
        emergencyStopProbes: 1,
        checkCount: 1
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "robotics-provider-proof-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireRoboticsProviderEvidence: true,
        requireRoboticsProviderReady: true,
        allowWarnings: false
      },
      roboticsProviderConformanceEvidence: [evidence]
    });
    const scorecard = createAgentReleaseScorecard(release);
    expect(release.status).toBe("ready");
    expect(scorecard.roboticsProvider).toMatchObject({
      reports: 1,
      passed: 1,
      smokeResults: 4,
      emergencyStopProbes: 1,
      ready: true
    });
  });

  it("pins model provider smoke evidence into release gates and scorecards", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "model-provider-smoke-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireModelProviderSmokeEvidence: true,
        requireModelProviderSmokeReady: true,
        allowWarnings: false
      },
      modelProviderSmokeEvidence: [
        {
          id: "model_provider_smoke_gateway",
          kind: "model_provider_smoke",
          status: "passed",
          passed: true,
          score: 1,
          fingerprint: "model-provider-smoke-fingerprint",
          summary: "Gateway model provider smoke passed.",
          metadata: {
            providerId: "gateway",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-mini",
            credentialRef: "OMEGA_MODEL_API_KEY",
            live: true,
            durationMs: 1200,
            responseContentLength: 19,
            checkCount: 4,
            failedChecks: 0,
            warningChecks: 0,
            skippedChecks: 0
          }
        }
      ]
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_provider",
        kind: "model_provider",
        required: true,
        status: "passed",
        evidenceIds: ["model_provider_smoke_gateway"],
        metadata: expect.objectContaining({
          smokes: 1,
          providers: 1,
          providerIds: ["gateway"],
          providerModels: ["frontier-mini"],
          live: 1,
          livePassed: 1,
          failed: 0,
          ready: true
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-31T00:04:00.000Z" });
    expect(scorecard.modelProvider).toMatchObject({
      smokes: 1,
      providers: 1,
      providerIds: ["gateway"],
      providerKinds: ["chat-completions-compatible"],
      providerModels: ["frontier-mini"],
      credentialRefs: ["OMEGA_MODEL_API_KEY"],
      passed: 1,
      failed: 0,
      live: 1,
      livePassed: 1,
      ready: true
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "model_provider", status: "passed", score: 100 })
    ]));
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Model providers: 1 provider, 1 smoke passed, 0 failed, live 1/1");
  });

  it("imports model provider smoke proof receipts as release evidence", () => {
    const evidence = agentReleaseModelProviderSmokeEvidenceFromProofReceipt({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      generatedAt: "2026-05-31T00:04:30.000Z",
      surface: "model-provider-smoke",
      subject: {
        kind: "model_provider_smoke",
        id: "gateway.smoke",
        ref: "model_provider_smoke_gateway_live",
        metadata: {
          providerId: "gateway",
          providerKind: "chat-completions-compatible",
          providerModel: "frontier-mini",
          live: true
        }
      },
      checks: [
        {
          id: "model_provider_generate_completed",
          status: "passed",
          assertions: ["Provider gateway returned from generate()."]
        },
        {
          id: "model_provider_secret_posture",
          status: "passed",
          assertions: ["The smoke check names credential reference OMEGA_MODEL_API_KEY."],
          metadata: {
            credentialRef: "OMEGA_MODEL_API_KEY",
            live: true
          }
        }
      ],
      metrics: {
        durationMs: 1506,
        responseContentLength: 19,
        responsePreview: "omega live smoke ok",
        toolCallCount: 0,
        challengeBound: true,
        challengePassed: true,
        challengeId: "mpsc_gateway_live"
      },
      metadata: {
        providerId: "gateway",
        providerKind: "chat-completions-compatible",
        providerModel: "frontier-mini",
        credentialRef: "OMEGA_MODEL_API_KEY",
        live: true
      }
    });

    expect(evidence).toMatchObject({
      id: "model_provider_smoke_gateway_live",
      kind: "model_provider_smoke",
      status: "passed",
      passed: true,
      score: 1,
      uri: "omega://proof-receipts/gateway.smoke",
      metadata: expect.objectContaining({
        providerId: "gateway",
        providerKind: "chat-completions-compatible",
        providerModel: "frontier-mini",
        credentialRef: "OMEGA_MODEL_API_KEY",
        live: true,
        challengeBound: true,
        challengePassed: true,
        challengeId: "mpsc_gateway_live",
        proofReceiptProtocol: "omega-evidence-proof/v0",
        proofReceiptSurface: "model-provider-smoke",
        durationMs: 1506,
        responseContentLength: 19,
        checkCount: 2,
        failedChecks: 0
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "model-provider-proof-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireModelProviderSmokeEvidence: true,
        requireModelProviderSmokeReady: true,
        allowWarnings: false
      },
      modelProviderSmokeEvidence: [evidence]
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_provider",
        status: "passed",
        required: true,
        evidenceIds: ["model_provider_smoke_gateway_live"]
      })
    ]));
  });

  it("pins delegated-work replay comparison evidence into release gates and scorecards", () => {
    const passedComparison: SubagentSessionReplayComparison = {
      protocol: "omega-subagent-session-replay-comparison/v0",
      id: "subagent_replay_comparison_baseline_candidate",
      generatedAt: "2026-06-01T05:00:00.000Z",
      baseline: {
        replayId: "subagent_replay_baseline",
        sessionId: "subagent_session_baseline",
        status: "succeeded",
        profileId: "reviewer",
        runtime: "review-agent",
        generatedAt: "2026-06-01T04:55:00.000Z"
      },
      candidate: {
        replayId: "subagent_replay_candidate",
        sessionId: "subagent_session_candidate",
        status: "succeeded",
        profileId: "reviewer",
        runtime: "review-agent",
        generatedAt: "2026-06-01T04:59:00.000Z"
      },
      passed: true,
      regressed: false,
      improved: true,
      score: 1,
      summary: "Candidate preserved delegated-work quality.",
      metrics: {
        baselineCriticalFindings: 0,
        candidateCriticalFindings: 0,
        criticalFindingDelta: 0,
        baselineWarningFindings: 1,
        candidateWarningFindings: 0,
        warningFindingDelta: -1,
        baselineDurationMs: 20000,
        candidateDurationMs: 15000,
        durationDeltaMs: -5000,
        baselineTranscriptBytes: 2048,
        candidateTranscriptBytes: 1800,
        transcriptByteDelta: -248,
        baselineTimelineEvents: 4,
        candidateTimelineEvents: 4,
        timelineEventDelta: 0
      },
      changes: [
        { kind: "budget", severity: "info", code: "duration_improved", summary: "Candidate completed faster." },
        { kind: "findings", severity: "info", code: "warning_findings_reduced", summary: "Candidate reduced warnings." }
      ]
    };
    const evidence = agentReleaseSubagentReplayComparisonToEvidence(passedComparison);
    expect(evidence).toMatchObject({
      id: "subagent_replay_comparison_subagent_session_baseline_subagent_session_candidate",
      kind: "subagent_replay_comparison",
      status: "passed",
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        protocol: "omega-subagent-session-replay-comparison/v0",
        comparisonId: "subagent_replay_comparison_baseline_candidate",
        baselineSessionId: "subagent_session_baseline",
        candidateSessionId: "subagent_session_candidate",
        profileId: "reviewer",
        changes: 2,
        criticalChanges: 0,
        warningChanges: 0,
        durationDeltaMs: -5000
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "delegated-work-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireSubagentReplayComparisonEvidence: true,
        requireSubagentReplayComparisonNoRegression: true,
        allowWarnings: false
      },
      subagentReplayComparisons: [passedComparison]
    }, { createdAt: "2026-06-01T05:01:00.000Z" });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "delegated_work",
        kind: "delegated_work",
        required: true,
        status: "passed",
        evidenceIds: ["subagent_replay_comparison_subagent_session_baseline_subagent_session_candidate"],
        metadata: expect.objectContaining({
          comparisons: 1,
          passed: 1,
          regressed: 0,
          criticalChanges: 0,
          ready: true
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-06-01T05:02:00.000Z" });
    expect(scorecard.delegatedWork).toMatchObject({
      comparisons: 1,
      passed: 1,
      failed: 0,
      regressed: 0,
      improved: 1,
      averageDurationDeltaMs: -5000,
      averageScore: 1,
      ready: true
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Delegated work: 1 replay comparison, 1 passed, 0 regressed, critical changes 0");
  });

  it("pins delegated-work artifact receipts into release gates and scorecards", () => {
    const integrator = createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator" });
    const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
    const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer" });
    const plan = createAgentOrchestrationPlan({
      planId: "release-delegated-work-artifacts",
      objective: "Ship delegated work receipts.",
      createdAt: "2026-06-01T12:00:00.000Z",
      initiator: integrator,
      participants: [
        { endpoint: integrator, role: "integrator", required: true },
        { endpoint: worker, role: "owner", required: true },
        { endpoint: reviewer, role: "reviewer", required: true }
      ],
      workItems: [{
        id: "delegated-artifact-loop",
        title: "Delegated artifact loop",
        objective: "Produce reviewable delegated-work evidence.",
        ownerId: "agent:worker",
        reviewerId: "agent:reviewer",
        contextRefs: ["context:release"],
        expectedEvidence: ["proof:delegated-artifact-loop"]
      }]
    });
    const lease = createOmegaWorktreeLease({
      createdAt: "2026-06-01T12:01:00.000Z",
      status: "released",
      owner: worker,
      reviewer,
      mergeOwner: integrator,
      paths: ["packages/core/src/releases.ts"],
      rollbackRef: "rollback:delegated-artifact-loop"
    });
    const session = createDelegatedWorkSession({
      createdAt: "2026-06-01T12:02:00.000Z",
      updatedAt: "2026-06-01T12:04:00.000Z",
      status: "succeeded",
      plan,
      workItemId: "delegated-artifact-loop",
      worktreeLeases: [lease],
      proofReceiptRefs: ["proof:delegated-artifact-loop"],
      evidenceRefs: ["proof:delegated-artifact-loop"]
    });
    const review = createOmegaCodeReviewReceipt({
      reviewedAt: "2026-06-01T12:05:00.000Z",
      session,
      reviewer,
      commands: [{ cmd: "pnpm --filter @omega/core exec vitest run src/releases.test.ts", exitCode: 0 }]
    });
    const merge = createOmegaMergeReconciliationReceipt({
      reconciledAt: "2026-06-01T12:06:00.000Z",
      integrator,
      sessions: [session],
      reviews: [review],
      acceptedArtifactRefs: ["artifact:delegated-artifact-loop"],
      proofReceiptRefs: ["proof:delegated-artifact-loop"],
      rollbackRefs: ["rollback:delegated-artifact-loop"]
    });
    const rest = createOmegaRestCycleConsolidation({
      consolidatedAt: "2026-06-01T12:07:00.000Z",
      sessions: [session],
      reviews: [review],
      merges: [merge],
      archivedTranscriptRefs: ["archive:delegated-artifact-loop"],
      learningArtifactRefs: ["learning:delegated-artifact-loop"],
      memoryRefs: ["memory:delegated-artifact-loop"]
    });
    const releasePatchDiffBody = [
      "diff --git a/packages/core/src/releases.ts b/packages/core/src/releases.ts",
      "index 1111111..2222222 100644",
      "--- a/packages/core/src/releases.ts",
      "+++ b/packages/core/src/releases.ts",
      "@@ -1,2 +1,4 @@",
      " context",
      "-removed line",
      "+added one",
      "+added two",
      "+added three"
    ].join("\n");
    const acceptedPatch = createOmegaWorkerPatchCapture({
      captureId: "release-accepted-patch",
      createdAt: "2026-06-01T12:06:30.000Z",
      sessionId: session.sessionId,
      planId: plan.planId,
      workItemId: "delegated-artifact-loop",
      files: [{ path: "packages/core/src/releases.ts", changeKind: "modified", insertions: 3, deletions: 1 }],
      // Both captures carry the SAME diff body, so the comparison can verify
      // content equality rather than infer it from matching counts alone.
      diff: releasePatchDiffBody
    });
    const rollbackPatch = createOmegaWorkerPatchCapture({
      captureId: "release-rollback-patch",
      createdAt: "2026-06-01T12:06:45.000Z",
      sessionId: session.sessionId,
      planId: plan.planId,
      workItemId: "delegated-artifact-loop",
      files: [{ path: "packages/core/src/releases.ts", changeKind: "modified", insertions: 3, deletions: 1 }],
      diff: releasePatchDiffBody
    });
    const patchComparison = compareOmegaWorkerPatchCaptures(acceptedPatch, rollbackPatch, {
      comparisonId: "release-patch-comparison",
      createdAt: "2026-06-01T12:06:50.000Z",
      metadata: {
        planId: plan.planId,
        workItemId: "delegated-artifact-loop",
        sessionId: session.sessionId
      }
    });
    const patchPolicyEval = evaluateOmegaWorkerPatchPolicy(acceptedPatch, {
      evalId: "release-patch-policy-eval",
      evaluatedAt: "2026-06-01T12:06:55.000Z",
      metadata: {
        planId: plan.planId,
        workItemId: "delegated-artifact-loop",
        sessionId: session.sessionId
      }
    });
    const handoffScopeEval = evaluateOmegaWorktreeScopeHandoff({
      evalId: "release-handoff-scope-eval",
      evaluatedAt: "2026-06-01T12:06:58.000Z",
      patchCapture: acceptedPatch,
      writeScope: ["packages/core/src/releases.ts"],
      forbiddenScope: [".omega/**", "packages/bench/**"]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "delegated-work-rest-record",
      artifact: rest,
      source: "release-test",
      tags: ["ship"]
    });
    const patchComparisonRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "delegated-work-patch-comparison-record",
      artifact: patchComparison,
      source: "release-test",
      tags: ["rollback"]
    });
    const patchPolicyEvalRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "delegated-work-patch-policy-eval-record",
      artifact: patchPolicyEval,
      source: "release-test",
      tags: ["patch-risk"]
    });
    const handoffScopeEvalRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "delegated-work-handoff-scope-eval-record",
      artifact: handoffScopeEval,
      source: "release-test",
      tags: ["scope-gate"]
    });
    const recoveryExecutionRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "delegated-work-recovery-execution-record",
      artifact: {
        protocol: "omega-worker-recovery-execution/v0",
        executionId: "release-worker-recovery-execution",
        fingerprint: "release-worker-recovery-execution-fingerprint",
        at: "2026-06-01T10:35:00.000Z",
        planId: "release-worker-recovery-plan",
        planFingerprint: "release-worker-recovery-plan-fingerprint",
        counts: {
          resumed: 1,
          restarted: 1,
          needsInput: 0,
          terminal: 0,
          transitionsApplied: 2,
          redelivered: 1,
          alreadyRedelivered: 0,
          missing: 0
        },
        redeliveries: [{
          deliveryId: "release-worker-delivery",
          outcome: "redelivered",
          redeliveryId: "release-worker-redelivery",
          reason: "re-delivered orphaned work"
        }],
        sessionOutcomes: [{
          sessionId: "release-worker-session",
          decision: "restart",
          applied: true
        }],
        reasons: ["applied recovery plan"]
      },
      source: "release-test",
      tags: ["recovery"]
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(record)).toMatchObject({
      id: "delegated_work_artifact_delegated-work-rest-record",
      kind: "delegated_work_artifact",
      passed: true,
      metadata: expect.objectContaining({
        recordId: "delegated-work-rest-record",
        artifactKind: "rest_cycle_consolidation"
      })
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(patchComparisonRecord)).toMatchObject({
      id: "delegated_work_artifact_delegated-work-patch-comparison-record",
      kind: "delegated_work_artifact",
      passed: true,
      metadata: expect.objectContaining({
        recordId: "delegated-work-patch-comparison-record",
        artifactKind: "worker_patch_comparison",
        status: "identical",
        divergentFiles: 0
      })
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(patchPolicyEvalRecord)).toMatchObject({
      id: "delegated_work_artifact_delegated-work-patch-policy-eval-record",
      kind: "delegated_work_artifact",
      passed: true,
      metadata: expect.objectContaining({
        recordId: "delegated-work-patch-policy-eval-record",
        artifactKind: "worker_patch_policy_eval",
        status: "passed",
        riskLevel: "low",
        findings: 0
      })
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(handoffScopeEvalRecord)).toMatchObject({
      id: "delegated_work_artifact_delegated-work-handoff-scope-eval-record",
      kind: "delegated_work_artifact",
      passed: true,
      metadata: expect.objectContaining({
        recordId: "delegated-work-handoff-scope-eval-record",
        artifactKind: "worktree_scope_handoff_eval",
        status: "passed",
        changedFiles: 1,
        findings: 0
      })
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(recoveryExecutionRecord)).toMatchObject({
      id: "delegated_work_artifact_delegated-work-recovery-execution-record",
      kind: "delegated_work_artifact",
      passed: true,
      metadata: expect.objectContaining({
        recordId: "delegated-work-recovery-execution-record",
        artifactKind: "worker_recovery_execution",
        status: "applied",
        planId: "release-worker-recovery-plan"
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "delegated-work-artifact-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: true,
        requireWorkflowEvalPass: false,
        requireDelegatedWorkEvidence: true,
        requireDelegatedWorkReady: true,
        requireSimulationPass: false,
        requireManualApproval: false,
        allowWarnings: false
      },
      evalResults: [evalResult],
      delegatedWorkArtifacts: [lease, session, review, merge, patchComparison, patchPolicyEval, handoffScopeEval],
      delegatedWorkArtifactRecords: [record, patchComparisonRecord, patchPolicyEvalRecord, handoffScopeEvalRecord]
    }, {
      createdAt: "2026-06-01T12:08:00.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "delegated_work",
        kind: "delegated_work",
        required: true,
        status: "passed",
        metadata: expect.objectContaining({
          artifacts: 11,
          passedArtifacts: 11,
          blockedArtifacts: 0,
          ready: true,
          artifactKinds: expect.arrayContaining([
            "worktree_lease",
            "worktree_scope_handoff_eval",
            "delegated_work_session",
            "code_review_receipt",
            "merge_reconciliation_receipt",
            "rest_cycle_consolidation",
            "worker_patch_comparison",
            "worker_patch_policy_eval"
          ])
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(release);
    expect(scorecard.delegatedWork).toMatchObject({
      artifacts: 11,
      passedArtifacts: 11,
      blockedArtifacts: 0,
      ready: true
    });
  });

  it("marks blocked worker patch policy evals as not ready delegated-work evidence", () => {
    const patch = createOmegaWorkerPatchCapture({
      captureId: "release-blocked-patch",
      createdAt: "2026-06-01T12:09:00.000Z",
      files: [{ path: ".env.production", changeKind: "modified", insertions: 1, deletions: 0 }]
    });
    const policyEval = evaluateOmegaWorkerPatchPolicy(patch, {
      evalId: "release-blocked-patch-policy-eval",
      evaluatedAt: "2026-06-01T12:09:10.000Z"
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "delegated-work-blocked-patch-policy-record",
      artifact: policyEval,
      source: "release-test",
      tags: ["patch-risk"]
    });

    expect(policyEval.status).toBe("blocked");
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(record)).toMatchObject({
      id: "delegated_work_artifact_delegated-work-blocked-patch-policy-record",
      kind: "delegated_work_artifact",
      passed: false,
      metadata: expect.objectContaining({
        recordId: "delegated-work-blocked-patch-policy-record",
        artifactKind: "worker_patch_policy_eval",
        status: "blocked",
        riskLevel: "critical",
        protectedPathHits: 1
      })
    });
  });

  it("maps code-worker prototype proofs into delegated-work release evidence", () => {
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "release-code-worker-proof",
      generatedAt: "2026-06-04T11:40:00.000Z",
      status: "passed",
      readinessStatus: "ready",
      baseDir: "/workspace/omega",
      storePath: "/workspace/omega/.omega/delegated-work.json",
      mailboxStorePath: "/workspace/omega/.omega/agent-mailboxes.json",
      sessionId: "omega-code-worker-continuity",
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        evalPassed: true,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true
      },
      latestSession: {
        id: "interactive-session-record",
        ref: "omega://delegated-work-artifact-records/interactive-session-record",
        kind: "interactive_worker_session",
        status: "ready"
      },
      latestEval: {
        id: "interactive-session-eval-record",
        ref: "omega://delegated-work-artifact-records/interactive-session-eval-record",
        kind: "interactive_worker_session_eval",
        status: "passed"
      }
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "release-code-worker-proof-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof"
    });

    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(record)).toMatchObject({
      id: "delegated_work_artifact_release-code-worker-proof-record",
      kind: "delegated_work_artifact",
      passed: true,
      metadata: expect.objectContaining({
        recordId: "release-code-worker-proof-record",
        artifactKind: "code_worker_prototype_proof",
        artifactId: "release-code-worker-proof",
        proofId: "release-code-worker-proof",
        status: "passed",
        passed: true,
        readinessStatus: "ready",
        sessionId: "omega-code-worker-continuity",
        latestInteractiveSessionRecordId: "interactive-session-record",
        latestEvalRecordId: "interactive-session-eval-record"
      })
    });
  });

  it("maps worker supervisor pool receipts into delegated-work release evidence", () => {
    const ready = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "release-worker-pool-ready",
      poolId: "release-worker-pool",
      createdAt: "2026-06-01T12:08:30.000Z",
      planId: "release-worker-pool-plan",
      sessionId: "release-worker-pool-session",
      workers: [
        {
          workerId: "agent:implementer",
          deliveryIds: ["delivery-implementer"],
          delegatedWorkRecordIds: ["record-implementer"],
          processed: 1,
          acknowledged: 1
        }
      ]
    });
    const degraded = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "release-worker-pool-degraded",
      poolId: "release-worker-pool",
      createdAt: "2026-06-01T12:08:40.000Z",
      planId: "release-worker-pool-plan",
      sessionId: "release-worker-pool-session",
      workers: [
        {
          workerId: "agent:reviewer",
          deliveryIds: ["delivery-reviewer"],
          processed: 0,
          acknowledged: 0,
          failed: 1,
          exitCode: 1
        }
      ]
    });
    const blocked = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "release-worker-pool-blocked",
      poolId: "release-worker-pool",
      createdAt: "2026-06-01T12:08:50.000Z",
      status: "blocked",
      planId: "release-worker-pool-plan",
      sessionId: "release-worker-pool-session",
      workers: []
    });
    const readyEval = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(ready, {
      evalId: "release-worker-pool-eval",
      evaluatedAt: "2026-06-01T12:09:00.000Z",
      supervisorPoolRecordId: "ready-pool-record",
      supervisorPoolRecordRef: "omega://delegated-work-artifact-records/ready-pool-record"
    });

    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({ id: "ready-pool-record", artifact: ready }))).toMatchObject({
      kind: "delegated_work_artifact",
      status: "passed",
      passed: true,
      metadata: expect.objectContaining({
        artifactKind: "worker_supervisor_pool_receipt",
        poolId: "release-worker-pool",
        workers: 1,
        readyWorkers: 1
      })
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({ id: "ready-pool-eval-record", artifact: readyEval }))).toMatchObject({
      kind: "delegated_work_artifact",
      status: "passed",
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        artifactKind: "worker_supervisor_pool_eval",
        poolId: "release-worker-pool",
        evalId: "release-worker-pool-eval",
        receiptId: "release-worker-pool-ready",
        workers: 1,
        findings: 0
      })
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({ id: "degraded-pool-record", artifact: degraded }))).toMatchObject({
      status: "warning",
      passed: false,
      metadata: expect.objectContaining({
        artifactKind: "worker_supervisor_pool_receipt",
        status: "degraded"
      })
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(createOmegaDelegatedWorkArtifactRecord({ id: "blocked-pool-record", artifact: blocked }))).toMatchObject({
      status: "failed",
      passed: false,
      metadata: expect.objectContaining({
        artifactKind: "worker_supervisor_pool_receipt",
        status: "blocked"
      })
    });
  });

  it("pins agent orchestration receipts into release gates and multi-agent scorecards", () => {
    const operator = createAgentEndpoint({ id: "agent:operator", kind: "human", name: "Operator" });
    const integrator = createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator", name: "Integrator" });
    const owner = createAgentEndpoint({ id: "agent:owner", kind: "agent", agentId: "owner", name: "Owner" });
    const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer", name: "Reviewer" });
    const memorySteward = createAgentEndpoint({ id: "agent:memory", kind: "agent", agentId: "memory", name: "Memory Steward" });
    const plan = createAgentOrchestrationPlan({
      planId: "release-agent-orchestration-plan",
      objective: "Ship a release through native agent orchestration.",
      conversationId: "conversation:release-orchestration",
      initiator: operator,
      createdAt: "2026-06-01T05:00:00.000Z",
      participants: [
        { endpoint: operator, role: "operator", required: true },
        { endpoint: integrator, role: "integrator", required: true },
        { endpoint: owner, role: "owner", required: true },
        { endpoint: reviewer, role: "reviewer", required: true },
        { endpoint: memorySteward, role: "memory_steward", required: true }
      ],
      workItems: [
        {
          id: "release-module",
          title: "Release module",
          objective: "Wire release-bound orchestration receipt evidence.",
          ownerId: "agent:owner",
          reviewerId: "agent:reviewer",
          expectedEvidence: ["evidence:release-module"],
          memoryRefs: ["memory:five-year-mission"]
        }
      ]
    });
    const trace: InteractionTrace = {
      ...createAgentOrchestrationTrace(plan),
      events: [
        ...createAgentOrchestrationTrace(plan).events,
        ...createAgentOrchestrationProgressEvents({
          plan,
          workItemId: "release-module",
          status: "merged",
          timestamp: "2026-06-01T05:04:00.000Z",
          evidenceRefs: ["evidence:release-module"],
          reviewedById: "agent:reviewer",
          mergedById: "agent:integrator",
          learnedMemoryRefs: ["memory:release-module-learning"]
        })
      ],
      endedAt: "2026-06-01T05:05:00.000Z"
    };
    const receipt = createAgentOrchestrationReceipt({
      receiptId: "runtime-session-orchestration-receipt-visual",
      plan,
      trace,
      generatedAt: "2026-06-01T05:06:00.000Z"
    });
    const evidence = agentReleaseAgentOrchestrationReceiptToEvidence(receipt);

    expect(evidence).toMatchObject({
      id: "agent_orchestration_receipt_runtime-session-orchestration-receipt-visual",
      kind: "agent_orchestration_receipt",
      status: "ready",
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        protocol: "omega-agent-orchestration-receipt/v0",
        receiptId: "runtime-session-orchestration-receipt-visual",
        planId: "release-agent-orchestration-plan",
        completedWorkItems: 1,
        reviewedWorkItems: 1,
        mergedWorkItems: 1,
        consolidatedWorkItems: 1,
        blockers: 0
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "agent-orchestration-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireAgentOrchestrationReceiptEvidence: true,
        requireAgentOrchestrationReceiptReady: true,
        allowWarnings: false
      },
      agentOrchestrationReceipts: [receipt]
    }, { createdAt: "2026-06-01T05:07:00.000Z" });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "agent_orchestration_receipt",
        kind: "agent_orchestration_receipt",
        required: true,
        status: "passed",
        evidenceIds: ["agent_orchestration_receipt_runtime-session-orchestration-receipt-visual"],
        metadata: expect.objectContaining({
          receipts: 1,
          readyReceipts: 1,
          blockedReceipts: 0,
          completedWorkItems: 1,
          blockers: 0,
          ready: true
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-06-01T05:08:00.000Z" });
    expect(scorecard.multiAgent).toMatchObject({
      agentOrchestrationReceipts: 1,
      readyAgentOrchestrationReceipts: 1,
      blockedAgentOrchestrationReceipts: 0,
      agentOrchestrationCompletedWorkItems: 1,
      agentOrchestrationReviewedWorkItems: 1,
      agentOrchestrationMergedWorkItems: 1,
      agentOrchestrationConsolidatedWorkItems: 1,
      agentOrchestrationBlockers: 0
    });
  });

  it("blocks promotion when required agent orchestration receipts are not ready", () => {
    const operator = createAgentEndpoint({ id: "agent:operator", kind: "human", name: "Operator" });
    const owner = createAgentEndpoint({ id: "agent:owner", kind: "agent", agentId: "owner", name: "Owner" });
    const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer", name: "Reviewer" });
    const plan = createAgentOrchestrationPlan({
      planId: "blocked-agent-orchestration-plan",
      objective: "Require reviewable orchestration before release.",
      createdAt: "2026-06-01T06:00:00.000Z",
      participants: [
        { endpoint: operator, role: "operator", required: true },
        { endpoint: owner, role: "owner", required: true },
        { endpoint: reviewer, role: "reviewer", required: true }
      ],
      workItems: [
        {
          id: "missing-review",
          title: "Missing review",
          objective: "Demonstrate blocked release gating.",
          ownerId: "agent:owner",
          reviewerId: "agent:reviewer",
          expectedEvidence: ["evidence:missing-review"]
        }
      ]
    });
    const receipt = createAgentOrchestrationReceipt({
      receiptId: "runtime-session-orchestration-receipt-blocked",
      plan,
      trace: createAgentOrchestrationTrace(plan),
      generatedAt: "2026-06-01T06:01:00.000Z"
    });

    expect(receipt.status).toBe("blocked");
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "agent-orchestration-blocked-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireAgentOrchestrationReceiptEvidence: true,
        requireAgentOrchestrationReceiptReady: true,
        allowWarnings: false
      },
      agentOrchestrationReceipts: [receipt]
    }, { createdAt: "2026-06-01T06:02:00.000Z" });

    expect(release.status).toBe("blocked");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "agent_orchestration_receipt",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          receipts: 1,
          blockedReceipts: 1,
          blockers: expect.any(Number),
          ready: false
        })
      })
    ]));
  });

  it("blocks and alerts when delegated-work replay comparison regresses", () => {
    const baselineComparison: SubagentSessionReplayComparison = {
      protocol: "omega-subagent-session-replay-comparison/v0",
      id: "subagent_replay_comparison_baseline_candidate_ok",
      generatedAt: "2026-06-01T05:00:00.000Z",
      baseline: {
        replayId: "subagent_replay_baseline",
        sessionId: "subagent_session_baseline",
        status: "succeeded",
        profileId: "reviewer",
        runtime: "review-agent",
        generatedAt: "2026-06-01T04:55:00.000Z"
      },
      candidate: {
        replayId: "subagent_replay_candidate_ok",
        sessionId: "subagent_session_candidate_ok",
        status: "succeeded",
        profileId: "reviewer",
        runtime: "review-agent",
        generatedAt: "2026-06-01T04:59:00.000Z"
      },
      passed: true,
      regressed: false,
      improved: false,
      score: 1,
      summary: "Candidate stayed stable.",
      metrics: {
        baselineCriticalFindings: 0,
        candidateCriticalFindings: 0,
        criticalFindingDelta: 0,
        baselineWarningFindings: 0,
        candidateWarningFindings: 0,
        warningFindingDelta: 0,
        baselineDurationMs: 1000,
        candidateDurationMs: 1000,
        durationDeltaMs: 0,
        baselineTranscriptBytes: 10,
        candidateTranscriptBytes: 10,
        transcriptByteDelta: 0,
        baselineTimelineEvents: 4,
        candidateTimelineEvents: 4,
        timelineEventDelta: 0
      },
      changes: []
    };
    const regressedComparison: SubagentSessionReplayComparison = {
      ...baselineComparison,
      id: "subagent_replay_comparison_baseline_candidate_bad",
      candidate: {
        ...baselineComparison.candidate,
        replayId: "subagent_replay_candidate_bad",
        sessionId: "subagent_session_candidate_bad",
        status: "failed"
      },
      passed: false,
      regressed: true,
      score: 0.53,
      summary: "Candidate regressed.",
      metrics: {
        ...baselineComparison.metrics,
        candidateCriticalFindings: 1,
        criticalFindingDelta: 1,
        candidateWarningFindings: 1,
        warningFindingDelta: 1,
        candidateDurationMs: 2500,
        durationDeltaMs: 1500
      },
      changes: [
        { kind: "status", severity: "critical", code: "status_changed", summary: "Candidate failed after baseline succeeded." },
        { kind: "budget", severity: "warning", code: "duration_regressed", summary: "Candidate took longer." }
      ]
    };
    const releasePolicy = {
      id: "delegated-work-regression-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: false,
      requireSubagentReplayComparisonEvidence: true,
      requireSubagentReplayComparisonNoRegression: true,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: releasePolicy,
      subagentReplayComparisons: [baselineComparison]
    }, { createdAt: "2026-06-01T05:03:00.000Z" });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      label: "regressed-delegated-work",
      policy: releasePolicy,
      subagentReplayComparisons: [regressedComparison]
    }, { createdAt: "2026-06-01T05:04:00.000Z" });

    expect(candidate.status).toBe("blocked");
    expect(candidate.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "delegated_work",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          failed: 1,
          regressed: 1,
          criticalChanges: 1,
          ready: false
        })
      })
    ]));
    const comparison = compareAgentReleaseRecords(baseline, candidate, { generatedAt: "2026-06-01T05:05:00.000Z" });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "delegated_work", id: "delegated_work.failed", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ category: "delegated_work", id: "delegated_work.ready", direction: "regressed", severity: "blocking" })
    ]));
    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-06-01T05:06:00.000Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "delegated_work_regression",
        severity: "critical",
        releaseId: candidate.id
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      delegatedWorkAlerts: 1
    });
    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-06-01T05:07:00.000Z",
      sinks: [{ id: "delegated-work-review", kind: "team_chat", minSeverity: "warning", alertKinds: ["delegated_work_regression"] }]
    });
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      delegatedWorkDeliveries: 1
    });
  });

  it("imports model provider conformance proof receipts through existing smoke release gates", () => {
    const evidence = agentReleaseModelProviderSmokeEvidenceFromProofReceipt({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      generatedAt: "2026-05-31T00:04:30.000Z",
      surface: "model-provider-conformance",
      subject: {
        kind: "model_provider_smoke",
        id: "gateway.smoke",
        ref: "model_provider_conformance_gateway",
        metadata: {
          conformanceReportProtocol: "omega-model-provider-conformance-report/v0",
          conformanceKitProtocol: "omega-model-provider-conformance-kit/v0",
          providerId: "gateway",
          providerKind: "chat-completions-compatible",
          providerModel: "frontier-mini",
          live: true,
          challengeBound: true,
          challengeId: "mpsc_gateway_live"
        }
      },
      checks: [
        {
          id: "model_provider_required_modalities",
          status: "passed",
          assertions: ["Provider gateway supports required modalities text."]
        },
        {
          id: "model_provider_challenge_binding",
          status: "passed",
          assertions: ["Provider gateway passed one-time challenge mpsc_gateway_live."]
        },
        {
          id: "no_secret_values",
          status: "passed",
          assertions: ["No configured secret value was present."]
        }
      ],
      metrics: {
        conformanceReportProtocol: "omega-model-provider-conformance-report/v0",
        conformanceKitProtocol: "omega-model-provider-conformance-kit/v0",
        providerId: "gateway",
        providerKind: "chat-completions-compatible",
        providerModel: "frontier-mini",
        credentialRef: "OMEGA_MODEL_API_KEY",
        live: true,
        challengeBound: true,
        challengePassed: true,
        challengeId: "mpsc_gateway_live",
        durationMs: 1506,
        responseContentLength: 41,
        gates: 5,
        failedGates: 0,
        warningGates: 0,
        skippedGates: 0
      },
      metadata: {
        source: "omega-cli",
        command: "omega model conformance"
      }
    });

    expect(evidence).toMatchObject({
      id: "model_provider_conformance_gateway",
      kind: "model_provider_smoke",
      status: "passed",
      passed: true,
      metadata: expect.objectContaining({
        conformanceReportProtocol: "omega-model-provider-conformance-report/v0",
        conformanceKitProtocol: "omega-model-provider-conformance-kit/v0",
        providerId: "gateway",
        credentialRef: "OMEGA_MODEL_API_KEY",
        live: true,
        challengeBound: true,
        challengePassed: true,
        proofReceiptSurface: "model-provider-conformance",
        checkCount: 3,
        failedChecks: 0
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "model-provider-conformance-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireModelProviderSmokeEvidence: true,
        requireModelProviderSmokeReady: true,
        requireModelProviderSmokeChallenge: true,
        allowWarnings: false
      },
      modelProviderSmokeEvidence: [evidence]
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_provider",
        status: "passed",
        required: true,
        evidenceIds: ["model_provider_conformance_gateway"]
      })
    ]));
  });

  it("expands live proof suites into release provider evidence", () => {
    const receipt = createOmegaEvidenceProofReceipt({
      status: "passed",
      generatedAt: "2026-05-31T00:04:30.000Z",
      surface: "model-provider-smoke",
      subject: {
        kind: "model_provider_smoke",
        id: "gateway.smoke",
        ref: "model_provider_smoke_gateway_suite_live",
        metadata: {
          providerId: "gateway",
          providerKind: "chat-completions-compatible",
          providerModel: "frontier-mini",
          live: true
        }
      },
      checks: [{
        id: "model_provider_generate_completed",
        status: "passed",
        assertions: ["Provider gateway returned from generate()."]
      }],
      metrics: {
        durationMs: 1400,
        responseContentLength: 41,
        challengeBound: true,
        challengePassed: true,
        challengeId: "mpsc_suite_gateway_live"
      },
      metadata: {
        providerId: "gateway",
        providerKind: "chat-completions-compatible",
        providerModel: "frontier-mini",
        credentialRef: "OMEGA_MODEL_API_KEY",
        live: true
      }
    });
    const suite = createOmegaLiveProofSuite({
      id: "release-live-proof-suite",
      generatedAt: "2026-05-31T00:04:31.000Z",
      checks: [
        {
          id: "primary-model",
          kind: "model_provider_smoke",
          label: "Gateway model route",
          credentialRefs: ["OMEGA_MODEL_API_KEY"],
          receipt
        },
        {
          id: "runtime-peer",
          kind: "runtime_adapter_conformance",
          label: "Runtime peer",
          credentialRefs: ["RUNTIME_PEER_TOKEN"],
          status: "skipped",
          skipReason: "Missing credential env RUNTIME_PEER_TOKEN."
        }
      ]
    });

    const evidence = agentReleaseEvidenceFromLiveProofSuite(suite);

    expect(evidence).toEqual([
      expect.objectContaining({
        id: "model_provider_smoke_gateway_suite_live",
        kind: "model_provider_smoke",
        passed: true,
        metadata: expect.objectContaining({
          providerId: "gateway",
          providerModel: "frontier-mini",
          credentialRef: "OMEGA_MODEL_API_KEY",
          live: true,
          challengeBound: true,
          challengePassed: true,
          liveProofSuiteId: "release-live-proof-suite",
          liveProofSuiteStatus: "warning",
          liveProofSuiteCheckId: "primary-model",
          liveProofSuiteCheckRequired: true
        })
      })
    ]);

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "model-provider-suite-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireModelProviderSmokeReady: true,
        requireModelProviderSmokeChallenge: true,
        modelProviderSmokeMaxAgeMs: 60_000,
        allowWarnings: false
      },
      modelProviderSmokeEvidence: evidence
    }, { createdAt: "2026-05-31T00:05:00.000Z" });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_provider",
        status: "passed",
        evidenceIds: ["model_provider_smoke_gateway_suite_live"]
      })
    ]));
  });

  it("blocks model provider readiness when live smoke proof is stale", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "fresh-model-provider-proof-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireModelProviderSmokeReady: true,
        modelProviderSmokeMaxAgeMs: 60_000,
        allowWarnings: false
      },
      modelProviderSmokeEvidence: [
        {
          id: "model_provider_smoke_gateway_stale",
          kind: "model_provider_smoke",
          status: "passed",
          passed: true,
          score: 1,
          metadata: {
            providerId: "gateway",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-mini",
            credentialRef: "OMEGA_MODEL_API_KEY",
            live: true,
            generatedAt: "2026-05-31T00:00:00.000Z"
          }
        }
      ]
    }, { createdAt: "2026-05-31T00:10:00.000Z" });

    expect(release.status).toBe("blocked");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_provider",
        status: "failed",
        required: true,
        summary: "Model provider smoke evidence is attached, but no fresh live provider smoke receipt passed inside the freshness window.",
        metadata: expect.objectContaining({
          freshnessMaxAgeMs: 60_000,
          stale: 1,
          freshLivePassed: 0,
          staleSmokeIds: ["model_provider_smoke_gateway_stale"],
          ready: false
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-31T00:10:00.000Z" });
    expect(scorecard.modelProvider).toMatchObject({
      freshnessMaxAgeMs: 60_000,
      stale: 1,
      freshLivePassed: 0,
      ready: false
    });
  });

  it("rechecks model provider smoke freshness before promotion", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "promotion-fresh-model-provider-proof-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireModelProviderSmokeReady: true,
        modelProviderSmokeMaxAgeMs: 60_000,
        allowWarnings: false
      },
      modelProviderSmokeEvidence: [
        {
          id: "model_provider_smoke_gateway_fresh_at_create",
          kind: "model_provider_smoke",
          status: "passed",
          passed: true,
          score: 1,
          metadata: {
            providerId: "gateway",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-mini",
            credentialRef: "OMEGA_MODEL_API_KEY",
            live: true,
            generatedAt: "2026-05-31T00:00:00.000Z"
          }
        }
      ]
    }, { createdAt: "2026-05-31T00:00:30.000Z" });

    expect(release.status).toBe("ready");
    expect(() => createPromotedAgentReleaseRecord(release, {
      promotedBy: "release-manager",
      promotedAt: "2026-05-31T00:02:00.000Z"
    })).toThrow(/model_provider: failed/);
  });

  it("blocks model provider readiness when challenge-bound live proof is required but missing", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "challenge-model-provider-proof-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireModelProviderSmokeReady: true,
        requireModelProviderSmokeChallenge: true,
        allowWarnings: false
      },
      modelProviderSmokeEvidence: [
        {
          id: "model_provider_smoke_gateway_unchallenged",
          kind: "model_provider_smoke",
          status: "passed",
          passed: true,
          score: 1,
          metadata: {
            providerId: "gateway",
            providerKind: "chat-completions-compatible",
            providerModel: "frontier-mini",
            credentialRef: "OMEGA_MODEL_API_KEY",
            live: true,
            generatedAt: "2026-05-31T00:00:00.000Z"
          }
        }
      ]
    }, { createdAt: "2026-05-31T00:00:30.000Z" });

    expect(release.status).toBe("blocked");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_provider",
        status: "failed",
        required: true,
        summary: "Model provider smoke evidence is attached, but no challenge-bound live provider smoke receipt passed.",
        metadata: expect.objectContaining({
          requireModelProviderSmokeChallenge: true,
          challengeBound: 0,
          challengeLivePassed: 0,
          ready: false
        })
      })
    ]));
  });

  it("rejects malformed model provider smoke freshness policy values", () => {
    expect(() => createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "malformed-model-provider-freshness-policy",
        requireContract: false,
        requireModelProviderSmokeReady: true,
        modelProviderSmokeMaxAgeMs: "3600000" as unknown as number
      }
    })).toThrow(/modelProviderSmokeMaxAgeMs must be a non-negative integer/);
  });

  it("pins workflow runtime provider conformance into release gates and scorecards", () => {
    const workflowRuntimePolicy = {
      id: "workflow-runtime-provider-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: false,
      requireWorkflowEvalPass: false,
      requireWorkflowRuntimeProviderEvidence: true,
      requireWorkflowRuntimeProviderReady: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: workflowRuntimePolicy,
      workflowRuntimeProviderConformanceEvidence: [
        {
          id: "workflow_runtime_provider_conformance_graph_runtime",
          kind: "workflow_runtime_provider_conformance",
          status: "passed",
          passed: true,
          score: 1,
          fingerprint: "workflow-runtime-provider-conformance-fingerprint",
          summary: "Omega workflow runtime provider passed conformance.",
          metadata: {
            adapterId: "omega-graph-runtime",
            providerId: "workflow-graph",
            package: "@omega/workflow-graph-provider",
            protocols: ["omega", "a2a", "webhook"],
            modalities: ["text", "event", "file"],
            capabilities: ["workflow_run", "workflow_resume", "checkpoint", "trace_export", "eval_export", "rollback"],
            gates: 11,
            passedGates: 11,
            failedGates: 0,
            warningGates: 0,
            skippedGates: 0,
            registryPayloadValidated: true,
            invocationRecords: 4,
            invocationStatus: "waiting",
            pollStatus: "waiting",
            resumeStatus: "succeeded",
            resumePollStatus: "succeeded"
          }
        }
      ]
    }, {
      createdAt: "2026-05-31T00:01:05.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_runtime_provider",
        kind: "workflow_runtime_provider",
        required: true,
        status: "passed",
        evidenceIds: ["workflow_runtime_provider_conformance_graph_runtime"],
        metadata: expect.objectContaining({
          reports: 1,
          providers: 1,
          failed: 0,
          failedGates: 0,
          registryPayloadValidated: 1,
          invocationRecords: 4,
          protocols: ["omega", "a2a", "webhook"]
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-31T00:01:06.000Z" });
    expect(scorecard.workflowRuntimeProvider).toMatchObject({
      reports: 1,
      providers: 1,
      providerIds: ["workflow-graph"],
      passed: 1,
      failed: 0,
      gates: 11,
      registryPayloadValidated: 1,
      invocationRecords: 4,
      ready: true
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "workflow_runtime_provider", status: "passed", score: 100 })
    ]));
    expect(summarizeAgentReleaseScorecard(scorecard)).toMatchObject({
      workflowRuntimeProvider: expect.objectContaining({ reports: 1, ready: true })
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Workflow runtime providers: 1 provider, 1 passed, 0 failed");

    const regressed = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: workflowRuntimePolicy,
      workflowRuntimeProviderConformanceEvidence: [
        {
          id: "workflow_runtime_provider_conformance_graph_runtime_failed",
          kind: "workflow_runtime_provider_conformance",
          status: "failed",
          passed: false,
          score: 0.45,
          summary: "Omega workflow runtime provider failed resume conformance.",
          metadata: {
            adapterId: "omega-graph-runtime",
            providerId: "workflow-graph",
            package: "@omega/workflow-graph-provider",
            protocols: ["omega", "a2a", "webhook"],
            modalities: ["text", "event", "file"],
            capabilities: ["workflow_run", "workflow_resume", "checkpoint"],
            gates: 11,
            passedGates: 8,
            failedGates: 2,
            warningGates: 1,
            skippedGates: 0,
            registryPayloadValidated: false,
            invocationRecords: 2,
            invocationStatus: "waiting",
            pollStatus: "waiting"
          }
        }
      ]
    }, {
      createdAt: "2026-05-31T00:01:07.000Z"
    });
    const comparison = compareAgentReleaseRecords(release, regressed, { generatedAt: "2026-05-31T00:01:08.000Z" });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "workflow_runtime_provider", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([release, regressed], {
      generatedAt: "2026-05-31T00:01:09.000Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "workflow_runtime_provider_regression",
        severity: "critical",
        releaseId: regressed.id,
        changeIds: expect.arrayContaining(["workflow_runtime_provider.failed", "workflow_runtime_provider.failedGates"])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      workflowRuntimeProviderAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-31T00:01:10.000Z",
      sinks: [{ id: "workflow-runtime-provider-review", kind: "team_chat", minSeverity: "warning", alertKinds: ["workflow_runtime_provider_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        sinkId: "workflow-runtime-provider-review",
        alertKind: "workflow_runtime_provider_regression",
        releaseId: regressed.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      workflowRuntimeProviderDeliveries: 1
    });
  });

  it("imports workflow runtime provider proof receipts as release conformance evidence", () => {
    const evidence = agentReleaseWorkflowRuntimeProviderConformanceEvidenceFromProofReceipt({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      generatedAt: "2026-05-31T00:02:00.000Z",
      surface: "workflow-runtime-provider-kit",
      subject: {
        kind: "workflow_runtime_provider_conformance",
        id: "workflow-graph-provider",
        ref: "workflow_runtime_provider_conformance_graph_runtime",
        metadata: {
          providerId: "workflow-graph"
        }
      },
      checks: [
        {
          id: "resume_checkpoint_evidence",
          status: "passed",
          assertions: ["Workflow runtime resume will use checkpoint checkpoint_1."],
          summary: "Checkpoint evidence"
        }
      ],
      metrics: {
        adapterId: "omega-graph-runtime",
        providerId: "workflow-graph",
        package: "@omega/workflow-graph-provider",
        protocols: ["omega", "a2a", "webhook"],
        modalities: ["text", "event", "file"],
        capabilities: ["workflow_run", "workflow_resume", "checkpoint"],
        gates: 11,
        passedGates: 11,
        failedGates: 0,
        warningGates: 0,
        skippedGates: 0,
        registryPayloadValidated: true,
        invocationRecords: 4,
        invocationStatus: "waiting",
        pollStatus: "waiting",
        resumeStatus: "succeeded",
        resumePollStatus: "succeeded"
      }
    });

    expect(evidence).toMatchObject({
      id: "workflow_runtime_provider_conformance_graph_runtime",
      kind: "workflow_runtime_provider_conformance",
      status: "passed",
      passed: true,
      score: 1,
      uri: "omega://proof-receipts/workflow-graph-provider",
      metadata: expect.objectContaining({
        adapterId: "omega-graph-runtime",
        providerId: "workflow-graph",
        proofReceiptProtocol: "omega-evidence-proof/v0",
        proofReceiptSurface: "workflow-runtime-provider-kit",
        registryPayloadValidated: true,
        invocationRecords: 4,
        resumeStatus: "succeeded",
        checkCount: 1
      })
    });

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "workflow-runtime-provider-proof-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireDeploymentTarget: false,
        requireEvalPass: false,
        requireWorkflowRuntimeProviderEvidence: true,
        requireWorkflowRuntimeProviderReady: true,
        allowWarnings: false
      },
      workflowRuntimeProviderConformanceEvidence: [evidence]
    });
    const scorecard = createAgentReleaseScorecard(release);
    expect(release.status).toBe("ready");
    expect(scorecard.workflowRuntimeProvider).toMatchObject({
      reports: 1,
      passed: 1,
      registryPayloadValidated: 1,
      invocationRecords: 4,
      ready: true
    });
  });

  it("blocks and alerts when required Terminal-Bench evidence regresses", () => {
    const benchmarkPolicy = {
      id: "benchmark-regression-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: false,
      requireBenchmarkEvidence: true,
      requireBenchmarkGatePass: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: benchmarkPolicy,
      evalResults: [evalResult, terminalBenchEvalResult()]
    }, {
      createdAt: "2026-05-23T00:00:04.300Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: benchmarkPolicy,
      evalResults: [evalResult, terminalBenchEvalResult({ passed: false, score: 0.7, resolved: 35, unresolved: 15 })]
    }, {
      createdAt: "2026-05-23T00:00:04.400Z"
    });

    expect(baseline.status).toBe("ready");
    expect(candidate.status).toBe("blocked");
    expect(candidate.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "eval",
        required: true,
        status: "passed"
      }),
      expect.objectContaining({
        id: "benchmark",
        required: true,
        status: "failed",
        summary: expect.stringContaining("Terminal-Bench")
      })
    ]));
    expect(() => assertAgentReleaseReady(candidate)).toThrow(/benchmark: failed/);

    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:04.500Z" });
    expect(candidateScorecard.evals).toMatchObject({
      suites: 1,
      passed: 1,
      failed: 0
    });
    expect(candidateScorecard.benchmark).toMatchObject({
      gates: 1,
      passed: 0,
      failed: 1,
      bestAccuracy: 0.7,
      ready: false,
      failureModeCounts: expect.objectContaining({ timeout: 8, wrong_answer: 7 })
    });

    const comparison = compareAgentReleaseRecords(baseline, candidate, { generatedAt: "2026-05-23T00:00:04.600Z" });
    expect(comparison.readiness).toBe("regressed");
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "benchmark.failed", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.bestAccuracy", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.resolvedTrials", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.unresolvedTrials", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.ready", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-05-23T00:00:04.700Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "benchmark_regression",
        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining(["benchmark.failed", "benchmark.bestAccuracy"])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      benchmarkAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:04.800Z",
      sinks: [{ id: "benchmark-review", kind: "team_chat", minSeverity: "warning", alertKinds: ["benchmark_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        sinkId: "benchmark-review",
        alertKind: "benchmark_regression",
        releaseId: candidate.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      benchmarkDeliveries: 1
    });
  });

  it("blocks and alerts when required self-improvement benchmark evidence regresses", () => {
    const benchmarkPolicy = {
      id: "self-improvement-benchmark-regression-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: false,
      requireBenchmarkEvidence: true,
      requireBenchmarkGatePass: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: benchmarkPolicy,
      evalResults: [evalResult, selfImprovementBenchmarkEvalResult({ score: 1, resultGenerationCount: 2 })]
    }, {
      createdAt: "2026-06-01T08:10:00.000Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: benchmarkPolicy,
      evalResults: [evalResult, selfImprovementBenchmarkEvalResult({ passed: false, score: 0.5, resultGenerationCount: 1 })]
    }, {
      createdAt: "2026-06-01T08:11:00.000Z"
    });

    expect(baseline.status).toBe("ready");
    expect(candidate.status).toBe("blocked");
    expect(candidate.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "benchmark",
        required: true,
        status: "failed",
        summary: expect.stringContaining("self-improvement benchmark"),
        metadata: expect.objectContaining({
          primaryLabel: "self-improvement benchmark",
          bestScore: 0.5,
          resolvedTrials: 1,
          unresolvedTrials: 1,
          ready: false
        })
      })
    ]));

    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-06-01T08:11:01.000Z" });
    expect(candidateScorecard.benchmark).toMatchObject({
      gates: 1,
      passed: 0,
      failed: 1,
      primaryLabel: "self-improvement benchmark",
      bestScore: 0.5,
      resolvedTrials: 1,
      unresolvedTrials: 1,
      ready: false
    });
    expect(candidateScorecard.benchmark).not.toHaveProperty("bestAccuracy");

    const comparison = compareAgentReleaseRecords(baseline, candidate, { generatedAt: "2026-06-01T08:11:02.000Z" });
    expect(comparison.readiness).toBe("regressed");
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "benchmark.failed", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.bestScore", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.resolvedTrials", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.unresolvedTrials", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "benchmark.ready", direction: "regressed", severity: "blocking" })
    ]));
    expect(comparison.changes).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "benchmark.bestAccuracy" })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-06-01T08:11:03.000Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "benchmark_regression",
        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining(["benchmark.failed", "benchmark.bestScore"]),
        metadata: expect.objectContaining({
          scoreChanges: 2,
          accuracyChanges: 0,
          trialChanges: 2
        })
      })
    ]));
  });

  it("keeps optional Terminal-Bench failures out of the generic eval gate", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "optional-benchmark-release",
        requireContract: false,
        requireEvalPass: true,
        requireBenchmarkEvidence: false,
        requireBenchmarkGatePass: false,
        allowWarnings: false
      },
      evalResults: [evalResult, terminalBenchEvalResult({ passed: false, score: 0.7, resolved: 35, unresolved: 15 })]
    }, {
      createdAt: "2026-05-23T00:00:04.900Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "eval", required: true, status: "passed" }),
      expect.objectContaining({ id: "benchmark", required: false, status: "warning" })
    ]));
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:04.950Z" });
    expect(scorecard.evals).toMatchObject({ suites: 1, passed: 1, failed: 0 });
    expect(scorecard.benchmark).toMatchObject({ gates: 1, passed: 0, failed: 1, ready: false });
  });

  it("binds generated SDK conformance reports into release gates", () => {
    const release = createAgentReleaseRecord({
      agent,
      policy: {
        id: "sdk-release",
        requireContract: false,
        requireSdkConformance: true
      },
      sdkConformanceReports: [sdkConformanceReport]
    }, {
      createdAt: "2026-05-25T00:00:06.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "sdk_conformance",
        kind: "sdk_conformance",
        required: true,
        status: "passed",
        evidenceIds: ["sdk_conformance_omega_sdk_conformance_report_2026_05_25"]
      })
    ]));
    expect(release.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "sdk_conformance_omega_sdk_conformance_report_2026_05_25",
        kind: "sdk_conformance_report",
        status: "passed",
        passed: true,
        score: 1,
        metadata: expect.objectContaining({
          languages: expect.arrayContaining([
            expect.objectContaining({ language: "python", passed: true }),
            expect.objectContaining({ language: "typescript", passed: true })
          ])
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-25T00:00:07.000Z" });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "sdk_conformance", status: "passed", score: 100 })
    ]));

    const missing = createAgentReleaseRecord({
      agent,
      policy: {
        id: "sdk-release",
        requireContract: false,
        requireSdkConformance: true
      }
    }, {
      createdAt: "2026-05-25T00:00:08.000Z"
    });
    expect(missing.status).toBe("review_required");
    expect(missing.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "sdk_conformance", status: "pending", required: true })
    ]));

    const failedReport: OmegaSdkConformanceReport = {
      ...sdkConformanceReport,
      id: "omega_sdk_conformance_report_failed",
      status: "failed",
      languageReports: [
        sdkConformanceReport.languageReports[0]!,
        {
          ...sdkConformanceReport.languageReports[1]!,
          passed: false,
          execution: {
            language: "typescript",
            status: "failed",
            fixtureCount: 1,
            evidenceRef: "typescript-runner"
          }
        }
      ],
      issues: [
        {
          code: "failed_execution_evidence",
          language: "typescript",
          message: "Generated SDK conformance execution failed for TypeScript."
        }
      ]
    };
    const failed = createAgentReleaseRecord({
      agent,
      policy: {
        id: "sdk-release",
        requireContract: false,
        requireSdkConformance: true
      },
      sdkConformanceReports: [failedReport]
    }, {
      createdAt: "2026-05-25T00:00:09.000Z"
    });
    expect(failed.status).toBe("blocked");
    expect(failed.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "sdk_conformance", status: "failed", required: true })
    ]));
  });

  it("gates release readiness on agent-to-agent trust dispatch evidence", async () => {
    const trustPolicy = {
      id: "agent-trust-release",
      requireContract: false,
      requireA2ATrustEvidence: true,
      requireA2ATrustReady: true,
      allowWarnings: false
    };

    const missing = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustPolicy
    }, {
      createdAt: "2026-05-25T00:00:11.000Z"
    });
    expect(missing.status).toBe("review_required");
    expect(missing.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "a2a_trust", status: "pending", required: true })
    ]));
    const missingScorecard = createAgentReleaseScorecard(missing, { generatedAt: "2026-05-25T00:00:11.500Z" });
    const missingTrustPlan = createAgentReleaseA2ATrustRemediationPlan(missingScorecard, {
      generatedAt: "2026-05-25T00:00:11.750Z"
    });
    expect(missingTrustPlan).toMatchObject({
      releaseId: missing.id,
      ready: false,
      nextAction: "attach_a2a_trust_dispatch",
      actions: [
        expect.objectContaining({
          action: "attach_a2a_trust_dispatch",
          status: "planned"
        })
      ]
    });

    const readyDispatch = a2aTrustDispatchResult({
      id: "a2a_trust_dispatch_ready",
      releaseId: "rel_a2a_trust_ready",
      peerId: "peer-card-ready"
    });
    const ready = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustPolicy,
      a2aTrustDispatches: [readyDispatch]
    }, {
      createdAt: "2026-05-25T00:00:12.000Z"
    });
    expect(ready.status).toBe("ready");
    expect(ready.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust",
        status: "passed",
        required: true,
        evidenceIds: ["a2a_trust_dispatch_a2a_trust_dispatch_ready"],
        metadata: expect.objectContaining({ attempts: 1, criticalRecords: 0 })
      })
    ]));
    expect(ready.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust_dispatch_a2a_trust_dispatch_ready",
        kind: "a2a_trust_rotation_alert_dispatch",
        passed: true,
        metadata: expect.objectContaining({
          dispatchId: readyDispatch.id,
          peerIds: ["peer-card-ready"],
          releaseIds: ["rel_a2a_trust_ready"]
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(ready, { generatedAt: "2026-05-25T00:00:13.000Z" });
    expect(scorecard).toMatchObject({
      a2aTrust: expect.objectContaining({
        status: "ready",
        ready: true,
        dispatches: 1,
        attempts: 1,
        criticalRecords: 0,
        nextAction: "ready"
      }),
      multiAgent: expect.objectContaining({
        a2aTrustDispatches: 1,
        failedA2ATrustDispatches: 0
      })
    });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "a2a_trust", status: "passed", score: 100 })
    ]));
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Agent-to-agent trust next action: ready");
    const readyTrustPlan = createAgentReleaseA2ATrustRemediationPlan(scorecard, {
      generatedAt: "2026-05-25T00:00:13.500Z"
    });
    expect(readyTrustPlan).toMatchObject({
      releaseId: ready.id,
      ready: true,
      nextAction: "ready",
      actions: []
    });
    expect(summarizeAgentReleaseA2ATrustRemediationPlan(readyTrustPlan)).toMatchObject({
      releaseId: ready.id,
      ready: true,
      actions: 0,
      blockedActions: 0
    });
    expect(formatAgentReleaseA2ATrustRemediationPlan(readyTrustPlan)).toContain("Agent-to-agent trust remediation plan: ready");

    const blocked = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustPolicy,
      a2aTrustDispatches: [a2aTrustDispatchResult({
        id: "a2a_trust_dispatch_blocked",
        status: "failed",
        severity: "critical",
        releaseId: "rel_a2a_trust_blocked",
        peerId: "peer-card-blocked",
        alertCode: "rotation_not_ready"
      })]
    }, {
      createdAt: "2026-05-25T00:00:14.000Z"
    });
    expect(blocked.status).toBe("blocked");
    expect(blocked.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({ failedRecords: 1, criticalRecords: 1 })
      })
    ]));
    const blockedScorecard = createAgentReleaseScorecard(blocked, { generatedAt: "2026-05-25T00:00:15.000Z" });
    expect(blockedScorecard).toMatchObject({
      a2aTrust: expect.objectContaining({
        status: "blocked",
        ready: false,
        failedRecords: 1,
        criticalRecords: 1,
        nextAction: "repair_a2a_trust_dispatch"
      })
    });
    const blockedTrustPlan = createAgentReleaseA2ATrustRemediationPlan(blockedScorecard, {
      generatedAt: "2026-05-25T00:00:15.500Z"
    });
    expect(blockedTrustPlan).toMatchObject({
      releaseId: blocked.id,
      ready: false,
      nextAction: "repair_a2a_trust_dispatch",
      actions: [
        expect.objectContaining({
          action: "repair_a2a_trust_dispatch",
          priority: "critical",
          status: "blocked",
          evidenceIds: ["a2a_trust_dispatch_a2a_trust_dispatch_blocked"],
          commands: expect.arrayContaining([expect.stringContaining("omega a2a verify-card")])
        }),
        expect.objectContaining({
          action: "remediate_a2a_trust_rotation",
          priority: "critical",
          status: "blocked",
          commands: expect.arrayContaining([expect.stringContaining("--signature-min-active-keys 2")])
        })
      ]
    });
    expect(summarizeAgentReleaseA2ATrustRemediationPlan(blockedTrustPlan)).toMatchObject({
      releaseId: blocked.id,
      ready: false,
      actions: 2,
      blockedActions: 2,
      criticalActions: 2
    });
    expect(formatAgentReleaseA2ATrustRemediationPlan(blockedTrustPlan)).toContain("Next action: repair_a2a_trust_dispatch");

    const pendingRecovery = createAgentReleaseA2ATrustRemediationRecovery(blockedTrustPlan, [
      a2aTrustDispatchResult({
        id: "a2a_trust_dispatch_pending_recovery",
        releaseId: "rel_a2a_trust_blocked",
        peerId: "peer-card-blocked"
      })
    ], {
      generatedAt: "2026-05-25T00:00:15.750Z",
      mode: "apply",
      actor: "trust-operator"
    });
    expect(pendingRecovery).toMatchObject({
      releaseId: blocked.id,
      mode: "apply",
      status: "pending_approval",
      ready: false,
      actions: [
        expect.objectContaining({ action: "repair_a2a_trust_dispatch", status: "pending_approval" }),
        expect.objectContaining({ action: "remediate_a2a_trust_rotation", status: "pending_approval" })
      ]
    });

    const recoveredDispatch = a2aTrustDispatchResult({
      id: "a2a_trust_dispatch_recovered",
      releaseId: "rel_a2a_trust_blocked",
      peerId: "peer-card-blocked"
    });
    const recovery = createAgentReleaseA2ATrustRemediationRecovery(blockedTrustPlan, [recoveredDispatch], {
      generatedAt: "2026-05-25T00:00:16.000Z",
      mode: "apply",
      actor: "trust-operator",
      approved: true,
      approvalId: "trust_repair_approval",
      approvedBy: "identity-owner",
      approvalSummary: "Recovered peer-card trust dispatch evidence.",
      route: {
        ownerId: "identity-owner",
        teamId: "release-governance",
        queueId: "peer-trust",
        channel: "release-ops",
        priority: "urgent"
      }
    });
    expect(recovery).toMatchObject({
      releaseId: blocked.id,
      mode: "apply",
      status: "ready",
      ready: true,
      approval: expect.objectContaining({ id: "trust_repair_approval", approvedBy: "identity-owner" }),
      route: expect.objectContaining({ ownerId: "identity-owner", priority: "urgent" }),
      recoveredDispatchIds: ["a2a_trust_dispatch_recovered"],
      recoveredEvidenceIds: ["a2a_trust_dispatch_a2a_trust_dispatch_recovered"],
      actions: [
        expect.objectContaining({ action: "repair_a2a_trust_dispatch", status: "completed" }),
        expect.objectContaining({ action: "remediate_a2a_trust_rotation", status: "completed" })
      ]
    });
    expect(summarizeAgentReleaseA2ATrustRemediationRecovery(recovery)).toMatchObject({
      releaseId: blocked.id,
      status: "ready",
      approved: true,
      recoveredEvidence: 1,
      completedActions: 2,
      ownerId: "identity-owner"
    });
    expect(formatAgentReleaseA2ATrustRemediationRecovery(recovery)).toContain("Route: identity-owner");
    expect(agentReleaseA2ATrustRemediationRecoveryToEvidence(recovery)).toMatchObject({
      id: recovery.id,
      kind: "a2a_trust_remediation_recovery",
      status: "ready",
      passed: true,
      metadata: expect.objectContaining({
        planId: blockedTrustPlan.id,
        approvalId: "trust_repair_approval",
        recoveredEvidenceIds: ["a2a_trust_dispatch_a2a_trust_dispatch_recovered"]
      })
    });
    const rehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(recovery, {
      generatedAt: "2026-05-25T00:00:16.250Z",
      recoveredDispatches: [recoveredDispatch]
    });
    expect(rehearsal).toMatchObject({
      recoveryId: recovery.id,
      releaseId: blocked.id,
      status: "restorable",
      restorable: true,
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "approval", status: "passed" }),
        expect.objectContaining({ id: "recovered_dispatches", status: "passed" }),
        expect.objectContaining({ id: "action_completion", status: "passed" })
      ])
    });
    expect(summarizeAgentReleaseA2ATrustRemediationRecoveryRehearsal(rehearsal)).toMatchObject({
      releaseId: blocked.id,
      recoveryId: recovery.id,
      status: "restorable",
      restorable: true,
      failedChecks: 0
    });
    expect(formatAgentReleaseA2ATrustRemediationRecoveryRehearsal(rehearsal)).toContain("Agent-to-agent trust recovery rehearsal: restorable");
    expect(agentReleaseA2ATrustRemediationRecoveryRehearsalToEvidence(rehearsal)).toMatchObject({
      id: rehearsal.id,
      kind: "a2a_trust_remediation_rehearsal",
      status: "restorable",
      passed: true,
      metadata: expect.objectContaining({
        recoveryId: recovery.id,
        failedChecks: 0
      })
    });

    const failedRecoveredDispatch = a2aTrustDispatchResult({
      id: "a2a_trust_dispatch_recovered_failed",
      releaseId: "rel_a2a_trust_blocked",
      peerId: "peer-card-blocked",
      status: "failed",
      severity: "critical"
    });
    const failedRecovery = createAgentReleaseA2ATrustRemediationRecovery(blockedTrustPlan, [failedRecoveredDispatch], {
      generatedAt: "2026-05-25T00:00:16.300Z",
      mode: "apply",
      actor: "trust-operator",
      approved: true,
      approvalId: "trust_repair_failed_approval",
      approvedBy: "identity-owner"
    });
    const failedRehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(failedRecovery, {
      generatedAt: "2026-05-25T00:00:16.350Z",
      recoveredDispatches: [failedRecoveredDispatch]
    });
    expect(failedRehearsal).toMatchObject({
      recoveryId: failedRecovery.id,
      status: "evidence_failed",
      restorable: false,
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "recovered_evidence", status: "failed" }),
        expect.objectContaining({ id: "recovered_dispatches", status: "failed" })
      ])
    });
    const recoveryStorePath = path.join(await mkdtemp(path.join(tmpdir(), "omega-a2a-trust-recovery-")), "recoveries.json");
    const recoveryStore = new FileAgentReleaseA2ATrustRemediationRecoveryStore(recoveryStorePath);
    await recoveryStore.recordRecovery(pendingRecovery);
    await recoveryStore.recordRecovery(recovery);
    await expect(recoveryStore.getRecovery(recovery.id)).resolves.toMatchObject({
      id: recovery.id,
      status: "ready",
      route: expect.objectContaining({ ownerId: "identity-owner" })
    });
    await expect(new FileAgentReleaseA2ATrustRemediationRecoveryStore(recoveryStorePath).listRecoveries({
      releaseId: blocked.id,
      status: "ready",
      ownerId: "identity-owner"
    })).resolves.toMatchObject([
      expect.objectContaining({
        id: recovery.id,
        status: "ready",
        recoveredEvidenceIds: ["a2a_trust_dispatch_a2a_trust_dispatch_recovered"]
      })
    ]);

    const rollbackRehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(recovery, rehearsal, {
      generatedAt: "2026-05-25T00:00:16.500Z"
    });
    expect(rollbackRehearsal).toMatchObject({
      recoveryId: recovery.id,
      status: "ready",
      restorable: true,
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "recovery_rehearsal", status: "passed" }),
        expect.objectContaining({ id: "rollback_actions", status: "passed" }),
        expect.objectContaining({ id: "baseline_evidence", status: "passed" })
      ])
    });
    expect(summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(rollbackRehearsal)).toMatchObject({
      recoveryId: recovery.id,
      status: "ready",
      restorable: true,
      failedChecks: 0
    });
    expect(formatAgentReleaseA2ATrustRemediationRecoveryRollbackRehearsal(rollbackRehearsal)).toContain("rollback rehearsal: ready");

    const plannedRollback = await applyAgentReleaseA2ATrustRemediationRecoveryRollback(recoveryStore, recovery, rehearsal, {
      at: "2026-05-25T00:00:16.600Z"
    });
    expect(plannedRollback).toMatchObject({
      recoveryId: recovery.id,
      mode: "dry_run",
      status: "dry_run",
      passed: true,
      entries: [
        expect.objectContaining({ action: "repair_a2a_trust_dispatch", status: "planned" }),
        expect.objectContaining({ action: "remediate_a2a_trust_rotation", status: "planned" })
      ]
    });
    await expect(recoveryStore.getRecovery(recovery.id)).resolves.toMatchObject({
      id: recovery.id,
      status: "ready"
    });

    const blockedRollback = await applyAgentReleaseA2ATrustRemediationRecoveryRollback(recoveryStore, recovery, rehearsal, {
      mode: "apply",
      at: "2026-05-25T00:00:16.700Z"
    });
    expect(blockedRollback).toMatchObject({
      recoveryId: recovery.id,
      mode: "apply",
      status: "pending_approval",
      approved: false,
      passed: false,
      entries: expect.arrayContaining([
        expect.objectContaining({ status: "blocked", metadata: expect.objectContaining({ reason: "approval_required" }) })
      ])
    });

    const appliedRollback = await applyAgentReleaseA2ATrustRemediationRecoveryRollback(recoveryStore, recovery, rehearsal, {
      mode: "apply",
      at: "2026-05-25T00:00:16.800Z",
      approved: true,
      approvalId: "trust_recovery_rollback_approval",
      approvedBy: "identity-owner",
      approvalSummary: "Rollback repaired trust evidence after peer-key rotation was reverted."
    });
    expect(appliedRollback).toMatchObject({
      recoveryId: recovery.id,
      mode: "apply",
      status: "ready",
      approved: true,
      passed: true,
      rolledBackRecovery: expect.objectContaining({
        id: recovery.id,
        status: "rolled_back",
        ready: false,
        metadata: expect.objectContaining({
          rollback: expect.objectContaining({
            applicationId: appliedRollback.id,
            approvalId: "trust_recovery_rollback_approval",
            approvedBy: "identity-owner"
          })
        })
      })
    });
    expect(summarizeAgentReleaseA2ATrustRemediationRecoveryRollbackApplication(appliedRollback)).toMatchObject({
      recoveryId: recovery.id,
      status: "ready",
      approved: true,
      appliedEntries: 2,
      blockedEntries: 0
    });
    expect(formatAgentReleaseA2ATrustRemediationRecoveryRollbackApplication(appliedRollback)).toContain("trust recovery rollback: ready");
    await expect(recoveryStore.getRecovery(recovery.id)).resolves.toMatchObject({
      id: recovery.id,
      status: "rolled_back",
      ready: false,
      actions: [
        expect.objectContaining({ status: "rolled_back" }),
        expect.objectContaining({ status: "rolled_back" })
      ]
    });
    await expect(new FileAgentReleaseA2ATrustRemediationRecoveryStore(recoveryStorePath).listRecoveries({
      releaseId: blocked.id,
      status: "rolled_back",
      ownerId: "identity-owner"
    })).resolves.toMatchObject([
      expect.objectContaining({
        id: recovery.id,
        status: "rolled_back"
      })
    ]);
    await rm(path.dirname(recoveryStorePath), { recursive: true, force: true });

    const strictTrustRecoveryPolicy = {
      ...trustPolicy,
      requireA2ATrustRecoveryClosure: true,
      requireA2ATrustRecoveryRehearsal: true
    };
    const missingClosureRelease = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: strictTrustRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch]
    }, {
      createdAt: "2026-05-25T00:00:16.400Z"
    });
    expect(missingClosureRelease.status).toBe("review_required");
    expect(missingClosureRelease.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust_recovery",
        status: "pending",
        required: true
      })
    ]));

    const recoveredRelease = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: strictTrustRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch],
      a2aTrustRecoveries: [recovery],
      a2aTrustRecoveryRehearsals: [rehearsal]
    }, {
      createdAt: "2026-05-25T00:00:16.500Z"
    });
    expect(recoveredRelease.status).toBe("ready");
    expect(recoveredRelease.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust_recovery",
        status: "passed",
        required: true,
        evidenceIds: expect.arrayContaining([recovery.id, rehearsal.id])
      })
    ]));
    expect(recoveredRelease.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "a2a_trust_rotation_alert_dispatch", passed: true }),
      expect.objectContaining({ kind: "a2a_trust_remediation_recovery", passed: true }),
      expect.objectContaining({ kind: "a2a_trust_remediation_rehearsal", passed: true })
    ]));
    expect(createAgentReleaseScorecard(recoveredRelease, {
      generatedAt: "2026-05-25T00:00:16.500Z"
    }).a2aTrust).toMatchObject({
      ready: true,
      readyRecoveries: 1,
      restorableRehearsals: 1,
      failedRehearsals: 0,
      staleRecoveries: 0,
      driftedRecoveries: 0
    });

    const strictFreshRecoveryPolicy = {
      ...strictTrustRecoveryPolicy,
      requireA2ATrustRecoveryFreshness: true,
      a2aTrustRecoveryMaxAgeMs: 100,
      a2aTrustRecoveryRehearsalMaxAgeMs: 100
    };
    const staleRecoveryRelease = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: strictFreshRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch],
      a2aTrustRecoveries: [recovery],
      a2aTrustRecoveryRehearsals: [rehearsal]
    }, {
      createdAt: "2026-05-25T00:00:17.000Z"
    });
    expect(staleRecoveryRelease.status).toBe("blocked");
    expect(staleRecoveryRelease.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust_recovery",
        status: "failed",
        required: true,
        metadata: expect.objectContaining({
          staleRecoveries: 1,
          staleRehearsals: 1,
          requireFreshness: true
        })
      })
    ]));
    const staleScorecard = createAgentReleaseScorecard(staleRecoveryRelease, {
      generatedAt: "2026-05-25T00:00:17.000Z"
    });
    expect(staleScorecard.a2aTrust).toMatchObject({
      ready: false,
      staleRecoveries: 1,
      staleRehearsals: 1,
      nextAction: "refresh_a2a_trust_recovery"
    });

    const freshRecovery = createAgentReleaseA2ATrustRemediationRecovery(blockedTrustPlan, [recoveredDispatch], {
      generatedAt: "2026-05-25T00:00:18.000Z",
      mode: "apply",
      actor: "trust-operator",
      approved: true,
      approvalId: "trust_repair_fresh_approval",
      approvedBy: "identity-owner"
    });
    const freshRehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(freshRecovery, {
      generatedAt: "2026-05-25T00:00:18.050Z",
      recoveredDispatches: [recoveredDispatch]
    });
    const driftedCurrentDispatch = a2aTrustDispatchResult({
      id: "a2a_trust_dispatch_new_current",
      releaseId: "rel_a2a_trust_blocked",
      peerId: "peer-card-blocked"
    });
    const noDriftPolicy = {
      ...strictTrustRecoveryPolicy,
      requireA2ATrustRecoveryNoDrift: true
    };
    const driftedRecoveryRelease = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: noDriftPolicy,
      a2aTrustDispatches: [driftedCurrentDispatch],
      a2aTrustRecoveries: [freshRecovery],
      a2aTrustRecoveryRehearsals: [freshRehearsal]
    }, {
      createdAt: "2026-05-25T00:00:18.100Z"
    });
    expect(driftedRecoveryRelease.status).toBe("blocked");
    expect(driftedRecoveryRelease.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust_recovery",
        status: "failed",
        metadata: expect.objectContaining({
          driftedRecoveries: 1,
          driftedRehearsals: 0,
          requireNoDrift: true
        })
      })
    ]));
    expect(createAgentReleaseScorecard(driftedRecoveryRelease, {
      generatedAt: "2026-05-25T00:00:18.100Z"
    }).a2aTrust).toMatchObject({
      ready: false,
      driftedRecoveries: 1,
      nextAction: "reconcile_a2a_trust_recovery_drift"
    });
  });

  it("attaches app proof promotion deltas as release evidence and gates", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "proof-promotion",
        requireContract: false,
        requireAppProofPromotionDelta: true,
        requireAppProofPromotionNoRegression: true,
        allowWarnings: false
      }
    }, {
      createdAt: "2026-05-23T00:00:04.000Z"
    });
    expect(release.status).toBe("review_required");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "app_proof_promotion_delta", status: "pending", required: true })
    ]));

    const baselineBundle = appProofBundleRecord("proof_baseline", 1, "rel_baseline", true);
    const candidateBundle = appProofBundleRecord("proof_candidate", 2, release.id, true);
    const comparison: AppProofBundleComparison = {
      id: "appproof_cmp_ready",
      baselineBundleId: baselineBundle.bundleId,
      candidateBundleId: candidateBundle.bundleId,
      baselineRecordId: baselineBundle.id,
      candidateRecordId: candidateBundle.id,
      baselineVersion: baselineBundle.version,
      candidateVersion: candidateBundle.version,
      generatedAt: "2026-05-23T00:00:05.000Z",
      fingerprint: "proof_comparison_ready",
      status: "improved",
      improvements: 1,
      regressions: 0,
      criticalRegressions: 0,
      changes: [],
      summary: "App proof promotion delta has no regressions."
    };
    const delta = createAgentReleaseAppProofPromotionDelta({
      targetEnvironment: "production",
      candidateReleaseId: release.id,
      candidateReleaseFingerprint: release.fingerprint,
      candidateBundle,
      baselineReleaseId: "rel_promoted",
      baselineSourceReleaseId: "rel_baseline",
      baselineReleaseFingerprint: "baseline_release_fingerprint",
      baselineBundle,
      comparison,
      generatedAt: "2026-05-23T00:00:05.000Z"
    });
    const enriched = createAgentReleaseRecordWithAppProofPromotionDelta(release, delta);

    expect(enriched.status).toBe("ready");
    expect(enriched.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: delta.id,
        kind: "app_proof_promotion_delta",
        passed: true,
        metadata: expect.objectContaining({
          targetEnvironment: "production",
          candidateRecordId: candidateBundle.id,
          baselineRecordId: baselineBundle.id,
          regressions: 0
        })
      })
    ]));
    expect(enriched.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "app_proof_promotion_delta",
        status: "passed",
        required: true,
        evidenceIds: [delta.id]
      })
    ]));
    const scorecard = createAgentReleaseScorecard(enriched, { generatedAt: "2026-05-23T00:00:06.000Z" });
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "app_proof_promotion_delta", status: "passed", score: 100 })
    ]));

    const regressedComparison: AppProofBundleComparison = {
      ...comparison,
      id: "appproof_cmp_regressed",
      fingerprint: "proof_comparison_regressed",
      status: "regressed",
      improvements: 0,
      regressions: 1,
      criticalRegressions: 1,
      summary: "App proof promotion delta regressed."
    };
    const regressedDelta = createAgentReleaseAppProofPromotionDelta({
      targetEnvironment: "production",
      candidateReleaseId: release.id,
      candidateReleaseFingerprint: release.fingerprint,
      candidateBundle,
      baselineReleaseId: "rel_promoted",
      baselineSourceReleaseId: "rel_baseline",
      baselineReleaseFingerprint: "baseline_release_fingerprint",
      baselineBundle,
      comparison: regressedComparison,
      generatedAt: "2026-05-23T00:00:07.000Z"
    });
    const blocked = createAgentReleaseRecordWithAppProofPromotionDelta(release, regressedDelta);
    expect(blocked.status).toBe("blocked");
    expect(blocked.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "app_proof_promotion_delta", status: "failed", required: true })
    ]));
  });

  it("refreshes workflow communication policy evidence after the release id is known", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "team-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: false,
        requireWorkflowEvalPass: false,
        requireSimulationPass: false,
        requireOptimizationEvidence: false,
        requireWorkflowOptimizationEvidence: false,
        requireWorkflowCommunicationProfileEvidence: true,
        requireWorkflowCommunicationPolicyEvidence: true,
        requireManualApproval: false,
        allowWarnings: false
      },
      workflowCommunicationPolicies: [workflowCommunicationPolicy]
    }, {
      createdAt: "2026-05-23T00:00:08.000Z"
    });
    const boundPolicy = {
      ...workflowCommunicationPolicy,
      releaseId: release.id,
      updatedAt: "2026-05-23T00:00:09.000Z",
      metadata: {
        source: "release_create",
        materializedForRelease: true,
        boundReleaseId: release.id
      }
    };

    const rebound = createAgentReleaseRecordWithWorkflowCommunicationPolicies(release, [boundPolicy], {
      metadata: {
        workflowCommunicationPolicyBinding: "release_create"
      }
    });

    expect(rebound.status).toBe("ready");
    expect(rebound.fingerprint).not.toBe(release.fingerprint);
    expect(rebound.metadata).toEqual(expect.objectContaining({
      workflowCommunicationPolicyBinding: "release_create",
      latestWorkflowCommunicationPolicyReleaseIds: [release.id]
    }));
    expect(rebound.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "communication_policy",
        status: "passed",
        evidenceIds: [`workflow_comm_policy_${workflowCommunicationPolicy.id}`]
      })
    ]));
    expect(rebound.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "workflow_communication_policy",
        metadata: expect.objectContaining({
          policyRecordId: workflowCommunicationPolicy.id,
          releaseId: release.id,
          policyMetadata: expect.objectContaining({
            boundReleaseId: release.id
          })
        })
      })
    ]));
  });

  it("binds model route policies into release evidence and gates", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "route-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: false,
        requireWorkflowEvalPass: false,
        requireSimulationPass: false,
        requireOptimizationEvidence: false,
        requireWorkflowOptimizationEvidence: false,
        requireModelRoutePolicyEvidence: true,
        requireWorkflowCommunicationProfileEvidence: false,
        requireWorkflowCommunicationPolicyEvidence: false,
        requireManualApproval: false,
        allowWarnings: false
      },
      modelRoutePolicies: [modelRoutePolicy]
    }, {
      createdAt: "2026-05-23T00:00:08.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_route_policy",
        status: "passed",
        required: true,
        evidenceIds: [`model_route_policy_${modelRoutePolicy.id}`],
        metadata: expect.objectContaining({
          policies: 1,
          promoted: 1,
          routerIds: ["release-model-router"],
          routedCalls: 24
        })
      })
    ]));
    expect(release.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: `model_route_policy_${modelRoutePolicy.id}`,
        kind: "model_route_policy",
        status: "promoted",
        passed: true,
        fingerprint: "model_route_policy_fingerprint",
        metadata: expect.objectContaining({
          policyRecordId: modelRoutePolicy.id,
          policyId: "release-model-route",
          routerId: "release-model-router",
          action: "promote-stable-provider",
          routePriorityCount: 1,
          evalGate: expect.objectContaining({ kind: "model.route" })
        })
      })
    ]));

    const scorecard = createAgentReleaseScorecard(release, {
      generatedAt: "2026-05-23T00:00:09.000Z"
    });
    expect(scorecard.optimization).toEqual(expect.objectContaining({
      modelRoutePolicies: 1,
      promotedModelRoutePolicies: 1,
      failedModelRoutePolicies: 0,
      modelRouteRouterIds: ["release-model-router"]
    }));
    expect(scorecard.dimensions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "model_route_policy",
        status: "passed",
        required: true,
        evidenceIds: [`model_route_policy_${modelRoutePolicy.id}`]
      })
    ]));
  });

  it("treats workflow evals and workflow optimization as release-gating evidence", () => {
    const coordinatedWorkflowEvalResult = workflowEvalResultWithSharedMemoryLease();
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "team-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: true,
        requireEvalPass: true,
        requireWorkflowEvalPass: true,
        requireSimulationPass: false,
        requireOptimizationEvidence: true,
        requireOptimizationAccepted: false,
        requireWorkflowOptimizationEvidence: true,
        requireWorkflowCommunicationProfileEvidence: true,
        requireWorkflowCommunicationPolicyEvidence: true,
        requireManualApproval: false,
        allowWarnings: false
      },
      workflowEvalResults: [coordinatedWorkflowEvalResult],
      frameworkCheckResult,
      workflowOptimizationResult,
      workflowRoomProofLinks: [
        {
          protocol: OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL,
          workflowId: workflow.id,
          status: "release_ready",
          tone: "good",
          headline: "Release-pinned workflow proof",
          decision: "Use release scorecard as the pinned Workflow proof drilldown.",
          nextAction: "Inspect release scorecard",
          releasePinned: true,
          route: "releases",
          metrics: {
            pendingGraphProposals: 0,
            graphReceipts: 1,
            blockers: 0,
            teamEvalSuites: 1,
            teamEvalCases: 1,
            passedTeamEvalSuites: 1,
            failedTeamEvalSuites: 0,
            failedTeamEvalCases: 0,
            releaseTeamEvalSuites: 1,
            workflowOptimizationRuns: 1,
            optimizationAccepted: 1,
            passedOptimizationRuns: 1,
            failedOptimizationRuns: 0
          },
          rows: [
            {
              id: "release",
              label: "Release Pin",
              value: "pinned",
              detail: "Release scorecard carries team proof and optimization evidence.",
              tone: "good"
            }
          ]
        }
      ],
      workflowCommunicationAdaptation,
      workflowCommunicationPolicies: [workflowCommunicationPolicy],
      artifacts: [
        {
          id: "workflow_release_team_workflow",
          kind: "workflow",
          uri: "omega://framework/release-team/workflows/release_team_workflow.json"
        }
      ]
    }, {
      createdAt: "2026-05-23T00:00:04.000Z"
    });

    expect(release.status).toBe("ready");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "eval",
        status: "passed",
        evidenceIds: ["workflow_eval_release_team_eval"],
        metadata: expect.objectContaining({
          workflowEvalSuites: 1,
          sharedMemoryLease: expect.objectContaining({
            judges: 1,
            failedReviews: 0,
            refs: 1,
            ready: true
          })
        })
      }),
      expect.objectContaining({
        id: "framework_check",
        status: "passed",
        evidenceIds: ["framework_check_release-framework"]
      }),
      expect.objectContaining({
        id: "optimization",
        status: "passed",
        evidenceIds: ["workflow_opt_release_team_optimization"]
      }),
      expect.objectContaining({
        id: "communication_profile",
        status: "passed",
        required: true,
        evidenceIds: ["workflow_comm_profile_release-team-communication-profile"],
        metadata: expect.objectContaining({ recommendations: 1, evidenceItems: 1 })
      }),
      expect.objectContaining({
        id: "communication_policy",
        status: "passed",
        required: true,
        evidenceIds: ["workflow_comm_policy_wcp_release_team_communication_v1"],
        metadata: expect.objectContaining({ policies: 1, promoted: 1 })
      })
    ]));
    expect(release.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_eval_release_team_eval",
        kind: "workflow_eval_suite",
        passed: true,
        metadata: expect.objectContaining({
          workflowId: workflow.id,
	          communicationEfficiency: expect.objectContaining({
	            judges: 1,
	            passedJudges: 1,
	            failedJudges: 0,
	            averageScore: 0.96,
            minimumScore: 0.96,
            totalEvents: 8,
            usefulEvents: 8,
	            usefulInteractionRatio: 1,
	            redundantMessages: 0
	          }),
	          communicationTopology: expect.objectContaining({
	            judges: 1,
	            passedJudges: 1,
	            failedJudges: 0,
	            averageScore: 0.96,
	            minimumScore: 0.96,
	            edgeEvents: 5,
	            uniqueRoutes: 3,
	            maximumDensity: 0.5,
	            duplicateEdges: 0
	          }),
          handoffPolicy: expect.objectContaining({
            judges: 1,
            passedJudges: 1,
            failedJudges: 0,
            observedHandoffs: 1,
            passedHandoffs: 1,
            violationHandoffs: 0,
            contextLeases: 1,
            expectedEvidenceRefs: ["release-risk-review"],
            routeTargets: ["reviewer"],
            routeSummaries: [
              expect.objectContaining({
                toAgentId: "reviewer",
                observedHandoffs: 1,
                passedHandoffs: 1,
                contextLeases: 1,
                expectedEvidenceRefs: ["release-risk-review"]
              })
            ]
          }),
          sharedMemoryLease: expect.objectContaining({
            judges: 1,
            passedJudges: 1,
            failedJudges: 0,
            reviews: 1,
            passedReviews: 1,
            failedReviews: 0,
            blocks: 1,
            refs: 1,
            operations: ["read"]
          }),
	          coordinationQuality: expect.objectContaining({
	            judges: 1,
	            passedJudges: 1,
            failedJudges: 0,
            averageScore: 0.96,
            minimumScore: 0.96
          })
        })
      }),
      expect.objectContaining({
        id: "framework_check_release-framework",
        kind: "framework_bundle_check",
        passed: true,
        metadata: expect.objectContaining({ files: 6, manifestId: "release-framework" })
      }),
      expect.objectContaining({
        id: "workflow_opt_release_team_optimization",
        kind: "workflow_optimization_run",
        passed: true,
        metadata: expect.objectContaining({ selectedWorkflowId: workflow.id })
      }),
      expect.objectContaining({
        kind: "workflow_room_proof_link",
        status: "release_ready",
        passed: true,
        metadata: expect.objectContaining({
          protocol: OMEGA_WORKFLOW_ROOM_PROOF_LINK_PROTOCOL,
          workflowId: workflow.id,
          releasePinned: true,
          metrics: expect.objectContaining({
            teamEvalSuites: 1,
            workflowOptimizationRuns: 1,
            optimizationAccepted: 1
          })
        })
      }),
      expect.objectContaining({
        id: "workflow_comm_profile_release-team-communication-profile",
        kind: "workflow_communication_profile",
        passed: true,
        metadata: expect.objectContaining({
          profileId: "release-team-communication-profile",
          recommendations: 1,
          evidenceCount: 1
        })
      }),
      expect.objectContaining({
        id: "workflow_comm_policy_wcp_release_team_communication_v1",
        kind: "workflow_communication_policy",
        status: "promoted",
        passed: true,
        metadata: expect.objectContaining({
          policyId: "release-team-communication",
          workflowOptimizationResultId: workflowOptimizationResult.id,
          evidenceCount: workflowCommunicationAdaptation.evidenceCount
        })
      }),
      expect.objectContaining({
        id: "workflow_release_team_workflow",
        kind: "artifact"
      })
    ]));
    expect(() => assertAgentReleaseReady(release)).not.toThrow();
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:06.000Z" });
    expect(scorecard).toMatchObject({
      readiness: "promotable",
      score: 100,
      evals: expect.objectContaining({
        workflowSuites: 1,
        multiAgentSuites: 1,
        teamPassed: 1,
        workflowIds: [workflow.id]
      }),
      optimization: expect.objectContaining({
        workflowRuns: 1,
        multiAgentRuns: 1,
        teamPassed: 1,
        selectedWorkflowIds: [workflow.id]
      }),
      multiAgent: expect.objectContaining({
        workflowEvalSuites: 1,
        workflowOptimizationRuns: 1,
        workflowRoomProofLinks: 1,
        releaseReadyWorkflowRoomProofLinks: 1,
        blockedWorkflowRoomProofLinks: 0,
        workflowRoomProofLinkStatuses: ["release_ready"],
        communicationProfiles: 1,
        communicationPolicies: 1,
        releaseReadyCommunicationPolicies: 1,
        communicationProfileRecommendations: 1,
        communicationProfileEvidenceItems: 1,
        communicationEfficiencyJudges: 1,
        passedCommunicationEfficiencyJudges: 1,
        failedCommunicationEfficiencyJudges: 0,
        averageCommunicationEfficiencyScore: 0.96,
        minimumCommunicationEfficiencyScore: 0.96,
        communicationEfficiencyTotalEvents: 8,
        communicationEfficiencyUsefulEvents: 8,
        averageUsefulInteractionRatio: 1,
        minimumUsefulInteractionRatio: 1,
	        communicationEfficiencyRedundantMessages: 0,
	        communicationEfficiencyDuplicateMessageGroups: 0,
	        communicationTopologyJudges: 1,
	        passedCommunicationTopologyJudges: 1,
	        failedCommunicationTopologyJudges: 0,
	        averageCommunicationTopologyScore: 0.96,
	        minimumCommunicationTopologyScore: 0.96,
	        communicationTopologyEdgeEvents: 5,
	        communicationTopologyUniqueRoutes: 3,
	        maximumCommunicationTopologyDensity: 0.5,
	        maximumCommunicationTopologyFanout: 1,
	        maximumCommunicationTopologyDepth: 2,
	        communicationTopologyDisconnectedComponents: 0,
	        communicationTopologyDuplicateEdges: 0,
	        communicationTopologyDuplicateEdgeGroups: 0,
	        maximumCommunicationTopologyEventsPerRoute: 2,
        handoffPolicyJudges: 1,
        passedHandoffPolicyJudges: 1,
        failedHandoffPolicyJudges: 0,
        averageHandoffPolicyScore: 0.96,
        minimumHandoffPolicyScore: 0.96,
        handoffPolicyObservedHandoffs: 1,
        handoffPolicyPassedHandoffs: 1,
        handoffPolicyViolationHandoffs: 0,
        handoffPolicyContextLeases: 1,
        handoffPolicyExpectedEvidenceRefs: ["release-risk-review"],
        handoffPolicyExpectedEvidenceRefsCount: 1,
        handoffPolicyRouteTargets: ["reviewer"],
        handoffPolicyRouteSummaries: [
          expect.objectContaining({
            toAgentId: "reviewer",
            observedHandoffs: 1,
            passedHandoffs: 1,
            contextLeases: 1,
            expectedEvidenceRefs: ["release-risk-review"]
          })
        ],
        sharedMemoryLeaseJudges: 1,
        passedSharedMemoryLeaseJudges: 1,
        failedSharedMemoryLeaseJudges: 0,
        averageSharedMemoryLeaseScore: 1,
        minimumSharedMemoryLeaseScore: 1,
        sharedMemoryLeaseReviews: 1,
        passedSharedMemoryLeaseReviews: 1,
        failedSharedMemoryLeaseReviews: 0,
        sharedMemoryLeaseBlocks: 1,
        sharedMemoryLeaseRefs: 1,
        sharedMemoryLeaseOperations: ["read"],
	        coordinationQualityJudges: 1,
        passedCoordinationQualityJudges: 1,
        failedCoordinationQualityJudges: 0,
        averageCoordinationQualityScore: 0.96,
        minimumCoordinationQualityScore: 0.96,
        ready: true
      }),
      teamProtocol: expect.objectContaining({
        status: "ready",
        ready: true,
        profileReady: true,
        policyReady: true,
        topologyReady: true,
        evidenceRecords: 3,
        communicationProfiles: 1,
        communicationPolicies: 1,
        communicationTopologyEvidenceRecords: 1,
        communicationTopologyJudges: 1,
        failedCommunicationTopologyJudges: 0,
        communicationTopologyDuplicateEdges: 0,
        communicationTopologyDisconnectedComponents: 0,
        maximumCommunicationTopologyEventsPerRoute: 2,
        releaseReadyCommunicationPolicies: 1,
        failedCommunicationProfiles: 0,
        failedCommunicationPolicies: 0,
        acceptedCommunicationPolicies: 0,
        promotedCommunicationPolicies: 1,
        communicationPolicyRecordIds: [workflowCommunicationPolicy.id],
        recommendationCount: 0,
        nextAction: "ready",
        recommendations: []
      })
    });
	    expect(formatAgentReleaseScorecard(scorecard)).toContain("Multi-agent: 1 workflow eval suites, 1 workflow optimization runs, 1 communication profiles, 1 communication policies");
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Workflow room proof links: 1 links, 1 release ready, 0 blocked");
	    expect(formatAgentReleaseScorecard(scorecard)).toContain("Communication efficiency: 1 judge, 0 failed, avg 0.96, useful 1");
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Communication topology: 1 judge, 0 failed, density 0.5, duplicate edges 0");
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Handoff route policy: 1 judge, 0 failed, observed 1, violations 0");
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Shared memory lease: 1 judge, 0 failed, reviews 1/1, refs 1");
	    expect(formatAgentReleaseScorecard(scorecard)).toContain("Coordination quality: 1 judge, 0 failed, avg 0.96, min 0.96");
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Team protocol: 1 profiles, 1 policies, 1 release ready, 0 failed policies");
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Team protocol next action: ready");
    const remediationPlan = createAgentReleaseTeamProtocolRemediationPlan(scorecard, { generatedAt: "2026-05-23T00:00:06.000Z" });
    expect(remediationPlan).toMatchObject({
      releaseId: release.id,
      ready: true,
      nextAction: "ready",
      actions: []
    });
    expect(summarizeAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toMatchObject({
      ready: true,
      actions: 0,
      blockedActions: 0
    });
    expect(formatAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toContain("Team Protocol remediation plan: ready");
  });

  it("blocks release scorecards when shared-memory lease safety fails", () => {
    const releasePolicy = {
      id: "shared-memory-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSharedMemoryLeaseSafety: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: releasePolicy,
      workflowEvalResults: [workflowEvalResultWithSharedMemoryLease({ id: "release_team_eval_shared_memory_baseline", leasePassed: true })]
    }, {
      createdAt: "2026-05-23T00:00:06.100Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: releasePolicy,
      workflowEvalResults: [workflowEvalResultWithSharedMemoryLease({ id: "release_team_eval_shared_memory_failed", leasePassed: false, suitePassed: true })]
    }, {
      createdAt: "2026-05-23T00:00:06.200Z"
    });

    expect(candidate.status).toBe("blocked");
    expect(candidate.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "eval",
        status: "failed",
        required: true,
        summary: expect.stringContaining("shared-memory lease safety"),
        metadata: expect.objectContaining({
          requireSharedMemoryLeaseSafety: true,
          sharedMemoryLease: expect.objectContaining({
            judges: 1,
            failedJudges: 1,
            failedReviews: 1,
            failedRefs: 1,
            failedChecks: 1,
            ready: false
          })
        })
      })
    ]));

    const baselineScorecard = createAgentReleaseScorecard(baseline, { generatedAt: "2026-05-23T00:00:06.300Z" });
    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:06.300Z" });
    expect(candidateScorecard).toMatchObject({
      readiness: "blocked",
      multiAgent: expect.objectContaining({
        sharedMemoryLeaseJudges: 1,
        failedSharedMemoryLeaseJudges: 1,
        failedSharedMemoryLeaseReviews: 1,
        sharedMemoryLeaseFailedRefs: 1,
        sharedMemoryLeaseFailedChecks: 1,
        sharedMemoryLeaseIssues: expect.arrayContaining([
          "missing permission write_back",
          "block memblock_release_review is not attached to agent reviewer"
        ]),
        ready: false
      })
    });
    expect(formatAgentReleaseScorecard(candidateScorecard)).toContain("Shared memory lease: 1 judge, 1 failed, reviews 0/1, refs 1");

    const leasePlan = createAgentReleaseSharedMemoryLeaseRemediationPlan(candidateScorecard, {
      generatedAt: "2026-05-23T00:00:06.350Z"
    });
    expect(leasePlan).toMatchObject({
      releaseId: candidate.id,
      ready: false,
      nextAction: "repair_shared_memory_lease_permissions",
      actions: expect.arrayContaining([
        expect.objectContaining({
          action: "repair_shared_memory_lease_permissions",
          status: "blocked",
          evidenceIds: ["workflow_eval_release_team_eval_shared_memory_failed"]
        }),
        expect.objectContaining({
          action: "repair_shared_memory_lease_refs",
          status: "blocked"
        }),
        expect.objectContaining({
          action: "repair_shared_memory_lease_writeback",
          status: "blocked"
        }),
        expect.objectContaining({
          action: "rerun_shared_memory_lease_eval",
          status: "blocked"
        })
      ])
    });
    expect(summarizeAgentReleaseSharedMemoryLeaseRemediationPlan(leasePlan)).toMatchObject({
      releaseId: candidate.id,
      actions: 5,
      blockedActions: 4,
      warningActions: 1
    });
    expect(formatAgentReleaseSharedMemoryLeaseRemediationPlan(leasePlan)).toContain("repair_shared_memory_lease_permissions");

    const comparison = compareAgentReleaseScorecards(baselineScorecard, candidateScorecard, {
      generatedAt: "2026-05-23T00:00:06.400Z"
    });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "multi_agent.failedSharedMemoryLeaseReviews",
        category: "multi_agent",
        severity: "blocking",
        direction: "regressed"
      }),
      expect.objectContaining({
        id: "multi_agent.sharedMemoryLeaseFailedRefs",
        category: "multi_agent",
        severity: "blocking",
        direction: "regressed"
      })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-05-23T00:00:06.500Z"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "shared_memory_lease_regression",
        severity: "critical",
        releaseId: candidate.id
      })
    ]));
  });

  it("pins shared-memory lease learning proof into release gates and scorecards", () => {
    const releasePolicy = {
      id: "shared-memory-learning-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: false,
      requireWorkflowEvalPass: false,
      requireSharedMemoryLeaseLearningEvidence: true,
      requireSharedMemoryLeaseLearningApplied: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const needsReviewEvidence: AgentReleaseEvidence = {
      id: "shared_memory_lease_learning_proof_release_1_plan_1",
      kind: "shared_memory_lease_learning_proof",
      status: "needs_review",
      passed: false,
      score: 0.5,
      summary: "1/1 learning applied; 1/2 actions matched; Review uncovered remediation actions.",
      metadata: {
        protocol: "omega-shared-memory-lease-learning-proof/v0",
        releaseId: "release_1",
        remediationPlanId: "plan_1",
        available: true,
        total: 1,
        pending: 0,
        approved: 0,
        applied: 1,
        highRisk: 0,
        required: 0,
        remediationActionIds: ["action_a", "action_b"],
        matchedActionIds: ["action_a"],
        missingActionIds: ["action_b"],
        nextAction: "Review uncovered remediation actions"
      }
    };
    const blocked = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: releasePolicy,
      sharedMemoryLeaseLearningProofEvidence: [needsReviewEvidence]
    }, {
      createdAt: "2026-06-01T07:00:00.000Z"
    });

    expect(blocked.status).toBe("blocked");
    expect(blocked.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "shared_memory_lease_learning",
        status: "failed",
        required: true,
        evidenceIds: ["shared_memory_lease_learning_proof_release_1_plan_1"],
        metadata: expect.objectContaining({
          proofs: 1,
          missingActions: 1,
          pendingReviews: 0,
          requireSharedMemoryLeaseLearningApplied: true
        })
      })
    ]));

    const readyEvidence: AgentReleaseEvidence = {
      ...needsReviewEvidence,
      id: "shared_memory_lease_learning_proof_release_1_plan_1_ready",
      status: "ready",
      passed: true,
      score: 1,
      summary: "2/2 learning applied; 2/2 actions matched; Inspect applied shared-memory lease learning.",
      metadata: {
        ...(needsReviewEvidence.metadata ?? {}),
        total: 2,
        applied: 2,
        matchedActionIds: ["action_a", "action_b"],
        missingActionIds: [],
        nextAction: "Inspect applied shared-memory lease learning"
      }
    };
    const ready = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: releasePolicy,
      sharedMemoryLeaseLearningProofEvidence: [readyEvidence]
    }, {
      createdAt: "2026-06-01T07:00:01.000Z"
    });

    expect(ready.status).toBe("ready");
    expect(ready.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "shared_memory_lease_learning",
        status: "passed",
        required: true,
        evidenceIds: ["shared_memory_lease_learning_proof_release_1_plan_1_ready"]
      })
    ]));
    const scorecard = createAgentReleaseScorecard(ready, { generatedAt: "2026-06-01T07:00:02.000Z" });
    expect(scorecard.multiAgent).toMatchObject({
      sharedMemoryLeaseLearningProofs: 1,
      readySharedMemoryLeaseLearningProofs: 1,
      sharedMemoryLeaseLearningTotalReviews: 2,
      sharedMemoryLeaseLearningAppliedReviews: 2,
      sharedMemoryLeaseLearningMissingActions: 0,
      sharedMemoryLeaseLearningReady: true
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Shared memory lease learning: 1 proof, 1 ready, pending 0, missing actions 0");
  });

  it("does not mark shared-memory lease learning ready from mixed release, plan, or action proof posture", () => {
    const releasePolicy = {
      id: "shared-memory-learning-scope-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: false,
      requireWorkflowEvalPass: false,
      requireSharedMemoryLeaseLearningEvidence: true,
      requireSharedMemoryLeaseLearningApplied: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const scopedEvidence = (scope: {
      readonly id: string;
      readonly releaseId: string;
      readonly remediationPlanId: string;
      readonly remediationActionIds: readonly string[];
      readonly matchedActionIds: readonly string[];
    }): AgentReleaseEvidence => ({
      id: scope.id,
      kind: "shared_memory_lease_learning_proof",
      status: "ready",
      passed: true,
      score: 1,
      summary: "Scoped shared-memory lease learning proof is ready.",
      metadata: {
        protocol: "omega-shared-memory-lease-learning-proof/v0",
        releaseId: scope.releaseId,
        remediationPlanId: scope.remediationPlanId,
        available: true,
        total: scope.matchedActionIds.length,
        pending: 0,
        approved: 0,
        applied: scope.matchedActionIds.length,
        highRisk: 0,
        required: 0,
        remediationActionIds: scope.remediationActionIds,
        matchedActionIds: scope.matchedActionIds,
        missingActionIds: [],
        nextAction: "Inspect applied shared-memory lease learning"
      }
    });
    const mixedScope = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: releasePolicy,
      sharedMemoryLeaseLearningProofEvidence: [
        scopedEvidence({
          id: "shared_memory_lease_learning_proof_scope_release_a_plan_a_action_a",
          releaseId: "release_a",
          remediationPlanId: "plan_a",
          remediationActionIds: ["action_a"],
          matchedActionIds: ["action_a"]
        }),
        scopedEvidence({
          id: "shared_memory_lease_learning_proof_scope_release_b_plan_a_action_b",
          releaseId: "release_b",
          remediationPlanId: "plan_a",
          remediationActionIds: ["action_b"],
          matchedActionIds: ["action_b"]
        }),
        scopedEvidence({
          id: "shared_memory_lease_learning_proof_scope_release_a_plan_b_action_c",
          releaseId: "release_a",
          remediationPlanId: "plan_b",
          remediationActionIds: ["action_c"],
          matchedActionIds: ["action_c"]
        }),
        scopedEvidence({
          id: "shared_memory_lease_learning_proof_scope_release_a_plan_a_action_d_borrowed",
          releaseId: "release_a",
          remediationPlanId: "plan_a",
          remediationActionIds: ["action_d"],
          matchedActionIds: ["action_unrelated"]
        })
      ]
    }, {
      createdAt: "2026-06-01T07:00:03.000Z"
    });

    expect(mixedScope.status).toBe("blocked");
    expect(mixedScope.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "shared_memory_lease_learning",
        status: "failed",
        metadata: expect.objectContaining({
          scopeMismatches: 3,
          releaseIds: ["release_a", "release_b"],
          remediationPlanIds: ["plan_a", "plan_b"],
          missingActionIds: expect.arrayContaining(["action_d"])
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(mixedScope, { generatedAt: "2026-06-01T07:00:04.000Z" });
    expect(scorecard.multiAgent).toMatchObject({
      sharedMemoryLeaseLearningProofs: 4,
      sharedMemoryLeaseLearningMissingActions: 1,
      sharedMemoryLeaseLearningReady: false
    });
    expect(scorecard.multiAgent.sharedMemoryLeaseLearningMissingActionIds).toEqual(expect.arrayContaining(["action_d"]));
  });

  it("does not mark shared-memory lease learning ready from unscoped applied proof posture", () => {
    const releasePolicy = {
      id: "shared-memory-learning-unscoped-release",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: false,
      requireWorkflowEvalPass: false,
      requireSharedMemoryLeaseLearningEvidence: true,
      requireSharedMemoryLeaseLearningApplied: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const unscopedEvidence: AgentReleaseEvidence = {
      id: "shared_memory_lease_learning_proof_unscoped_applied",
      kind: "shared_memory_lease_learning_proof",
      status: "ready",
      passed: true,
      score: 1,
      summary: "2/2 learning applied, but no scoped action ids were preserved.",
      metadata: {
        protocol: "omega-shared-memory-lease-learning-proof/v0",
        releaseId: "release_unscoped",
        remediationPlanId: "plan_unscoped",
        available: true,
        total: 2,
        pending: 0,
        approved: 0,
        applied: 2,
        highRisk: 0,
        required: 0,
        remediationActionIds: [],
        matchedActionIds: [],
        missingActionIds: [],
        nextAction: "Inspect applied shared-memory lease learning"
      }
    };

    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: releasePolicy,
      sharedMemoryLeaseLearningProofEvidence: [unscopedEvidence]
    }, {
      createdAt: "2026-06-01T07:00:05.000Z"
    });

    expect(release.status).toBe("blocked");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "shared_memory_lease_learning",
        status: "failed",
        metadata: expect.objectContaining({
          unscopedActionProofs: 1,
          scopeMismatches: 1,
          missingActions: 0
        })
      })
    ]));
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-06-01T07:00:06.000Z" });
    expect(scorecard.multiAgent).toMatchObject({
      sharedMemoryLeaseLearningProofs: 1,
      sharedMemoryLeaseLearningMissingActions: 0,
      sharedMemoryLeaseLearningUnscopedActionProofs: 1,
      sharedMemoryLeaseLearningReady: false
    });
  });

  it("turns communication topology failures into Team Protocol remediation actions", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "team-release-topology-remediation",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: false,
        requireWorkflowEvalPass: true,
        requireSimulationPass: false,
        requireOptimizationEvidence: false,
        requireWorkflowOptimizationEvidence: false,
        requireWorkflowCommunicationProfileEvidence: true,
        requireWorkflowCommunicationPolicyEvidence: true,
        requireManualApproval: false,
        allowWarnings: false
      },
      workflowEvalResults: [
        workflowEvalResultWithCoordination({
          id: "release_team_eval_topology_action",
          passed: false,
          score: 0.68,
          componentScores: [0.95, 0.95]
        })
      ],
      workflowCommunicationAdaptation,
      workflowCommunicationPolicies: [workflowCommunicationPolicy]
    }, {
      createdAt: "2026-05-23T00:00:06.500Z"
    });

    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:06.600Z" });
    expect(scorecard.teamProtocol).toMatchObject({
      status: "failed",
      ready: false,
      profileReady: true,
      policyReady: true,
      topologyReady: false,
      communicationTopologyEvidenceRecords: 1,
      communicationTopologyEvidenceIds: ["workflow_eval_release_team_eval_topology_action"],
      communicationTopologyJudges: 1,
      failedCommunicationTopologyJudges: 1,
      communicationTopologyDuplicateEdges: 4,
      communicationTopologyDuplicateEdgeGroups: 1,
      communicationTopologyDisconnectedComponents: 1,
      maximumCommunicationTopologyEventsPerRoute: 5,
      maximumCommunicationTopologyDensity: 0.9,
      maximumCommunicationTopologyFanout: 3,
      maximumCommunicationTopologyDepth: 5,
      recommendationCount: 1,
      nextAction: "reshape_communication_topology",
      recommendations: [
        expect.objectContaining({
          action: "reshape_communication_topology",
          priority: "critical",
          evidenceIds: ["workflow_eval_release_team_eval_topology_action"]
        })
      ]
    });

    const remediationPlan = createAgentReleaseTeamProtocolRemediationPlan(scorecard, { generatedAt: "2026-05-23T00:00:06.700Z" });
    expect(remediationPlan).toMatchObject({
      releaseId: release.id,
      ready: false,
      nextAction: "reshape_communication_topology",
      actions: [
        expect.objectContaining({
          action: "reshape_communication_topology",
          priority: "critical",
          status: "blocked",
          evidenceIds: ["workflow_eval_release_team_eval_topology_action"],
          commands: expect.arrayContaining([
            "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --base-profile communication.profile.json --profile-out communication.profile.json",
            "omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json --base-profile communication.profile.json --protocol-id team-coordination --status promoted --reviewer reviewer --record"
          ])
        })
      ]
    });
    expect(summarizeAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toMatchObject({
      ready: false,
      actions: 1,
      blockedActions: 1,
      criticalActions: 1
    });
    expect(formatAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toContain("reshape_communication_topology");
  });

  it("keeps required workflow eval and optimization evidence separate from single-agent evidence", () => {
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: {
        id: "team-evidence-required",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: true,
        requireWorkflowEvalPass: true,
        requireSimulationPass: false,
        requireOptimizationEvidence: false,
        requireWorkflowOptimizationEvidence: true,
        requireWorkflowCommunicationProfileEvidence: true,
        requireManualApproval: false,
        allowWarnings: false
      },
      evalResults: [evalResult],
      optimizationResult: {
        id: "agent_only_optimization",
        accepted: false,
        selected: {
          candidate: { id: "baseline", agent },
          score: 1,
          passed: true,
          evalResults: [evalResult],
          simulationResults: [],
          violations: []
        },
        baseline: {
          candidate: { id: "baseline", agent },
          score: 1,
          passed: true,
          evalResults: [evalResult],
          simulationResults: [],
          violations: []
        },
        candidates: [],
        constraints: {
          minScore: 1,
          minImprovement: 0,
          requireAllPassed: true,
          maxFailedSuites: 0,
          maxFailedScenarios: 0
        }
      }
    }, {
      createdAt: "2026-05-23T00:00:07.000Z"
    });

    expect(release.status).toBe("review_required");
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "eval",
        status: "pending",
        required: true,
        metadata: expect.objectContaining({ agentEvalSuites: 1, workflowEvalSuites: 0, requireWorkflowEvalPass: true })
      }),
      expect.objectContaining({
        id: "optimization",
        status: "pending",
        required: true,
        metadata: expect.objectContaining({ agentRuns: 1, workflowRuns: 0, requireWorkflowOptimizationEvidence: true })
      }),
      expect.objectContaining({
        id: "communication_profile",
        status: "pending",
        required: true
      })
    ]));
    const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:08.000Z" });
    expect(scorecard).toMatchObject({
      readiness: "needs_review",
      evals: expect.objectContaining({ agentSuites: 1, workflowSuites: 0, multiAgentSuites: 0 }),
      optimization: expect.objectContaining({ agentRuns: 1, workflowRuns: 0, multiAgentRuns: 0 }),
      multiAgent: expect.objectContaining({ workflowEvalSuites: 0, workflowOptimizationRuns: 0, communicationProfiles: 0, ready: false }),
      teamProtocol: expect.objectContaining({
        status: "missing",
        ready: false,
        communicationProfiles: 0,
        communicationPolicies: 0,
        recommendationCount: 2,
        nextAction: "attach_communication_profile",
        // Priority follows the policy: this policy requires communication
        // PROFILE evidence but not communication POLICY evidence, so only the
        // first recommendation blocks promotion (OMEGA-QA-017).
        recommendations: expect.arrayContaining([
          expect.objectContaining({ action: "attach_communication_profile", priority: "critical" }),
          expect.objectContaining({ action: "attach_communication_policy", priority: "warning" })
        ])
      })
    });
    // A scorecard carrying a critical remediation item can never read 100/promotable.
    expect(scorecard.criticalRemediationActions).toContain("attach_communication_profile");
    expect(scorecard.score).toBeLessThan(100);
    expect(scorecard.readiness).not.toBe("promotable");
    const remediationPlan = createAgentReleaseTeamProtocolRemediationPlan(scorecard, { generatedAt: "2026-05-23T00:00:08.000Z" });
    expect(remediationPlan).toMatchObject({
      releaseId: release.id,
      ready: false,
      nextAction: "attach_communication_profile",
      actions: expect.arrayContaining([
        expect.objectContaining({
          action: "attach_communication_profile",
          priority: "critical",
          status: "blocked",
          commands: expect.arrayContaining([
            "omega workflow adapt-communication --workflow-eval-result workflow.eval.json --profile-out communication.profile.json"
          ])
        }),
        expect.objectContaining({
          action: "attach_communication_policy",
          priority: "warning"
        })
      ])
    });
    expect(summarizeAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toMatchObject({
      ready: false,
      actions: 2,
      // Only the profile action is required by this policy, so only it blocks.
      blockedActions: 1,
      criticalActions: 1
    });
    expect(formatAgentReleaseTeamProtocolRemediationPlan(remediationPlan)).toContain("Next action: attach_communication_profile");
  });

  it("compares release scorecards across multi-agent eval and optimization readiness", () => {
    const teamPolicy = {
      id: "team-release-comparison",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: true,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      evalResults: [evalResult]
    }, {
      createdAt: "2026-05-23T00:00:09.000Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      evalResults: [evalResult],
      workflowEvalResults: [workflowEvalResult],
      workflowOptimizationResult
    }, {
      createdAt: "2026-05-23T00:00:10.000Z"
    });

    expect(baseline.status).toBe("review_required");
    expect(candidate.status).toBe("ready");
    const comparison = compareAgentReleaseRecords(baseline, candidate, { generatedAt: "2026-05-23T00:00:11.000Z" });
    expect(comparison).toMatchObject({
      baselineReleaseId: baseline.id,
      candidateReleaseId: candidate.id,
      readiness: "improved",
      regressions: 0,
      blockingRegressions: 0
    });
    expect(comparison.scoreDelta).toBeGreaterThan(0);
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "multi_agent.workflowEvalSuites", direction: "improved" }),
      expect.objectContaining({ id: "multi_agent.workflowOptimizationRuns", direction: "improved" }),
      expect.objectContaining({ id: "readiness.state", direction: "improved" })
    ]));

    const scorecardComparison = compareAgentReleaseScorecards(
      createAgentReleaseScorecard(baseline, { generatedAt: "2026-05-23T00:00:11.000Z" }),
      createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:11.000Z" }),
      { generatedAt: "2026-05-23T00:00:11.000Z" }
    );
    expect(summarizeAgentReleaseScorecardComparison(scorecardComparison)).toMatchObject({
      scoreDelta: comparison.scoreDelta,
      improvements: comparison.improvements,
      regressions: 0
    });
    expect(formatAgentReleaseScorecardComparison(scorecardComparison)).toContain("Omega release scorecard comparison");
  });

  it("compares release scorecards across coordination quality regressions", () => {
    const teamPolicy = {
      id: "team-release-coordination-comparison",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [workflowEvalResultWithCoordination({ id: "release_team_eval_coordination_baseline" })]
    }, {
      createdAt: "2026-05-23T00:00:11.100Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [
        workflowEvalResultWithCoordination({
          id: "release_team_eval_coordination_regressed",
          passed: false,
          score: 0.68,
          componentScores: [0.72, 0.58]
        })
      ]
    }, {
      createdAt: "2026-05-23T00:00:11.200Z"
    });

    const baselineScorecard = createAgentReleaseScorecard(baseline, { generatedAt: "2026-05-23T00:00:11.300Z" });
    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:11.300Z" });
    expect(candidateScorecard.multiAgent).toMatchObject({
      communicationEfficiencyJudges: 1,
      failedCommunicationEfficiencyJudges: 1,
      averageCommunicationEfficiencyScore: 0.68,
      minimumCommunicationEfficiencyScore: 0.68,
      communicationEfficiencyTotalEvents: 10,
      communicationEfficiencyUsefulEvents: 5,
      averageUsefulInteractionRatio: 0.5,
      minimumUsefulInteractionRatio: 0.5,
	      communicationEfficiencyRedundantMessages: 3,
	      communicationEfficiencyDuplicateMessageGroups: 1,
	      communicationTopologyJudges: 1,
	      failedCommunicationTopologyJudges: 1,
	      averageCommunicationTopologyScore: 0.68,
	      minimumCommunicationTopologyScore: 0.68,
	      communicationTopologyEdgeEvents: 10,
	      communicationTopologyUniqueRoutes: 2,
	      maximumCommunicationTopologyDensity: 0.9,
	      maximumCommunicationTopologyFanout: 3,
	      maximumCommunicationTopologyDepth: 5,
	      communicationTopologyDisconnectedComponents: 1,
	      communicationTopologyDuplicateEdges: 4,
	      communicationTopologyDuplicateEdgeGroups: 1,
	      maximumCommunicationTopologyEventsPerRoute: 5,
	      coordinationQualityJudges: 1,
      failedCoordinationQualityJudges: 1,
      averageCoordinationQualityScore: 0.68,
      minimumCoordinationQualityScore: 0.68,
      coordinationQualityFailedComponents: 2,
      coordinationQualityComponentFailures: 2,
      coordinationQualityFailedComponentNames: ["contextLeases", "messages"],
      ready: false
    });

    const comparison = compareAgentReleaseScorecards(baselineScorecard, candidateScorecard, {
      generatedAt: "2026-05-23T00:00:11.300Z"
    });
    expect(comparison).toMatchObject({
      baselineReleaseId: baseline.id,
      candidateReleaseId: candidate.id,
      readiness: "regressed"
    });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "multi_agent.failedCommunicationEfficiencyJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.averageCommunicationEfficiencyScore", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.averageUsefulInteractionRatio", direction: "regressed", severity: "blocking" }),
	      expect.objectContaining({ id: "multi_agent.communicationEfficiencyRedundantMessages", direction: "regressed", severity: "blocking" }),
	      expect.objectContaining({ id: "multi_agent.failedCommunicationTopologyJudges", direction: "regressed", severity: "blocking" }),
	      expect.objectContaining({ id: "multi_agent.minimumCommunicationTopologyScore", direction: "regressed", severity: "blocking" }),
	      expect.objectContaining({ id: "multi_agent.communicationTopologyDuplicateEdges", direction: "regressed", severity: "blocking" }),
	      expect.objectContaining({ id: "multi_agent.maximumCommunicationTopologyEventsPerRoute", direction: "regressed", severity: "blocking" }),
	      expect.objectContaining({ id: "multi_agent.failedCoordinationQualityJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.minimumCoordinationQualityScore", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.coordinationQualityComponentFailures", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.ready", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-05-23T00:00:11.400Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "communication_efficiency_regression",
        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining([
          "multi_agent.failedCommunicationEfficiencyJudges",
          "multi_agent.averageCommunicationEfficiencyScore",
          "multi_agent.averageUsefulInteractionRatio",
          "multi_agent.communicationEfficiencyRedundantMessages"
        ])
      }),
	      expect.objectContaining({
	        kind: "coordination_quality_regression",
	        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining([
          "multi_agent.failedCoordinationQualityJudges",
          "multi_agent.minimumCoordinationQualityScore",
	          "multi_agent.coordinationQualityComponentFailures"
	        ])
	      }),
	      expect.objectContaining({
	        kind: "communication_topology_regression",
	        severity: "critical",
	        releaseId: candidate.id,
	        changeIds: expect.arrayContaining([
	          "multi_agent.failedCommunicationTopologyJudges",
	          "multi_agent.minimumCommunicationTopologyScore",
	          "multi_agent.communicationTopologyDuplicateEdges",
	          "multi_agent.maximumCommunicationTopologyEventsPerRoute"
	        ])
	      })
	    ]));
	    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
	      communicationEfficiencyAlerts: 1,
	      communicationTopologyAlerts: 1,
	      coordinationQualityAlerts: 1,
	      multiAgentAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:11.500Z",
      sinks: [{ id: "coordination-ops", kind: "team_chat", minSeverity: "warning", alertKinds: ["coordination_quality_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        alertKind: "coordination_quality_regression",
        sinkId: "coordination-ops",
        releaseId: candidate.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      coordinationQualityDeliveries: 1
    });
    const efficiencyDeliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:11.500Z",
      sinks: [{ id: "efficiency-ops", kind: "team_chat", minSeverity: "warning", alertKinds: ["communication_efficiency_regression"] }]
    });
    expect(efficiencyDeliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        alertKind: "communication_efficiency_regression",
        sinkId: "efficiency-ops",
        releaseId: candidate.id
      })
    ]);
	    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(efficiencyDeliveryPlan).summary).toMatchObject({
	      communicationEfficiencyDeliveries: 1
	    });
	    const topologyDeliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
	      generatedAt: "2026-05-23T00:00:11.500Z",
	      sinks: [{ id: "topology-ops", kind: "team_chat", minSeverity: "warning", alertKinds: ["communication_topology_regression"] }]
	    });
	    expect(topologyDeliveryPlan.deliveries).toEqual([
	      expect.objectContaining({
	        alertKind: "communication_topology_regression",
	        sinkId: "topology-ops",
	        releaseId: candidate.id
	      })
	    ]);
	    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(topologyDeliveryPlan).summary).toMatchObject({
	      communicationTopologyDeliveries: 1
	    });
	  });

  it("preserves society governance evals in release scorecards and drift alerts", () => {
    const teamPolicy = {
      id: "team-release-society-comparison",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [workflowEvalResultWithSocietyGovernance({ id: "release_team_eval_society_baseline" })]
    }, {
      createdAt: "2026-05-23T00:00:12.100Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [
        workflowEvalResultWithSocietyGovernance({
          id: "release_team_eval_society_regressed",
          passed: false,
          score: 0.52
        })
      ]
    }, {
      createdAt: "2026-05-23T00:00:12.200Z"
    });

    const baselineScorecard = createAgentReleaseScorecard(baseline, { generatedAt: "2026-05-23T00:00:12.300Z" });
    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:12.300Z" });
    expect(candidate.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_eval_release_team_eval_society_regressed",
        metadata: expect.objectContaining({
          societyGovernance: expect.objectContaining({
            judges: 5,
            failedJudges: 5,
            membershipViolations: 1,
            missingDissentItems: 1,
            quorumViolations: 1,
            minimumObservedQuorumPercent: 0.33,
            resolutionReceipts: 1,
            blockedResolutionReceipts: 1,
            resolutionIssueCount: 3,
            resolutionNextActions: ["repair_required_member_presence", "restore_quorum_and_record_decision"]
          })
        })
      })
    ]));
    expect(candidateScorecard.multiAgent).toMatchObject({
      societyGovernanceJudges: 5,
      failedSocietyGovernanceJudges: 5,
      averageSocietyGovernanceScore: 0.52,
      minimumSocietyGovernanceScore: 0.52,
      societyMembershipViolations: 1,
      societyMissingDissentItems: 1,
      societyQuorumViolations: 1,
      societyMinimumObservedQuorumPercent: 0.33,
      societyResolutionReceipts: 1,
      societyReadyResolutionReceipts: 0,
      societyBlockedResolutionReceipts: 1,
      societyResolutionIssueCount: 3,
      societyResolutionNextActions: ["repair_required_member_presence", "restore_quorum_and_record_decision"],
      ready: false
    });
    expect(formatAgentReleaseScorecard(candidateScorecard)).toContain("Society governance: 5 judges, 5 failed");
    const societyPlan = createAgentReleaseSocietyGovernanceRemediationPlan(candidateScorecard, {
      generatedAt: "2026-05-23T00:00:12.350Z"
    });
    expect(societyPlan).toMatchObject({
      ready: false,
      nextAction: "repair_society_membership",
      actions: expect.arrayContaining([
        expect.objectContaining({ action: "repair_society_membership", status: "blocked" }),
        expect.objectContaining({ action: "rehearse_deliberation", status: "blocked" }),
        expect.objectContaining({ action: "capture_dissent_record", status: "blocked" }),
        expect.objectContaining({ action: "restore_decision_quorum", status: "blocked" }),
        expect.objectContaining({ action: "close_society_resolution_receipt", status: "blocked" })
      ])
    });
    expect(societyPlan.actions.flatMap((action) => action.evidenceIds)).toContain("workflow_eval_release_team_eval_society_regressed");
    expect(summarizeAgentReleaseSocietyGovernanceRemediationPlan(societyPlan)).toMatchObject({
      actions: 5,
      blockedActions: 5,
      criticalActions: 5
    });
    expect(formatAgentReleaseSocietyGovernanceRemediationPlan(societyPlan)).toContain("Society governance remediation plan: 5 actions");

    const comparison = compareAgentReleaseScorecards(baselineScorecard, candidateScorecard, {
      generatedAt: "2026-05-23T00:00:12.300Z"
    });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "multi_agent.failedSocietyGovernanceJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.failedSocietyDissentCaptureJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.societyMissingDissentItems", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.failedSocietyResolutionJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.societyBlockedResolutionReceipts", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.societyQuorumViolations", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-05-23T00:00:12.400Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "society_governance_regression",
        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining([
          "multi_agent.failedSocietyGovernanceJudges",
          "multi_agent.societyMissingDissentItems",
          "multi_agent.societyBlockedResolutionReceipts",
          "multi_agent.societyQuorumViolations"
        ])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      societyGovernanceAlerts: 1,
      multiAgentAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:12.500Z",
      sinks: [{ id: "society-ops", kind: "team_chat", minSeverity: "warning", alertKinds: ["society_governance_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        alertKind: "society_governance_regression",
        sinkId: "society-ops",
        releaseId: candidate.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      societyGovernanceDeliveries: 1
    });
  });

  it("preserves business outcome evals in release scorecards and drift alerts", () => {
    const teamPolicy = {
      id: "team-release-business-outcome-comparison",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [workflowEvalResultWithBusinessOutcome({ id: "release_team_eval_business_baseline" })]
    }, {
      createdAt: "2026-05-23T00:00:12.600Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [
        workflowEvalResultWithBusinessOutcome({
          id: "release_team_eval_business_regressed",
          passed: false,
          score: 0.46
        })
      ]
    }, {
      createdAt: "2026-05-23T00:00:12.700Z"
    });

    const baselineScorecard = createAgentReleaseScorecard(baseline, { generatedAt: "2026-05-23T00:00:12.800Z" });
    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:12.800Z" });
    expect(candidate.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_eval_release_team_eval_business_regressed",
        metadata: expect.objectContaining({
          businessOutcome: expect.objectContaining({
            judges: 1,
            failedJudges: 1,
            criteria: 2,
            failedCriteria: 2,
            missingEvidenceRefsCount: 1,
            missingStakeholdersCount: 1,
            negativeOutcomesCount: 1
          })
        })
      })
    ]));
    expect(candidateScorecard.multiAgent).toMatchObject({
      businessOutcomeJudges: 1,
      failedBusinessOutcomeJudges: 1,
      averageBusinessOutcomeScore: 0.46,
      minimumBusinessOutcomeScore: 0.46,
      businessOutcomeCriteria: 2,
      failedBusinessOutcomeCriteria: 2,
      businessOutcomeMissingEvidenceRefs: 1,
      businessOutcomeMissingStakeholders: 1,
      businessOutcomeNegativeOutcomes: 1,
      ready: false
    });
    expect(formatAgentReleaseScorecard(candidateScorecard)).toContain("Business outcome: 1 judge, 1 failed");

    const comparison = compareAgentReleaseScorecards(baselineScorecard, candidateScorecard, {
      generatedAt: "2026-05-23T00:00:12.800Z"
    });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "multi_agent.failedBusinessOutcomeJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.failedBusinessOutcomeCriteria", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.businessOutcomeMissingEvidenceRefs", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.businessOutcomeNegativeOutcomes", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-05-23T00:00:12.900Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "business_outcome_regression",
        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining([
          "multi_agent.failedBusinessOutcomeJudges",
          "multi_agent.failedBusinessOutcomeCriteria",
          "multi_agent.businessOutcomeMissingEvidenceRefs",
          "multi_agent.businessOutcomeNegativeOutcomes"
        ])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      businessOutcomeAlerts: 1,
      multiAgentAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:13.000Z",
      sinks: [{ id: "business-ops", kind: "team_chat", minSeverity: "warning", alertKinds: ["business_outcome_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        alertKind: "business_outcome_regression",
        sinkId: "business-ops",
        releaseId: candidate.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      businessOutcomeDeliveries: 1
    });
  });

  it("preserves optimization tradeoff evals in release scorecards and drift alerts", () => {
    const teamPolicy = {
      id: "team-release-tradeoff-comparison",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [workflowEvalResultWithTradeoff({ id: "release_team_eval_tradeoff_baseline" })]
    }, {
      createdAt: "2026-05-23T00:00:13.100Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [
        workflowEvalResultWithTradeoff({
          id: "release_team_eval_tradeoff_regressed",
          passed: false,
          score: 0.38
        })
      ]
    }, {
      createdAt: "2026-05-23T00:00:13.200Z"
    });

    const baselineScorecard = createAgentReleaseScorecard(baseline, { generatedAt: "2026-05-23T00:00:13.300Z" });
    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:13.300Z" });
    expect(candidate.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_eval_release_team_eval_tradeoff_regressed",
        metadata: expect.objectContaining({
          tradeoff: expect.objectContaining({
            judges: 1,
            failedJudges: 1,
            metrics: 4,
            failedMetrics: 3,
            missingEvidenceRefsCount: 1,
            failedDimensions: expect.arrayContaining(["latency", "cost", "tokens"])
          })
        })
      })
    ]));
    expect(candidateScorecard.multiAgent).toMatchObject({
      tradeoffJudges: 1,
      failedTradeoffJudges: 1,
      averageTradeoffScore: 0.38,
      minimumTradeoffScore: 0.38,
      tradeoffMetrics: 4,
      failedTradeoffMetrics: 3,
      tradeoffMissingEvidenceRefs: 1,
      tradeoffRecommendationCount: 4,
      tradeoffNextAction: "restore_tradeoff_evidence",
      ready: false
    });
    expect(formatAgentReleaseScorecard(candidateScorecard)).toContain("Tradeoff: 1 judge, 1 failed");
    expect(candidateScorecard.multiAgent).toEqual(expect.objectContaining({
      tradeoffRecommendations: expect.arrayContaining([
        expect.objectContaining({ action: "restore_tradeoff_evidence", priority: "critical" }),
        expect.objectContaining({ action: "reduce_latency_budget", priority: "critical" }),
        expect.objectContaining({ action: "reduce_cost_budget", priority: "critical" }),
        expect.objectContaining({ action: "reduce_token_budget", priority: "warning" })
      ])
    }));
    const tradeoffPlan = createAgentReleaseOperationalTradeoffRemediationPlan(candidateScorecard, {
      generatedAt: "2026-05-23T00:00:13.300Z"
    });
    expect(tradeoffPlan).toMatchObject({
      ready: false,
      nextAction: "restore_tradeoff_evidence",
      actions: expect.arrayContaining([
        expect.objectContaining({ action: "restore_tradeoff_evidence", status: "blocked" })
      ])
    });
    expect(summarizeAgentReleaseOperationalTradeoffRemediationPlan(tradeoffPlan)).toMatchObject({
      actions: 4,
      criticalActions: 3,
      warningActions: 1
    });
    expect(formatAgentReleaseOperationalTradeoffRemediationPlan(tradeoffPlan)).toContain("Operational tradeoff remediation plan: 4 actions");

    const comparison = compareAgentReleaseScorecards(baselineScorecard, candidateScorecard, {
      generatedAt: "2026-05-23T00:00:13.300Z"
    });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "multi_agent.failedTradeoffJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.failedTradeoffMetrics", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.tradeoffMissingEvidenceRefs", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.tradeoffRecommendationCount", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.tradeoffNextAction", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-05-23T00:00:13.400Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "tradeoff_regression",
        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining([
          "multi_agent.failedTradeoffJudges",
          "multi_agent.failedTradeoffMetrics",
          "multi_agent.tradeoffMissingEvidenceRefs"
        ])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      tradeoffAlerts: 1,
      multiAgentAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:13.500Z",
      sinks: [{ id: "tradeoff-ops", kind: "team_chat", minSeverity: "warning", alertKinds: ["tradeoff_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        alertKind: "tradeoff_regression",
        sinkId: "tradeoff-ops",
        releaseId: candidate.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      tradeoffDeliveries: 1
    });
  });

  it("preserves context drift evals in release scorecards and drift alerts", () => {
    const teamPolicy = {
      id: "team-release-context-drift",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [workflowEvalResultWithContextDrift({ id: "release_team_eval_context_baseline" })]
    }, {
      createdAt: "2026-05-23T00:00:14.100Z"
    });
    const candidate = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      workflowEvalResults: [
        workflowEvalResultWithContextDrift({
          id: "release_team_eval_context_regressed",
          passed: false,
          score: 0.42
        })
      ]
    }, {
      createdAt: "2026-05-23T00:00:14.200Z"
    });

    const baselineScorecard = createAgentReleaseScorecard(baseline, { generatedAt: "2026-05-23T00:00:14.300Z" });
    const candidateScorecard = createAgentReleaseScorecard(candidate, { generatedAt: "2026-05-23T00:00:14.300Z" });
    expect(candidate.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_eval_release_team_eval_context_regressed",
        metadata: expect.objectContaining({
          contextDrift: expect.objectContaining({
            judges: 1,
            failedJudges: 1,
            evidenceRecords: 2,
            staleVersions: 1,
            violations: 1,
            failedComponents: 4
          })
        })
      })
    ]));
    expect(candidateScorecard.multiAgent).toMatchObject({
      contextDriftJudges: 1,
      failedContextDriftJudges: 1,
      averageContextDriftScore: 0.42,
      minimumContextDriftScore: 0.42,
      contextDriftEvidenceRecords: 2,
      contextDriftVersionCount: 2,
      contextDriftFingerprintCount: 2,
      contextDriftViolations: 1,
      contextDriftStaleVersions: 1,
      contextDriftFailedComponents: 4,
      contextDriftMaximumEstimatedTokens: 420,
      contextDriftMaximumOmitted: 2,
      ready: false
    });
    expect(formatAgentReleaseScorecard(candidateScorecard)).toContain("Context drift: 1 judge, 1 failed, stale 1, violations 1");
    const baselinePlan = createAgentReleaseContextDriftRemediationPlan(baselineScorecard, {
      generatedAt: "2026-05-23T00:00:14.310Z"
    });
    expect(baselinePlan.ready).toBe(true);
    expect(baselinePlan.actions).toHaveLength(0);

    const contextPlan = createAgentReleaseContextDriftRemediationPlan(candidateScorecard, {
      generatedAt: "2026-05-23T00:00:14.320Z"
    });
    expect(contextPlan.ready).toBe(false);
    expect(contextPlan.nextAction).toBe("refresh_context_version");
    expect(contextPlan.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "refresh_context_version", priority: "critical", status: "blocked" }),
      expect.objectContaining({ action: "restore_context_identity", priority: "critical", status: "blocked" }),
      expect.objectContaining({ action: "reconcile_context_versions", priority: "critical", status: "blocked" }),
      expect.objectContaining({ action: "expand_context_budget", priority: "critical", status: "blocked" }),
      expect.objectContaining({ action: "tighten_context_token_budget", priority: "critical", status: "blocked" })
    ]));
    expect(contextPlan.actions[0]?.evidenceIds).toEqual(["workflow_eval_release_team_eval_context_regressed"]);
    expect(summarizeAgentReleaseContextDriftRemediationPlan(contextPlan)).toMatchObject({
      ready: false,
      nextAction: "refresh_context_version",
      actions: 5,
      criticalActions: 5
    });
    expect(formatAgentReleaseContextDriftRemediationPlan(contextPlan)).toContain("refresh_context_version");

    const comparison = compareAgentReleaseScorecards(baselineScorecard, candidateScorecard, {
      generatedAt: "2026-05-23T00:00:14.300Z"
    });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "multi_agent.failedContextDriftJudges", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.contextDriftViolations", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.contextDriftStaleVersions", direction: "regressed", severity: "blocking" }),
      expect.objectContaining({ id: "multi_agent.contextDriftFailedComponents", direction: "regressed", severity: "blocking" })
    ]));

    const history = createAgentReleaseScorecardHistory([baseline, candidate], {
      generatedAt: "2026-05-23T00:00:14.400Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "context_drift_regression",
        severity: "critical",
        releaseId: candidate.id,
        changeIds: expect.arrayContaining([
          "multi_agent.failedContextDriftJudges",
          "multi_agent.contextDriftViolations",
          "multi_agent.contextDriftStaleVersions"
        ])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      contextDriftAlerts: 1,
      multiAgentAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:14.500Z",
      sinks: [{ id: "context-drift-ops", kind: "team_chat", minSeverity: "warning", alertKinds: ["context_drift_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        alertKind: "context_drift_regression",
        sinkId: "context-drift-ops",
        releaseId: candidate.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      contextDriftDeliveries: 1
    });
  });

  it("builds release scorecard history alerts for regressions", () => {
    const teamPolicy = {
      id: "team-release-history",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: true,
      requireWorkflowCommunicationProfileEvidence: true,
      requireWorkflowCommunicationPolicyEvidence: true,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      evalResults: [evalResult],
      workflowEvalResults: [workflowEvalResult],
      workflowOptimizationResult,
      workflowCommunicationAdaptation,
      workflowCommunicationPolicies: [workflowCommunicationPolicy],
      workflowRoomProofLinks: [workflowRoomProofLink()]
    }, {
      createdAt: "2026-05-23T00:00:12.000Z"
    });
    const regressed = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      evalResults: [evalResult],
      workflowRoomProofLinks: [workflowRoomProofLink("blocked")]
    }, {
      createdAt: "2026-05-23T00:00:13.000Z"
    });

    const history = createAgentReleaseScorecardHistory([baseline, regressed], {
      generatedAt: "2026-05-23T00:00:14.000Z",
      agentId: agent.id,
      environment: "production"
    });

    expect(history.entries).toHaveLength(2);
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "readiness_regression", severity: "critical", releaseId: regressed.id }),
      expect.objectContaining({ kind: "blocking_regression", severity: "critical", releaseId: regressed.id }),
      expect.objectContaining({ kind: "multi_agent_regression", severity: "critical", releaseId: regressed.id }),
      expect.objectContaining({ kind: "workflow_room_proof_link_regression", severity: "critical", releaseId: regressed.id }),
      expect.objectContaining({ kind: "team_protocol_regression", severity: "critical", releaseId: regressed.id })
    ]));
    expect(history.alerts.find((alert) => alert.kind === "workflow_room_proof_link_regression")).toMatchObject({
      changeIds: expect.arrayContaining([
        "multi_agent.releaseReadyWorkflowRoomProofLinks",
        "multi_agent.blockedWorkflowRoomProofLinks"
      ]),
      metadata: expect.objectContaining({
        regressions: 2,
        releaseReadyChanges: 1,
        blockedChanges: 1,
        reviewerRepairPacket: expect.objectContaining({
          protocol: "omega-workflow-room-proof-link-regression/v0",
          target: "workflow_room_proof_link",
          comparisonId: expect.any(String),
          comparisonFingerprint: expect.any(String),
          generatedAt: expect.any(String),
          baselineReleaseId: baseline.id,
          candidateReleaseId: regressed.id,
          nextAction: "inspect_workflow_room_proof_link",
          repairRoute: "workflow",
          releaseRoute: "releases",
          queueItemId: "repair-workflow-proof",
          dispatchLane: "agent_to_agent",
          requiredReceiptProtocol: "omega-evidence-proof/v0",
          requiredReceiptSubjectKind: "workflow_room_proof_repair_execution",
          requiredReceiptTags: expect.arrayContaining([
            "workflow-room-proof-repair-execution",
            regressed.id
          ]),
          requiredChecks: [
            "repair_performed",
            "workflow_room_rechecked",
            "release_ready_rechecked"
          ],
          changeIds: expect.arrayContaining([
            "multi_agent.releaseReadyWorkflowRoomProofLinks",
            "multi_agent.blockedWorkflowRoomProofLinks"
          ]),
          changes: expect.arrayContaining([
            expect.objectContaining({
              id: "multi_agent.releaseReadyWorkflowRoomProofLinks",
              from: 1,
              to: 0,
              direction: "regressed",
              severity: "blocking"
            }),
            expect.objectContaining({
              id: "multi_agent.blockedWorkflowRoomProofLinks",
              from: 0,
              to: 1,
              direction: "regressed",
              severity: "blocking"
            })
          ]),
          blockers: 2
        })
      })
    });
    expect(history.alerts.find((alert) => alert.kind === "team_protocol_regression")).toMatchObject({
      changeIds: expect.arrayContaining([
        "team_protocol.recommendationCount",
        "team_protocol.nextAction"
      ])
    });
    expect(summarizeAgentReleaseScorecardHistory(history)).toMatchObject({
      entries: 2,
      alerts: history.alerts.length,
      summary: expect.objectContaining({
        criticalAlerts: expect.any(Number),
        readinessRegressions: 1,
        workflowRoomProofLinkAlerts: 1,
        teamProtocolAlerts: 1
      })
    });
    expect(formatAgentReleaseScorecardHistory(history)).toContain("Omega release scorecard history");

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-23T00:00:15.000Z",
      cadence: "hourly",
      sinks: [
        { id: "console", kind: "console", minSeverity: "warning" },
        { id: "ops-webhook", kind: "webhook", target: "https://ops.example/releases", minSeverity: "critical" }
      ]
    });

    expect(deliveryPlan.deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sinkId: "ops-webhook",
        sinkKind: "webhook",
        severity: "critical",
        alertKind: "multi_agent_regression",
        releaseId: regressed.id,
        cadence: "hourly"
      }),
      expect.objectContaining({
        sinkId: "ops-webhook",
        sinkKind: "webhook",
        severity: "critical",
        alertKind: "workflow_room_proof_link_regression",
        releaseId: regressed.id,
        cadence: "hourly"
      }),
      expect.objectContaining({
        sinkId: "ops-webhook",
        sinkKind: "webhook",
        severity: "critical",
        alertKind: "team_protocol_regression",
        releaseId: regressed.id,
        cadence: "hourly"
      })
    ]));
    expect(deliveryPlan.deliveries.filter((delivery) => delivery.alertKind === "workflow_room_proof_link_regression")).toHaveLength(2);
    expect(deliveryPlan.deliveries.every((delivery) => delivery.dedupeKey.length > 0)).toBe(true);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan)).toMatchObject({
      deliveries: deliveryPlan.deliveries.length,
      summary: expect.objectContaining({
        criticalDeliveries: expect.any(Number),
        multiAgentDeliveries: expect.any(Number),
        workflowRoomProofLinkDeliveries: 2,
        teamProtocolDeliveries: expect.any(Number)
      })
    });
    expect(formatAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan)).toContain("Omega release alert delivery plan");

    const proofReady = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      evalResults: [evalResult],
      workflowEvalResults: [workflowEvalResult],
      workflowOptimizationResult,
      workflowCommunicationAdaptation,
      workflowCommunicationPolicies: [workflowCommunicationPolicy],
      workflowRoomProofLinks: [workflowRoomProofLink("proof_ready")]
    }, {
      createdAt: "2026-05-23T00:00:15.500Z"
    });
    const proofReadyHistory = createAgentReleaseScorecardHistory([baseline, proofReady], {
      generatedAt: "2026-05-23T00:00:16.000Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(proofReadyHistory.alerts.find((alert) => alert.kind === "workflow_room_proof_link_regression")).toMatchObject({
      severity: "critical",
      changeIds: expect.arrayContaining(["multi_agent.releaseReadyWorkflowRoomProofLinks"]),
      metadata: expect.objectContaining({
        reviewerRepairPacket: expect.objectContaining({
          changes: expect.arrayContaining([
            expect.objectContaining({
              id: "multi_agent.releaseReadyWorkflowRoomProofLinks",
              from: 1,
              to: 0,
              direction: "regressed"
            })
          ])
        })
      })
    });
  });

  it("creates reviewer-agent execution receipts for workflow-room proof repairs", () => {
    const teamPolicy = {
      id: "team-release-repair-execution",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireEvalPass: true,
      requireWorkflowEvalPass: true,
      requireSimulationPass: false,
      requireOptimizationEvidence: false,
      requireWorkflowOptimizationEvidence: true,
      requireWorkflowCommunicationProfileEvidence: true,
      requireWorkflowCommunicationPolicyEvidence: true,
      requireManualApproval: false,
      allowWarnings: false
    };
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      evalResults: [evalResult],
      workflowEvalResults: [workflowEvalResult],
      workflowOptimizationResult,
      workflowCommunicationAdaptation,
      workflowCommunicationPolicies: [workflowCommunicationPolicy],
      workflowRoomProofLinks: [workflowRoomProofLink()]
    }, {
      createdAt: "2026-05-23T00:00:20.000Z"
    });
    const repair = createAgentReleaseWorkflowRoomProofRepairExecution({
      releaseId: baseline.id,
      agentId: agent.id,
      workflowId: workflow.id,
      reviewerAgentId: "reviewer-agent",
      queueItemId: "repair-workflow-proof",
      dispatchLane: "agent_to_agent",
      repairPacketId: "scorecard_cmp_builder_proof",
      comparisonId: "scorecard_cmp_builder_proof",
      generatedAt: "2026-05-23T00:00:21.000Z",
      changeIds: ["multi_agent.releaseReadyWorkflowRoomProofLinks"],
      evidenceIds: ["workflow_room_proof_builder"],
      targets: [
        {
          id: "workflow-room",
          label: "Workflow Room",
          status: "rechecked",
          route: "workflow",
          evidenceRef: "workflow_room_proof_builder",
          summary: "Room proof was reopened and rechecked."
        },
        {
          id: "team-evals",
          label: "Team Evals",
          status: "repaired",
          route: "evals",
          evidenceRef: "workflow_room_proof_builder",
          summary: "Release-pinned team eval proof was restored."
        }
      ]
    });
    const receipt = agentReleaseWorkflowRoomProofRepairExecutionToProofReceipt(repair);
    const importedFromReceipt = agentReleaseWorkflowRoomProofRepairExecutionFromProofReceipt(receipt);
    const evidence = agentReleaseWorkflowRoomProofRepairExecutionToEvidence(repair);
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: teamPolicy,
      evalResults: [evalResult],
      workflowEvalResults: [workflowEvalResult],
      workflowOptimizationResult,
      workflowCommunicationAdaptation,
      workflowCommunicationPolicies: [workflowCommunicationPolicy],
      workflowRoomProofLinks: [workflowRoomProofLink()],
      workflowRoomProofRepairExecutions: [repair]
    }, {
      createdAt: "2026-05-23T00:00:22.000Z"
    });
    const scorecard = createAgentReleaseScorecard(release);

    expect(repair).toMatchObject({
      protocol: "omega-workflow-room-proof-repair-execution/v0",
      status: "ready",
      passed: true,
      targetCount: 2,
      repairedTargets: 1,
      recheckedTargets: 1,
      blockedTargets: 0,
      evidenceIds: ["workflow_room_proof_builder"]
    });
    expect(receipt).toMatchObject({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      surface: "workflow-room-proof-repair",
      subject: expect.objectContaining({
        kind: "workflow_room_proof_repair_execution",
        id: repair.id,
        ref: baseline.id
      }),
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "repair_performed", status: "passed" }),
        expect.objectContaining({ id: "workflow_room_rechecked", status: "passed" }),
        expect.objectContaining({ id: "release_ready_rechecked", status: "passed" })
      ])
    });
    expect(importedFromReceipt).toMatchObject({
      id: repair.id,
      protocol: "omega-workflow-room-proof-repair-execution/v0",
      status: "ready",
      passed: true
    });
    expect(evidence).toMatchObject({
      id: repair.id,
      kind: "workflow_room_proof_repair_execution",
      status: "ready",
      passed: true
    });
    expect(scorecard.multiAgent).toMatchObject({
      workflowRoomProofRepairExecutions: 1,
      passedWorkflowRoomProofRepairExecutions: 1,
      failedWorkflowRoomProofRepairExecutions: 0,
      workflowRoomProofRepairExecutionIds: [repair.id]
    });
  });

  it("gates promotion on closed workflow-room proof repair executions when required", () => {
    const proofRepairPolicy = {
      id: "proof-repair-required",
      requireContract: false,
      requireWorkflowRoomProofRepairExecutionEvidence: true,
      allowWarnings: false
    };
    const missing = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: proofRepairPolicy
    }, {
      createdAt: "2026-05-23T00:00:23.000Z"
    });
    const readyRepair = createAgentReleaseWorkflowRoomProofRepairExecution({
      releaseId: "rel_workflow_room_candidate",
      agentId: agent.id,
      workflowId: workflow.id,
      reviewerAgentId: "reviewer-agent",
      generatedAt: "2026-05-23T00:00:24.000Z",
      evidenceIds: ["workflow_room_proof_builder"],
      targets: [
        {
          id: "workflow-room",
          label: "Workflow Room",
          status: "rechecked",
          route: "workflow",
          evidenceRef: "workflow_room_proof_builder",
          summary: "Room proof was reopened and rechecked."
        }
      ]
    });
    const ready = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: proofRepairPolicy,
      workflowRoomProofRepairExecutions: [readyRepair]
    }, {
      createdAt: "2026-05-23T00:00:25.000Z"
    });
    const blockedRepair = createAgentReleaseWorkflowRoomProofRepairExecution({
      releaseId: "rel_workflow_room_candidate",
      agentId: agent.id,
      workflowId: workflow.id,
      reviewerAgentId: "reviewer-agent",
      generatedAt: "2026-05-23T00:00:26.000Z",
      blockers: 1,
      targets: [
        {
          id: "team-evals",
          label: "Team Evals",
          status: "blocked",
          route: "evals",
          summary: "Release-pinned team eval proof still needs repair."
        }
      ]
    });
    const blocked = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: proofRepairPolicy,
      workflowRoomProofRepairExecutions: [blockedRepair]
    }, {
      createdAt: "2026-05-23T00:00:27.000Z"
    });

    expect(missing.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_room_proof_repair_execution",
        required: true,
        status: "pending",
        evidenceIds: []
      })
    ]));
    expect(missing.status).toBe("review_required");
    expect(ready.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_room_proof_repair_execution",
        required: true,
        status: "passed",
        evidenceIds: [readyRepair.id],
        metadata: expect.objectContaining({
          ready: 1,
          recheckedTargets: 1,
          blocked: 0
        })
      })
    ]));
    expect(ready.status).toBe("ready");
    expect(blocked.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "workflow_room_proof_repair_execution",
        required: true,
        status: "failed",
        evidenceIds: [blockedRepair.id],
        metadata: expect.objectContaining({
          blocked: 1,
          blockers: 1,
          blockedTargets: 1
        })
      })
    ]));
    expect(blocked.status).toBe("blocked");
  });

  it("lowers Ship cockpit route dispatch receipts into release evidence and gates", () => {
    const shipPolicy = {
      id: "ship-cockpit-required",
      requireContract: false,
      requireShipCockpitRouteDispatchEvidence: true,
      allowWarnings: false
    };
    const closedDispatch = createAgentReleaseShipCockpitRouteDispatch({
      releaseId: "rel_ship_cockpit_candidate",
      agentId: agent.id,
      generatedAt: "2026-05-31T10:00:00.000Z",
      action: "attach_runtime_adapter_readiness",
      laneId: "runtime-media",
      command: "runtime-adapter.release-evidence.load",
      policy: "development",
      operatorRole: "support-operator",
      owner: "runtime-operator",
      rollbackReadiness: "not loaded",
      memoryRollbackDiffRisk: "not loaded",
      allowed: true,
      status: "closed",
      closureLatencyMs: 240,
      routeSummary: "Policy development routes runtime evidence to runtime-operator."
    });
    const receipt = agentReleaseShipCockpitRouteDispatchToProofReceipt(closedDispatch);
    const importedFromReceipt = agentReleaseShipCockpitRouteDispatchFromProofReceipt(receipt);
    const evidence = agentReleaseShipCockpitRouteDispatchToEvidence(closedDispatch);
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: shipPolicy,
      shipCockpitRouteDispatches: [closedDispatch]
    }, {
      createdAt: "2026-05-31T10:00:01.000Z"
    });
    const scorecard = createAgentReleaseScorecard(release);

    expect(closedDispatch).toMatchObject({
      protocol: "omega-ship-cockpit-route-dispatch/v0",
      status: "closed",
      passed: true,
      blockers: []
    });
    expect(receipt).toMatchObject({
      protocol: "omega-evidence-proof/v0",
      status: "passed",
      surface: "ship-cockpit-route-dispatch",
      subject: expect.objectContaining({
        kind: "ship_cockpit_route_dispatch",
        id: closedDispatch.id,
        ref: "rel_ship_cockpit_candidate"
      }),
      checks: expect.arrayContaining([
        expect.objectContaining({ id: "route_allowed", status: "passed" }),
        expect.objectContaining({ id: "owning_command_closed", status: "passed" })
      ])
    });
    expect(importedFromReceipt).toMatchObject({
      id: closedDispatch.id,
      status: "closed",
      passed: true,
      action: "attach_runtime_adapter_readiness"
    });
    expect(evidence).toMatchObject({
      id: closedDispatch.id,
      kind: "ship_cockpit_route_dispatch",
      status: "closed",
      passed: true
    });
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "ship_cockpit_route_dispatch",
        required: true,
        status: "passed",
        evidenceIds: [closedDispatch.id],
        metadata: expect.objectContaining({
          dispatches: 1,
          closed: 1,
          escalated: 0,
          avgClosureLatencyMs: 240
        })
      })
    ]));
    expect(release.status).toBe("ready");
    expect(scorecard.multiAgent).toMatchObject({
      shipCockpitRouteDispatches: 1,
      closedShipCockpitRouteDispatches: 1,
      escalatedShipCockpitRouteDispatches: 0,
      shipCockpitRouteDispatchBlockers: 0,
      averageShipCockpitClosureLatencyMs: 240,
      shipCockpitRouteDispatchActions: ["attach_runtime_adapter_readiness"],
      shipCockpitRouteDispatchOwners: ["runtime-operator"]
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Ship cockpit dispatch: 1 receipts, 1 closed, 0 escalated");
  });

  it("lowers launch evidence command center proof receipts into release evidence and gates", () => {
    const commandPolicy = {
      id: "launch-evidence-command-required",
      requireContract: false,
      requireLaunchEvidenceCommandCenterEvidence: true,
      requireLaunchEvidenceCommandCenterReady: true,
      allowWarnings: false
    };
    const receipt = createOmegaEvidenceProofReceipt({
      status: "passed",
      generatedAt: "2026-06-01T12:00:00.000Z",
      surface: "builder-evidence-command-center",
      subject: {
        kind: "builder_evidence_command_center",
        id: "launch-evidence-command-release-ready",
        ref: "command",
        metadata: {
          evidenceCommandProtocol: "omega-evidence-command-center/v0",
          status: "ready",
          tone: "good",
          route: "command",
          routeLabel: "Command Center"
        }
      },
      checks: [
        { id: "evidence_command_route", status: "passed", assertions: ["route=command"], summary: "Evidence command center has an actionable route." },
        { id: "evidence_command_lane_coverage", status: "passed", assertions: ["lanes=proof,release,runtime,learning,continuity"], summary: "Evidence command center covers launch evidence lanes." },
        { id: "evidence_command_launch_posture", status: "passed", assertions: ["status=ready"], summary: "Launch evidence is ready." },
        { id: "evidence_command_metrics", status: "passed", assertions: ["readiness=96"], summary: "Evidence command metrics are recorded." }
      ],
      evidenceRefs: {
        evidenceCommandLanes: ["proof", "release", "runtime", "learning", "continuity"],
        routes: ["command", "proof", "release", "runs", "learning"]
      },
      metrics: {
        readiness: 96,
        queueActions: 2,
        requiredProofGates: 4,
        releaseGates: 6,
        proofReceipts: 5,
        passedProofReceipts: 5,
        warningProofReceipts: 0,
        failedProofReceipts: 0,
        runEvents: 8,
        learningDecisions: 1,
        reviewPackets: 2,
        blockedLanes: 0,
        warningLanes: 0
      },
      metadata: {
        headline: "Evidence ready for release",
        decision: "All lanes are ready.",
        evidence: "4 gates / 5 receipts / 8 runtime events / 2 packets",
        nextAction: "Open Command Center",
        lanes: [
          { id: "proof", label: "Promotion proof", value: "ready", detail: "Proof receipts passed", owner: "Proof reviewer", route: "proof", tone: "good" },
          { id: "release", label: "Release packet", value: "ready", detail: "Release gates passed", owner: "Release manager", route: "release", tone: "good" },
          { id: "runtime", label: "Runtime trace", value: "ready", detail: "Runtime events loaded", owner: "Runtime operator", route: "runs", tone: "good" },
          { id: "learning", label: "Learning memory", value: "ready", detail: "Learning review captured", owner: "Learning steward", route: "learning", tone: "good" },
          { id: "continuity", label: "Review continuity", value: "ready", detail: "Review packets saved", owner: "Operator", route: "command", tone: "good" }
        ]
      }
    });
    const evidence = agentReleaseLaunchEvidenceCommandCenterEvidenceFromProofReceipt(receipt);
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: commandPolicy,
      launchEvidenceCommandCenterEvidence: [evidence]
    }, {
      createdAt: "2026-06-01T12:00:01.000Z"
    });
    const scorecard = createAgentReleaseScorecard(release);

    expect(evidence).toMatchObject({
      kind: "launch_evidence_command_center",
      status: "ready",
      passed: true,
      metadata: expect.objectContaining({
        evidenceCommandProtocol: "omega-evidence-command-center/v0",
        route: "command",
        readiness: 96,
        proofReceipts: 5,
        blockedLanes: 0
      })
    });
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "launch_evidence_command_center",
        required: true,
        status: "passed",
        evidenceIds: [evidence.id],
        metadata: expect.objectContaining({
          commandCenters: 1,
          ready: 1,
          blocked: 0,
          readiness: 96
        })
      })
    ]));
    expect(release.status).toBe("ready");
    expect(scorecard.multiAgent).toMatchObject({
      launchEvidenceCommandCenters: 1,
      readyLaunchEvidenceCommandCenters: 1,
      blockedLaunchEvidenceCommandCenters: 0,
      launchEvidenceCommandCenterReadiness: 96,
      launchEvidenceCommandCenterProofReceipts: 5,
      launchEvidenceCommandCenterReady: true
    });
    expect(formatAgentReleaseScorecard(scorecard)).toContain("Launch evidence command: 1 receipts, 1 ready, 0 blocked");
  });

  it("escalates invalid Ship cockpit route dispatch receipts and blocks required release gates", () => {
    const shipPolicy = {
      id: "ship-cockpit-required",
      requireContract: false,
      requireShipCockpitRouteDispatchEvidence: true,
      allowWarnings: false
    };
    const escalatedDispatch = createAgentReleaseShipCockpitRouteDispatch({
      releaseId: "rel_ship_cockpit_blocked",
      agentId: agent.id,
      generatedAt: "2026-05-31T10:02:00.000Z",
      action: "review_memory_rollback_payload",
      laneId: "recovery-loop",
      command: "memory.rollback-history.load",
      policy: "enterprise",
      operatorRole: "observer",
      owner: "recovery-reviewer",
      rollbackReadiness: "not loaded",
      memoryRollbackDiffRisk: "high drift 4",
      allowed: false,
      status: "closed",
      blockers: ["role needs recovery-reviewer", "memory rollback risk needs ready rollback evidence"]
    });
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: shipPolicy,
      shipCockpitRouteDispatches: [escalatedDispatch]
    }, {
      createdAt: "2026-05-31T10:02:01.000Z"
    });

    expect(escalatedDispatch).toMatchObject({
      status: "escalated",
      passed: false
    });
    expect(release.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "ship_cockpit_route_dispatch",
        required: true,
        status: "failed",
        evidenceIds: [escalatedDispatch.id],
        metadata: expect.objectContaining({
          dispatches: 1,
          closed: 0,
          escalated: 1,
          blockers: 2
        })
      })
    ]));
    expect(release.status).toBe("blocked");
  });

  it("builds dedicated scorecard history alerts for Ship cockpit route dispatch regressions", () => {
    const shipPolicy = {
      id: "ship-cockpit-required",
      requireContract: false,
      requireShipCockpitRouteDispatchEvidence: true,
      allowWarnings: false
    };
    const closedDispatch = createAgentReleaseShipCockpitRouteDispatch({
      releaseId: "rel_ship_cockpit_baseline",
      agentId: agent.id,
      generatedAt: "2026-05-31T10:05:00.000Z",
      action: "attach_runtime_adapter_readiness",
      laneId: "runtime-media",
      command: "runtime-adapter.release-evidence.load",
      policy: "development",
      operatorRole: "support-operator",
      owner: "runtime-operator",
      rollbackReadiness: "ready",
      memoryRollbackDiffRisk: "low drift 0",
      allowed: true,
      status: "closed",
      closureLatencyMs: 180,
      routeSummary: "Baseline route is owned and closed."
    });
    const escalatedDispatch = createAgentReleaseShipCockpitRouteDispatch({
      releaseId: "rel_ship_cockpit_candidate",
      agentId: agent.id,
      generatedAt: "2026-05-31T10:06:00.000Z",
      action: "review_memory_rollback_payload",
      laneId: "recovery-loop",
      command: "memory.rollback-history.load",
      policy: "enterprise",
      operatorRole: "observer",
      owner: "recovery-reviewer",
      rollbackReadiness: "not loaded",
      memoryRollbackDiffRisk: "high drift 4",
      allowed: false,
      status: "closed",
      blockers: ["role needs recovery-reviewer", "memory rollback risk needs ready rollback evidence"]
    });
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: shipPolicy,
      shipCockpitRouteDispatches: [closedDispatch]
    }, {
      createdAt: "2026-05-31T10:05:01.000Z"
    });
    const regressed = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: shipPolicy,
      shipCockpitRouteDispatches: [escalatedDispatch]
    }, {
      createdAt: "2026-05-31T10:06:01.000Z"
    });

    const history = createAgentReleaseScorecardHistory([baseline, regressed], {
      generatedAt: "2026-05-31T10:07:00.000Z",
      agentId: agent.id,
      environment: "production"
    });

    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "ship_cockpit_route_dispatch_regression", severity: "critical", releaseId: regressed.id })
    ]));
    expect(history.alerts.find((alert) => alert.kind === "ship_cockpit_route_dispatch_regression")).toMatchObject({
      changeIds: expect.arrayContaining([
        "multi_agent.closedShipCockpitRouteDispatches",
        "multi_agent.escalatedShipCockpitRouteDispatches",
        "multi_agent.shipCockpitRouteDispatchBlockers"
      ]),
      metadata: expect.objectContaining({
        regressions: 3,
        closedChanges: 1,
        escalatedChanges: 1,
        blockerChanges: 1,
        reviewerRepairPacket: expect.objectContaining({
          protocol: "omega-ship-cockpit-route-dispatch-regression/v0",
          target: "ship_cockpit_route_dispatch",
          baselineReleaseId: baseline.id,
          candidateReleaseId: regressed.id,
          nextAction: "review_ship_cockpit_route_dispatch",
          repairRoute: "releases",
          releaseRoute: "releases",
          queueItemId: "repair-ship-cockpit-route-dispatch",
          dispatchLane: "agent_to_agent",
          requiredReceiptProtocol: "omega-evidence-proof/v0",
          requiredReceiptSubjectKind: "ship_cockpit_route_dispatch",
          requiredReceiptTags: expect.arrayContaining([
            "ship-cockpit-route-dispatch",
            regressed.id
          ]),
          requiredChecks: [
            "route_allowed",
            "owning_command_closed",
            "rollback_context_preserved"
          ]
        })
      })
    });
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      shipCockpitRouteDispatchAlerts: 1,
      multiAgentAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-31T10:08:00.000Z",
      sinks: [{ id: "ship-cockpit-route-dispatch-review", kind: "team_chat", minSeverity: "warning", alertKinds: ["ship_cockpit_route_dispatch_regression"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({
        alertKind: "ship_cockpit_route_dispatch_regression",
        sinkId: "ship-cockpit-route-dispatch-review",
        releaseId: regressed.id
      })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      shipCockpitRouteDispatchDeliveries: 1
    });
  });

  it("plans Ship cockpit route dispatch remediation as optimization input", () => {
    const shipPolicy = {
      id: "ship-cockpit-required",
      requireContract: false,
      requireShipCockpitRouteDispatchEvidence: true,
      allowWarnings: false
    };
    const escalatedDispatch = createAgentReleaseShipCockpitRouteDispatch({
      releaseId: "rel_ship_cockpit_optimize",
      agentId: agent.id,
      generatedAt: "2026-05-31T10:10:00.000Z",
      action: "review_memory_rollback_payload",
      laneId: "recovery-loop",
      command: "memory.rollback-history.load",
      policy: "enterprise",
      operatorRole: "observer",
      owner: "recovery-reviewer",
      rollbackReadiness: "not loaded",
      memoryRollbackDiffRisk: "high drift 4",
      allowed: false,
      status: "closed",
      closureLatencyMs: 920,
      blockers: ["role needs recovery-reviewer", "memory rollback risk needs ready rollback evidence"]
    });
    const release = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: shipPolicy,
      shipCockpitRouteDispatches: [escalatedDispatch]
    }, {
      createdAt: "2026-05-31T10:10:01.000Z"
    });
    const scorecard = createAgentReleaseScorecard(release, {
      generatedAt: "2026-05-31T10:11:00.000Z"
    });
    const plan = createAgentReleaseShipCockpitRouteDispatchRemediationPlan(scorecard, {
      generatedAt: "2026-05-31T10:12:00.000Z",
      targetClosureLatencyMs: 300
    });

    expect(scorecard.multiAgent).toMatchObject({
      shipCockpitRouteDispatchEvidenceIds: [escalatedDispatch.id],
      shipCockpitRouteDispatchActions: ["review_memory_rollback_payload"],
      shipCockpitRouteDispatchOwners: ["recovery-reviewer"]
    });
    expect(plan).toMatchObject({
      protocol: "omega-ship-cockpit-route-dispatch-optimization/v0",
      ready: false,
      nextAction: "repair_ship_cockpit_route_dispatch",
      actions: expect.arrayContaining([
        expect.objectContaining({
          action: "repair_ship_cockpit_route_dispatch",
          priority: "critical",
          status: "blocked",
          evidenceIds: [escalatedDispatch.id]
        }),
        expect.objectContaining({
          action: "reassign_ship_cockpit_route_owner",
          priority: "critical",
          status: "blocked",
          evidenceIds: [escalatedDispatch.id]
        }),
        expect.objectContaining({
          action: "reduce_ship_cockpit_closure_latency",
          priority: "warning",
          status: "planned",
          evidenceIds: [escalatedDispatch.id]
        }),
        expect.objectContaining({
          action: "optimize_ship_cockpit_route_policy",
          priority: "critical",
          status: "blocked",
          evidenceIds: [escalatedDispatch.id]
        })
      ]),
      optimizationInput: expect.objectContaining({
        protocol: "omega-ship-cockpit-route-dispatch-optimization/v0",
        releaseId: release.id,
        target: "ship_cockpit_route_dispatch",
        requiredReceiptProtocol: "omega-evidence-proof/v0",
        requiredReceiptSubjectKind: "ship_cockpit_route_dispatch",
        requiredChecks: [
          "route_allowed",
          "owning_command_closed",
          "rollback_context_preserved"
        ],
        signalValues: expect.objectContaining({
          dispatches: 1,
          closed: 0,
          escalated: 1,
          blockers: 2,
          averageClosureLatencyMs: 920,
          targetClosureLatencyMs: 300,
          owners: ["recovery-reviewer"],
          evidenceIds: [escalatedDispatch.id],
          remediationActions: expect.arrayContaining([
            "repair_ship_cockpit_route_dispatch",
            "optimize_ship_cockpit_route_policy"
          ])
        })
      })
    });
    expect(summarizeAgentReleaseShipCockpitRouteDispatchRemediationPlan(plan)).toMatchObject({
      ready: false,
      actions: 4,
      blockedActions: 3,
      plannedActions: 1,
      criticalActions: 3,
      warningActions: 1,
      optimizationSignals: expect.any(Number)
    });
    expect(formatAgentReleaseShipCockpitRouteDispatchRemediationPlan(plan)).toContain("optimize_ship_cockpit_route_policy");
  });

  it("builds dedicated scorecard history alerts for stale or drifted trust recovery memory", () => {
    const trustRecoveryPolicy = {
      id: "trust-recovery-history",
      requireContract: false,
      requireA2ATrustEvidence: true,
      requireA2ATrustReady: true,
      requireA2ATrustRecoveryClosure: true,
      requireA2ATrustRecoveryRehearsal: true,
      requireA2ATrustRecoveryFreshness: true,
      requireA2ATrustRecoveryNoDrift: true,
      a2aTrustRecoveryMaxAgeMs: 1000,
      a2aTrustRecoveryRehearsalMaxAgeMs: 1000,
      allowWarnings: false
    };
    const blocked = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [a2aTrustDispatchResult({
        id: "history_trust_dispatch_blocked",
        status: "failed",
        severity: "critical",
        releaseId: "history-trust-release",
        peerId: "history-peer"
      })]
    }, {
      createdAt: "2026-05-25T00:00:13.000Z"
    });
    const plan = createAgentReleaseA2ATrustRemediationPlan(createAgentReleaseScorecard(blocked, {
      generatedAt: "2026-05-25T00:00:13.100Z"
    }), {
      generatedAt: "2026-05-25T00:00:13.200Z"
    });
    const recoveredDispatch = a2aTrustDispatchResult({
      id: "history_trust_dispatch_recovered",
      releaseId: "history-trust-release",
      peerId: "history-peer"
    });
    const freshRecovery = createAgentReleaseA2ATrustRemediationRecovery(plan, [recoveredDispatch], {
      generatedAt: "2026-05-25T00:00:14.100Z",
      mode: "apply",
      actor: "trust-operator",
      approved: true,
      approvedBy: "identity-owner"
    });
    const freshRehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(freshRecovery, {
      generatedAt: "2026-05-25T00:00:14.200Z",
      recoveredDispatches: [recoveredDispatch]
    });
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch],
      a2aTrustRecoveries: [freshRecovery],
      a2aTrustRecoveryRehearsals: [freshRehearsal]
    }, {
      createdAt: "2026-05-25T00:00:14.300Z"
    });
    expect(baseline.status).toBe("ready");

    const staleRecovery = createAgentReleaseA2ATrustRemediationRecovery(plan, [recoveredDispatch], {
      generatedAt: "2026-05-25T00:00:12.000Z",
      mode: "apply",
      actor: "trust-operator",
      approved: true,
      approvedBy: "identity-owner"
    });
    const staleRehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(staleRecovery, {
      generatedAt: "2026-05-25T00:00:12.100Z",
      recoveredDispatches: [recoveredDispatch]
    });
    const currentDispatch = a2aTrustDispatchResult({
      id: "history_trust_dispatch_current",
      releaseId: "history-trust-release",
      peerId: "history-peer"
    });
    const regressed = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [currentDispatch],
      a2aTrustRecoveries: [staleRecovery],
      a2aTrustRecoveryRehearsals: [staleRehearsal]
    }, {
      createdAt: "2026-05-25T00:00:14.400Z"
    });
    expect(regressed.status).toBe("blocked");

    const history = createAgentReleaseScorecardHistory([baseline, regressed], {
      generatedAt: "2026-05-25T00:00:14.500Z",
      agentId: agent.id,
      environment: "production"
    });

    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "a2a_trust_regression", severity: "critical", releaseId: regressed.id }),
      expect.objectContaining({
        kind: "a2a_trust_recovery_freshness",
        severity: "critical",
        releaseId: regressed.id,
        changeIds: expect.arrayContaining([
          "a2a_trust.staleRecoveries",
          "a2a_trust.staleRehearsals"
        ])
      }),
      expect.objectContaining({
        kind: "a2a_trust_recovery_drift",
        severity: "critical",
        releaseId: regressed.id,
        changeIds: expect.arrayContaining(["a2a_trust.driftedRecoveries"])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      a2aTrustAlerts: 1,
      a2aTrustRecoveryFreshnessAlerts: 1,
      a2aTrustRecoveryDriftAlerts: 1
    });

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-25T00:00:14.600Z",
      sinks: [{ id: "trust-ops", kind: "team_chat", minSeverity: "critical" }]
    });
    expect(deliveryPlan.deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({ alertKind: "a2a_trust_recovery_freshness", sinkId: "trust-ops" }),
      expect.objectContaining({ alertKind: "a2a_trust_recovery_drift", sinkId: "trust-ops" })
    ]));
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      a2aTrustRecoveryFreshnessDeliveries: 1,
      a2aTrustRecoveryDriftDeliveries: 1
    });
  });

  it("builds dedicated scorecard history alerts for rolled-back trust recovery memory", async () => {
    const trustRecoveryPolicy = {
      id: "trust-recovery-rollback-history",
      requireContract: false,
      requireA2ATrustEvidence: true,
      requireA2ATrustReady: true,
      requireA2ATrustRecoveryClosure: true,
      requireA2ATrustRecoveryRehearsal: true,
      allowWarnings: false
    };
    const blocked = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [a2aTrustDispatchResult({
        id: "rollback_history_trust_dispatch_blocked",
        status: "failed",
        severity: "critical",
        releaseId: "rollback-history-trust-release",
        peerId: "rollback-history-peer"
      })]
    }, {
      createdAt: "2026-05-25T00:00:17.000Z"
    });
    const plan = createAgentReleaseA2ATrustRemediationPlan(createAgentReleaseScorecard(blocked, {
      generatedAt: "2026-05-25T00:00:17.100Z"
    }), {
      generatedAt: "2026-05-25T00:00:17.200Z"
    });
    const recoveredDispatch = a2aTrustDispatchResult({
      id: "rollback_history_trust_dispatch_recovered",
      releaseId: "rollback-history-trust-release",
      peerId: "rollback-history-peer"
    });
    const recovery = createAgentReleaseA2ATrustRemediationRecovery(plan, [recoveredDispatch], {
      generatedAt: "2026-05-25T00:00:17.300Z",
      mode: "apply",
      actor: "trust-operator",
      approved: true,
      approvalId: "rollback_history_trust_recovery_approval",
      approvedBy: "identity-owner",
      route: { ownerId: "identity-owner", teamId: "trust-team", queueId: "trust-queue", priority: "urgent" }
    });
    const rehearsal = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(recovery, {
      generatedAt: "2026-05-25T00:00:17.400Z",
      recoveredDispatches: [recoveredDispatch]
    });
    const baseline = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch],
      a2aTrustRecoveries: [recovery],
      a2aTrustRecoveryRehearsals: [rehearsal]
    }, {
      createdAt: "2026-05-25T00:00:17.500Z"
    });
    expect(baseline.status).toBe("ready");

    const recoveryStore = new InMemoryAgentReleaseA2ATrustRemediationRecoveryStore();
    await recoveryStore.recordRecovery(recovery);
    const rollback = await applyAgentReleaseA2ATrustRemediationRecoveryRollback(recoveryStore, recovery, rehearsal, {
      mode: "apply",
      at: "2026-05-25T00:00:17.600Z",
      approved: true,
      approvalId: "rollback_history_trust_recovery_rollback_approval",
      approvedBy: "identity-owner"
    });
    expect(rollback.rolledBackRecovery).toMatchObject({
      id: recovery.id,
      status: "rolled_back",
      ready: false
    });
    const rolledBackRecovery = rollback.rolledBackRecovery!;
    const regressed = createAgentReleaseRecord({
      agent,
      environment: "production",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch],
      a2aTrustRecoveries: [rolledBackRecovery],
      a2aTrustRecoveryRehearsals: [rehearsal]
    }, {
      createdAt: "2026-05-25T00:00:17.700Z"
    });
    const recoveryTwo = createAgentReleaseA2ATrustRemediationRecovery(plan, [recoveredDispatch], {
      generatedAt: "2026-05-25T00:00:17.710Z",
      mode: "apply",
      actor: "trust-operator",
      approved: true,
      approvalId: "rollback_history_trust_recovery_approval",
      approvedBy: "identity-owner",
      route: { ownerId: "identity-owner", teamId: "trust-team", queueId: "trust-queue", priority: "urgent" }
    });
    const rehearsalTwo = evaluateAgentReleaseA2ATrustRemediationRecoveryRehearsal(recoveryTwo, {
      generatedAt: "2026-05-25T00:00:17.720Z",
      recoveredDispatches: [recoveredDispatch]
    });
    await recoveryStore.recordRecovery(recoveryTwo);
    const rollbackTwo = await applyAgentReleaseA2ATrustRemediationRecoveryRollback(recoveryStore, recoveryTwo, rehearsalTwo, {
      mode: "apply",
      at: "2026-05-25T00:00:17.730Z",
      approved: true,
      approvalId: "rollback_history_trust_recovery_rollback_approval",
      approvedBy: "identity-owner"
    });
    const rolledBackRecoveryTwo = rollbackTwo.rolledBackRecovery!;
    const regressedAgain = createAgentReleaseRecord({
      agent,
      environment: "production",
      label: "rollback-history-second-regression",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch],
      a2aTrustRecoveries: [rolledBackRecoveryTwo],
      a2aTrustRecoveryRehearsals: [rehearsalTwo]
    }, {
      createdAt: "2026-05-25T00:00:17.740Z"
    });
    expect(regressed.status).toBe("blocked");
    const regressedScorecard = createAgentReleaseScorecard(regressed, {
      generatedAt: "2026-05-25T00:00:17.800Z"
    });
    expect(regressedScorecard.a2aTrust).toMatchObject({
      status: "blocked",
      ready: false,
      rolledBackRecoveries: 1,
      failedRecoveries: 0,
      nextAction: "review_a2a_trust_recovery_rollback"
    });
    const comparison = compareAgentReleaseScorecards(createAgentReleaseScorecard(baseline, {
      generatedAt: "2026-05-25T00:00:17.800Z"
    }), regressedScorecard, {
      generatedAt: "2026-05-25T00:00:17.900Z"
    });
    expect(comparison.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "a2a_trust.rolledBackRecoveries",
        direction: "regressed",
        severity: "blocking"
      })
    ]));

    const trend = createAgentReleaseA2ATrustRepairQualityTrend([baseline, regressed, regressedAgain], {
      generatedAt: "2026-05-25T00:00:17.950Z",
      agentId: agent.id,
      environment: "production"
    });
    const peerTrend = trend.groups.find((group) => group.dimension === "peer" && group.key === "rollback-history-peer");
    expect(peerTrend).toMatchObject({
      severity: "warning",
      rollbacks: 2,
      releases: 2,
      recoveries: 2,
      recommendation: expect.stringContaining("rollback-history-peer")
    });
    expect(trend.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: "owner", key: "identity-owner", rollbacks: 2 }),
      expect.objectContaining({ dimension: "approval", rollbacks: 2 }),
      expect.objectContaining({ dimension: "evidence", key: "a2a_trust_rotation_alert_dispatch", rollbacks: 2 }),
      expect.objectContaining({ dimension: "action", rollbacks: 2 })
    ]));
    expect(summarizeAgentReleaseA2ATrustRepairQualityTrend(trend)).toMatchObject({
      rolledBackRecoveries: 2,
      repeatedRollbackGroups: expect.any(Number),
      summary: expect.objectContaining({
        peerGroups: 1,
        ownerRouteGroups: expect.any(Number),
        approvalPathGroups: 1,
        evidenceFamilyGroups: 1
      })
    });
    expect(formatAgentReleaseA2ATrustRepairQualityTrend(trend)).toContain("rollback-history-peer");
    const policyPlan = createAgentReleaseA2ATrustRepairQualityPolicyPlan(trend, {
      generatedAt: "2026-05-25T00:00:17.960Z",
      basePolicy: "release"
    });
    expect(policyPlan.policyPatch).toMatchObject({
      requireA2ATrustEvidence: true,
      requireA2ATrustReady: true,
      requireA2ATrustRecoveryClosure: true,
      requireA2ATrustRecoveryRehearsal: true,
      requireA2ATrustRecoveryFreshness: true,
      requireA2ATrustRecoveryNoDrift: true,
      requireManualApproval: true,
      allowWarnings: false
    });
    expect(policyPlan.recommendedPolicy).toMatchObject({
      id: "release_a2a_trust_repair_hardened",
      requireA2ATrustRecoveryFreshness: true,
      requireA2ATrustRecoveryNoDrift: true,
      requireManualApproval: true,
      allowWarnings: false
    });
    expect(policyPlan.recommendations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "restrict_peer_delegation", dimension: "peer", key: "rollback-history-peer" }),
      expect.objectContaining({ kind: "reroute_recovery_owner", dimension: "owner", key: "identity-owner" }),
      expect.objectContaining({ kind: "require_manual_approval", dimension: "approval" }),
      expect.objectContaining({ kind: "require_recovery_no_drift", dimension: "evidence", key: "a2a_trust_rotation_alert_dispatch" }),
      expect.objectContaining({ kind: "strengthen_repair_action", dimension: "action" })
    ]));
    expect(summarizeAgentReleaseA2ATrustRepairQualityPolicyPlan(policyPlan)).toMatchObject({
      recommendationCount: expect.any(Number),
      summary: expect.objectContaining({
        policyChanged: true,
        peerRestrictions: 1,
        routeRecommendations: expect.any(Number)
      })
    });
    expect(formatAgentReleaseA2ATrustRepairQualityPolicyPlan(policyPlan)).toContain("restrict_peer_delegation");

    const pendingPolicyApplication = applyAgentReleaseA2ATrustRepairQualityPolicyPlan(policyPlan, {
      mode: "apply",
      at: "2026-05-25T00:00:17.965Z"
    });
    expect(pendingPolicyApplication).toMatchObject({
      mode: "apply",
      status: "pending_approval",
      approved: false,
      passed: false
    });
    expect(pendingPolicyApplication.appliedPolicy).toBeUndefined();
    const policyApplication = applyAgentReleaseA2ATrustRepairQualityPolicyPlan(policyPlan, {
      mode: "apply",
      at: "2026-05-25T00:00:17.970Z",
      actor: "trust-operator",
      approved: true,
      approvalId: "rollback_history_trust_repair_policy_approval",
      approvedBy: "identity-owner"
    });
    expect(policyApplication).toMatchObject({
      mode: "apply",
      status: "ready",
      approved: true,
      passed: true,
      basePolicyId: "release",
      appliedPolicy: expect.objectContaining({ id: "release_a2a_trust_repair_hardened" }),
      previousPolicy: expect.objectContaining({ id: "release" })
    });
    expect(summarizeAgentReleaseA2ATrustRepairQualityPolicyApplication(policyApplication)).toMatchObject({
      status: "ready",
      appliedPolicyId: "release_a2a_trust_repair_hardened",
      approvalId: "rollback_history_trust_repair_policy_approval",
      recommendations: expect.any(Number)
    });
    expect(formatAgentReleaseA2ATrustRepairQualityPolicyApplication(policyApplication)).toContain("Applied policy: release_a2a_trust_repair_hardened");
    expect(agentReleaseA2ATrustRepairQualityPolicyApplicationToEvidence(policyApplication)).toMatchObject({
      kind: "a2a_trust_repair_quality_policy",
      status: "ready",
      passed: true,
      metadata: expect.objectContaining({
        planId: policyPlan.id,
        trendId: trend.id,
        basePolicyId: "release",
        appliedPolicyId: "release_a2a_trust_repair_hardened",
        approvalId: "rollback_history_trust_repair_policy_approval"
      })
    });
    const policyRollback = rollbackAgentReleaseA2ATrustRepairQualityPolicyApplication(policyApplication, {
      mode: "apply",
      at: "2026-05-25T00:00:17.980Z",
      actor: "trust-operator",
      approved: true,
      approvalId: "rollback_history_trust_repair_policy_rollback_approval",
      approvedBy: "identity-owner"
    });
    expect(policyRollback).toMatchObject({
      mode: "apply",
      status: "ready",
      approved: true,
      passed: true,
      restoredPolicy: expect.objectContaining({ id: "release" }),
      rolledBackPolicy: expect.objectContaining({ id: "release_a2a_trust_repair_hardened" })
    });
    expect(summarizeAgentReleaseA2ATrustRepairQualityPolicyRollback(policyRollback)).toMatchObject({
      status: "ready",
      restoredPolicyId: "release",
      rolledBackPolicyId: "release_a2a_trust_repair_hardened",
      approvalId: "rollback_history_trust_repair_policy_rollback_approval"
    });
    expect(formatAgentReleaseA2ATrustRepairQualityPolicyRollback(policyRollback)).toContain("Restored policy: release");
    expect(agentReleaseA2ATrustRepairQualityPolicyRollbackToEvidence(policyRollback)).toMatchObject({
      kind: "a2a_trust_repair_quality_policy_rollback",
      status: "ready",
      passed: true,
      metadata: expect.objectContaining({
        policyApplicationId: policyApplication.id,
        planId: policyPlan.id,
        restoredPolicyId: "release",
        rolledBackPolicyId: "release_a2a_trust_repair_hardened"
      })
    });
    const policyStoreRoot = await mkdtemp(path.join(tmpdir(), "omega-a2a-trust-repair-policies-"));
    try {
      const policyStorePath = path.join(policyStoreRoot, "a2a-trust-repair-policies.json");
      const policyStore = new FileAgentReleaseA2ATrustRepairQualityPolicyStore(policyStorePath);
      await policyStore.recordApplication(policyApplication);
      await policyStore.recordRollback(policyRollback);
      expect(await policyStore.getApplication(policyApplication.id)).toMatchObject({
        status: "ready",
        approved: true,
        appliedPolicy: expect.objectContaining({ id: "release_a2a_trust_repair_hardened" })
      });
      expect(await policyStore.listApplications({ status: "ready", approved: true, appliedPolicyId: "release_a2a_trust_repair_hardened" })).toHaveLength(1);
      expect(await policyStore.listRollbacks({ policyApplicationId: policyApplication.id, status: "ready", restoredPolicyId: "release" })).toHaveLength(1);
      const reloadedPolicyStore = new FileAgentReleaseA2ATrustRepairQualityPolicyStore(policyStorePath);
      expect(await reloadedPolicyStore.getRollback(policyRollback.id)).toMatchObject({
        status: "ready",
        restoredPolicy: expect.objectContaining({ id: "release" })
      });
      const memoryPolicyStore = new InMemoryAgentReleaseA2ATrustRepairQualityPolicyStore();
      await memoryPolicyStore.recordApplication(policyApplication);
      await memoryPolicyStore.recordRollback(policyRollback);
      expect(await memoryPolicyStore.listApplications({ planId: policyPlan.id, limit: 1 })).toHaveLength(1);
      expect(await memoryPolicyStore.listRollbacks({ rolledBackPolicyId: "release_a2a_trust_repair_hardened", limit: 1 })).toHaveLength(1);
    } finally {
      await rm(policyStoreRoot, { recursive: true, force: true });
    }
    const policyAttachedRelease = createAgentReleaseRecord({
      agent,
      environment: "production",
      label: "rollback-history-policy-application",
      policy: trustRecoveryPolicy,
      a2aTrustDispatches: [recoveredDispatch],
      a2aTrustRecoveries: [recovery],
      a2aTrustRecoveryRehearsals: [rehearsal],
      a2aTrustRepairQualityPolicyApplications: [policyApplication],
      a2aTrustRepairQualityPolicyRollbacks: [policyRollback]
    }, {
      createdAt: "2026-05-25T00:00:17.990Z"
    });
    expect(policyAttachedRelease.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "a2a_trust_repair_quality_policy", status: "ready", passed: true }),
      expect.objectContaining({ kind: "a2a_trust_repair_quality_policy_rollback", status: "ready", passed: true })
    ]));
    expect(createAgentReleaseScorecard(policyAttachedRelease, {
      generatedAt: "2026-05-25T00:00:17.995Z"
    }).a2aTrust).toMatchObject({
      repairQualityPolicyApplications: 1,
      readyRepairQualityPolicyApplications: 1,
      repairQualityPolicyRollbacks: 1,
      readyRepairQualityPolicyRollbacks: 1,
      failedRepairQualityPolicyApplications: 0,
      failedRepairQualityPolicyRollbacks: 0
    });

    const history = createAgentReleaseScorecardHistory([baseline, regressed, regressedAgain], {
      generatedAt: "2026-05-25T00:00:18.000Z",
      agentId: agent.id,
      environment: "production"
    });
    expect(history.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "a2a_trust_recovery_rollback",
        severity: "critical",
        releaseId: regressed.id,
        changeIds: expect.arrayContaining(["a2a_trust.rolledBackRecoveries"])
      })
    ]));
    expect(summarizeAgentReleaseScorecardHistory(history).summary).toMatchObject({
      a2aTrustRecoveryRollbackAlerts: 1,
      a2aTrustRepairQualityTrend: expect.objectContaining({
        rolledBackRecoveries: 2,
        repeatedRollbackGroups: expect.any(Number)
      }),
      a2aTrustRepairQualityPolicyPlan: expect.objectContaining({
        recommendationCount: expect.any(Number),
        summary: expect.objectContaining({
          policyChanged: true
        })
      })
    });
    expect(formatAgentReleaseScorecardHistory(history)).toContain("A2A trust repair quality: 2 rolled back recoveries");
    expect(formatAgentReleaseScorecardHistory(history)).toContain("A2A trust repair policy:");

    const deliveryPlan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
      generatedAt: "2026-05-25T00:00:18.100Z",
      sinks: [{ id: "trust-rollback-ops", kind: "team_chat", minSeverity: "critical", alertKinds: ["a2a_trust_recovery_rollback"] }]
    });
    expect(deliveryPlan.deliveries).toEqual([
      expect.objectContaining({ alertKind: "a2a_trust_recovery_rollback", sinkId: "trust-rollback-ops" })
    ]);
    expect(summarizeAgentReleaseScorecardAlertDeliveryPlan(deliveryPlan).summary).toMatchObject({
      a2aTrustRecoveryRollbackDeliveries: 1
    });
  });

  it("blocks production release policy when required evidence is missing and persists records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-releases-"));
    const storePath = path.join(tmp, "releases.json");
    try {
      const store = new FileAgentReleaseRegistry(storePath);
      const release = await store.createRelease({
        agent,
        environment: "production",
        policy: "release"
      });

      expect(release.status).toBe("review_required");
      const scorecard = createAgentReleaseScorecard(release, { generatedAt: "2026-05-23T00:00:05.000Z" });
      expect(scorecard).toMatchObject({
        readiness: "needs_review",
        score: 35,
        blockers: expect.arrayContaining([
          expect.objectContaining({ gateId: "contract", status: "pending" }),
          expect.objectContaining({ gateId: "deployment", status: "pending" })
        ])
      });
      expect(release.gates).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "contract", status: "pending", required: true }),
        expect.objectContaining({ id: "prompt_version", status: "pending", required: true }),
        expect.objectContaining({ id: "framework_check", status: "pending", required: true }),
        expect.objectContaining({ id: "deployment", status: "pending", required: true }),
        expect.objectContaining({ id: "eval", status: "pending", required: true })
      ]));
      expect(() => assertAgentReleaseReady(release)).toThrow("not ready");

      const loaded = new FileAgentReleaseRegistry(storePath);
      expect((await loaded.getRelease(release.id))?.id).toBe(release.id);
      expect((await loaded.latestRelease(agent.id, "production"))?.id).toBe(release.id);
      expect((await loaded.listReleases({ status: "review_required" }))).toHaveLength(1);
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        releases: [expect.objectContaining({ id: release.id, status: "review_required" })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function releaseTools(): ToolRegistry {
  return new ToolRegistry().register(defineTool({
    name: "lookup_policy",
    description: "Lookup release policy evidence.",
    inputSchema: { type: "object", additionalProperties: false },
    execute: async () => ({ ok: true })
  }));
}
