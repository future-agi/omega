import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileWorkflowCommunicationPolicyStore,
  InMemoryWorkflowCommunicationPolicyStore,
  createAgentReleaseRecord,
  createAgentReleaseRecordWithWorkflowCommunicationPolicies,
  createOmegaEvidenceProofReceipt,
  createOmegaProofReceiptRecord,
  createWorkflowDispatchPolicyPromotionReceipt,
  isWorkflowDispatchPolicyPromotionReceiptMemoryRecord,
  isWorkflowDispatchPolicyPromotionReceipt,
  planWorkflowCommunicationProtocolEvolution,
  planWorkflowCommunicationPolicyMaterialization,
  planWorkflowCommunicationPolicyPromotion,
  selectWorkflowCommunicationPolicyRecord,
  summarizeWorkflowDispatchPolicyPromotionReceipt,
  summarizeWorkflowCommunicationPolicyRecord,
  workflowDispatchPolicyPromotionReceiptToJson,
  workflowDispatchPolicyPromotionReceiptToMemoryRecordInput,
  workflowDispatchPolicyPromotionReceiptToMemorySeed,
  workflowCommunicationPolicyFingerprint,
  type AdaptiveWorkflowCommunicationOptimizationResult,
  type WorkflowEvalSuiteResult,
  type WorkflowOptimizationResult
} from "./index.js";

const adaptation: AdaptiveWorkflowCommunicationOptimizationResult = {
  id: "adaptive-coordination-policy",
  strictness: "balanced",
  profile: {
    id: "coordination-profile",
    minHandoffs: 1,
    requireHandoffTraceRefs: true,
    requiredHandoffMetadata: ["handoffContract"],
    maxFanout: 2
  },
  recommendations: [
    {
      id: "adaptive-coordination-policy.handoff",
      focus: "handoff",
      reason: "Require typed handoff evidence for delegated work.",
      evidence: [
        {
          suiteId: "workflow-communication-suite",
          caseId: "handoff_missing",
          judgeId: "handoff-integrity",
          kind: "workflow.agent.handoff_integrity",
          score: 0.25,
          reason: "handoff evidence missing",
          metadata: { min: 1, requiredMetadata: ["handoffContract"] }
        }
      ],
      changes: {
        minHandoffs: 1,
        requireHandoffTraceRefs: true,
        requiredHandoffMetadata: ["handoffContract"]
      }
    }
  ],
  sourceEvalResultIds: ["workflow_eval_handoff"],
  evidenceCount: 1,
  metadata: { source: "test" }
};

const optimizationResult: WorkflowOptimizationResult = {
  id: "workflow_opt_policy",
  accepted: true,
  communicationProfile: adaptation.profile,
  selected: {
    candidate: {
      id: "reviewed",
      workflow: {
        id: "release-flow-v2",
        name: "Release Flow V2",
        nodes: [{ id: "input", kind: "input" }],
        edges: []
      }
    },
    score: 1,
    passed: true,
    evalResults: [],
    violations: []
  },
  baseline: {
    candidate: {
      id: "baseline",
      workflow: {
        id: "release-flow",
        name: "Release Flow",
        nodes: [{ id: "input", kind: "input" }],
        edges: []
      }
    },
    score: 0.4,
    passed: false,
    evalResults: [],
    violations: ["all workflow eval suites must pass"]
  },
  candidates: [],
  constraints: {
    minScore: 0,
    minImprovement: 0.1,
    requireAllPassed: true,
    maxFailedSuites: 0
  }
};

const coordinationRegressionEval: WorkflowEvalSuiteResult = {
  id: "workflow_eval_coordination_regression",
  name: "Coordination regression",
  workflowId: "release-flow",
  passed: false,
  score: 0.42,
  passedCases: 0,
  failedCases: 1,
  caseResults: [
    {
      id: "handoff_without_shared_context",
      input: { task: "coordinate launch review" },
      passed: false,
      score: 0.42,
      workflowRunId: "workflow_run_coordination_regression",
      traceId: "trace_coordination_regression",
      traceIds: ["trace_coordination_regression"],
      output: {
        id: "workflow_run_coordination_regression",
        workflowId: "release-flow",
        traceId: "trace_coordination_regression",
        status: "succeeded",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:02.000Z",
        supersteps: 1,
        output: { status: "drafted" },
        steps: [],
        checkpoints: []
      },
      judgeSpecs: [
        {
          id: "handoff_integrity",
          kind: "workflow.agent.handoff_integrity",
          required: true,
          params: { min: 1, requiredMetadata: ["handoffContract"] }
        },
        {
          id: "coordination_quality",
          kind: "workflow.agent.coordination_quality",
          required: true,
          params: { minScore: 0.9 }
        },
        {
          id: "communication_topology",
          kind: "workflow.agent.communication_topology",
          required: true,
          params: { minPeers: 2, maxDuplicateEdges: 0, maxEventsPerRoute: 2 }
        }
      ],
      judgeResults: [
        {
          id: "handoff_integrity",
          kind: "workflow.agent.handoff_integrity",
          passed: false,
          score: 0.2,
          weight: 1,
          required: true,
          reason: "handoff did not include a reusable contract",
          metadata: { min: 1, requiredMetadata: ["handoffContract"] }
        },
        {
          id: "coordination_quality",
          kind: "workflow.agent.coordination_quality",
          passed: false,
          score: 0.4,
          weight: 1,
          required: true,
          reason: "coordination quality fell below the launch protocol floor",
          metadata: {
            components: [
              { name: "handoffs", score: 0 },
              { name: "contextLeases", score: 0.5 },
              { name: "commitments", score: 0.5 }
            ],
            messages: 2,
            handoffs: 0
          }
        },
        {
          id: "communication_topology",
          kind: "workflow.agent.communication_topology",
          passed: false,
          score: 0.3,
          weight: 1,
          required: true,
          reason: "communication graph repeated one route without expanding review coverage",
          metadata: {
            minPeers: 2,
            minEdges: 2,
            maxEdges: 6,
            maxDensity: 0.5,
            maxFanout: 2,
            maxDepth: 4,
            maxDisconnectedComponents: 0,
            maxDuplicateEdges: 0,
            maxEventsPerRoute: 2,
            duplicateEdges: 2,
            maxRouteEventsObserved: 3
          }
        }
      ],
      traceEvents: [],
      tags: ["launch", "coordination"]
    }
  ]
};

describe("workflow communication policies", () => {
  it("turns approved dispatch learning into a portable policy-memory receipt", () => {
    const receipt = createWorkflowDispatchPolicyPromotionReceipt({
      receiptId: "odpr-inline-ack-72",
      candidateId: "odl-inline_ack-72",
      memoryId: "mem_dispatch_odl-inline_ack-72",
      promotedAt: "2026-01-01T00:00:00.000Z",
      policyPatch: "Attach acknowledgement criteria to room exits.",
      evidence: "Dispatch score 54->72 after adding exit acknowledgement criteria.",
      promotionGate: "Promote after repaired dispatch replay reaches 72 or higher without new blockers",
      currentScore: 54,
      expectedScore: 72,
      scoreDelta: 18,
      route: "validation",
      reviewerId: "lead",
      tags: ["builder-local"],
      metadata: { source: "dispatch-learning" }
    });

    expect(receipt).toMatchObject({
      protocol: "omega-dispatch-policy-promotion/v0",
      receiptId: "odpr-inline-ack-72",
      candidateId: "odl-inline_ack-72",
      memoryId: "mem_dispatch_odl-inline_ack-72",
      expectedScore: 72,
      scoreDelta: 18,
      route: "validation",
      reviewerId: "lead",
      tags: expect.arrayContaining([
        "builder-local",
        "dispatch-policy-promotion",
        "workflow-communication-policy"
      ])
    });
    expect(receipt.fingerprint).toHaveLength(64);
    expect(isWorkflowDispatchPolicyPromotionReceipt(workflowDispatchPolicyPromotionReceiptToJson(receipt))).toBe(true);
    expect(summarizeWorkflowDispatchPolicyPromotionReceipt(receipt)).toMatchObject({
      receiptId: "odpr-inline-ack-72",
      memoryId: "mem_dispatch_odl-inline_ack-72",
      policyPatch: "Attach acknowledgement criteria to room exits.",
      fingerprint: receipt.fingerprint
    });

    const memory = workflowDispatchPolicyPromotionReceiptToMemorySeed(receipt, { scope: "agent" });
    expect(memory).toMatchObject({
      id: "mem_dispatch_odl-inline_ack-72",
      kind: "procedural",
      scope: "agent",
      content: "Attach acknowledgement criteria to room exits.",
      metadata: expect.objectContaining({
        receiptId: "odpr-inline-ack-72",
        receiptFingerprint: receipt.fingerprint,
        expectedScore: 72
      })
    });
    expect(memory.importance).toBeCloseTo(0.83);
    expect(memory.tags).toEqual(expect.arrayContaining([
      "dispatch-policy-promotion",
      "workflow-communication-policy",
      "reviewed",
      "odl-inline_ack-72"
    ]));

    const memoryRecordInput = workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(receipt, {
      scope: "agent",
      agentId: "analyst",
      tags: ["accepted-by-lead"],
      metadata: { sourceEval: "dispatch-replay" }
    });
    expect(memoryRecordInput).toMatchObject({
      kind: "procedural",
      scope: "agent",
      agentId: "analyst",
      content: "Attach acknowledgement criteria to room exits.",
      metadata: expect.objectContaining({
        source: "dispatch-policy-promotion-receipt",
        sourceEval: "dispatch-replay",
        receiptId: "odpr-inline-ack-72",
        receiptFingerprint: receipt.fingerprint,
        receiptMemoryId: "mem_dispatch_odl-inline_ack-72",
        candidateId: "odl-inline_ack-72",
        promotedAt: "2026-01-01T00:00:00.000Z",
        route: "validation"
      })
    });
    expect(memoryRecordInput.tags).toEqual(expect.arrayContaining(["accepted-by-lead", "reviewed"]));
    expect(isWorkflowDispatchPolicyPromotionReceiptMemoryRecord({
      id: "mem_record",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ...memoryRecordInput
    }, receipt)).toBe(true);
  });

  it("keeps dispatch-policy receipt, proof ledger, policy memory, and release evidence states distinct", async () => {
    const receipt = createWorkflowDispatchPolicyPromotionReceipt({
      receiptId: "odpr-release-route-proof-state",
      candidateId: "odl-release-route-proof-state",
      memoryId: "mem_release_route_policy",
      promotedAt: "2026-01-01T00:00:00.000Z",
      policyPatch: "Require explicit launch acknowledgement before routing to release.",
      evidence: "Route dispatch score improved after acknowledgement checks.",
      promotionGate: "Release route score stays above 80 with no missing acknowledgements.",
      currentScore: 61,
      expectedScore: 84,
      scoreDelta: 23,
      route: "release",
      reviewerId: "release-board"
    });
    const memoryRecord = {
      id: "mem_record_release_route_policy",
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
      ...workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(receipt, {
        scope: "workspace",
        workspaceId: "omega-release",
        metadata: { materializedBy: "rest-cycle" }
      })
    };
    const proofReceipt = createOmegaEvidenceProofReceipt({
      generatedAt: "2026-01-01T00:00:02.000Z",
      surface: "workflow-dispatch-policy-promotion",
      subject: {
        kind: "workflow_dispatch_policy_promotion",
        id: receipt.receiptId,
        ref: receipt.memoryId
      },
      checks: [{
        id: "dispatch_policy_receipt_captured",
        status: "passed",
        assertions: ["Dispatch policy promotion receipt was captured locally."],
        summary: "Local dispatch policy receipt captured."
      }],
      evidenceRefs: {
        receipt: [`dispatch-policy-promotion:${receipt.receiptId}`],
        memory: [memoryRecord.id]
      },
      metrics: {
        scoreDelta: receipt.scoreDelta,
        expectedScore: receipt.expectedScore
      },
      metadata: {
        receiptProtocol: receipt.protocol,
        receiptId: receipt.receiptId,
        receiptFingerprint: receipt.fingerprint,
        memoryRecordId: memoryRecord.id
      }
    });
    const proofRecord = createOmegaProofReceiptRecord({
      id: "opr-release-route-proof-state",
      receipt: proofReceipt,
      source: "server-proof-ledger",
      createdAt: "2026-01-01T00:00:03.000Z",
      tags: ["workflow-communication-policy", "proof-state-separation"],
      metadata: {
        localReceiptId: receipt.receiptId,
        memoryRecordId: memoryRecord.id
      }
    });

    const pendingRelease = createAgentReleaseRecord({
      agent: {
        id: "route_policy_state_agent",
        name: "Route Policy State Agent",
        instructions: "Release only with accepted route policy evidence.",
        model: "echo",
        sandbox: { mode: "none" }
      },
      environment: "production",
      policy: {
        id: "route-policy-state-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: false,
        requireWorkflowEvalPass: false,
        requireSimulationPass: false,
        requireOptimizationEvidence: false,
        requireWorkflowOptimizationEvidence: false,
        requireWorkflowCommunicationProfileEvidence: false,
        requireWorkflowCommunicationPolicyEvidence: true,
        requireManualApproval: false,
        allowWarnings: false
      },
      metadata: {
        localReceiptId: receipt.receiptId,
        proofRecordId: proofRecord.id,
        memoryRecordId: memoryRecord.id
      }
    }, {
      createdAt: "2026-01-01T00:00:04.000Z"
    });

    const pendingGate = pendingRelease.gates.find((gate) => gate.id === "communication_policy")!;
    expect(pendingGate).toMatchObject({
      status: "pending",
      evidenceIds: []
    });
    expect(pendingRelease.evidence.some((item) => item.kind === "workflow_communication_policy")).toBe(false);
    expect(proofRecord).toMatchObject({
      id: "opr-release-route-proof-state",
      surface: "workflow-dispatch-policy-promotion",
      passed: true,
      source: "server-proof-ledger"
    });
    expect(isWorkflowDispatchPolicyPromotionReceiptMemoryRecord(memoryRecord, receipt)).toBe(true);

    const policyRecord = await new InMemoryWorkflowCommunicationPolicyStore().save({
      policyId: "release-route-policy",
      workflowId: "release-flow",
      profile: {
        id: "release-route-policy-profile",
        minHandoffs: 1,
        requiredHandoffMetadata: ["acknowledgedBy"]
      },
      status: "accepted",
      releaseId: pendingRelease.id,
      reviewerId: "release-board",
      metadata: {
        localReceiptId: receipt.receiptId,
        proofRecordId: proofRecord.id,
        memoryRecordId: memoryRecord.id
      }
    });
    const releaseReady = createAgentReleaseRecordWithWorkflowCommunicationPolicies(pendingRelease, [policyRecord], {
      metadata: {
        workflowCommunicationPolicyBinding: "release_create"
      }
    });
    const releaseGate = releaseReady.gates.find((gate) => gate.id === "communication_policy")!;
    const releaseEvidenceId = `workflow_comm_policy_${policyRecord.id}`;

    expect(releaseReady.status).toBe("ready");
    expect(releaseGate).toMatchObject({
      status: "passed",
      evidenceIds: [releaseEvidenceId]
    });
    expect(releaseGate.evidenceIds).not.toContain(receipt.receiptId);
    expect(releaseGate.evidenceIds).not.toContain(proofRecord.id);
    expect(releaseGate.evidenceIds).not.toContain(memoryRecord.id);
    expect(releaseReady.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: releaseEvidenceId,
        kind: "workflow_communication_policy",
        status: "accepted",
        metadata: expect.objectContaining({
          policyRecordId: policyRecord.id,
          releaseId: pendingRelease.id,
          policyMetadata: expect.objectContaining({
            localReceiptId: receipt.receiptId,
            proofRecordId: proofRecord.id,
            memoryRecordId: memoryRecord.id
          })
        })
      })
    ]));
  });

  it("promotes accepted adaptive profiles as reusable policy records", async () => {
    const store = new InMemoryWorkflowCommunicationPolicyStore();
    const saved = await store.save({
      policyId: "Launch Coordination",
      workflowId: "release-flow",
      adaptation,
      status: "accepted",
      ownerId: "quality",
      tags: ["release"]
    });

    expect(saved).toMatchObject({
      policyId: "launch-coordination",
      workflowId: "release-flow",
      status: "accepted",
      profileId: "coordination-profile",
      adaptationId: "adaptive-coordination-policy",
      sourceEvalResultIds: ["workflow_eval_handoff"],
      recommendationCount: 1,
      evidenceCount: 1
    });
    expect(saved.fingerprint).toBe(workflowCommunicationPolicyFingerprint(adaptation.profile));
    expect(saved.tags).toEqual(expect.arrayContaining(["workflow-communication-policy", "release"]));
    await expect(store.latest({ workflowId: "release-flow" })).resolves.toMatchObject({ id: saved.id });

    const promoted = await store.promote(saved.id, {
      reviewerId: "lead",
      reviewNotes: "Ready for workflow optimization reuse."
    });
    expect(promoted).toMatchObject({ status: "promoted", reviewerId: "lead" });
    expect(promoted.reviewedAt).toBeDefined();
    expect(selectWorkflowCommunicationPolicyRecord(await store.list(), "launch-coordination")).toMatchObject({ status: "promoted" });

    const summary = summarizeWorkflowCommunicationPolicyRecord(promoted);
    expect(summary).toMatchObject({
      id: saved.id,
      policyId: "launch-coordination",
      status: "promoted",
      workflowId: "release-flow",
      recommendationCount: 1
    });

    await store.retire(saved.id, { reviewerId: "lead" });
    await expect(store.latest("launch-coordination")).resolves.toBeUndefined();
  });

  it("persists versioned policy records across file store reloads", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-workflow-communication-policies-"));
    try {
      const storePath = path.join(dir, "policies.json");
      const first = await new FileWorkflowCommunicationPolicyStore(storePath).save({
        policyId: "team-coordination",
        profile: {
          id: "team-coordination-v1",
          minHandoffs: 1
        },
        status: "candidate"
      });
      const second = await new FileWorkflowCommunicationPolicyStore(storePath).save({
        policyId: "team-coordination",
        profile: {
          id: "team-coordination-v2",
          minHandoffs: 2,
          maxFanout: 3
        },
        status: "accepted",
        sourceEvalResultIds: ["workflow_eval_policy_v2"]
      });

      const reloaded = new FileWorkflowCommunicationPolicyStore(storePath);
      const records = await reloaded.list("team-coordination");
      const latest = await reloaded.latest("team-coordination");
      const raw = JSON.parse(await readFile(storePath, "utf8")) as { policies: unknown[]; version: number };

      expect(first.version).toBe(1);
      expect(second).toMatchObject({
        version: 2,
        previousVersionId: first.id,
        sourceEvalResultIds: ["workflow_eval_policy_v2"]
      });
      expect(records.map((record) => record.version)).toEqual([1, 2]);
      expect(latest).toMatchObject({ id: second.id, status: "accepted", profileId: "team-coordination-v2" });
      expect(raw.version).toBe(1);
      expect(raw.policies).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("materializes release-bound policies from adaptive communication evidence", async () => {
    const plan = planWorkflowCommunicationPolicyMaterialization({
      adaptation,
      workflowId: "release-flow",
      releaseId: "rel_adaptive_profile",
      ownerId: "automation",
      reviewerId: "operator",
      tags: ["release-automation"],
      metadata: { source: "release_create" }
    });
    const store = new InMemoryWorkflowCommunicationPolicyStore();
    const record = await store.save(plan.createInput!);

    expect(plan).toMatchObject({
      ready: true,
      source: "communication_adaptation",
      reasons: [],
      summary: expect.objectContaining({
        source: "communication_adaptation",
        adaptationId: adaptation.id,
        profileId: "coordination-profile",
        status: "accepted",
        releaseId: "rel_adaptive_profile"
      })
    });
    expect(record).toMatchObject({
      policyId: "coordination-profile",
      status: "accepted",
      workflowId: "release-flow",
      adaptationId: adaptation.id,
      releaseId: "rel_adaptive_profile",
      reviewerId: "operator",
      recommendationCount: 1,
      evidenceCount: 1
    });
    expect(record.tags).toEqual(expect.arrayContaining(["communication_adaptation", "release-bound", "release-automation"]));
    expect(record.metadata).toMatchObject({
      source: "release_create",
      materializationSource: "communication_adaptation",
      adaptationId: adaptation.id,
      evidenceCount: 1
    });
  });

  it("evolves failed coordination evals into protocol learning, rehearsal, and governance work", async () => {
    const plan = planWorkflowCommunicationProtocolEvolution({
      evalResults: [coordinationRegressionEval],
      baseProfile: { id: "launch-protocol", maxFanout: 3 },
      protocolId: "Launch Protocol",
      workflowId: "release-flow",
      releaseId: "rel_coordination_regression",
      ownerId: "coordination-ops",
      reviewerId: "release-board",
      strictness: "balanced",
      metadata: { source: "release-scorecard-history" }
    });

    expect(plan).toMatchObject({
      protocolId: "launch-protocol",
      ready: true,
      reasons: [],
      strictness: "balanced",
      summary: expect.objectContaining({
        ready: true,
        evidenceCount: 3,
        recommendations: 3,
        learningActions: 4,
        criticalActions: 4,
        governanceGates: 5,
        rehearsalEvalCases: 3,
        workflowId: "release-flow",
        releaseId: "rel_coordination_regression",
        reviewerId: "release-board"
      })
    });
    expect(plan.adaptation?.profile).toMatchObject({
      id: "launch-protocol.evolution",
      maxFanout: 3,
      minHandoffs: 1,
      requireHandoffTraceRefs: true,
      requireHandoffConversationId: true,
      requireHandoffContentSummary: true,
      requiredHandoffMetadata: ["handoffContract"],
      minTopologyPeers: 2,
      minTopologyEdges: 2,
      maxTopologyEdges: 6,
      maxTopologyDensity: 0.45,
      maxTopologyFanout: 2,
      maxTopologyDepth: 4,
      maxTopologyDisconnectedComponents: 0,
      maxTopologyDuplicateEdges: 0,
      maxTopologyEventsPerRoute: 2,
      minCoordinationQuality: 0.9
    });
    expect(plan.learningActions.map((action) => action.action)).toEqual([
      "rehearse_handoff_contract",
      "reshape_communication_topology",
      "raise_coordination_quality_floor",
      "materialize_policy_candidate"
    ]);
    expect(plan.learningActions.find((action) => action.action === "reshape_communication_topology")).toMatchObject({
      stage: "adapt",
      priority: "critical",
      caseIds: ["handoff_without_shared_context"],
      judgeIds: ["communication_topology"]
    });
    expect(plan.learningActions.find((action) => action.action === "raise_coordination_quality_floor")).toMatchObject({
      stage: "adapt",
      priority: "critical",
      caseIds: ["handoff_without_shared_context"],
      judgeIds: ["coordination_quality"]
    });
    expect(plan.governanceGates).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "governance_review", required: true, ownerId: "coordination-ops", reviewerId: "release-board" }),
      expect.objectContaining({ kind: "dissent_and_quorum", required: true }),
      expect.objectContaining({ kind: "rollback_fingerprint", required: true })
    ]));
    expect(plan.rehearsalEvalCases).toEqual(expect.arrayContaining([
      expect.objectContaining({ focus: "handoff", sourceJudgeId: "handoff_integrity" }),
      expect.objectContaining({ focus: "topology", sourceJudgeId: "communication_topology" }),
      expect.objectContaining({ focus: "coordination", sourceJudgeId: "coordination_quality", minScore: 0.9 })
    ]));
    expect(plan.materialization?.createInput).toMatchObject({
      policyId: "launch-protocol",
      workflowId: "release-flow",
      releaseId: "rel_coordination_regression",
      status: "accepted",
      ownerId: "coordination-ops",
      reviewerId: "release-board",
      tags: expect.arrayContaining(["protocol-evolution", "workflow-communication-learning"])
    });

    const record = await new InMemoryWorkflowCommunicationPolicyStore().save(plan.materialization!.createInput!);
    expect(record).toMatchObject({
      policyId: "launch-protocol",
      profileId: "launch-protocol.evolution",
      adaptationId: "launch-protocol.evolution",
      recommendationCount: 3,
      evidenceCount: 3
    });
  });

  it("blocks protocol evolution promotion until governance review is named", () => {
    const plan = planWorkflowCommunicationProtocolEvolution({
      evalResults: [coordinationRegressionEval],
      protocolId: "Launch Protocol"
    });

    expect(plan.ready).toBe(false);
    expect(plan.reasons).toContain("governance reviewer is required before protocol promotion");
    expect(plan.materialization?.ready).toBe(true);
  });

  it("materializes release-bound policies from accepted optimization evidence", () => {
    const plan = planWorkflowCommunicationPolicyMaterialization({
      workflowOptimizationResult: optimizationResult,
      policyId: "Release Coordination",
      releaseId: "rel_optimization_profile",
      status: "promoted"
    });

    expect(plan).toMatchObject({
      ready: true,
      source: "workflow_optimization_result",
      reasons: [],
      createInput: expect.objectContaining({
        policyId: "Release Coordination",
        status: "promoted",
        releaseId: "rel_optimization_profile",
        workflowOptimizationResult: optimizationResult
      }),
      summary: expect.objectContaining({
        source: "workflow_optimization_result",
        workflowOptimizationResultId: optimizationResult.id,
        releaseId: "rel_optimization_profile"
      })
    });
  });

  it("plans release-bound policy promotion from accepted optimization evidence", async () => {
    const plan = planWorkflowCommunicationPolicyPromotion({
      workflowOptimizationResult: optimizationResult,
      policyId: "Release Coordination",
      releaseId: "rel_team_1",
      reviewerId: "operator",
      reviewNotes: "Accepted optimization evidence is ready for reuse."
    });
    const store = new InMemoryWorkflowCommunicationPolicyStore();
    const record = await store.save(plan.createInput!);

    expect(plan).toMatchObject({
      ready: true,
      reasons: [],
      summary: {
        workflowOptimizationResultId: "workflow_opt_policy",
        status: "promoted",
        selectedCandidateId: "reviewed",
        selectedWorkflowId: "release-flow-v2",
        releaseId: "rel_team_1"
      }
    });
    expect(record).toMatchObject({
      policyId: "release-coordination",
      status: "promoted",
      workflowId: "release-flow-v2",
      workflowOptimizationResultId: "workflow_opt_policy",
      releaseId: "rel_team_1",
      reviewerId: "operator"
    });
    expect(record.tags).toEqual(expect.arrayContaining(["workflow-communication-policy", "workflow-optimization", "release-bound"]));
    expect(record.metadata).toMatchObject({
      source: "workflow-communication-policy-promotion",
      selectedCandidateId: "reviewed",
      baselineCandidateId: "baseline"
    });
  });

  it("blocks policy promotion when optimization evidence is not accepted", () => {
    const plan = planWorkflowCommunicationPolicyPromotion({
      workflowOptimizationResult: {
        ...optimizationResult,
        accepted: false
      }
    });

    expect(plan.ready).toBe(false);
    expect(plan.createInput).toBeUndefined();
    expect(plan.reasons).toContain("workflow optimization did not accept a new candidate");
  });
});
