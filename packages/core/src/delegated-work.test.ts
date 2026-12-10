import { describe, expect, it } from "vitest";
import {
  createAgentEndpoint,
  createAgentOrchestrationPlan,
  createDelegatedWorkSession,
  createDelegatedWorkSessionFromSubagentSession,
  createDelegatedWorkSessionEvents,
  createDelegatedWorkerAdapterSubagentProfile,
  createOmegaDelegatedWorkerAdapterManifest,
  createOmegaCodeReviewReceipt,
  createOmegaDelegatedWorkDispatchRunReceipt,
  createOmegaDelegatedWorkOrder,
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  createOmegaDelegatedWorkDispatchPlan,
  createOmegaDelegatedWorkTeamOptimizationProfile,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  createOmegaCodeWorkerPrototypeProof,
  createOmegaWorkerPatchCapture,
  evaluateOmegaDelegatedWorkDispatchRunReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  evaluateOmegaInteractiveWorkerSession,
  evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts,
  evaluateOmegaWorktreeScopeHandoff,
  evaluateOmegaWorktreeLeaseConflicts,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  createOmegaWorktreeLease,
  transitionOmegaWorktreeLease,
  delegatedWorkerAdapterEnvironment,
  delegatedWorkerAdapterManifestToJson,
  isDelegatedWorkSession,
  isOmegaDelegatedWorkDispatchPlan,
  isOmegaDelegatedWorkOrder,
  isOmegaDelegatedWorkDispatchRunEval,
  isOmegaDelegatedWorkDispatchRunReceipt,
  isOmegaDelegatedWorkerSupervisorPoolEval,
  isOmegaDelegatedWorkerSupervisorPoolReceipt,
  isOmegaInteractiveWorkerSession,
  isOmegaInteractiveWorkerSessionEval,
  isOmegaDelegatedWorkTeamOptimizationMemoryRecord,
  isOmegaDelegatedWorkTeamOptimizationProfile,
  isOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  isOmegaCodeWorkerPrototypeProof,
  isOmegaInteractiveWorkerResponderPolicyOptimizationMemoryRecord,
  InMemoryAgentMailboxStore,
  omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal,
  omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict,
  omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput,
  omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput,
  MEMORY_QUARANTINE_MAX_IMPORTANCE,
  MEMORY_QUARANTINE_METADATA_KEY,
  MEMORY_QUARANTINE_TAG,
  isQuarantinedMemoryRecord,
  isOmegaDelegatedWorkerAdapterManifest,
  isOmegaCodeReviewReceipt,
  isOmegaMergeReconciliationReceipt,
  isOmegaRestCycleConsolidation,
  isOmegaWorktreeLease,
  isOmegaWorktreeLeaseConflictEval,
  isOmegaWorktreeScopeHandoffEval,
  omegaDelegatedWorkDispatchPlanToMailboxInputs,
  omegaDelegatedWorkOrderToJson,
  parseOmegaDelegatedWorkerAdapterManifest,
  parseOmegaDelegatedWorkDispatchPlan,
  summarizeDelegatedWorkSession,
  summarizeOmegaCodeReviewReceipt,
  summarizeOmegaDelegatedWorkDispatchPlan,
  summarizeOmegaDelegatedWorkDispatchRunEval,
  summarizeOmegaDelegatedWorkDispatchRunReceipt,
  summarizeOmegaDelegatedWorkOrder,
  summarizeOmegaDelegatedWorkerSupervisorPoolEval,
  summarizeOmegaDelegatedWorkerSupervisorPoolReceipt,
  summarizeOmegaInteractiveWorkerSession,
  summarizeOmegaInteractiveWorkerSessionEval,
  summarizeOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  summarizeOmegaCodeWorkerPrototypeProof,
  summarizeOmegaDelegatedWorkTeamOptimizationProfile,
  summarizeOmegaMergeReconciliationReceipt,
  summarizeOmegaRestCycleConsolidation,
  summarizeOmegaWorktreeLease,
  summarizeOmegaWorktreeLeaseConflictEval,
  summarizeOmegaWorktreeScopeHandoffEval,
  omegaCodeWorkerPrototypeProofToJson,
  type JsonObject,
  type OmegaDelegatedWorkTeamOptimizationProfile
} from "./index.js";

describe("delegated work fabric", () => {
  it("describes external coding workers as Omega-owned adapter manifests", () => {
    const manifest = createOmegaDelegatedWorkerAdapterManifest({
      adapterId: "worker-adapter:local-code-cli",
      createdAt: "2026-06-01T08:55:00.000Z",
      name: "Local Code Worker",
      runtimeKind: "code_worker",
      mode: "interactive_terminal",
      command: "agent-cli",
      args: ["--mode", "patch"],
      taskDelivery: "args",
      taskArgFlag: "--task",
      subagentRuntime: "code-agent",
      envVarRefs: ["OMEGA_WORKER_TOKEN", "env:OMEGA_WORKSPACE_ID"],
      secretRefs: ["secret:worker-token"],
      roles: ["implementer", "reviewer"],
      capabilityRefs: ["code_edit", "code_review", "test_execution"],
      toolRefs: ["terminal.run"],
      supportsStreaming: true,
      supportsResume: true,
      supportsReview: true,
      evidenceContract: {
        transcriptPolicy: "redacted_replay_ref",
        releaseGate: "delegated_work_ready",
        reviewRequired: true,
        mergeRequired: true,
        restCycleRequired: true,
        expectedEvidence: [
          "omega-delegated-work-session/v0",
          "omega-code-review-receipt/v0"
        ]
      },
      metadata: {
        source: "unit-test"
      }
    });

    expect(isOmegaDelegatedWorkerAdapterManifest(manifest)).toBe(true);
    expect(manifest).toMatchObject({
      protocol: "omega-delegated-worker-adapter-manifest/v0",
      adapterId: "worker-adapter:local-code-cli",
      runtimeKind: "code_worker",
      mode: "interactive_terminal",
      taskDelivery: "args",
      supportsStreaming: true,
      supportsResume: true,
      supportsReview: true
    });

    const parsed = parseOmegaDelegatedWorkerAdapterManifest(delegatedWorkerAdapterManifestToJson(manifest));
    expect(parsed.fingerprint).toBe(manifest.fingerprint);
    const profile = createDelegatedWorkerAdapterSubagentProfile(manifest, {
      task: "Implement the worker adapter manifest.",
      args: ["--json"],
      cwd: ".",
      env: delegatedWorkerAdapterEnvironment(manifest, {
        OMEGA_WORKER_TOKEN: "resolved-token",
        OMEGA_WORKSPACE_ID: "workspace-1",
        SHOULD_NOT_PASS: "nope"
      })
    });

    expect(profile).toMatchObject({
      id: "profile_worker-adapter_local-code-cli",
      name: "Local Code Worker",
      runtime: "code-agent",
      command: "agent-cli",
      args: ["--mode", "patch", "--task", "Implement the worker adapter manifest.", "--json"],
      cwd: ".",
      env: {
        OMEGA_WORKER_TOKEN: "resolved-token",
        OMEGA_WORKSPACE_ID: "workspace-1"
      },
      metadata: expect.objectContaining({
        protocol: "omega-delegated-worker-adapter-manifest/v0",
        adapterId: "worker-adapter:local-code-cli",
        runtimeKind: "code_worker",
        mode: "interactive_terminal",
        taskDelivery: "args"
      })
    });
    expect(JSON.stringify(profile)).not.toContain("SHOULD_NOT_PASS");
  });

  it("normalizes delegated dispatch plans into native mailbox sessions and worker deliveries", () => {
    const plan = parseOmegaDelegatedWorkDispatchPlan({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "mission-five-year-core",
      sessionId: "dispatch_five_year_core",
      objective: "Coordinate parallel core protocol work.",
      createdAt: "2026-06-01T09:00:00.000Z",
      from: { id: "agent:main", kind: "agent", agentId: "main" },
      participants: [
        { endpoint: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" }, role: "reviewer", required: true }
      ],
      workItems: [
        {
          id: "core-dispatch-protocol",
          worker: { id: "subagent:core-builder", kind: "subagent", agentId: "core-builder" },
          prompt: "Implement the delegated-work dispatch protocol and prove it with tests.",
          contextRefs: ["context:five-year-mission"],
          artifactRefs: ["artifact:core-protocol-plan"],
          evidenceRefs: ["evidence:dispatch-plan-review"],
          capabilities: ["code_edit", "test_execution"]
        },
        "Review the dispatch protocol for enterprise-safe orchestration."
      ],
      evidenceRefs: ["evidence:mission-roadmap"]
    }, {
      sourceRef: "docs/parallel-agent-mission-playbook.md"
    });

    expect(isOmegaDelegatedWorkDispatchPlan(plan)).toBe(true);
    expect(plan).toMatchObject({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      planId: "mission-five-year-core",
      sessionId: "dispatch_five_year_core",
      status: "ready",
      workItems: [
        expect.objectContaining({
          workItemId: "core-dispatch-protocol",
          to: expect.objectContaining({ id: "subagent:core-builder" }),
          requiresAck: true
        }),
        expect.objectContaining({
          workItemId: "work-2",
          to: expect.objectContaining({ id: "agent:worker" })
        })
      ]
    });
    expect(summarizeOmegaDelegatedWorkDispatchPlan(plan)).toMatchObject({
      status: "ready",
      sessionId: "dispatch_five_year_core",
      workItems: 2,
      workers: 2,
      requiresAck: 2
    });

    const mailbox = omegaDelegatedWorkDispatchPlanToMailboxInputs(plan);
    expect(mailbox.session).toMatchObject({
      id: "dispatch_five_year_core",
      objective: "Coordinate parallel core protocol work.",
      participants: expect.arrayContaining([
        expect.objectContaining({ role: "main", endpoint: expect.objectContaining({ id: "agent:main" }) }),
        expect.objectContaining({ role: "worker", endpoint: expect.objectContaining({ id: "subagent:core-builder" }) }),
        expect.objectContaining({ role: "reviewer", endpoint: expect.objectContaining({ id: "agent:reviewer" }) })
      ]),
      metadata: expect.objectContaining({
        protocol: "omega-delegated-work-dispatch-plan/v0",
        dispatchPlanId: "mission-five-year-core"
      })
    });
    expect(mailbox.deliveries).toHaveLength(2);
    expect(mailbox.deliveries[0]).toMatchObject({
      sessionId: "dispatch_five_year_core",
      threadId: "thread_mission_five_year_core",
      requiresAck: true,
      message: expect.objectContaining({
        intent: "delegation",
        taskId: "core-dispatch-protocol",
        from: expect.objectContaining({ id: "agent:main" }),
        to: expect.objectContaining({ id: "subagent:core-builder" })
      }),
      evidenceRefs: expect.arrayContaining(["evidence:mission-roadmap", "evidence:dispatch-plan-review"])
    });
  });

  it("creates dispatch plans directly for manager-controlled worker swarms", () => {
    const dispatchPlan = createOmegaDelegatedWorkDispatchPlan({
      planId: "manager-worker-swarm",
      createdAt: "2026-06-01T09:00:00.000Z",
      sessionId: "dispatch_manager_worker_swarm",
      objective: "Fan out implementation, review, and research workers behind one main agent.",
      from: { id: "agent:main", kind: "agent", agentId: "main" },
      workItems: [
        {
          workItemId: "runtime-adapter",
          to: { id: "subagent:runtime-builder", kind: "subagent", agentId: "runtime-builder" },
          content: "Build the terminal worker runtime adapter.",
          capabilities: ["code_edit"]
        },
        {
          workItemId: "risk-review",
          to: { id: "subagent:risk-reviewer", kind: "subagent", agentId: "risk-reviewer" },
          intent: "request",
          content: "Review the runtime adapter contract before merge.",
          capabilities: ["code_review"]
        }
      ]
    });

    expect(dispatchPlan.fingerprint).toHaveLength(64);
    expect(dispatchPlan.participants.map((participant) => participant.endpoint.id)).toEqual([
      "agent:main",
      "subagent:runtime-builder",
      "subagent:risk-reviewer"
    ]);
    expect(omegaDelegatedWorkDispatchPlanToMailboxInputs(dispatchPlan).deliveries.map((delivery) => delivery.message.intent)).toEqual([
      "delegation",
      "request"
    ]);
  });

  it("keeps lane handoff metadata scoped to the worker message while delivery metadata keeps routing scope", () => {
    const plan = parseOmegaDelegatedWorkDispatchPlan({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "framework-handoff-lane-plan",
      sessionId: "dispatch_framework_handoff_lane",
      objective: "Route a framework lane to a delegated worker with explicit handoff context.",
      createdAt: "2026-06-01T09:05:00.000Z",
      from: "agent:main",
      workItems: [{
        id: "memory-framework-lane",
        intent: "handoff",
        to: "subagent:memory-builder",
        content: "Build the native memory handoff lane proof.",
        metadata: {
          lane: "memory",
          handoffContract: "framework-memory-worker"
        },
        evidenceRefs: ["proof:framework-memory-handoff"]
      }],
      evidenceRefs: ["evidence:framework-roadmap"]
    });

    const [delivery] = omegaDelegatedWorkDispatchPlanToMailboxInputs(plan).deliveries;

    expect(delivery).toMatchObject({
      id: "delivery_dispatch_framework_handoff_lane_1_memory_framework_lane",
      sessionId: "dispatch_framework_handoff_lane",
      message: expect.objectContaining({
        intent: "handoff",
        taskId: "memory-framework-lane",
        to: expect.objectContaining({ id: "subagent:memory-builder" }),
        metadata: expect.objectContaining({
          lane: "memory",
          handoffContract: "framework-memory-worker",
          dispatchPlanId: "framework-handoff-lane-plan",
          dispatchIndex: 1,
          workItemId: "memory-framework-lane"
        })
      }),
      metadata: expect.objectContaining({
        dispatchPlanId: "framework-handoff-lane-plan",
        dispatchIndex: 1,
        workItemId: "memory-framework-lane",
        workerId: "subagent:memory-builder",
        surface: "delegated-work-dispatch-plan"
      }),
      evidenceRefs: expect.arrayContaining(["evidence:framework-roadmap", "proof:framework-memory-handoff"])
    });
    expect(delivery?.metadata).not.toMatchObject({
      lane: "memory",
      handoffContract: "framework-memory-worker"
    });
  });

  it("carries deterministic lane work orders and blocks unknown merge fields", () => {
    const workOrder = createOmegaDelegatedWorkOrder({
      workOrderId: "work-order-framework-runtime",
      createdAt: "2026-06-01T09:06:00.000Z",
      lane: "framework",
      objective: "Add a typed runtime lineage repair packet.",
      writeScope: ["packages/core/src/delegated-work.ts", "packages/core/src/delegated-work.test.ts"],
      forbiddenScope: ["packages/bench/**", ".omega/**", "generated caches"],
      evidenceInputs: ["docs/subagent-team-operating-model.md", "docs/reviews/subagent-lane-backlog-2026-06-09.md"],
      verificationCommand: "pnpm --filter @omega/core test -- delegated-work",
      handoffFormat: "changed files, public API touched, command result, residual risks",
      mergeGate: "coordinator confirms typed receipt, scoped diff, and focused tests passed",
      evidenceRefs: ["docs/subagent-team-operating-model.md"]
    });

    expect(isOmegaDelegatedWorkOrder(workOrder)).toBe(true);
    expect(workOrder).toMatchObject({
      protocol: "omega-delegated-work-order/v0",
      status: "ready",
      mergeBlocked: false,
      unknownFields: []
    });
    expect(summarizeOmegaDelegatedWorkOrder(workOrder)).toMatchObject({
      status: "ready",
      lane: "framework",
      mergeBlocked: false,
      writeScope: 2,
      forbiddenScope: 3,
      evidenceInputs: 2
    });

    const plan = parseOmegaDelegatedWorkDispatchPlan({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "framework-work-order-plan",
      sessionId: "dispatch_framework_work_order",
      objective: "Dispatch one framework lane with a typed work order.",
      createdAt: "2026-06-01T09:07:00.000Z",
      from: "agent:main",
      workItems: [{
        id: "framework-runtime-lineage",
        to: "subagent:framework-builder",
        content: "Implement the scoped framework runtime lineage packet.",
        metadata: {
          workOrder: omegaDelegatedWorkOrderToJson(workOrder),
          worktreeScope: {
            worktreeRef: "omega://worktrees/framework-runtime-lineage",
            branch: "omega/framework-runtime-lineage",
            baseRef: "main",
            writeScope: ["packages/core/src/delegated-work.ts", "packages/core/src/delegated-work.test.ts"],
            forbiddenScope: ["packages/bench/**", ".omega/**", "generated caches"],
            verificationCommand: "pnpm --filter @omega/core test -- delegated-work",
            handoffEvidence: ["changedFiles", "testsRun", "unresolvedRisks", "nextRecommendedSlice"],
            mergeGate: "coordinator confirms changed files are inside writeScope and focused tests passed"
          }
        }
      }]
    });
    const [delivery] = omegaDelegatedWorkDispatchPlanToMailboxInputs(plan).deliveries;

    expect(delivery?.message.metadata).toMatchObject({
      workOrder: {
        protocol: "omega-delegated-work-order/v0",
        workOrderId: "work-order-framework-runtime",
        status: "ready",
        lane: "framework",
        mergeBlocked: false
      },
      worktreeScope: {
        worktreeRef: "omega://worktrees/framework-runtime-lineage",
        branch: "omega/framework-runtime-lineage",
        writeScope: ["packages/core/src/delegated-work.ts", "packages/core/src/delegated-work.test.ts"],
        forbiddenScope: ["packages/bench/**", ".omega/**", "generated caches"],
        verificationCommand: "pnpm --filter @omega/core test -- delegated-work"
      },
      dispatchPlanId: "framework-work-order-plan",
      workItemId: "framework-runtime-lineage"
    });
    expect(delivery?.metadata).not.toHaveProperty("workOrder");
    expect(delivery?.metadata).not.toHaveProperty("worktreeScope");

    const conflictEval = evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts(parseOmegaDelegatedWorkDispatchPlan({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "framework-work-order-overlap-plan",
      sessionId: "dispatch_framework_work_order_overlap",
      objective: "Dispatch two overlapping framework lanes with machine-checkable worktree scope.",
      createdAt: "2026-06-01T09:07:30.000Z",
      from: "agent:main",
      workItems: [
        {
          id: "framework-runtime-lineage",
          to: "subagent:framework-builder",
          content: "Implement the runtime lineage packet.",
          metadata: {
            lane: "framework",
            worktreeScope: {
              worktreeRef: "omega://worktrees/framework-runtime-lineage",
              branch: "omega/framework-runtime-lineage",
              baseRef: "omega/memory-fail-closed-isolation",
              writeScope: ["packages/core/src/delegated-work.ts"],
              forbiddenScope: ["packages/bench/**", ".omega/**"],
              verificationCommand: "pnpm --filter @omega/core test -- delegated-work",
              mergeGate: "coordinator confirms scoped diff"
            }
          }
        },
        {
          id: "framework-dispatch-review",
          to: "subagent:framework-reviewer",
          content: "Review the same runtime lineage packet in a separate worker.",
          metadata: {
            lane: "framework",
            worktreeScope: {
              worktreeRef: "omega://worktrees/framework-dispatch-review",
              branch: "omega/framework-dispatch-review",
              baseRef: "omega/memory-fail-closed-isolation",
              writeScope: ["packages/core/src"],
              conflictPolicy: "warn",
              verificationCommand: "pnpm --filter @omega/core test -- delegated-work"
            }
          }
        },
        {
          id: "realtime-portable-replay",
          to: "subagent:realtime-builder",
          content: "Add realtime replay coverage.",
          metadata: {
            lane: "realtime",
            worktreeScope: {
              worktreeRef: "omega://worktrees/realtime-portable-replay",
              branch: "omega/realtime-portable-replay",
              writeScope: ["packages/realtime-adapter/**"],
              conflictPolicy: "allow-with-reconcile"
            }
          }
        }
      ],
      evidenceRefs: ["docs/subagent-worktree-operating-model.md"]
    }), {
      evaluatedAt: "2026-06-01T09:07:31.000Z"
    });
    expect(conflictEval).toMatchObject({
      protocol: "omega-worktree-lease-conflict-eval/v0",
      evalId: "dispatch-worktree-scope-conflicts-framework_work_order_overlap_plan",
      status: "blocked",
      activeLeases: 3,
      ignoredLeases: 0,
      conflicts: [
        expect.objectContaining({
          severity: "blocking",
          leftLeaseId: "worktree-scope-framework_work_order_overlap_plan-framework_runtime_lineage",
          rightLeaseId: "worktree-scope-framework_work_order_overlap_plan-framework_dispatch_review",
          leftOwnerId: "subagent:framework-builder",
          rightOwnerId: "subagent:framework-reviewer",
          overlappingPaths: ["packages/core/src/delegated-work.ts <> packages/core/src"]
        })
      ],
      evidenceRefs: ["docs/subagent-worktree-operating-model.md"]
    });

    const existingLeaseEval = evaluateOmegaDelegatedWorkDispatchPlanWorktreeScopeConflicts(parseOmegaDelegatedWorkDispatchPlan({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      id: "framework-existing-lease-plan",
      sessionId: "dispatch_existing_lease_plan",
      objective: "Dispatch one lane while checking active stored leases.",
      createdAt: "2026-06-01T09:07:40.000Z",
      from: "agent:main",
      workItems: [{
        id: "framework-single-lane",
        to: "subagent:framework-builder",
        content: "Implement a scoped framework change.",
        metadata: {
          worktreeScope: {
            writeScope: ["packages/core/src/delegated-work.ts"],
            conflictPolicy: "warn"
          }
        }
      }]
    }), {
      evaluatedAt: "2026-06-01T09:07:41.000Z",
      existingLeases: [createOmegaWorktreeLease({
        leaseId: "stored-active-framework-lease",
        createdAt: "2026-06-01T09:07:20.000Z",
        owner: { id: "subagent:active-framework", kind: "subagent", agentId: "active-framework" },
        paths: ["packages/core/src"],
        conflictPolicy: "block"
      })]
    });
    expect(existingLeaseEval).toMatchObject({
      status: "blocked",
      activeLeases: 2,
      conflicts: [
        expect.objectContaining({
          severity: "blocking",
          leftLeaseId: "stored-active-framework-lease",
          rightLeaseId: "worktree-scope-framework_existing_lease_plan-framework_single_lane",
          overlappingPaths: ["packages/core/src <> packages/core/src/delegated-work.ts"]
        })
      ],
      metadata: expect.objectContaining({
        existingWorktreeLeases: 1,
        dispatchPlanWorktreeLeases: 1
      })
    });

    const blocked = createOmegaDelegatedWorkOrder({
      createdAt: "2026-06-01T09:08:00.000Z",
      lane: "framework",
      objective: "unknown",
      writeScope: ["packages/core/src/delegated-work.ts"],
      forbiddenScope: ["unknown"],
      evidenceInputs: [],
      verificationCommand: "unknown",
      handoffFormat: "changed files and test output",
      mergeGate: "unknown"
    });

    expect(blocked).toMatchObject({
      status: "blocked",
      mergeBlocked: true,
      unknownFields: ["objective", "forbiddenScope", "evidenceInputs", "verificationCommand", "mergeGate"]
    });
  });

  it("records local dispatch-run receipts as aggregate split-execute-prove evidence", () => {
    const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
      receiptId: "dispatch-run-receipt-core",
      startedAt: "2026-06-01T09:10:00.000Z",
      endedAt: "2026-06-01T09:11:00.000Z",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      dispatchPlanRecordId: "dispatch-plan-record-core",
      dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-plan-record-core",
      deliveryIds: ["delivery-runtime-adapter", "delivery-risk-review"],
      delegatedWorkRecordIds: ["worker-runtime-adapter-record", "worker-risk-review-record"],
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      pending: 0,
      workers: [
        {
          workerId: "subagent:runtime-builder",
          deliveryIds: ["delivery-runtime-adapter"],
          delegatedWorkRecordIds: ["worker-runtime-adapter-record"],
          exitCode: 0
        },
        {
          workerId: "subagent:risk-reviewer",
          deliveryIds: ["delivery-risk-review"],
          delegatedWorkRecordIds: ["worker-risk-review-record"],
          exitCode: 0
        }
      ]
    });

    expect(isOmegaDelegatedWorkDispatchRunReceipt(receipt)).toBe(true);
    expect(receipt).toMatchObject({
      protocol: "omega-delegated-work-dispatch-run/v0",
      receiptId: "dispatch-run-receipt-core",
      status: "succeeded",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      pending: 0,
      failed: 0,
      workers: [
        expect.objectContaining({ workerId: "subagent:runtime-builder", status: "succeeded" }),
        expect.objectContaining({ workerId: "subagent:risk-reviewer", status: "succeeded" })
      ],
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-artifact-records/dispatch-plan-record-core",
        "omega://delegated-work-artifact-records/worker-runtime-adapter-record",
        "omega://delegated-work-artifact-records/worker-risk-review-record"
      ])
    });
    expect(summarizeOmegaDelegatedWorkDispatchRunReceipt(receipt)).toMatchObject({
      status: "succeeded",
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      workers: 2
    });
  });

  it("records supervisor pool receipts for bounded worker teams", () => {
    const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "supervisor-pool-core-receipt",
      poolId: "core-worker-pool",
      createdAt: "2026-06-01T09:15:00.000Z",
      windowStartedAt: "2026-06-01T09:13:00.000Z",
      windowEndedAt: "2026-06-01T09:15:00.000Z",
      supervisor: { id: "agent:main", kind: "agent" },
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      workerExecutionMode: "parallel",
      workerConcurrency: 2,
      workers: [
        {
          workerId: "subagent:runtime-builder",
          adapterRecordId: "adapter-runtime-builder",
          roles: ["implementer"],
          capabilityRefs: ["code_edit"],
          deliveryIds: ["delivery-runtime-adapter"],
          delegatedWorkRecordIds: ["worker-runtime-adapter-record"],
          attempts: 1,
          processed: 1,
          acknowledged: 1
        },
        {
          workerId: "subagent:risk-reviewer",
          adapterRecordId: "adapter-risk-reviewer",
          roles: ["reviewer"],
          capabilityRefs: ["code_review"],
          deliveryIds: ["delivery-risk-review"],
          delegatedWorkRecordIds: ["worker-risk-review-record"],
          attempts: 1,
          processed: 1,
          acknowledged: 1
        }
      ]
    });

    expect(isOmegaDelegatedWorkerSupervisorPoolReceipt(receipt)).toBe(true);
    expect(receipt).toMatchObject({
      protocol: "omega-delegated-worker-supervisor-pool/v0",
      receiptId: "supervisor-pool-core-receipt",
      poolId: "core-worker-pool",
      status: "ready",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      workerExecutionMode: "parallel",
      workerConcurrency: 2,
      metrics: {
        workers: 2,
        readyWorkers: 2,
        failedWorkers: 0,
        dispatched: 2,
        retried: 0,
        processed: 2,
        acknowledged: 2,
        completionRate: 1,
        acknowledgementRate: 1,
        evidenceCoverageRate: 1
      },
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-artifact-records/worker-runtime-adapter-record",
        "omega://delegated-work-artifact-records/worker-risk-review-record"
      ])
    });
    expect(summarizeOmegaDelegatedWorkerSupervisorPoolReceipt(receipt)).toMatchObject({
      status: "ready",
      poolId: "core-worker-pool",
      workers: 2,
      readyWorkers: 2,
      processed: 2,
      acknowledged: 2,
      retried: 0,
      workerExecutionMode: "parallel"
    });
  });

  it("evaluates supervisor pool receipts with retry recovery signals", () => {
    const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "supervisor-pool-eval-source",
      poolId: "core-worker-pool",
      createdAt: "2026-06-01T09:16:00.000Z",
      windowStartedAt: "2026-06-01T09:14:00.000Z",
      windowEndedAt: "2026-06-01T09:16:00.000Z",
      supervisor: { id: "agent:main", kind: "agent" },
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      workerExecutionMode: "sequential",
      workerConcurrency: 1,
      retryDeliveryIds: ["retry_delivery_runtime_adapter_1"],
      workers: [
        {
          workerId: "subagent:runtime-builder",
          adapterRecordId: "adapter-runtime-builder",
          roles: ["implementer"],
          capabilityRefs: ["code_edit"],
          deliveryIds: ["delivery-runtime-adapter", "retry_delivery_runtime_adapter_1"],
          retryDeliveryIds: ["retry_delivery_runtime_adapter_1"],
          delegatedWorkRecordIds: ["worker-runtime-adapter-failed-record", "worker-runtime-adapter-recovered-record"],
          attempts: 2,
          retried: 1,
          processed: 2,
          acknowledged: 2,
          failed: 0,
          exitCode: 0
        }
      ]
    });
    const evaluation = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(receipt, {
      evalId: "supervisor-pool-eval-core",
      evaluatedAt: "2026-06-01T09:17:00.000Z",
      supervisorPoolRecordId: "supervisor-pool-record-core",
      supervisorPoolRecordRef: "omega://delegated-work-artifact-records/supervisor-pool-record-core"
    });

    expect(isOmegaDelegatedWorkerSupervisorPoolEval(evaluation)).toBe(true);
    expect(evaluation).toMatchObject({
      protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
      evalId: "supervisor-pool-eval-core",
      status: "passed",
      score: 0.975,
      receiptId: "supervisor-pool-eval-source",
      poolId: "core-worker-pool",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      supervisorPoolRecordId: "supervisor-pool-record-core",
      metrics: {
        workers: 1,
        readyWorkers: 1,
        dispatched: 2,
        retried: 1,
        processed: 2,
        acknowledged: 2,
        failed: 0,
        completionRate: 1,
        acknowledgementRate: 1,
        evidenceCoverageRate: 1,
        retryRate: 0.5,
        averageAttemptsPerWorker: 2,
        recoveredWorkers: 1,
        recoveryRate: 1
      },
      findings: [
        expect.objectContaining({
          id: "worker_pool_retry_recovered",
          severity: "info",
          metric: "retried"
        })
      ],
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-artifact-records/supervisor-pool-record-core",
        "omega://delegated-work-artifact-records/worker-runtime-adapter-failed-record",
        "omega://delegated-work-artifact-records/worker-runtime-adapter-recovered-record"
      ])
    });
    expect(summarizeOmegaDelegatedWorkerSupervisorPoolEval(evaluation)).toMatchObject({
      status: "passed",
      score: 0.975,
      workers: 1,
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      retried: 1,
      findings: 1
    });
  });

  it("materializes an interactive worker session from a mailbox snapshot", async () => {
    const snapshot = await createInteractiveWorkerMailboxSnapshot({ answerQuestion: true });
    const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-worker-session-core"
    });

    expect(isOmegaInteractiveWorkerSession(session)).toBe(true);
    expect(session).toMatchObject({
      protocol: "omega-interactive-worker-session/v0",
      receiptId: "interactive-worker-session-core",
      status: "ready",
      mailboxSessionId: "interactive_core_session",
      planId: "interactive-worker-plan",
      workItemId: "interactive-worker-item",
      supervisor: expect.objectContaining({ id: "agent:main" }),
      workers: [expect.objectContaining({ id: "subagent:code-worker" })],
      metrics: {
        turns: 5,
        supervisorToWorkerTurns: 2,
        workerToSupervisorTurns: 3,
        workerProgressEvents: 1,
        workerQuestions: 1,
        workerResults: 1,
        unresolvedWorkerAsks: 0,
        bidirectional: true,
        evidenceCoverageRate: 1
      }
    });
    expect(session.turns.map((turn) => [turn.direction, turn.kind])).toEqual([
      ["supervisor_to_worker", "delegation"],
      ["worker_to_supervisor", "progress"],
      ["worker_to_supervisor", "question"],
      ["supervisor_to_worker", "answer"],
      ["worker_to_supervisor", "result"]
    ]);
    expect(session.turns.every((turn) => turn.protocol === "omega-interactive-worker-turn/v0")).toBe(true);
    expect(session.evidenceRefs).toEqual(expect.arrayContaining([
      "omega://agent-mailbox-sessions/interactive_core_session",
      "omega://agent-mailbox-deliveries/interactive-delegation",
      "proof:interactive-delegation",
      "proof:interactive-result"
    ]));
    expect(session.artifactRefs).toEqual(expect.arrayContaining([
      "artifact:interactive-input",
      "artifact:interactive-result"
    ]));
    expect(summarizeOmegaInteractiveWorkerSession(session)).toMatchObject({
      status: "ready",
      turns: 5,
      workerQuestions: 1,
      unresolvedWorkerAsks: 0,
      workerResults: 1,
      bidirectional: true
    });
  });

  it("packages code-worker prototype readiness as delegated-work proof evidence", () => {
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "code-worker-proof-core",
      generatedAt: "2026-06-04T11:00:00.000Z",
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
      },
      mailbox: {
        found: true,
        summary: {
          deliveryCount: 4,
          pendingCount: 0
        }
      },
      evidenceRefs: ["omega://agent-mailbox-sessions/omega-code-worker-continuity"],
      artifactRefs: ["file:/workspace/omega/.omega/code-worker-proof.json"],
      next: {
        continueCommand: "omega code-worker continue --task \"...\"",
        briefCommand: "omega code-worker brief --json"
      }
    });

    expect(isOmegaCodeWorkerPrototypeProof(proof)).toBe(true);
    expect(proof).toMatchObject({
      protocol: "omega-code-worker-prototype-proof/v0",
      action: "code-worker.proof",
      proofId: "code-worker-proof-core",
      status: "passed",
      passed: true,
      readinessStatus: "ready",
      sessionId: "omega-code-worker-continuity",
      blockers: [],
      latestSession: expect.objectContaining({
        id: "interactive-session-record",
        status: "ready"
      }),
      latestEval: expect.objectContaining({
        id: "interactive-session-eval-record",
        status: "passed"
      }),
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-artifact-records/interactive-session-record",
        "omega://delegated-work-artifact-records/interactive-session-eval-record",
        "omega://agent-mailbox-sessions/omega-code-worker-continuity"
      ])
    });
    expect(summarizeOmegaCodeWorkerPrototypeProof(proof)).toMatchObject({
      proofId: "code-worker-proof-core",
      status: "passed",
      passed: true,
      latestInteractiveSessionRecordId: "interactive-session-record",
      latestEvalRecordId: "interactive-session-eval-record",
      evidenceRefs: 3
    });
    expect(omegaCodeWorkerPrototypeProofToJson(proof)).toMatchObject({
      protocol: "omega-code-worker-prototype-proof/v0",
      proofId: "code-worker-proof-core",
      readinessStatus: "ready"
    });
  });

  it("extracts responder-policy observations from interactive worker answers", async () => {
    const snapshot = await createInteractiveWorkerMailboxSnapshot({
      answerQuestion: true,
      responderProfileAnswer: true
    });
    const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-worker-session-responder-policy"
    });
    const evaluation = evaluateOmegaInteractiveWorkerSession(session, {
      evalId: "interactive-worker-session-responder-policy-eval",
      evaluatedAt: "2026-06-01T09:19:30.000Z",
      interactiveSessionRecordId: "interactive-worker-session-responder-policy-record",
      interactiveSessionRecordRef: "omega://delegated-work-artifact-records/interactive-worker-session-responder-policy-record"
    });

    expect(session.metrics).toMatchObject({
      workerQuestions: 1,
      responderPolicyAnswers: 1,
      responderPolicyEvidenceBearingAnswers: 1,
      responderPolicyArtifactBearingAnswers: 1,
      uniqueResponderPolicies: 1,
      responderPolicyCoverageRate: 1,
      responderPolicyEvidenceCoverageRate: 1
    });
    expect(session.responderPolicies).toEqual([
      expect.objectContaining({
        id: "profile:core-supervisor",
        profileId: "profile:core-supervisor",
        protocol: "omega-worker-control-responder-profile/v0",
        profileFile: "core-responder-profile.json",
        answerTurns: 1,
        evidenceBearingAnswerTurns: 1,
        artifactBearingAnswerTurns: 1,
        answerDeliveryIds: ["interactive-answer"],
        evidenceRefs: expect.arrayContaining(["proof:interactive-answer"]),
        artifactRefs: expect.arrayContaining(["artifact:interactive-answer-policy"])
      })
    ]);
    expect(evaluation).toMatchObject({
      status: "passed",
      metrics: expect.objectContaining({
        responderPolicyAnswers: 1,
        uniqueResponderPolicies: 1,
        responderPolicyCoverageRate: 1,
        responderPolicyEvidenceCoverageRate: 1
      }),
      responderPolicies: [
        expect.objectContaining({
          profileId: "profile:core-supervisor",
          answerTurns: 1
        })
      ],
      findings: []
    });
    expect(summarizeOmegaInteractiveWorkerSessionEval(evaluation)).toMatchObject({
      responderPolicyAnswers: 1,
      uniqueResponderPolicies: 1,
      responderPolicyCoverageRate: 1
    });
  });

  it("optimizes responder policies from interactive worker-session evals", async () => {
    const snapshot = await createInteractiveWorkerMailboxSnapshot({
      answerQuestion: true,
      responderProfileAnswer: true
    });
    const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-worker-session-responder-optimization"
    });
    const evaluation = evaluateOmegaInteractiveWorkerSession(session, {
      evalId: "interactive-worker-session-responder-optimization-eval",
      evaluatedAt: "2026-06-01T09:19:45.000Z",
      interactiveSessionRecordId: "interactive-worker-session-responder-optimization-record",
      interactiveSessionRecordRef: "omega://delegated-work-artifact-records/interactive-worker-session-responder-optimization-record"
    });
    const profile = createOmegaInteractiveWorkerResponderPolicyOptimizationProfile({
      profileId: "interactive-worker-responder-policy-optimization",
      createdAt: "2026-06-01T09:20:00.000Z",
      evals: [evaluation],
      evidenceRefs: ["proof:responder-policy-optimization"]
    });

    expect(isOmegaInteractiveWorkerResponderPolicyOptimizationProfile(profile)).toBe(true);
    expect(profile).toMatchObject({
      protocol: "omega-interactive-worker-responder-policy-optimization/v0",
      profileId: "interactive-worker-responder-policy-optimization",
      status: "ready",
      sessions: 1,
      passed: 1,
      failed: 0,
      averageScore: 1,
      averageResponseCoverageRate: 1,
      averageResponderPolicyCoverageRate: 1,
      averageResponderPolicyEvidenceCoverageRate: 1,
      policies: [
        expect.objectContaining({
          id: "profile:core-supervisor",
          profileId: "profile:core-supervisor",
          answerTurns: 1,
          evidenceCoverageRate: 1,
          artifactCoverageRate: 1,
          status: "ready",
          sourceEvalIds: ["interactive-worker-session-responder-optimization-eval"]
        })
      ],
      recommendations: [
        expect.objectContaining({
          id: "promote_responder_policy_candidate",
          focus: "promotion",
          priority: "medium"
        })
      ],
      evidenceRefs: expect.arrayContaining([
        "omega://interactive-worker-session-evals/interactive-worker-session-responder-optimization-eval",
        "proof:responder-policy-optimization",
        "proof:interactive-answer"
      ])
    });
    expect(summarizeOmegaInteractiveWorkerResponderPolicyOptimizationProfile(profile)).toMatchObject({
      status: "ready",
      sessions: 1,
      policies: 1,
      averageResponderPolicyCoverageRate: 1
    });

    const memory = omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput(profile, {
      agentId: "agent:main",
      tags: ["unit-memory"],
      metadata: { sourceEval: "interactive-worker-session-responder-optimization-eval" }
    });
    expect(memory).toMatchObject({
      kind: "procedural",
      scope: "agent",
      agentId: "agent:main",
      sessionId: "interactive_core_session",
      tags: expect.arrayContaining([
        "delegated-work",
        "interactive-worker",
        "responder-policy",
        "responder-policy-optimization",
        "ready",
        "unit-memory"
      ]),
      metadata: expect.objectContaining({
        source: "interactive-worker-responder-policy-optimization",
        profileId: "interactive-worker-responder-policy-optimization",
        status: "ready",
        policyIds: ["profile:core-supervisor"],
        recommendationIds: ["promote_responder_policy_candidate"],
        averageResponderPolicyEvidenceCoverageRate: 1,
        sourceEval: "interactive-worker-session-responder-optimization-eval"
      })
    });
    expect(memory.content).toContain("Interactive worker responder-policy optimization");
    // A `ready` profile stays recallable: the optimizer graded it reusable.
    expect(isQuarantinedMemoryRecord({ metadata: memory.metadata })).toBe(false);
    expect(memory.importance).toBeGreaterThan(MEMORY_QUARANTINE_MAX_IMPORTANCE);
    expect(isOmegaInteractiveWorkerResponderPolicyOptimizationMemoryRecord({
      id: "memory:responder-policy",
      createdAt: "2026-06-01T09:20:01.000Z",
      updatedAt: "2026-06-01T09:20:01.000Z",
      ...memory
    }, profile)).toBe(true);

    // OMEGA-QA-058: an UNREVIEWED profile (needs_review or blocked, and with no
    // observed policies at all) must not become active reusable memory. It is
    // written to quarantine with its importance capped instead.
    for (const status of ["needs_review", "blocked"] as const) {
      const unreviewed = { ...profile, status, policies: [] };
      const quarantined = omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput(unreviewed, {
        agentId: "agent:main"
      });
      expect(isQuarantinedMemoryRecord({ metadata: quarantined.metadata })).toBe(true);
      expect(quarantined.importance).toBeLessThanOrEqual(MEMORY_QUARANTINE_MAX_IMPORTANCE);
      expect(quarantined.tags).toContain(MEMORY_QUARANTINE_TAG);
      expect(quarantined.metadata?.[MEMORY_QUARANTINE_METADATA_KEY]).toMatchObject({
        quarantined: true,
        status
      });
    }
  });

  it("fails interactive worker-session eval when a worker ask is unresolved", async () => {
    const snapshot = await createInteractiveWorkerMailboxSnapshot({ answerQuestion: false });
    const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-worker-session-unresolved"
    });
    const evaluation = evaluateOmegaInteractiveWorkerSession(session, {
      evalId: "interactive-worker-session-eval-unresolved",
      evaluatedAt: "2026-06-01T09:19:00.000Z",
      interactiveSessionRecordId: "interactive-worker-session-record",
      interactiveSessionRecordRef: "omega://delegated-work-artifact-records/interactive-worker-session-record"
    });

    expect(session.metrics).toMatchObject({
      workerQuestions: 1,
      unresolvedWorkerAsks: 1
    });
    expect(isOmegaInteractiveWorkerSessionEval(evaluation)).toBe(true);
    expect(evaluation).toMatchObject({
      protocol: "omega-interactive-worker-session-eval/v0",
      evalId: "interactive-worker-session-eval-unresolved",
      status: "failed",
      metrics: expect.objectContaining({
        unresolvedWorkerAsks: 1
      }),
      findings: expect.arrayContaining([
        expect.objectContaining({
          id: "interactive_worker_unresolved_asks",
          severity: "blocking",
          metric: "unresolvedWorkerAsks",
          evidenceRefs: expect.arrayContaining(["omega://agent-mailbox-deliveries/interactive-question"])
        })
      ]),
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-artifact-records/interactive-worker-session-record"
      ])
    });
    expect(summarizeOmegaInteractiveWorkerSessionEval(evaluation)).toMatchObject({
      status: "failed",
      unresolvedWorkerAsks: 1,
      findings: expect.any(Number)
    });
  });

  it("evaluates dispatch-run receipts for team-loop completion and evidence quality", () => {
    const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
      receiptId: "dispatch-run-eval-source",
      startedAt: "2026-06-01T09:20:00.000Z",
      endedAt: "2026-06-01T09:21:00.000Z",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      dispatchPlanRecordId: "dispatch-plan-record-core",
      dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-plan-record-core",
      deliveryIds: ["delivery-runtime-adapter", "delivery-risk-review"],
      delegatedWorkRecordIds: ["worker-runtime-adapter-record", "worker-risk-review-record"],
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      pending: 0,
      workers: [
        {
          workerId: "subagent:runtime-builder",
          deliveryIds: ["delivery-runtime-adapter"],
          delegatedWorkRecordIds: ["worker-runtime-adapter-record"],
          exitCode: 0
        },
        {
          workerId: "subagent:risk-reviewer",
          deliveryIds: ["delivery-risk-review"],
          delegatedWorkRecordIds: ["worker-risk-review-record"],
          exitCode: 0
        }
      ]
    });
    const patchCapture = createOmegaWorkerPatchCapture({
      captureId: "dispatch-run-eval-patch",
      createdAt: "2026-06-01T09:21:30.000Z",
      sessionId: "dispatch_manager_worker_swarm",
      planId: "manager-worker-swarm",
      files: [
        { path: "packages/core/src/runtime.ts", changeKind: "modified", insertions: 12, deletions: 4 },
        { path: "packages/core/src/runtime.test.ts", changeKind: "added", insertions: 30, deletions: 0 }
      ],
      evidenceRefs: ["proof:dispatch-run-eval-patch"]
    });
    const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(receipt, {
      evalId: "dispatch-run-eval-core",
      evaluatedAt: "2026-06-01T09:22:00.000Z",
      dispatchRunRecordId: "dispatch-run-record-core",
      dispatchRunRecordRef: "omega://delegated-work-artifact-records/dispatch-run-record-core",
      patchCaptures: [patchCapture]
    });

    expect(isOmegaDelegatedWorkDispatchRunEval(evaluation)).toBe(true);
    expect(evaluation).toMatchObject({
      protocol: "omega-delegated-work-dispatch-run-eval/v0",
      evalId: "dispatch-run-eval-core",
      status: "passed",
      score: 1,
      receiptId: "dispatch-run-eval-source",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      dispatchRunRecordId: "dispatch-run-record-core",
      metrics: {
        dispatched: 2,
        processed: 2,
        acknowledged: 2,
        pending: 0,
        failed: 0,
        workers: 2,
        patchCaptures: 1,
        patchFilesChanged: 2,
        patchInsertions: 42,
        patchDeletions: 4,
        patchCaptureRate: 0.5,
        completionRate: 1,
        acknowledgementRate: 1,
        evidenceCoverageRate: 1
      },
      findings: [],
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-artifact-records/dispatch-run-record-core",
        "omega://worker-patch-captures/dispatch-run-eval-patch",
        "proof:dispatch-run-eval-patch",
        "omega://delegated-work-artifact-records/worker-runtime-adapter-record",
        "omega://delegated-work-artifact-records/worker-risk-review-record"
      ])
    });
    expect(summarizeOmegaDelegatedWorkDispatchRunEval(evaluation)).toMatchObject({
      status: "passed",
      score: 1,
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      patchCaptures: 1,
      patchFilesChanged: 2,
      patchCaptureRate: 0.5,
      findings: 0
    });
  });

  it("aggregates dispatch-run evals into a team optimization profile", () => {
    const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
      receiptId: "dispatch-run-optimization-source",
      startedAt: "2026-06-01T09:25:00.000Z",
      endedAt: "2026-06-01T09:26:00.000Z",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      dispatchPlanRecordId: "dispatch-plan-record-core",
      dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-plan-record-core",
      deliveryIds: ["delivery-runtime-adapter"],
      delegatedWorkRecordIds: ["worker-runtime-adapter-record"],
      dispatched: 1,
      processed: 1,
      acknowledged: 1,
      pending: 0,
      workers: [
        {
          workerId: "subagent:runtime-builder",
          deliveryIds: ["delivery-runtime-adapter"],
          delegatedWorkRecordIds: ["worker-runtime-adapter-record"],
          exitCode: 0
        }
      ]
    });
    const patchCapture = createOmegaWorkerPatchCapture({
      captureId: "dispatch-run-optimization-patch",
      createdAt: "2026-06-01T09:26:30.000Z",
      sessionId: "dispatch_manager_worker_swarm",
      planId: "manager-worker-swarm",
      files: [{ path: "packages/core/src/delegated-work.ts", changeKind: "modified", insertions: 8, deletions: 2 }],
      evidenceRefs: ["proof:dispatch-run-optimization-patch"]
    });
    const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(receipt, {
      evalId: "dispatch-run-optimization-eval",
      evaluatedAt: "2026-06-01T09:27:00.000Z",
      dispatchRunRecordId: "dispatch-run-optimization-record",
      dispatchRunRecordRef: "omega://delegated-work-artifact-records/dispatch-run-optimization-record",
      patchCaptures: [patchCapture]
    });
    const profile = createOmegaDelegatedWorkTeamOptimizationProfile({
      profileId: "dispatch-run-team-optimization",
      createdAt: "2026-06-01T09:28:00.000Z",
      evals: [evaluation],
      metadata: { source: "unit-test" }
    });

    expect(isOmegaDelegatedWorkTeamOptimizationProfile(profile)).toBe(true);
    expect(profile).toMatchObject({
      protocol: "omega-delegated-work-team-optimization/v0",
      profileId: "dispatch-run-team-optimization",
      status: "ready",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      runs: 1,
      passed: 1,
      warning: 0,
      failed: 0,
      averageScore: 1,
      averageCompletionRate: 1,
      averageAcknowledgementRate: 1,
      averageEvidenceCoverageRate: 1,
      averagePatchCaptureRate: 1,
      averagePatchFilesChanged: 1,
      sourceEvalIds: ["dispatch-run-optimization-eval"],
      sourceReceiptIds: ["dispatch-run-optimization-source"],
      sourceEvalKinds: ["dispatch_run_eval"],
      dispatchRunEvals: 1,
      workerPoolEvals: 0,
      recurringFindings: [],
      recommendations: [
        expect.objectContaining({
          id: "promote_dispatch_policy_candidate",
          focus: "promotion",
          priority: "medium"
        })
      ],
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-dispatch-run-evals/dispatch-run-optimization-eval",
        "omega://delegated-work-artifact-records/dispatch-run-optimization-record"
      ])
    });
    expect(summarizeOmegaDelegatedWorkTeamOptimizationProfile(profile)).toMatchObject({
      status: "ready",
      runs: 1,
      passed: 1,
      averageScore: 1,
      recommendations: 1
    });
    const memory = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(profile, {
      agentId: "agent:main",
      tags: ["reviewed"],
      metadata: { sourceEval: "unit" }
    });
    const memoryRecord = {
      ...memory,
      id: "memory:team-optimization",
      createdAt: "2026-06-01T09:29:00.000Z",
      updatedAt: "2026-06-01T09:29:00.000Z"
    };
    expect(memory).toMatchObject({
      kind: "procedural",
      scope: "agent",
      agentId: "agent:main",
      sessionId: "dispatch_manager_worker_swarm",
      tags: expect.arrayContaining([
        "delegated-work",
        "team-optimization",
        "dispatch-policy",
        "ready",
        "dispatch-run-team-optimization",
        "reviewed"
      ]),
      metadata: expect.objectContaining({
        source: "delegated-work-team-optimization",
        profileId: "dispatch-run-team-optimization",
        profileFingerprint: profile.fingerprint,
        sourceEval: "unit",
        averageScore: 1,
        averagePatchCaptureRate: 1,
        averagePatchFilesChanged: 1,
        sourceEvalKinds: ["dispatch_run_eval"]
      })
    });
    expect(memory.content).toContain("Use this team policy");
    expect(isOmegaDelegatedWorkTeamOptimizationMemoryRecord(memoryRecord, profile)).toBe(true);
    // A `ready` profile stays recallable at full importance: its evals actually passed.
    expect(isQuarantinedMemoryRecord({ metadata: memory.metadata })).toBe(false);
    expect(memory.tags).not.toContain(MEMORY_QUARANTINE_TAG);
    expect(memory.importance).toBeGreaterThan(MEMORY_QUARANTINE_MAX_IMPORTANCE);

    // GATE-RW-212 / QA-0326. A team-optimization profile that is NOT ready must not become
    // ACTIVE procedural memory. Before this, a `blocked` profile - 0/1 evals passed, average
    // score 0.800 - was written as procedural memory at importance 0.87 with no quarantine tag
    // and no quarantine metadata, and a default `memory search` returned it.
    const unreadyProfiles = [
      { ...profile, status: "blocked" as const, passed: 0, warning: 0, failed: 1, averageScore: 0.8 },
      { ...profile, status: "needs_review" as const, passed: 0, warning: 1, failed: 0, averageScore: 0.8 }
    ];
    for (const unready of unreadyProfiles) {
      const quarantined = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(unready, {
        agentId: "agent:main"
      });
      // The measured defect wrote this record at importance 0.87, recallable by default.
      expect(quarantined.importance).toBeLessThanOrEqual(MEMORY_QUARANTINE_MAX_IMPORTANCE);
      expect(quarantined.tags).toContain(MEMORY_QUARANTINE_TAG);
      expect(isQuarantinedMemoryRecord({ metadata: quarantined.metadata })).toBe(true);
      expect(quarantined.metadata?.[MEMORY_QUARANTINE_METADATA_KEY]).toMatchObject({
        quarantined: true,
        status: unready.status
      });
    }

    // The status is a CLAIM, not a fact: `omega delegated-work save <artifact.json>` accepts a
    // caller-written profile artifact. A forged `ready` label over failing counters stays out of
    // recall, because readiness is RECOMPUTED from the profile's own counters.
    const forgedLabel = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(
      { ...profile, status: "ready" as const, passed: 0, warning: 0, failed: 1, averageScore: 0.8 },
      { agentId: "agent:main" }
    );
    expect(isQuarantinedMemoryRecord({ metadata: forgedLabel.metadata })).toBe(true);
    expect(forgedLabel.importance).toBeLessThanOrEqual(MEMORY_QUARANTINE_MAX_IMPORTANCE);

    // ... and a forged artifact that simply OMITS the counters cannot read as a pass either:
    // `undefined > 0` and `undefined < 1` are both false, so absent evidence is treated as
    // unready rather than as a clean sheet. (isOmegaDelegatedWorkTeamOptimizationProfile admits
    // such an artifact - it requires neither `failed` nor `warning`.)
    const withoutCounters = JSON.parse(JSON.stringify({ ...profile, status: "ready" })) as Record<string, unknown>;
    delete withoutCounters.failed;
    delete withoutCounters.warning;
    expect(isOmegaDelegatedWorkTeamOptimizationProfile(withoutCounters)).toBe(true);
    const missingCounters = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(withoutCounters as never, {
      agentId: "agent:main"
    });
    expect(isQuarantinedMemoryRecord({ metadata: missingCounters.metadata })).toBe(true);
    expect(missingCounters.importance).toBeLessThanOrEqual(MEMORY_QUARANTINE_MAX_IMPORTANCE);

    // GATE-RW-212 round 4. Recomputing the STATUS from the caller's counters does not close a
    // forged set of COUNTERS: teamOptimizationStatus(0, 0, 1) is "ready", so a hand-written
    // artifact accepted by `omega delegated-work save` with NO evals behind it - measured at
    // 9d253fe4 as created:true, importance 1, no quarantine tag, `--check` exit 0, default
    // `memory search` count 1, content "0/0 evals passed ... average score 1.000" - was ACTIVE
    // procedural memory. Readiness now also requires the counters to be a shape
    // createOmegaDelegatedWorkTeamOptimizationProfile could actually have emitted.
    const incoherentProfiles: readonly (readonly [string, OmegaDelegatedWorkTeamOptimizationProfile])[] = [
      ["no evals at all", { ...profile, runs: 0, passed: 0, warning: 0, failed: 0, dispatchRunEvals: 0, workerPoolEvals: 0, sourceEvalIds: [], averageScore: 1 }],
      ["a run with no source eval id", { ...profile, sourceEvalIds: [] }],
      ["negative counts", { ...profile, passed: 3, warning: -1, failed: -1 }],
      ["fractional counts", { ...profile, passed: 0.5, failed: 0.5 }],
      ["outcomes that do not add up to the runs", { ...profile, passed: 5 }],
      ["eval kinds that do not add up to the runs", { ...profile, dispatchRunEvals: 0, workerPoolEvals: 0 }],
      ["an average score above 1", { ...profile, averageScore: 1.5 }],
      ["an average score a hair above 1", { ...profile, averageScore: 1.0000001 }],
      ["an average score below 0", { ...profile, averageScore: -0.1 }]
    ];
    for (const [label, incoherent] of incoherentProfiles) {
      const written = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(incoherent, { agentId: "agent:main" });
      expect({ label, quarantined: isQuarantinedMemoryRecord({ metadata: written.metadata }) })
        .toEqual({ label, quarantined: true });
      expect(written.importance).toBeLessThanOrEqual(MEMORY_QUARANTINE_MAX_IMPORTANCE);
      expect(written.tags).toContain(MEMORY_QUARANTINE_TAG);
      expect(omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(incoherent)).toBeDefined();
    }
    // ... and the control: the SAME profile untouched is still ready and still recallable, so
    // the coherence rule refuses forgeries rather than everything.
    expect(omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(profile)).toBeUndefined();
    // A score of exactly 1 and exactly 0 are both inside the range an eval score can take; only
    // a profile whose evals actually passed reaches "ready", so 0 lands on the status rule.
    expect(omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict({ ...profile, averageScore: 1 })).toBeUndefined();
    expect(omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict({ ...profile, averageScore: 0 }))
      .toMatchObject({ quarantined: true });
    // DECLARED BLINDNESS: an internally consistent forgery naming an eval that does not exist
    // passes, because this is arithmetic on the artifact, not a lookup of the evals behind it.
    // Closing it needs an eval resolver the local AND hosted promotion transports both supply.
    expect(omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict({
      ...profile,
      sourceEvalIds: ["an-eval-that-does-not-exist"],
      sourceReceiptIds: ["a-receipt-that-does-not-exist"]
    })).toBeUndefined();

    // The consumer half of the same rule: what `--team-optimization-memory` may reuse.
    const readyRecord = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(profile, { agentId: "agent:main" });
    expect(omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal(readyRecord)).toBeUndefined();
    const blockedRecord = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(unreadyProfiles[0]!, { agentId: "agent:main" });
    expect(omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal(blockedRecord)).toContain("quarantined");
    // An EXISTING install: a record written before the readiness gate is ACTIVE - no quarantine
    // tag, no verdict - so the refusal cannot enumerate only the quarantine block. The status
    // the promotion recorded decides for those.
    const { omegaQuarantine: _dropped, ...preGateMetadata } = blockedRecord.metadata as JsonObject;
    expect(_dropped).toBeDefined();
    expect(omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal({ metadata: preGateMetadata })).toContain("not ready");
    expect(omegaDelegatedWorkTeamOptimizationMemoryReuseRefusal({ metadata: {} })).toBeDefined();

    // Neither the profile's own metadata nor `--metadata-json` may launder the verdict away:
    // the quarantine block is written AFTER both caller-supplied spreads.
    const laundered = omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput(
      {
        ...profile,
        status: "blocked" as const,
        passed: 0,
        warning: 0,
        failed: 1,
        averageScore: 0.8,
        metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: { quarantined: false } }
      },
      {
        agentId: "agent:main",
        tags: ["reviewed"],
        metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: { quarantined: false, reason: "approved by me" } }
      }
    );
    expect(isQuarantinedMemoryRecord({ metadata: laundered.metadata })).toBe(true);
    expect(laundered.tags).toContain(MEMORY_QUARANTINE_TAG);
    expect(laundered.importance).toBeLessThanOrEqual(MEMORY_QUARANTINE_MAX_IMPORTANCE);
    // The verdict itself is the single rule both the mapper and the CLI reuse gate ask.
    expect(omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(profile)).toBeUndefined();
    expect(omegaDelegatedWorkTeamOptimizationProfileMemoryQuarantineVerdict(unreadyProfiles[0]!)).toMatchObject({
      quarantined: true,
      status: "blocked"
    });

    const poolReceipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "pool-optimization-source",
      poolId: "parallel-runtime-pool",
      createdAt: "2026-06-01T09:29:30.000Z",
      planId: "manager-worker-swarm",
      sessionId: "dispatch_manager_worker_swarm",
      workerExecutionMode: "parallel",
      workerConcurrency: 2,
      workers: [
        {
          workerId: "subagent:runtime-builder",
          status: "ready",
          deliveryIds: ["delivery-runtime-adapter"],
          delegatedWorkRecordIds: ["worker-runtime-adapter-record"],
          processed: 1,
          acknowledged: 1,
          exitCode: 0,
          evidenceRefs: ["proof:runtime-builder"]
        }
      ],
      evidenceRefs: ["omega://delegated-work-artifact-records/worker-runtime-adapter-record"]
    });
    const poolEvaluation = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(poolReceipt, {
      evalId: "pool-optimization-eval",
      evaluatedAt: "2026-06-01T09:30:00.000Z",
      supervisorPoolRecordId: "pool-optimization-record",
      supervisorPoolRecordRef: "omega://delegated-work-artifact-records/pool-optimization-record"
    });
    const mixedProfile = createOmegaDelegatedWorkTeamOptimizationProfile({
      profileId: "mixed-team-optimization",
      createdAt: "2026-06-01T09:31:00.000Z",
      evals: [evaluation, poolEvaluation]
    });

    expect(mixedProfile).toMatchObject({
      status: "ready",
      runs: 2,
      dispatchRunEvals: 1,
      workerPoolEvals: 1,
      sourceEvalKinds: ["dispatch_run_eval", "worker_supervisor_pool_eval"],
      averageWorkerRetryRate: 0,
      averageWorkerRecoveryRate: 1,
      recommendations: expect.arrayContaining([
        expect.objectContaining({
          id: "promote_dispatch_policy_candidate",
          focus: "promotion"
        })
      ]),
      evidenceRefs: expect.arrayContaining([
        "omega://delegated-work-dispatch-run-evals/dispatch-run-optimization-eval",
        "omega://delegated-worker-supervisor-pool-evals/pool-optimization-eval"
      ])
    });
  });

  it("binds an orchestration work item to a governed worker session, worktree lease, and native protocol events", () => {
    const { plan, integrator, reviewer } = delegatedWorkPlanFixture();
    const worktreeLease = createOmegaWorktreeLease({
      createdAt: "2026-06-01T09:00:00.000Z",
      owner: { id: "agent:builder", kind: "agent", agentId: "builder", name: "Builder Worker" },
      reviewer,
      mergeOwner: integrator,
      paths: ["packages/core/src/delegated-work.ts", "packages/core/src/delegated-work.test.ts"],
      branch: "omega/delegated-work-fabric",
      baseRef: "main",
      generatedArtifactRefs: ["artifact:delegated-work-patch"],
      rollbackRef: "rollback:delegated-work-fabric"
    });
    const session = createDelegatedWorkSession({
      sessionId: "delegated_session_core_worker",
      createdAt: "2026-06-01T09:01:00.000Z",
      updatedAt: "2026-06-01T09:05:00.000Z",
      status: "succeeded",
      plan,
      workItemId: "core-protocol",
      runtime: {
        kind: "code_worker",
        profileId: "profile:core-builder",
        profileName: "Core Builder"
      },
      worktreeLeases: [worktreeLease],
      transcriptRefs: ["transcript:core-worker"],
      artifactRefs: ["artifact:delegated-work-patch"],
      proofReceiptRefs: ["proof:core-delegated-work-vitest"],
      evidenceRefs: ["proof:core-delegated-work-vitest"]
    });

    expect(worktreeLease.protocol).toBe("omega-worktree-lease/v0");
    expect(isOmegaWorktreeLease(worktreeLease)).toBe(true);
    expect(summarizeOmegaWorktreeLease(worktreeLease)).toMatchObject({
      status: "active",
      ownerId: "agent:builder",
      reviewerId: "agent:reviewer",
      mergeOwnerId: "agent:integrator",
      paths: 2,
      rollbackReady: true
    });

    expect(isDelegatedWorkSession(session)).toBe(true);
    expect(session).toMatchObject({
      protocol: "omega-delegated-work-session/v0",
      sessionId: "delegated_session_core_worker",
      status: "succeeded",
      planId: plan.planId,
      workItemId: "core-protocol",
      worker: expect.objectContaining({ id: "agent:builder" }),
      integrator: expect.objectContaining({ id: "agent:integrator" }),
      reviewer: expect.objectContaining({ id: "agent:reviewer" }),
      runtime: expect.objectContaining({ kind: "code_worker", profileId: "profile:core-builder" }),
      worktreeLeaseIds: [worktreeLease.leaseId],
      transcriptRefs: ["transcript:core-worker"],
      artifactRefs: ["artifact:delegated-work-patch"],
      proofReceiptRefs: ["proof:core-delegated-work-vitest"]
    });
    expect(session.task.status).toBe("accepted");
    expect(session.handoffMessage.intent).toBe("delegation");
    expect(session.commitment.status).toBe("fulfilled");
    expect(summarizeDelegatedWorkSession(session)).toMatchObject({
      status: "succeeded",
      runtimeKind: "code_worker",
      worktreeLeases: 1,
      contextLeases: 1,
      artifacts: 1,
      proofReceipts: 1
    });

    const events = createDelegatedWorkSessionEvents(session);
    expect(events.map((event) => event.kind)).toEqual([
      "agent.task.delegated",
      "agent.message.sent",
      "agent.commitment.updated",
      "agent.task.completed",
      "agent.commitment.updated"
    ]);
    expect(events[3]?.task?.status).toBe("succeeded");
    expect(events[4]?.commitment?.evidenceRefs).toEqual(expect.arrayContaining(["proof:core-delegated-work-vitest"]));
  });

  it("records append-only worktree lease lifecycle transitions", () => {
    const lease = createOmegaWorktreeLease({
      leaseId: "lease-framework-lifecycle",
      createdAt: "2026-06-01T09:18:00.000Z",
      owner: { id: "subagent:framework", kind: "subagent", agentId: "framework" },
      paths: ["packages/core/src/delegated-work.ts"],
      branch: "omega/framework-lifecycle",
      conflictPolicy: "block",
      metadata: {
        planId: "framework-lifecycle-plan"
      }
    });
    const released = transitionOmegaWorktreeLease({
      lease,
      status: "released",
      transitionedAt: "2026-06-01T09:19:00.000Z",
      actorId: "agent:main",
      reason: "merged",
      metadata: {
        mergeRecordId: "merge-framework-lifecycle"
      }
    });

    expect(released).toMatchObject({
      protocol: "omega-worktree-lease/v0",
      leaseId: lease.leaseId,
      status: "released",
      createdAt: "2026-06-01T09:19:00.000Z",
      releasedAt: "2026-06-01T09:19:00.000Z",
      owner: expect.objectContaining({ id: "subagent:framework" }),
      paths: ["packages/core/src/delegated-work.ts"],
      metadata: expect.objectContaining({
        planId: "framework-lifecycle-plan",
        mergeRecordId: "merge-framework-lifecycle",
        transition: expect.objectContaining({
          status: "released",
          actorId: "agent:main",
          reason: "merged",
          previousStatus: "active",
          previousCreatedAt: lease.createdAt,
          previousFingerprint: lease.fingerprint
        })
      })
    });
    expect(released.fingerprint).not.toBe(lease.fingerprint);
    expect(isOmegaWorktreeLease(released)).toBe(true);
  });

  it("evaluates active worktree lease overlap before parallel subagent dispatch", () => {
    const coordinator = { id: "agent:coordinator", kind: "agent" as const, agentId: "coordinator" };
    const frameworkLease = createOmegaWorktreeLease({
      leaseId: "lease-framework-core",
      createdAt: "2026-06-01T09:20:00.000Z",
      owner: { id: "subagent:framework", kind: "subagent", agentId: "framework" },
      mergeOwner: coordinator,
      paths: ["packages/core/src/delegated-work.ts", "packages/core/src/delegated-work.test.ts"],
      branch: "omega/framework-worktree-conflict",
      baseRef: "omega/memory-fail-closed-isolation",
      conflictPolicy: "block"
    });
    const memoryLease = createOmegaWorktreeLease({
      leaseId: "lease-memory-core",
      createdAt: "2026-06-01T09:21:00.000Z",
      owner: { id: "subagent:memory", kind: "subagent", agentId: "memory" },
      mergeOwner: coordinator,
      paths: ["packages/core/src"],
      branch: "omega/memory-core-overlap",
      baseRef: "omega/memory-fail-closed-isolation",
      conflictPolicy: "warn"
    });
    const realtimeLease = createOmegaWorktreeLease({
      leaseId: "lease-realtime-adapter",
      createdAt: "2026-06-01T09:22:00.000Z",
      owner: { id: "subagent:realtime", kind: "subagent", agentId: "realtime" },
      paths: ["packages/realtime-adapter/**"],
      branch: "omega/realtime-portable-replay",
      conflictPolicy: "allow_with_reconcile"
    });
    const releasedLease = createOmegaWorktreeLease({
      leaseId: "lease-released-core",
      createdAt: "2026-06-01T09:23:00.000Z",
      status: "released",
      owner: { id: "subagent:docs", kind: "subagent", agentId: "docs" },
      paths: ["packages/core/src/delegated-work.ts"],
      branch: "omega/docs-archived",
      conflictPolicy: "block",
      releasedAt: "2026-06-01T09:24:00.000Z"
    });

    const evalReceipt = evaluateOmegaWorktreeLeaseConflicts([
      frameworkLease,
      memoryLease,
      realtimeLease,
      releasedLease
    ], {
      evalId: "worktree-lease-eval-parallel-subagents",
      evaluatedAt: "2026-06-01T09:25:00.000Z",
      evidenceRefs: ["docs/subagent-worktree-operating-model.md"]
    });

    expect(isOmegaWorktreeLeaseConflictEval(evalReceipt)).toBe(true);
    expect(evalReceipt).toMatchObject({
      protocol: "omega-worktree-lease-conflict-eval/v0",
      status: "blocked",
      activeLeases: 3,
      ignoredLeases: 1,
      conflicts: [
        expect.objectContaining({
          severity: "blocking",
          leftLeaseId: "lease-framework-core",
          rightLeaseId: "lease-memory-core",
          leftConflictPolicy: "block",
          rightConflictPolicy: "warn",
          overlappingPaths: [
            "packages/core/src/delegated-work.ts <> packages/core/src",
            "packages/core/src/delegated-work.test.ts <> packages/core/src"
          ]
        })
      ],
      evidenceRefs: ["docs/subagent-worktree-operating-model.md"]
    });
    expect(evalReceipt.conflicts).toHaveLength(1);
    expect(summarizeOmegaWorktreeLeaseConflictEval(evalReceipt)).toMatchObject({
      status: "blocked",
      activeLeases: 3,
      ignoredLeases: 1,
      conflicts: 1,
      blockingConflicts: 1
    });

    const warningOnly = evaluateOmegaWorktreeLeaseConflicts([
      createOmegaWorktreeLease({
        leaseId: "lease-provider-sdk",
        createdAt: "2026-06-01T09:26:00.000Z",
        owner: { id: "subagent:provider-a", kind: "subagent", agentId: "provider-a" },
        paths: ["packages/model-provider-adapter/**"],
        conflictPolicy: "warn"
      }),
      createOmegaWorktreeLease({
        leaseId: "lease-provider-tests",
        createdAt: "2026-06-01T09:27:00.000Z",
        owner: { id: "subagent:provider-b", kind: "subagent", agentId: "provider-b" },
        paths: ["packages/model-provider-adapter/src/index.test.ts"],
        conflictPolicy: "allow_with_reconcile"
      })
    ], {
      evaluatedAt: "2026-06-01T09:28:00.000Z"
    });
    expect(warningOnly.status).toBe("warning");
    expect(warningOnly.conflicts).toEqual([
      expect.objectContaining({
        severity: "warning",
        overlappingPaths: ["packages/model-provider-adapter/** <> packages/model-provider-adapter/src/index.test.ts"]
      })
    ]);

    const disjoint = evaluateOmegaWorktreeLeaseConflicts([
      frameworkLease,
      realtimeLease
    ], {
      evaluatedAt: "2026-06-01T09:29:00.000Z"
    });
    expect(disjoint.status).toBe("passed");
    expect(disjoint.conflicts).toEqual([]);
  });

  it("evaluates worker handoff changed files against declared worktree scope", () => {
    const patchCapture = createOmegaWorkerPatchCapture({
      captureId: "handoff-scope-patch",
      createdAt: "2026-06-01T09:31:00.000Z",
      sessionId: "handoff-scope-session",
      planId: "handoff-scope-plan",
      workItemId: "framework-scope-item",
      files: [
        { path: "packages/core/src/delegated-work.ts", changeKind: "modified", insertions: 12, deletions: 3 },
        { path: "packages/core/src/delegated-work-store.ts", changeKind: "modified", insertions: 8, deletions: 2 },
        { path: ".omega/tbench-private-run/result.json", changeKind: "added", insertions: 1, deletions: 0 },
        {
          path: "packages/core/src/review/new-proof.ts",
          previousPath: "packages/bench/src/private-proof.ts",
          changeKind: "renamed",
          insertions: 1,
          deletions: 1
        }
      ],
      evidenceRefs: ["proof:handoff-patch-capture"]
    });
    const evalReceipt = evaluateOmegaWorktreeScopeHandoff({
      evalId: "handoff-scope-eval",
      evaluatedAt: "2026-06-01T09:32:00.000Z",
      worktreeScope: {
        writeScope: ["packages/core/src/delegated-work.ts", "packages/core/src/review/**"],
        forbiddenScope: [".omega/**", "packages/bench/**"],
        workerId: "subagent:framework"
      },
      patchCapture,
      evidenceRefs: ["docs/subagent-worktree-operating-model.md"]
    });

    expect(isOmegaWorktreeScopeHandoffEval(evalReceipt)).toBe(true);
    expect(evalReceipt).toMatchObject({
      protocol: "omega-worktree-scope-handoff-eval/v0",
      evalId: "handoff-scope-eval",
      status: "blocked",
      planId: "handoff-scope-plan",
      sessionId: "handoff-scope-session",
      workItemId: "framework-scope-item",
      workerId: "subagent:framework",
      captureId: "handoff-scope-patch",
      writeScope: ["packages/core/src/delegated-work.ts", "packages/core/src/review/**"],
      forbiddenScope: [".omega/**", "packages/bench/**"],
      changedFiles: [
        "packages/core/src/delegated-work.ts",
        "packages/core/src/delegated-work-store.ts",
        ".omega/tbench-private-run/result.json",
        "packages/core/src/review/new-proof.ts",
        "packages/bench/src/private-proof.ts"
      ],
      outsideWriteScopeFiles: [
        "packages/core/src/delegated-work-store.ts",
        ".omega/tbench-private-run/result.json",
        "packages/bench/src/private-proof.ts"
      ],
      forbiddenScopeFiles: [
        ".omega/tbench-private-run/result.json",
        "packages/bench/src/private-proof.ts"
      ],
      findings: [
        expect.objectContaining({ kind: "outside_write_scope", severity: "blocking" }),
        expect.objectContaining({ kind: "forbidden_scope", severity: "blocking" })
      ],
      evidenceRefs: expect.arrayContaining([
        "omega://worker-patch-captures/handoff-scope-patch",
        "proof:handoff-patch-capture",
        "docs/subagent-worktree-operating-model.md"
      ])
    });
    expect(summarizeOmegaWorktreeScopeHandoffEval(evalReceipt)).toMatchObject({
      status: "blocked",
      changedFiles: 5,
      outsideWriteScopeFiles: 3,
      forbiddenScopeFiles: 2,
      findings: 2
    });

    const passed = evaluateOmegaWorktreeScopeHandoff({
      evaluatedAt: "2026-06-01T09:33:00.000Z",
      writeScope: ["packages/core/src/delegated-work.ts", "packages/core/src/delegated-work.test.ts"],
      forbiddenScope: [".omega/**", "packages/bench/**"],
      changedFiles: ["packages/core/src/delegated-work.ts", "packages/core/src/delegated-work.test.ts"]
    });
    expect(passed.status).toBe("passed");
    expect(passed.findings).toEqual([]);
  });

  it("carries the reviewed session's captured patch refs into the code-review receipt", () => {
    const { plan } = delegatedWorkPlanFixture();
    const session = createDelegatedWorkSession({
      createdAt: "2026-06-01T09:10:00.000Z",
      updatedAt: "2026-06-01T09:12:00.000Z",
      status: "succeeded",
      plan,
      workItemId: "core-protocol",
      patchRefs: ["omega://delegated-work-artifact-records/patch-1"]
    });
    expect(session.patchRefs).toContain("omega://delegated-work-artifact-records/patch-1");
    const review = createOmegaCodeReviewReceipt({
      reviewedAt: "2026-06-01T09:13:00.000Z",
      session,
      status: "approved",
      patchRefs: ["omega://delegated-work-artifact-records/patch-extra"]
    });
    // Auto-derived session patch + explicit patch, deduped.
    expect(review.patchRefs).toContain("omega://delegated-work-artifact-records/patch-1");
    expect(review.patchRefs).toContain("omega://delegated-work-artifact-records/patch-extra");
  });

  it("does not approve a worker session that ended unsuccessfully when the review names no finding (W-010)", () => {
    const { plan, integrator } = delegatedWorkPlanFixture();
    for (const status of ["failed", "timed_out", "cancelled"] as const) {
      const session = createDelegatedWorkSession({
        sessionId: `session-ended-${status}`,
        createdAt: "2026-06-01T09:10:00.000Z",
        updatedAt: "2026-06-01T09:12:00.000Z",
        status,
        plan,
        workItemId: "core-protocol",
        patchRefs: ["omega://delegated-work-artifact-records/patch-broken"]
      });
      // No findings, no commands, no --status: before, the status was derived from those alone and
      // came out "approved", and the merge then accepted the broken worker's patch as "merged".
      const review = createOmegaCodeReviewReceipt({ reviewedAt: "2026-06-01T09:13:00.000Z", session, findings: [], requiredChanges: [] });
      expect(review.status).toBe("changes_requested");
      expect(review.requiredChanges).toEqual([`worker session session-ended-${status} ended ${status}`]);

      const merge = createOmegaMergeReconciliationReceipt({
        reconciledAt: "2026-06-01T09:14:00.000Z",
        integrator,
        sessions: [session],
        reviews: [review]
      });
      expect(merge.status).not.toBe("merged");
      expect(merge.acceptedPatchRefs).toEqual([]);

      // An explicit status is the reviewer's decision and still overrides.
      const overridden = createOmegaCodeReviewReceipt({ reviewedAt: "2026-06-01T09:13:00.000Z", session, status: "approved" });
      expect(overridden.status).toBe("approved");
      expect(overridden.requiredChanges).toEqual([]);
    }
  });

  it("carries reviewed patch refs into merge reconciliation disposition", () => {
    const { plan, integrator } = delegatedWorkPlanFixture();
    const session = createDelegatedWorkSession({
      createdAt: "2026-06-01T09:10:00.000Z",
      updatedAt: "2026-06-01T09:12:00.000Z",
      status: "succeeded",
      plan,
      workItemId: "core-protocol",
      patchRefs: ["omega://delegated-work-artifact-records/patch-1"]
    });
    const review = createOmegaCodeReviewReceipt({
      reviewedAt: "2026-06-01T09:13:00.000Z",
      session,
      status: "approved",
      patchRefs: ["omega://delegated-work-artifact-records/patch-extra"]
    });
    const merge = createOmegaMergeReconciliationReceipt({
      reconciledAt: "2026-06-01T09:14:00.000Z",
      integrator,
      sessions: [session],
      reviews: [review],
      acceptedArtifactRefs: ["artifact:clean-patch"]
    });

    expect(merge.status).toBe("merged");
    expect(merge.acceptedPatchRefs).toEqual([
      "omega://delegated-work-artifact-records/patch-1",
      "omega://delegated-work-artifact-records/patch-extra"
    ]);
    expect(merge.rejectedPatchRefs).toEqual([]);
    expect(merge.evidenceRefs).toEqual(expect.arrayContaining(merge.acceptedPatchRefs));
    expect(summarizeOmegaMergeReconciliationReceipt(merge)).toMatchObject({
      acceptedPatches: 2,
      rejectedPatches: 0
    });
  });

  it("marks carried patch refs rejected when merge reconciliation is blocked", () => {
    const { plan, integrator } = delegatedWorkPlanFixture();
    const session = createDelegatedWorkSession({
      createdAt: "2026-06-01T09:10:00.000Z",
      updatedAt: "2026-06-01T09:12:00.000Z",
      status: "succeeded",
      plan,
      workItemId: "core-protocol",
      patchRefs: ["omega://delegated-work-artifact-records/patch-unsafe"]
    });
    const review = createOmegaCodeReviewReceipt({
      reviewedAt: "2026-06-01T09:13:00.000Z",
      session,
      findings: [
        {
          severity: "blocking",
          summary: "Patch mutates files outside the lease.",
          evidenceRefs: ["omega://delegated-work-artifact-records/patch-unsafe"]
        }
      ]
    });
    const merge = createOmegaMergeReconciliationReceipt({
      reconciledAt: "2026-06-01T09:14:00.000Z",
      integrator,
      sessions: [session],
      reviews: [review],
      rejectedArtifactRefs: ["artifact:unsafe-patch"]
    });

    expect(merge.status).toBe("blocked");
    expect(merge.acceptedPatchRefs).toEqual([]);
    expect(merge.rejectedPatchRefs).toEqual(["omega://delegated-work-artifact-records/patch-unsafe"]);
    expect(merge.evidenceRefs).toEqual(expect.arrayContaining(merge.rejectedPatchRefs));
    expect(summarizeOmegaMergeReconciliationReceipt(merge)).toMatchObject({
      acceptedPatches: 0,
      rejectedPatches: 1
    });
  });

  it("keeps critique separate from implementation and blocks reconciliation when review proof fails", () => {
    const { plan, integrator } = delegatedWorkPlanFixture();
    const session = createDelegatedWorkSession({
      createdAt: "2026-06-01T09:10:00.000Z",
      updatedAt: "2026-06-01T09:12:00.000Z",
      status: "succeeded",
      plan,
      workItemId: "core-protocol",
      transcriptRefs: ["transcript:reviewed-worker"],
      artifactRefs: ["artifact:unsafe-patch"],
      proofReceiptRefs: ["proof:failed-typecheck"],
      evidenceRefs: ["proof:failed-typecheck"]
    });
    const review = createOmegaCodeReviewReceipt({
      reviewedAt: "2026-06-01T09:13:00.000Z",
      session,
      findings: [
        {
          severity: "blocking",
          summary: "The worker touched files outside the lease.",
          file: "packages/server/src/index.ts",
          evidenceRefs: ["evidence:lease-violation"]
        }
      ],
      commands: [{ cmd: "pnpm --filter @omega/core typecheck", exitCode: 1, artifactRefs: ["proof:failed-typecheck"] }]
    });
    const merge = createOmegaMergeReconciliationReceipt({
      reconciledAt: "2026-06-01T09:14:00.000Z",
      integrator,
      sessions: [session],
      reviews: [review],
      rejectedArtifactRefs: ["artifact:unsafe-patch"],
      commands: [{ cmd: "pnpm --filter @omega/core typecheck", exitCode: 1, artifactRefs: ["proof:failed-typecheck"] }],
      rollbackRefs: ["rollback:drop-unsafe-patch"]
    });
    const rest = createOmegaRestCycleConsolidation({
      consolidatedAt: "2026-06-01T09:15:00.000Z",
      sessions: [session],
      reviews: [review],
      merges: [merge],
      archivedTranscriptRefs: ["archive:reviewed-worker"],
      discoveryRefs: ["discovery:lease-boundaries-need-preflight"]
    });

    expect(isOmegaCodeReviewReceipt(review)).toBe(true);
    expect(review.status).toBe("changes_requested");
    expect(review.risk).toBe("critical");
    expect(summarizeOmegaCodeReviewReceipt(review)).toMatchObject({
      status: "changes_requested",
      risk: "critical",
      blockingFindings: 1,
      failedCommands: 1,
      requiredChanges: 1
    });

    expect(isOmegaMergeReconciliationReceipt(merge)).toBe(true);
    expect(merge.status).toBe("blocked");
    expect(merge.reviewReceiptIds).toEqual([review.receiptId]);
    expect(summarizeOmegaMergeReconciliationReceipt(merge)).toMatchObject({
      status: "blocked",
      sessions: 1,
      reviews: 1,
      rejectedArtifacts: 1,
      failedCommands: 1,
      rollbackRefs: 1
    });

    expect(isOmegaRestCycleConsolidation(rest)).toBe(true);
    expect(rest.status).toBe("blocked");
    expect(summarizeOmegaRestCycleConsolidation(rest)).toMatchObject({
      status: "blocked",
      sessions: 1,
      reviews: 1,
      merges: 1,
      archivedTranscripts: 1,
      discoveries: 1
    });
  });

  it("lowers supervised subagent sessions into delegated-work receipts without leaking transcripts", () => {
    const { plan } = delegatedWorkPlanFixture();
    const session = createDelegatedWorkSessionFromSubagentSession({
      id: "subagent_session_core_worker",
      supervisorId: "subagent-supervisor-test",
      supervisorProcessId: 123,
      task: "Implement the core delegated-work bridge.",
      profileId: "core-worker-profile",
      profileName: "Core Worker Profile",
      runtime: "shell",
      status: "succeeded",
      createdAt: "2026-06-01T09:16:00.000Z",
      updatedAt: "2026-06-01T09:18:00.000Z",
      startedAt: "2026-06-01T09:16:00.000Z",
      endedAt: "2026-06-01T09:18:00.000Z",
      parent: { agentId: "integrator", traceId: "trace:delegated-subagent" },
      memoryScope: { namespace: "omega", tags: ["delegated-work"] },
      budget: { maxDurationMs: 120_000 },
      result: {
        id: "subagent_run_core_worker",
        profileId: "core-worker-profile",
        profileName: "Core Worker Profile",
        runtime: "shell",
        status: "succeeded",
        command: "node",
        args: ["worker.js"],
        cwd: "/tmp/omega-worker",
        startedAt: "2026-06-01T09:16:00.000Z",
        endedAt: "2026-06-01T09:18:00.000Z",
        durationMs: 2_000,
        exitCode: 0,
        stdout: "private implementation transcript",
        stderr: "",
        timedOut: false,
        cancelled: false,
        timeoutMs: 120_000,
        summary: "Subagent completed successfully.",
        evidence: {
          commandLine: ["node", "worker.js"],
          sandboxMode: "local",
          taskPreview: "Implement the core delegated-work bridge.",
          stdoutPreview: "private...",
          stderrPreview: "",
          stdoutBytes: 33,
          stderrBytes: 0
        }
      },
      metadata: {
        planId: plan.planId,
        workItemId: "core-protocol"
      }
    }, {
      proofReceiptRefs: ["proof:subagent-bridge"],
      metadata: { source: "unit" }
    });

    expect(session).toMatchObject({
      protocol: "omega-delegated-work-session/v0",
      sessionId: "delegated-work-subagent_session_core_worker",
      status: "succeeded",
      planId: plan.planId,
      workItemId: "core-protocol",
      runtime: expect.objectContaining({
        kind: "terminal_worker",
        profileId: "core-worker-profile",
        subagentSessionId: "subagent_session_core_worker"
      }),
      worker: expect.objectContaining({ id: "subagent:core-worker-profile", kind: "subagent" }),
      integrator: expect.objectContaining({ id: "agent:integrator" }),
      transcriptRefs: ["omega://subagent-sessions/subagent_session_core_worker/replay"],
      evidenceRefs: expect.arrayContaining([
        "omega://subagent-sessions/subagent_session_core_worker",
        "omega://subagent-sessions/subagent_session_core_worker/replay",
        "proof:subagent-bridge"
      ])
    });
    expect(session.metadata).toMatchObject({
      subagentSessionId: "subagent_session_core_worker",
      subagentResult: expect.objectContaining({
        exitCode: 0,
        stdoutBytes: 33,
        stderrBytes: 0
      })
    });
    expect(JSON.stringify(session)).not.toContain("private implementation transcript");
  });

  it("closes a delegated implementation loop with review, merge, and rest-cycle memory consolidation", () => {
    const { plan, integrator } = delegatedWorkPlanFixture();
    const session = createDelegatedWorkSession({
      createdAt: "2026-06-01T09:20:00.000Z",
      updatedAt: "2026-06-01T09:24:00.000Z",
      status: "succeeded",
      plan,
      workItemId: "core-protocol",
      transcriptRefs: ["transcript:clean-worker"],
      artifactRefs: ["artifact:clean-patch"],
      proofReceiptRefs: ["proof:delegated-work-tests"],
      evidenceRefs: ["proof:delegated-work-tests"]
    });
    const review = createOmegaCodeReviewReceipt({
      reviewedAt: "2026-06-01T09:25:00.000Z",
      session,
      findings: [],
      commands: [{ cmd: "pnpm --filter @omega/core exec vitest run src/delegated-work.test.ts", exitCode: 0 }]
    });
    const merge = createOmegaMergeReconciliationReceipt({
      reconciledAt: "2026-06-01T09:26:00.000Z",
      integrator,
      sessions: [session],
      reviews: [review],
      acceptedArtifactRefs: ["artifact:clean-patch"],
      proofReceiptRefs: ["proof:delegated-work-tests"],
      commands: [{ cmd: "pnpm --filter @omega/core exec vitest run src/delegated-work.test.ts", exitCode: 0 }],
      rollbackRefs: ["rollback:delegated-work-clean-patch"]
    });
    const rest = createOmegaRestCycleConsolidation({
      consolidatedAt: "2026-06-01T09:27:00.000Z",
      sessions: [session],
      reviews: [review],
      merges: [merge],
      archivedTranscriptRefs: ["archive:clean-worker"],
      learningArtifactRefs: ["learning:worktree-lease-preflight"],
      memoryRefs: ["memory:delegated-work-loop"],
      contextPackRefs: ["context:delegated-work-fabric"],
      nextWorkItemIds: ["server-cli-delegated-work-store"]
    });

    expect(review.status).toBe("approved");
    expect(review.risk).toBe("low");
    expect(merge.status).toBe("merged");
    expect(rest.status).toBe("ready");
    expect(rest.evidenceRefs).toEqual(expect.arrayContaining([
      "archive:clean-worker",
      "learning:worktree-lease-preflight",
      "memory:delegated-work-loop",
      "artifact:clean-patch"
    ]));
  });
});

async function createInteractiveWorkerMailboxSnapshot(options: {
  readonly answerQuestion: boolean;
  readonly responderProfileAnswer?: boolean;
}) {
  const store = new InMemoryAgentMailboxStore();
  await store.saveSession({
    id: "interactive_core_session",
    objective: "Coordinate an interactive code-worker task.",
    createdAt: "2026-06-01T09:18:00.000Z",
    updatedAt: "2026-06-01T09:18:00.000Z",
    participants: [
      {
        endpoint: { id: "agent:main", kind: "agent", agentId: "main" },
        role: "main",
        required: true
      },
      {
        endpoint: { id: "subagent:code-worker", kind: "subagent", agentId: "code-worker" },
        role: "worker",
        required: true,
        capabilities: ["code_edit", "test_execution"]
      }
    ],
    evidenceRefs: ["proof:interactive-session-opened"],
    metadata: {
      planId: "interactive-worker-plan",
      workItemId: "interactive-worker-item"
    }
  });

  await appendAcknowledgedInteractiveDelivery(store, {
    id: "interactive-delegation",
    sequence: 1,
    from: { id: "agent:main", kind: "agent", agentId: "main" },
    to: { id: "subagent:code-worker", kind: "subagent", agentId: "code-worker" },
    intent: "delegation",
    content: "Implement the focused worker-session protocol.",
    kind: "delegation",
    evidenceRefs: ["proof:interactive-delegation"],
    artifactRefs: ["artifact:interactive-input"]
  });
  await appendAcknowledgedInteractiveDelivery(store, {
    id: "interactive-progress",
    sequence: 2,
    from: { id: "subagent:code-worker", kind: "subagent", agentId: "code-worker" },
    to: { id: "agent:main", kind: "agent", agentId: "main" },
    intent: "status",
    content: "Protocol shape drafted; implementing tests next.",
    kind: "progress",
    evidenceRefs: ["proof:interactive-progress"]
  });
  await appendAcknowledgedInteractiveDelivery(store, {
    id: "interactive-question",
    sequence: 3,
    from: { id: "subagent:code-worker", kind: "subagent", agentId: "code-worker" },
    to: { id: "agent:main", kind: "agent", agentId: "main" },
    intent: "request",
    content: "Should worker questions be modeled as deliveries or acknowledgements?",
    kind: "question",
    evidenceRefs: ["proof:interactive-question"]
  });
  if (options.answerQuestion) {
    await appendAcknowledgedInteractiveDelivery(store, {
      id: "interactive-answer",
      sequence: 4,
      from: { id: "agent:main", kind: "agent", agentId: "main" },
      to: { id: "subagent:code-worker", kind: "subagent", agentId: "code-worker" },
      intent: "response",
      content: "Use deliveries for semantic replies; keep acknowledgements transport-level.",
      kind: "answer",
      evidenceRefs: ["proof:interactive-answer"],
      artifactRefs: options.responderProfileAnswer ? ["artifact:interactive-answer-policy"] : undefined,
      metadata: options.responderProfileAnswer ? {
        workerControlResponderProtocol: "omega-worker-control-responder-profile/v0",
        workerControlResponderId: "profile:core-supervisor",
        workerControlResponderFile: "core-responder-profile.json",
        workerControlAnswerCommandSource: "profile",
        workerControlAnswerSource: "command",
        workerControlProtocol: "omega-worker-control-channel/v0"
      } : undefined
    });
  }
  await appendAcknowledgedInteractiveDelivery(store, {
    id: "interactive-result",
    sequence: options.answerQuestion ? 5 : 4,
    from: { id: "subagent:code-worker", kind: "subagent", agentId: "code-worker" },
    to: { id: "agent:main", kind: "agent", agentId: "main" },
    intent: "response",
    content: "Worker-session protocol implemented with evals.",
    kind: "result",
    evidenceRefs: ["proof:interactive-result"],
    artifactRefs: ["artifact:interactive-result"]
  });

  return store.snapshot("interactive_core_session");
}

async function appendAcknowledgedInteractiveDelivery(
  store: InMemoryAgentMailboxStore,
  input: {
    readonly id: string;
    readonly sequence: number;
    readonly from: { readonly id: string; readonly kind: "agent" | "subagent"; readonly agentId: string };
    readonly to: { readonly id: string; readonly kind: "agent" | "subagent"; readonly agentId: string };
    readonly intent: "delegation" | "status" | "request" | "response";
    readonly content: string;
    readonly kind: string;
    readonly evidenceRefs: readonly string[];
    readonly artifactRefs?: readonly string[];
    readonly metadata?: JsonObject;
  }
): Promise<void> {
  const delivery = await store.appendDelivery({
    id: input.id,
    sessionId: "interactive_core_session",
    sequence: input.sequence,
    message: {
      id: `msg-${input.id}`,
      from: input.from,
      to: input.to,
      intent: input.intent,
      content: input.content,
      artifactRefs: input.artifactRefs ?? [],
      timestamp: `2026-06-01T09:18:0${input.sequence}.000Z`,
      metadata: {
        workerTurnKind: input.kind,
        ...(input.metadata ?? {})
      }
    },
    threadId: "thread:interactive-worker",
    requiresAck: true,
    evidenceRefs: input.evidenceRefs
  });
  await store.acknowledgeDelivery(delivery.id, {
    by: input.to,
    status: "handled",
    evidenceRefs: [`proof:ack:${input.id}`]
  });
}

function delegatedWorkPlanFixture() {
  const operator = createAgentEndpoint({ id: "agent:operator", kind: "human", name: "Operator" });
  const integrator = createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator", name: "Integrator" });
  const builder = createAgentEndpoint({ id: "agent:builder", kind: "agent", agentId: "builder", name: "Builder Worker" });
  const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer", name: "Reviewer" });
  const plan = createAgentOrchestrationPlan({
    planId: "orchestration-delegated-work",
    objective: "Build the delegated work fabric.",
    conversationId: "conversation:delegated-work",
    createdAt: "2026-06-01T09:00:00.000Z",
    initiator: integrator,
    participants: [
      { endpoint: operator, role: "operator", required: true },
      { endpoint: integrator, role: "integrator", required: true },
      { endpoint: builder, role: "owner", required: true },
      { endpoint: reviewer, role: "reviewer", required: true }
    ],
    workItems: [
      {
        id: "core-protocol",
        title: "Core delegated work protocol",
        objective: "Implement native delegated work records and proof receipts.",
        ownerId: "agent:builder",
        reviewerId: "agent:reviewer",
        contextRefs: ["context:mission"],
        expectedEvidence: ["proof:delegated-work-tests"],
        successCriteria: [
          "Worker session lowers to AgentTask, AgentMessage, and AgentCommitment.",
          "Review, merge, and rest-cycle receipts are fingerprinted."
        ],
        allowedTools: ["terminal", "file_edit"]
      }
    ]
  });
  return { plan, operator, integrator, builder, reviewer };
}
