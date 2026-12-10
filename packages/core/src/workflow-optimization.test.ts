import { describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  WorkflowOptimizer,
  createAdaptiveWorkflowCommunicationOptimizationProfile,
  createShipCockpitRouteDispatchCommunicationOptimizationProfile,
  summarizeWorkflowOptimizationResult,
  summarizeAdaptiveWorkflowCommunicationOptimization,
  summarizeShipCockpitRouteDispatchCommunicationOptimization,
  workflowCommunicationOptimizationJudges,
  withWorkflowCommunicationOptimizationProfile,
  type AgentSpec,
  type AgentWorkflow,
  type WorkflowEvalJudgeResult,
  type WorkflowEvalSuite,
  type WorkflowEvalSuiteResult
} from "./index.js";

const analyst: AgentSpec = {
  id: "analyst",
  name: "Analyst",
  instructions: "Analyze.",
  model: "echo"
};

const reviewer: AgentSpec = {
  id: "reviewer",
  name: "Reviewer",
  instructions: "Review.",
  model: "echo"
};

const baselineWorkflow: AgentWorkflow = {
  id: "baseline-team",
  name: "Baseline Team",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "analyst" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.draft.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-final", source: "draft", target: "final" }
  ]
};

const reviewedWorkflow: AgentWorkflow = {
  id: "reviewed-team",
  name: "Reviewed Team",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "analyst" } },
    { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-review", source: "draft", target: "review" },
    { id: "review-final", source: "review", target: "final" }
  ]
};

function runtime(): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider())
  });
}

function failedCommunicationJudge(
  id: string,
  kind: WorkflowEvalJudgeResult["kind"],
  metadata: WorkflowEvalJudgeResult["metadata"]
): WorkflowEvalJudgeResult {
  return {
    id,
    kind,
    passed: false,
    score: 0.25,
    weight: 1,
    required: true,
    reason: `${id} failed`,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function adaptiveCommunicationEvalResult(judges: readonly WorkflowEvalJudgeResult[]): WorkflowEvalSuiteResult {
  return {
    id: "adaptive-communication-source",
    workflowId: "adaptive-workflow",
    passed: false,
    score: 0.25,
    passedCases: 0,
    failedCases: 1,
    caseResults: [
      {
        id: "case_failed_coordination",
        input: "coordinate a risky release",
        passed: false,
        score: 0.25,
        workflowRunId: "workflow_run_adaptive",
        traceId: "trace_adaptive",
        traceIds: ["trace_adaptive"],
        output: {
          id: "workflow_run_adaptive",
          workflowId: "adaptive-workflow",
          traceId: "trace_adaptive",
          status: "succeeded",
          startedAt: "2026-05-24T00:00:00.000Z",
          endedAt: "2026-05-24T00:00:01.000Z",
          supersteps: 1,
          output: "needs better coordination",
          steps: [],
          checkpoints: []
        },
        judgeSpecs: [],
        judgeResults: judges,
        traceEvents: []
      }
    ]
  };
}

describe("WorkflowOptimizer", () => {
  it("accepts a better multi-agent workflow when team eval gates pass", async () => {
    const trace = new InMemoryTraceSink();
    const suite: WorkflowEvalSuite = {
      id: "team-optimization-gate",
      passThreshold: 0.4,
      judges: [
        { kind: "workflow.status" },
        { kind: "workflow.agent.called", required: false, params: { id: "reviewer" } },
        { kind: "workflow.agent.messages", required: false, params: { intent: "handoff", min: 1 } },
        { kind: "workflow.agent.handoff_integrity", required: false, params: { min: 1 } },
        { kind: "workflow.agent.no_circular_delegation", params: { maxCycles: 0 } },
        { kind: "workflow.agent.communication_policy", params: { policy: { maxFanout: 1, maxDepth: 4, privacyClass: "restricted" } } },
        { kind: "workflow.max_agent_runs", params: { max: 2 } }
      ],
      cases: [{ id: "review_required", input: "ship omega" }]
    };

    const result = await new WorkflowOptimizer({
      candidates: [
        { id: "baseline", workflow: baselineWorkflow, agents: [analyst, reviewer] },
        { id: "reviewed", workflow: reviewedWorkflow, agents: [analyst, reviewer] }
      ],
      evalSuites: [suite],
      constraints: {
        minImprovement: 0.1,
        requireAllPassed: true
      },
      trace,
      runtimeFactory: () => runtime()
    }).run();
    const summary = summarizeWorkflowOptimizationResult(result);

    expect(result.accepted).toBe(true);
    expect(result.selected.candidate.id).toBe("reviewed");
    expect(result.selected.score).toBeGreaterThan(result.baseline.score);
    expect(summary.selectedWorkflowId).toBe("reviewed-team");
    expect(trace.events.map((event) => event.kind)).toEqual([
      "optimization.started",
      "optimization.candidate.finished",
      "optimization.candidate.finished",
      "optimization.finished"
    ]);
  });

  it("keeps the baseline when the candidate violates team constraints", async () => {
    const suite: WorkflowEvalSuite = {
      id: "strict-team-optimization-gate",
      judges: [
        { kind: "workflow.agent.sequence", params: { ids: ["analyst", "reviewer"], mode: "exact" } },
        { kind: "workflow.max_agent_runs", params: { max: 1 } }
      ],
      cases: [{ id: "too_many_agents", input: "ship omega" }]
    };

    const result = await new WorkflowOptimizer({
      candidates: [
        { id: "baseline", workflow: baselineWorkflow, agents: [analyst, reviewer] },
        { id: "reviewed", workflow: reviewedWorkflow, agents: [analyst, reviewer] }
      ],
      evalSuites: [suite],
      constraints: {
        requireAllPassed: true
      },
      runtimeFactory: () => runtime()
    }).run();

    expect(result.accepted).toBe(false);
    expect(result.selected.candidate.id).toBe("baseline");
    expect(result.candidates[1]?.violations).toContain("all workflow eval suites must pass");
  });

  it("injects communication optimization profile gates while comparing team candidates", async () => {
    const suite: WorkflowEvalSuite = {
      id: "communication-profile-gate",
      judges: [{ kind: "workflow.status" }],
      cases: [{ id: "handoff_quality", input: "ship omega with review evidence" }]
    };
    const communicationProfile = {
      id: "handoff-quality",
      requiredMessageIntents: ["handoff"],
      minHandoffs: 1,
      requireHandoffTraceRefs: true,
      requireHandoffConversationId: true,
      minContextLeases: 2,
      requiredContextPermissions: ["read", "cite"],
      requiredContextRefKinds: ["trace"],
      maxFanout: 1,
      maxDepth: 4,
      maxPolicyViolations: 0,
      minUsefulInteractionRatio: 0.75,
      maxCommunicationEvents: 12,
      maxRedundantMessages: 0,
      maxMessagesPerUsefulInteraction: 3,
      minTopologyPeers: 2,
      minTopologyEdges: 1,
      maxTopologyDensity: 0.5,
      maxTopologyFanout: 1,
      maxTopologyDepth: 4,
      maxTopologyDisconnectedComponents: 0,
      maxTopologyDuplicateEdges: 0,
      maxTopologyEventsPerRoute: 2,
      maxCircularDelegationCycles: 0,
      maxInteractionLatencyMs: 60_000,
      minInteractionEvents: 3,
      minCoordinationQuality: 0.9
    } as const;

    const generated = workflowCommunicationOptimizationJudges(communicationProfile);
    const profiledSuite = withWorkflowCommunicationOptimizationProfile(suite, communicationProfile);
    const result = await new WorkflowOptimizer({
      candidates: [
        { id: "baseline", workflow: baselineWorkflow, agents: [analyst, reviewer] },
        { id: "reviewed", workflow: reviewedWorkflow, agents: [analyst, reviewer] }
      ],
      evalSuites: [suite],
      communicationProfile,
      constraints: {
        minImprovement: 0.1,
        requireAllPassed: true
      },
      runtimeFactory: () => runtime()
    }).run();
    const summary = summarizeWorkflowOptimizationResult(result);
    const baselineJudgeIds = result.baseline.evalResults[0]?.caseResults[0]?.judgeResults.map((judge) => judge.id) ?? [];
    const reviewedJudgeIds = result.selected.evalResults[0]?.caseResults[0]?.judgeResults.map((judge) => judge.id) ?? [];

    expect(generated.map((judge) => judge.id)).toEqual(expect.arrayContaining([
      "handoff-quality.message.handoff",
      "handoff-quality.handoff_integrity",
      "handoff-quality.communication_policy",
      "handoff-quality.communication_efficiency",
      "handoff-quality.communication_topology",
      "handoff-quality.interaction_latency",
      "handoff-quality.coordination_quality"
    ]));
    expect(profiledSuite.metadata).toMatchObject({ communicationOptimizationProfile: "handoff-quality" });
    expect(result.accepted).toBe(true);
    expect(result.selected.candidate.id).toBe("reviewed");
    expect(result.baseline.passed).toBe(false);
    expect(baselineJudgeIds).toContain("handoff-quality.handoff_integrity");
    expect(reviewedJudgeIds).toContain("handoff-quality.handoff_integrity");
    expect(summary.communicationProfile).toMatchObject({
      id: "handoff-quality",
      requiredMessageIntents: ["handoff"],
      maxFanout: 1,
      maxCommunicationEvents: 12,
      maxRedundantMessages: 0,
      maxTopologyDensity: 0.5,
      maxTopologyDuplicateEdges: 0,
      maxTopologyEventsPerRoute: 2,
      maxInteractionLatencyMs: 60000,
      minCoordinationQuality: 0.9
    });
  });

  it("lowers Ship cockpit route-dispatch plans into workflow communication optimization profiles", () => {
    const optimization = createShipCockpitRouteDispatchCommunicationOptimizationProfile({
      id: "ship_cockpit_route_dispatch_plan_rel_dispatch",
      protocol: "omega-ship-cockpit-route-dispatch-optimization/v0",
      releaseId: "rel_dispatch",
      ready: false,
      nextAction: "repair_ship_cockpit_route_dispatch",
      actions: [
        {
          id: "ship_route_action_repair",
          action: "repair_ship_cockpit_route_dispatch",
          priority: "critical",
          status: "blocked",
          summary: "Repair escalated dispatch with a replacement closed receipt.",
          evidenceIds: ["ship_dispatch_1"]
        },
        {
          id: "ship_route_action_owner",
          action: "reassign_ship_cockpit_route_owner",
          priority: "critical",
          status: "blocked",
          summary: "Recheck route ownership for recovery-reviewer.",
          evidenceIds: ["ship_dispatch_1"]
        },
        {
          id: "ship_route_action_latency",
          action: "reduce_ship_cockpit_closure_latency",
          priority: "warning",
          status: "planned",
          summary: "Average closure latency exceeds target.",
          evidenceIds: ["ship_dispatch_1"]
        },
        {
          id: "ship_route_action_policy",
          action: "optimize_ship_cockpit_route_policy",
          priority: "critical",
          status: "blocked",
          summary: "Feed route-dispatch posture into the optimization loop.",
          evidenceIds: ["ship_dispatch_1"]
        }
      ],
      optimizationInput: {
        protocol: "omega-ship-cockpit-route-dispatch-optimization/v0",
        scorecardId: "scorecard_rel_dispatch",
        requiredChecks: ["route_allowed", "owning_command_closed", "rollback_context_preserved"],
        signals: 8,
        signalValues: {
          dispatches: 1,
          closed: 0,
          escalated: 1,
          blockers: 2,
          averageClosureLatencyMs: 920,
          targetClosureLatencyMs: 300,
          owners: ["recovery-reviewer"],
          actions: ["review_memory_rollback_payload"],
          evidenceIds: ["ship_dispatch_1"]
        }
      }
    }, {
      strictness: "aggressive",
      baseProfile: {
        id: "release-team",
        maxInteractionLatencyMs: 1_000,
        requiredHandoffMetadata: ["existingContext"]
      }
    });
    const summary = summarizeShipCockpitRouteDispatchCommunicationOptimization(optimization);
    const judges = workflowCommunicationOptimizationJudges(optimization.profile);

    expect(optimization).toMatchObject({
      id: "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile",
      protocol: "omega-ship-cockpit-route-dispatch-optimization/v0",
      strictness: "aggressive",
      sourcePlanId: "ship_cockpit_route_dispatch_plan_rel_dispatch",
      sourceReleaseId: "rel_dispatch",
      sourceScorecardId: "scorecard_rel_dispatch",
      dispatches: 1,
      closed: 0,
      escalated: 1,
      blockers: 2,
      averageClosureLatencyMs: 920,
      targetClosureLatencyMs: 300,
      evidenceIds: ["ship_dispatch_1"],
      owners: ["recovery-reviewer"],
      routeActions: ["review_memory_rollback_payload"],
      signals: 8
    });
    expect(optimization.profile).toMatchObject({
      id: "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile",
      requiredMessageIntents: ["handoff", "status", "approval", "context"],
      minHandoffs: 2,
      requireHandoffTraceRefs: true,
      requireHandoffPolicy: true,
      requireHandoffApprovalEnvelope: true,
      requiredHandoffMetadata: expect.arrayContaining([
        "existingContext",
        "shipCockpitRouteDispatchId",
        "routeOwner",
        "route_allowed",
        "rollback_context_preserved"
      ]),
      maxInteractionLatencyMs: 300,
      maxMessagesPerUsefulInteraction: 2,
      maxTopologyEventsPerRoute: 2,
      maxPolicyViolations: 0,
      minCoordinationQuality: 0.95
    });
    expect(optimization.recommendations.map((recommendation) => recommendation.focus)).toEqual([
      "route_dispatch",
      "owner_routing",
      "closure_latency",
      "route_policy"
    ]);
    expect(judges.map((judge) => judge.id)).toEqual(expect.arrayContaining([
      "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile.handoff_integrity",
      "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile.handoff_policy",
      "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile.communication_policy",
      "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile.communication_efficiency",
      "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile.communication_topology",
      "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile.interaction_latency",
      "ship_cockpit_route_dispatch_plan_rel_dispatch.communication-profile.coordination_quality"
    ]));
    expect(summary.profile).toMatchObject({
      maxInteractionLatencyMs: 300,
      maxMessagesPerUsefulInteraction: 2
    });
    expect(summary.recommendations).toHaveLength(4);
  });

  it("synthesizes adaptive communication profiles from failed eval evidence", () => {
    const source = adaptiveCommunicationEvalResult([
      failedCommunicationJudge("failed-handoff", "workflow.agent.handoff_integrity", {
        min: 1,
        requiredMetadata: ["handoffContract"]
      }),
      failedCommunicationJudge("failed-context", "workflow.agent.context_leases", {
        min: 2,
        permissions: ["read", "cite"],
        refKinds: ["trace"]
      }),
      failedCommunicationJudge("failed-policy", "workflow.agent.communication_policy", {
        policy: { maxFanout: 3, maxDepth: 5 },
        maxViolations: 0
      }),
      failedCommunicationJudge("failed-efficiency", "workflow.agent.communication_efficiency", {
        minUsefulInteractionRatio: 0.7,
        maxCommunicationEvents: 10,
        maxRedundantMessages: 0,
        maxMessagesPerUsefulInteraction: 2
      }),
      failedCommunicationJudge("failed-topology", "workflow.agent.communication_topology", {
        minPeers: 2,
        minEdges: 3,
        maxEdges: 6,
        maxDensity: 0.5,
        maxFanout: 2,
        maxDepth: 4,
        maxDisconnectedComponents: 0,
        maxDuplicateEdges: 0,
        maxEventsPerRoute: 2
      }),
      failedCommunicationJudge("failed-dissent", "workflow.agent.dissent_capture", {
        min: 1,
        stances: ["concern", "block"],
        requireDecisionRefs: true
      }),
      failedCommunicationJudge("failed-quorum", "workflow.agent.society_quorum", {
        minDecisions: 1,
        statuses: ["approved"],
        quorum: 2,
        requireEvidenceRefs: true,
        requireRationale: true
      }),
      failedCommunicationJudge("failed-resolution", "workflow.agent.society_resolution", {
        requiredReceiptCount: 2,
        receiptCount: 1,
        readyCount: 0,
        blockedCount: 1,
        warningCount: 1,
        requireReady: true,
        requireNoWarnings: true
      }),
      failedCommunicationJudge("failed-coordination", "workflow.agent.coordination_quality", {
        components: [
          { name: "handoffs", score: 0 },
          { name: "contextLeases", score: 0.5 }
        ],
        messages: 2,
        handoffs: 0
      })
    ]);

    const adaptation = createAdaptiveWorkflowCommunicationOptimizationProfile({
      id: "adaptive-society",
      baseProfile: { id: "base-society", maxFanout: 4 },
      evalResults: [source]
    });
    const generated = workflowCommunicationOptimizationJudges(adaptation.profile);
    const summary = summarizeAdaptiveWorkflowCommunicationOptimization(adaptation);

    expect(adaptation.profile).toMatchObject({
      id: "adaptive-society",
      minHandoffs: 1,
      requireHandoffTraceRefs: true,
      requireHandoffConversationId: true,
      requireHandoffContentSummary: true,
      requiredHandoffMetadata: ["handoffContract"],
      minContextLeases: 2,
      requiredContextPermissions: ["read", "cite"],
      requiredContextRefKinds: ["trace"],
      requireActiveContextLeases: true,
      maxFanout: 3,
      maxDepth: 5,
      maxPolicyViolations: 0,
      minUsefulInteractionRatio: 0.75,
      maxCommunicationEvents: 10,
      maxRedundantMessages: 0,
      maxMessagesPerUsefulInteraction: 2,
      minTopologyPeers: 2,
      maxTopologyPeers: 8,
      minTopologyEdges: 3,
      maxTopologyEdges: 6,
      maxTopologyDensity: 0.45,
      maxTopologyFanout: 2,
      maxTopologyDepth: 4,
      maxTopologyDisconnectedComponents: 0,
      maxTopologyDuplicateEdges: 0,
      maxTopologyEventsPerRoute: 2,
      minDissent: 1,
      dissentStances: ["concern", "block"],
      requireDecisionRefsForDissent: true,
      minDecisions: 1,
      decisionStatus: "approved",
      quorum: 2,
      requireQuorumEvidenceRefs: true,
      requireQuorumRationale: true,
      minSocietyResolutionReceipts: 2,
      requireSocietyResolutionReady: true,
      requireSocietyResolutionNoWarnings: true,
      minCoordinationQuality: 0.9
    });
    expect(adaptation.recommendations.map((recommendation) => recommendation.focus)).toEqual([
      "handoff",
      "context",
      "policy",
      "efficiency",
      "topology",
      "dissent",
      "quorum",
      "society_resolution",
      "coordination"
    ]);
    expect(generated.map((judge) => judge.id)).toEqual(expect.arrayContaining([
      "adaptive-society.handoff_integrity",
      "adaptive-society.context_leases",
      "adaptive-society.communication_policy",
      "adaptive-society.communication_efficiency",
      "adaptive-society.communication_topology",
      "adaptive-society.dissent_capture",
      "adaptive-society.society_quorum",
      "adaptive-society.society_resolution",
      "adaptive-society.coordination_quality"
    ]));
    expect(generated.find((judge) => judge.id === "adaptive-society.society_resolution")?.params).toMatchObject({
      min: 2,
      requireReady: true,
      requireNoWarnings: true
    });
    expect(summary).toMatchObject({
      id: "adaptive-society",
      evidenceCount: 9,
      profile: {
        id: "adaptive-society",
        maxFanout: 3,
        maxCommunicationEvents: 10,
        maxTopologyDensity: 0.45,
        maxTopologyDuplicateEdges: 0,
        minDissent: 1,
        quorum: 2,
        minSocietyResolutionReceipts: 2,
        requireSocietyResolutionReady: true,
        requireSocietyResolutionNoWarnings: true,
        minCoordinationQuality: 0.9
      }
    });
  });
});
