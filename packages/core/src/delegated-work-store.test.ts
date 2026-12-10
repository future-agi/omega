import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  FileOmegaDelegatedWorkArtifactStore,
  InMemoryOmegaDelegatedWorkArtifactStore,
  createAgentEndpoint,
  createAgentOrchestrationPlan,
  createDelegatedWorkSession,
  createOmegaCodeReviewReceipt,
  createOmegaCodeAgentSession,
  createOmegaCodeWorkerReplSession,
  createOmegaCodeWorkerPrototypeProof,
  openCodeWorkerPatchReleaseGate,
  recordCodeWorkerPatchReviewOutcome,
  createOmegaDelegatedWorkDispatchRunReceipt,
  createOmegaDelegatedWorkDispatchPlan,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  createOmegaDelegatedWorkTeamOptimizationProfile,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  createOmegaWorkerPatchCapture,
  createOmegaWorkerRecoveryPlan,
  evaluateOmegaWorktreeScopeHandoff,
  evaluateOmegaWorkerPatchPolicy,
  evaluateOmegaDelegatedWorkDispatchRunReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  evaluateOmegaInteractiveWorkerSession,
  applyOmegaWorkerRecoveryPlan,
  compareOmegaWorkerPatchCaptures,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  createOmegaWorktreeLease,
  transitionOmegaWorktreeLease,
  filterOmegaDelegatedWorkArtifactRecords,
  latestOmegaWorktreeLeaseRecords,
  activeOmegaWorktreeLeaseRecords,
  InMemoryAgentMailboxStore,
  parseOmegaDelegatedWorkArtifact,
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  agentReference
} from "./index.js";

describe("delegated work artifact store", () => {
  it("persists heterogeneous delegated-work artifacts with summaries and filters", async () => {
    const artifacts = delegatedWorkArtifacts();
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();

    const leaseRecord = await store.save({ artifact: artifacts.lease, source: "unit", tags: ["lease"] });
    const sessionRecord = await store.save({ artifact: artifacts.session, source: "unit", tags: ["session"] });
    const reviewRecord = await store.save({ artifact: artifacts.review, source: "unit", tags: ["review"] });
    const mergeRecord = await store.save({ artifact: artifacts.merge, source: "unit", tags: ["merge"] });
    const restRecord = await store.save({ artifact: artifacts.rest, source: "unit", tags: ["rest"] });

    expect(leaseRecord).toMatchObject({
      kind: "worktree_lease",
      status: "active",
      artifactId: artifacts.lease.leaseId,
      summary: expect.objectContaining({ paths: 1 })
    });
    expect(sessionRecord).toMatchObject({
      kind: "delegated_work_session",
      status: "succeeded",
      planId: artifacts.plan.planId,
      workItemId: "core-protocol",
      sessionId: artifacts.session.sessionId
    });
    expect(reviewRecord.kind).toBe("code_review_receipt");
    expect(mergeRecord.kind).toBe("merge_reconciliation_receipt");
    expect(restRecord.kind).toBe("rest_cycle_consolidation");

    await expect(store.save({ artifact: artifacts.session, source: "unit", tags: ["session"] })).resolves.toMatchObject({
      id: sessionRecord.id,
      fingerprint: sessionRecord.fingerprint
    });

    await expect(store.list({ kind: "delegated_work_session" })).resolves.toEqual([
      expect.objectContaining({ id: sessionRecord.id })
    ]);
    await expect(store.list({ sessionId: artifacts.session.sessionId })).resolves.toEqual([
      expect.objectContaining({ id: sessionRecord.id }),
      expect.objectContaining({ id: reviewRecord.id }),
      expect.objectContaining({ id: mergeRecord.id }),
      expect.objectContaining({ id: restRecord.id })
    ]);
    await expect(store.list({ tag: "review" })).resolves.toEqual([
      expect.objectContaining({ id: reviewRecord.id })
    ]);
    expect(filterOmegaDelegatedWorkArtifactRecords(
      [leaseRecord, sessionRecord, reviewRecord, mergeRecord, restRecord],
      { status: "ready" }
    )).toEqual([expect.objectContaining({ id: restRecord.id })]);
  });

  it("resolves the latest worktree lease state from append-only records", async () => {
    const owner = createAgentEndpoint({ id: "agent:lease-worker", kind: "agent", agentId: "lease-worker" });
    const lease = createOmegaWorktreeLease({
      leaseId: "lease-append-only-lifecycle",
      createdAt: "2026-06-01T10:00:00.000Z",
      owner,
      paths: ["packages/core/src/delegated-work-store.ts"],
      conflictPolicy: "block"
    });
    const released = transitionOmegaWorktreeLease({
      lease,
      status: "released",
      transitionedAt: "2026-06-01T10:10:00.000Z",
      actorId: "agent:main",
      reason: "accepted"
    });
    const unrelatedActive = createOmegaWorktreeLease({
      leaseId: "lease-unrelated-active",
      createdAt: "2026-06-01T10:05:00.000Z",
      owner,
      paths: ["packages/cli/src/delegated-work-dispatch-command.ts"],
      conflictPolicy: "warn"
    });
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();
    const activeRecord = await store.save({ id: "lease-append-active-record", artifact: lease, source: "unit" });
    const unrelatedRecord = await store.save({ id: "lease-unrelated-active-record", artifact: unrelatedActive, source: "unit" });
    const releasedRecord = await store.save({ id: "lease-append-released-record", artifact: released, source: "unit" });
    const records = [releasedRecord, activeRecord, unrelatedRecord];

    expect(latestOmegaWorktreeLeaseRecords(records)).toEqual([
      expect.objectContaining({ id: unrelatedRecord.id, status: "active" }),
      expect.objectContaining({ id: releasedRecord.id, status: "released" })
    ]);
    expect(activeOmegaWorktreeLeaseRecords(records)).toEqual([
      expect.objectContaining({ id: unrelatedRecord.id, artifactId: unrelatedActive.leaseId })
    ]);
  });

  it("round-trips records through the file store and rejects identity conflicts", async () => {
    const artifacts = delegatedWorkArtifacts();
    const dir = await mkdtemp(path.join(tmpdir(), "omega-delegated-work-"));
    const storePath = path.join(dir, "delegated-work.json");
    const store = new FileOmegaDelegatedWorkArtifactStore(storePath);

    const sessionRecord = await store.save({ id: "delegated-session-record", artifact: artifacts.session, source: "unit" });
    const reviewRecord = await store.save({ artifact: artifacts.review, source: "unit" });
    await expect(store.get("delegated-session-record")).resolves.toMatchObject({
      artifactId: artifacts.session.sessionId,
      fingerprint: sessionRecord.fingerprint
    });

    const reloaded = new FileOmegaDelegatedWorkArtifactStore(storePath);
    await expect(reloaded.list({ source: "unit" })).resolves.toEqual([
      expect.objectContaining({ id: sessionRecord.id }),
      expect.objectContaining({ id: reviewRecord.id })
    ]);
    expect(parseOmegaDelegatedWorkArtifact(reviewRecord.artifact)).toMatchObject({
      protocol: "omega-code-review-receipt/v0"
    });

    const conflicting = createDelegatedWorkSession({
      sessionId: artifacts.session.sessionId,
      createdAt: "2026-06-01T10:10:00.000Z",
      updatedAt: "2026-06-01T10:11:00.000Z",
      status: "failed",
      plan: artifacts.plan,
      workItemId: "core-protocol",
      evidenceRefs: ["proof:failed"]
    });
    await expect(reloaded.save({ id: "delegated-session-record", artifact: conflicting, source: "unit" }))
      .rejects.toThrow(/identity conflict/);
  });

  it("creates normalized records directly for release and CLI wrappers", () => {
    const artifacts = delegatedWorkArtifacts();
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: artifacts.merge,
      source: "cli-smoke",
      tags: ["merge", "proof"],
      createdAt: "2026-06-01T10:30:00.000Z"
    });

    expect(record).toMatchObject({
      protocol: "omega-merge-reconciliation-receipt/v0",
      kind: "merge_reconciliation_receipt",
      status: "merged",
      source: "cli-smoke",
      tags: expect.arrayContaining(["delegated-work", "merge_reconciliation_receipt", "merge", "proof"])
    });
    expect(record.summary).toMatchObject({
      status: "merged",
      sessions: 1,
      reviews: 1,
      acceptedArtifacts: 1
    });
  });

  it("stores worker patch comparison artifacts for rollback evidence", () => {
    const basePatch = createOmegaWorkerPatchCapture({
      captureId: "store-base-patch",
      createdAt: "2026-06-01T10:30:00.000Z",
      sessionId: "store-session",
      files: [{ path: "src/a.ts", changeKind: "modified", insertions: 2, deletions: 1 }]
    });
    const candidatePatch = createOmegaWorkerPatchCapture({
      captureId: "store-candidate-patch",
      createdAt: "2026-06-01T10:31:00.000Z",
      sessionId: "store-session",
      files: [{ path: "src/b.ts", changeKind: "added", insertions: 4, deletions: 0 }]
    });
    const comparison = compareOmegaWorkerPatchCaptures(basePatch, candidatePatch, {
      comparisonId: "store-patch-comparison",
      createdAt: "2026-06-01T10:32:00.000Z",
      metadata: { planId: "store-plan", sessionId: "store-session" }
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: comparison,
      source: "rollback-review",
      tags: ["rollback"]
    });

    expect(record).toMatchObject({
      artifactId: "store-patch-comparison",
      kind: "worker_patch_comparison",
      status: "compatible",
      planId: "store-plan",
      sessionId: "store-session",
      source: "rollback-review",
      tags: expect.arrayContaining(["delegated-work", "worker_patch_comparison", "rollback"]),
      summary: expect.objectContaining({
        status: "compatible",
        baseOnlyFiles: 1,
        candidateOnlyFiles: 1,
        divergentFiles: 0
      })
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-worker-patch-comparison/v0",
      comparisonId: "store-patch-comparison"
    });
  });

  it("stores code-worker patch release gates as first-class delegated-work evidence", () => {
    const patch = createOmegaWorkerPatchCapture({
      captureId: "store-release-gate-patch",
      createdAt: "2026-06-01T10:35:00.000Z",
      sessionId: "store-release-gate-session",
      planId: "store-release-gate-plan",
      workItemId: "store-release-gate-item",
      files: [{ path: "src/gate.ts", changeKind: "modified", insertions: 3, deletions: 1 }]
    });
    const opened = openCodeWorkerPatchReleaseGate({
      gateId: "store-release-gate",
      openedAt: "2026-06-01T10:36:00.000Z",
      patch,
      policy: { reviewRequired: true, mergeRequired: true, restCycleRequired: true }
    });
    const reviewed = recordCodeWorkerPatchReviewOutcome(opened, {
      at: "2026-06-01T10:37:00.000Z",
      approved: true,
      receiptRef: "omega://delegated-work-artifact-records/review-store-release-gate",
      evidenceRefs: ["proof:store-release-gate-reviewed"]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: reviewed,
      source: "release-gate",
      tags: ["patch-release"]
    });

    expect(record).toMatchObject({
      artifactId: "store-release-gate",
      kind: "code_worker_patch_release_gate",
      status: "reviewed",
      planId: "store-release-gate-plan",
      workItemId: "store-release-gate-item",
      sessionId: "store-release-gate-session",
      source: "release-gate",
      tags: expect.arrayContaining([
        "delegated-work",
        "code_worker_patch_release_gate",
        "omega-code-worker-patch-release-gate/v0",
        "reviewed",
        "patch-release"
      ]),
      summary: expect.objectContaining({
        stage: "reviewed",
        transitions: 1,
        consolidated: false,
        rejected: false
      })
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-code-worker-patch-release-gate/v0",
      gateId: "store-release-gate"
    });
  });

  it("stores worker patch policy eval artifacts for release-grade patch risk gates", () => {
    const patch = createOmegaWorkerPatchCapture({
      captureId: "store-policy-patch",
      createdAt: "2026-06-01T10:33:00.000Z",
      sessionId: "store-session",
      files: [{ path: "src/a.ts", changeKind: "modified", insertions: 2, deletions: 1 }]
    });
    const policyEval = evaluateOmegaWorkerPatchPolicy(patch, {
      evalId: "store-patch-policy-eval",
      evaluatedAt: "2026-06-01T10:34:00.000Z",
      metadata: { planId: "store-plan", sessionId: "store-session" }
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: policyEval,
      source: "patch-risk-policy",
      tags: ["patch-risk"]
    });

    expect(record).toMatchObject({
      artifactId: "store-patch-policy-eval",
      kind: "worker_patch_policy_eval",
      status: "passed",
      planId: "store-plan",
      sessionId: "store-session",
      source: "patch-risk-policy",
      tags: expect.arrayContaining(["delegated-work", "worker_patch_policy_eval", "patch-risk"]),
      summary: expect.objectContaining({
        status: "passed",
        riskLevel: "low",
        filesChanged: 1,
        findings: 0
      })
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-worker-patch-policy-eval/v0",
      evalId: "store-patch-policy-eval"
    });
  });

  it("stores worktree scope handoff eval artifacts for merge-gate evidence", () => {
    const patch = createOmegaWorkerPatchCapture({
      captureId: "store-handoff-scope-patch",
      createdAt: "2026-06-01T10:40:00.000Z",
      sessionId: "store-handoff-session",
      planId: "store-handoff-plan",
      workItemId: "store-handoff-item",
      files: [
        { path: "packages/core/src/delegated-work.ts", changeKind: "modified", insertions: 2, deletions: 1 },
        { path: ".omega/private-run/proof.json", changeKind: "added", insertions: 1, deletions: 0 }
      ]
    });
    const scopeEval = evaluateOmegaWorktreeScopeHandoff({
      evalId: "store-handoff-scope-eval",
      evaluatedAt: "2026-06-01T10:41:00.000Z",
      patchCapture: patch,
      writeScope: ["packages/core/src/delegated-work.ts"],
      forbiddenScope: [".omega/**"],
      evidenceRefs: ["docs/subagent-worktree-operating-model.md"]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: scopeEval,
      source: "merge-scope-gate",
      tags: ["scope-gate"]
    });

    expect(record).toMatchObject({
      artifactId: "store-handoff-scope-eval",
      kind: "worktree_scope_handoff_eval",
      status: "blocked",
      planId: "store-handoff-plan",
      workItemId: "store-handoff-item",
      sessionId: "store-handoff-session",
      source: "merge-scope-gate",
      tags: expect.arrayContaining(["delegated-work", "worktree_scope_handoff_eval", "scope-gate"]),
      summary: expect.objectContaining({
        status: "blocked",
        changedFiles: 2,
        forbiddenScopeFiles: 1,
        findings: 2
      })
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-worktree-scope-handoff-eval/v0",
      evalId: "store-handoff-scope-eval"
    });
  });

  it("stores worker recovery execution artifacts for no-UI crash recovery evidence", async () => {
    const mailbox = new InMemoryAgentMailboxStore();
    const mainEndpoint = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main" });
    const workerEndpoint = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
    await mailbox.saveSession({
      id: "recovery-session",
      objective: "Recover orphaned worker work.",
      participants: [
        { endpoint: mainEndpoint, role: "main", required: true },
        { endpoint: workerEndpoint, role: "worker", required: true }
      ]
    });
    await mailbox.appendDelivery({
      id: "recovery-delivery",
      sessionId: "recovery-session",
      message: {
        from: agentReference("agent:main"),
        to: agentReference("agent:worker"),
        intent: "delegation",
        content: "Finish the orphaned work.",
        timestamp: "2026-06-04T10:00:00.000Z"
      },
      requiresAck: true
    });
    const plan = createOmegaWorkerRecoveryPlan({
      planId: "store-recovery-plan",
      at: "2026-06-04T10:10:00.000Z",
      sessions: [{
        id: "recovery-session",
        status: "active",
        lastActivityAt: "2026-06-04T10:00:00.000Z",
        deliveryRefs: ["recovery-delivery"]
      }],
      staleAfterMs: 1
    });
    const execution = await applyOmegaWorkerRecoveryPlan(plan, {
      mailbox,
      sessions: {
        applyRecoveryTransition: async () => true
      }
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: execution,
      source: "worker-recovery",
      tags: ["recovery"]
    });

    expect(record).toMatchObject({
      artifactId: execution.executionId,
      kind: "worker_recovery_execution",
      status: "applied",
      planId: "store-recovery-plan",
      sessionId: "recovery-session",
      source: "worker-recovery",
      tags: expect.arrayContaining(["delegated-work", "worker_recovery_execution", "recovery"]),
      summary: expect.objectContaining({
        protocol: "omega-worker-recovery-execution/v0",
        executionId: execution.executionId,
        planId: "store-recovery-plan"
      })
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-worker-recovery-execution/v0",
      executionId: execution.executionId
    });
  });

  it("stores delegated-work dispatch plans as first-class protocol artifacts", () => {
    const dispatchPlan = createOmegaDelegatedWorkDispatchPlan({
      planId: "dispatch-store-plan",
      createdAt: "2026-06-01T10:31:00.000Z",
      sessionId: "dispatch_store_plan",
      objective: "Persist manager-to-worker dispatch evidence.",
      from: { id: "agent:main", kind: "agent", agentId: "main" },
      workItems: [
        {
          workItemId: "dispatch-store-worker",
          to: { id: "subagent:store-worker", kind: "subagent", agentId: "store-worker" },
          content: "Persist dispatch plan artifacts.",
          evidenceRefs: ["proof:dispatch-plan-store"]
        }
      ],
      evidenceRefs: ["evidence:dispatch-plan"]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: dispatchPlan,
      source: "dispatch-cli",
      tags: ["dispatch"]
    });

    expect(record).toMatchObject({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      kind: "dispatch_plan",
      status: "ready",
      artifactId: "dispatch-store-plan",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      tags: expect.arrayContaining(["delegated-work", "dispatch_plan", "dispatch"])
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-delegated-work-dispatch-plan/v0",
      planId: "dispatch-store-plan"
    });
    expect(record.summary).toMatchObject({
      workItems: 1,
      workers: 1,
      requiresAck: 1
    });
  });

  it("stores delegated-work dispatch-run receipts with plan and session filters", () => {
    const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
      receiptId: "dispatch-run-store-receipt",
      createdAt: "2026-06-01T10:32:00.000Z",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      dispatchPlanRecordId: "dispatch-store-record",
      dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-store-record",
      deliveryIds: ["delivery-dispatch-store-worker"],
      delegatedWorkRecordIds: ["dispatch-store-worker-record"],
      dispatched: 1,
      processed: 1,
      acknowledged: 1,
      pending: 0,
      workers: [
        {
          workerId: "subagent:store-worker",
          deliveryIds: ["delivery-dispatch-store-worker"],
          delegatedWorkRecordIds: ["dispatch-store-worker-record"],
          exitCode: 0
        }
      ]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: receipt,
      source: "dispatch-run-cli",
      tags: ["dispatch-run"]
    });

    expect(record).toMatchObject({
      protocol: "omega-delegated-work-dispatch-run/v0",
      kind: "dispatch_run_receipt",
      status: "succeeded",
      artifactId: "dispatch-run-store-receipt",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      tags: expect.arrayContaining(["delegated-work", "dispatch_run_receipt", "dispatch-run"])
    });
    expect(record.summary).toMatchObject({
      dispatched: 1,
      processed: 1,
      acknowledged: 1,
      workers: 1
    });
  });

  it("stores worker supervisor pool receipts with plan and session filters", () => {
    const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "worker-pool-store-receipt",
      poolId: "worker-pool-store",
      createdAt: "2026-06-01T10:33:00.000Z",
      supervisor: { id: "agent:main", kind: "agent" },
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      workerExecutionMode: "parallel",
      workerConcurrency: 2,
      workers: [
        {
          workerId: "subagent:store-worker",
          adapterRecordId: "adapter-store-worker",
          deliveryIds: ["delivery-dispatch-store-worker"],
          delegatedWorkRecordIds: ["dispatch-store-worker-record"],
          processed: 1,
          acknowledged: 1
        }
      ]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: receipt,
      source: "worker-pool-cli",
      tags: ["worker-pool"]
    });

    expect(record).toMatchObject({
      protocol: "omega-delegated-worker-supervisor-pool/v0",
      kind: "worker_supervisor_pool_receipt",
      status: "ready",
      artifactId: "worker-pool-store-receipt",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      tags: expect.arrayContaining(["delegated-work", "worker_supervisor_pool_receipt", "worker-pool"])
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-delegated-worker-supervisor-pool/v0",
      poolId: "worker-pool-store"
    });
    expect(record.summary).toMatchObject({
      workers: 1,
      readyWorkers: 1,
      processed: 1,
      acknowledged: 1
    });
  });

  it("stores worker supervisor pool evals as release-ready optimization evidence", () => {
    const receipt = createOmegaDelegatedWorkerSupervisorPoolReceipt({
      receiptId: "worker-pool-store-eval-source",
      poolId: "worker-pool-store",
      createdAt: "2026-06-01T10:33:30.000Z",
      supervisor: { id: "agent:main", kind: "agent" },
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      retryDeliveryIds: ["retry-delivery-dispatch-store-worker-1"],
      workers: [
        {
          workerId: "subagent:store-worker",
          adapterRecordId: "adapter-store-worker",
          deliveryIds: ["delivery-dispatch-store-worker", "retry-delivery-dispatch-store-worker-1"],
          retryDeliveryIds: ["retry-delivery-dispatch-store-worker-1"],
          delegatedWorkRecordIds: ["dispatch-store-worker-failed-record", "dispatch-store-worker-record"],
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
      evalId: "worker-pool-store-eval",
      evaluatedAt: "2026-06-01T10:33:45.000Z",
      supervisorPoolRecordId: "worker-pool-store-record",
      supervisorPoolRecordRef: "omega://delegated-work-artifact-records/worker-pool-store-record"
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: evaluation,
      source: "worker-pool-eval-cli",
      tags: ["worker-pool-eval"]
    });

    expect(record).toMatchObject({
      protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
      kind: "worker_supervisor_pool_eval",
      status: "passed",
      artifactId: "worker-pool-store-eval",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      tags: expect.arrayContaining(["delegated-work", "worker_supervisor_pool_eval", "worker-pool-eval"])
    });
    expect(record.summary).toMatchObject({
      score: 0.975,
      workers: 1,
      dispatched: 2,
      processed: 2,
      acknowledged: 2,
      retried: 1,
      findings: 1
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-delegated-worker-supervisor-pool-eval/v0",
      evalId: "worker-pool-store-eval"
    });
  });

  it("stores dispatch-run evals as release-ready optimization evidence", () => {
    const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
      receiptId: "dispatch-run-store-eval-source",
      createdAt: "2026-06-01T10:34:00.000Z",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      dispatchPlanRecordId: "dispatch-store-record",
      dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-store-record",
      deliveryIds: ["delivery-dispatch-store-worker"],
      delegatedWorkRecordIds: ["dispatch-store-worker-record"],
      dispatched: 1,
      processed: 1,
      acknowledged: 1,
      pending: 0,
      workers: [
        {
          workerId: "subagent:store-worker",
          deliveryIds: ["delivery-dispatch-store-worker"],
          delegatedWorkRecordIds: ["dispatch-store-worker-record"],
          exitCode: 0
        }
      ]
    });
    const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(receipt, {
      evalId: "dispatch-run-store-eval",
      evaluatedAt: "2026-06-01T10:35:00.000Z",
      dispatchRunRecordId: "dispatch-run-store-record",
      dispatchRunRecordRef: "omega://delegated-work-artifact-records/dispatch-run-store-record"
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: evaluation,
      source: "dispatch-run-eval-cli",
      tags: ["dispatch-run-eval"]
    });

    expect(record).toMatchObject({
      protocol: "omega-delegated-work-dispatch-run-eval/v0",
      kind: "dispatch_run_eval",
      status: "passed",
      artifactId: "dispatch-run-store-eval",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      tags: expect.arrayContaining(["delegated-work", "dispatch_run_eval", "dispatch-run-eval"])
    });
    expect(record.summary).toMatchObject({
      score: 1,
      completionRate: 1,
      acknowledgementRate: 1,
      evidenceCoverageRate: 1,
      findings: 0
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-delegated-work-dispatch-run-eval/v0",
      evalId: "dispatch-run-store-eval"
    });
  });

  it("round-trips interactive worker-session artifacts and evals", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-interactive-worker-store-"));
    const storePath = path.join(dir, "delegated-work.json");
    const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
    const snapshot = await createStoreInteractiveWorkerMailboxSnapshot();
    const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-worker-store-session"
    });
    const sessionRecord = await store.save({
      id: "interactive-worker-store-session-record",
      artifact: session,
      source: "interactive-worker-session-cli",
      tags: ["interactive-worker-session"]
    });
    const evaluation = evaluateOmegaInteractiveWorkerSession(session, {
      evalId: "interactive-worker-store-eval",
      evaluatedAt: "2026-06-01T10:35:30.000Z",
      interactiveSessionRecordId: sessionRecord.id,
      interactiveSessionRecordRef: `omega://delegated-work-artifact-records/${sessionRecord.id}`
    });
    const evalRecord = await store.save({
      id: "interactive-worker-store-eval-record",
      artifact: evaluation,
      source: "interactive-worker-session-eval-cli",
      tags: ["interactive-worker-session-eval"]
    });

    expect(sessionRecord).toMatchObject({
      kind: "interactive_worker_session",
      protocol: "omega-interactive-worker-session/v0",
      artifactId: session.receiptId,
      status: "ready",
      sessionId: "interactive_store_session",
      planId: "interactive-store-plan",
      workItemId: "interactive-store-item",
      tags: expect.arrayContaining(["delegated-work", "interactive_worker_session", "interactive-worker-session"])
    });
    expect(evalRecord).toMatchObject({
      kind: "interactive_worker_session_eval",
      protocol: "omega-interactive-worker-session-eval/v0",
      artifactId: evaluation.evalId,
      status: "passed",
      sessionId: "interactive_store_session",
      planId: "interactive-store-plan",
      workItemId: "interactive-store-item",
      tags: expect.arrayContaining(["delegated-work", "interactive_worker_session_eval", "interactive-worker-session-eval"])
    });

    const reloaded = new FileOmegaDelegatedWorkArtifactStore(storePath);
    await expect(reloaded.get(sessionRecord.id)).resolves.toMatchObject({ id: sessionRecord.id });
    await expect(reloaded.get(evalRecord.id)).resolves.toMatchObject({ id: evalRecord.id });
    await expect(reloaded.list({ kind: "interactive_worker_session" })).resolves.toEqual([
      expect.objectContaining({ id: sessionRecord.id })
    ]);
    await expect(reloaded.list({ kind: "interactive_worker_session_eval" })).resolves.toEqual([
      expect.objectContaining({ id: evalRecord.id })
    ]);
    await expect(reloaded.list({ protocol: "omega-interactive-worker-session-eval/v0" })).resolves.toEqual([
      expect.objectContaining({ id: evalRecord.id })
    ]);
    expect(parseOmegaDelegatedWorkArtifact(sessionRecord.artifact)).toMatchObject({
      protocol: "omega-interactive-worker-session/v0",
      receiptId: "interactive-worker-store-session"
    });
    expect(parseOmegaDelegatedWorkArtifact(evalRecord.artifact)).toMatchObject({
      protocol: "omega-interactive-worker-session-eval/v0",
      evalId: "interactive-worker-store-eval"
    });

    const changed = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-worker-store-session",
      metadata: { changed: true }
    });
    await expect(reloaded.save({ id: sessionRecord.id, artifact: changed, source: "interactive-worker-session-cli" }))
      .rejects.toThrow(/identity conflict/);
  });

  it("stores code-agent session case files as terminal assistant continuity aggregates", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-code-agent-session-store-"));
    const storePath = path.join(dir, "delegated-work.json");
    const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
    const caseFile = createOmegaCodeAgentSession({
      caseFileId: "code-agent-session-store-case",
      createdAt: "2026-06-04T10:40:00.000Z",
      updatedAt: "2026-06-04T10:42:00.000Z",
      status: "ready",
      sessionId: "omega-code-worker-continuity",
      mailboxSessionId: "omega-code-worker-continuity",
      workspaceRoot: "/workspace/omega",
      planId: "code-agent-plan",
      workItemId: "code-agent-item",
      latestInteractiveSession: {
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
      delegatedWorkRecords: [
        { id: "delegated-run-record", ref: "omega://delegated-work-artifact-records/delegated-run-record", kind: "delegated_work_session", status: "succeeded" }
      ],
      patchRecords: [
        { id: "patch-record", ref: "omega://delegated-work-artifact-records/patch-record", kind: "worker_patch_capture", status: "captured" }
      ],
      readiness: {
        hasInteractiveSession: true,
        hasEval: true,
        pendingDeliveries: 0,
        evidenceCoverageRate: 1
      },
      nextActions: ["Continue implementation", "Run session eval"],
      evidenceRefs: ["omega://agent-mailbox-sessions/omega-code-worker-continuity"],
      artifactRefs: ["file:/workspace/omega/.omega/code-worker-brief.json"]
    });
    const record = await store.save({
      id: "code-agent-session-store-record",
      artifact: caseFile,
      source: "omega-cli:code-worker-brief",
      tags: ["code-agent-session"]
    });

    expect(record).toMatchObject({
      id: "code-agent-session-store-record",
      kind: "code_agent_session",
      protocol: "omega-code-agent-session/v0",
      artifactId: "code-agent-session-store-case",
      status: "ready",
      sessionId: "omega-code-worker-continuity",
      planId: "code-agent-plan",
      workItemId: "code-agent-item",
      tags: expect.arrayContaining(["delegated-work", "code_agent_session", "code-agent-session"]),
      summary: expect.objectContaining({
        caseFileId: "code-agent-session-store-case",
        latestInteractiveSessionRecordId: "interactive-session-record",
        latestEvalRecordId: "interactive-session-eval-record",
        delegatedWorkRecords: 1,
        patchRecords: 1,
        evidenceRefs: expect.any(Number)
      })
    });

    const reloaded = new FileOmegaDelegatedWorkArtifactStore(storePath);
    await expect(reloaded.get(record.id)).resolves.toMatchObject({ id: record.id });
    await expect(reloaded.list({ kind: "code_agent_session" })).resolves.toEqual([
      expect.objectContaining({ id: record.id })
    ]);
    await expect(reloaded.list({ sessionId: "omega-code-worker-continuity" })).resolves.toEqual([
      expect.objectContaining({ id: record.id })
    ]);
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-code-agent-session/v0",
      caseFileId: "code-agent-session-store-case"
    });

    const changed = createOmegaCodeAgentSession({
      ...caseFile,
      status: "needs_eval",
      sessionId: caseFile.sessionId
    });
    await expect(reloaded.save({ id: record.id, artifact: changed, source: "omega-cli:code-worker-brief" }))
      .rejects.toThrow(/identity conflict/);
  });

  it("stores code-worker REPL sessions as queryable terminal continuity evidence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-code-worker-repl-session-store-"));
    const storePath = path.join(dir, "delegated-work.json");
    const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
    const session = createOmegaCodeWorkerReplSession({
      replSessionId: "code-worker-repl-session-store",
      createdAt: "2026-06-04T11:10:00.000Z",
      status: "succeeded",
      baseDir: "/workspace/omega",
      sessionId: "omega-code-worker-continuity",
      out: "/workspace/omega/.omega/code-worker-repl-session.json",
      turns: [
        { kind: "task", turnIndex: 0, exitCode: 0, mailboxSessionId: "omega-code-worker-continuity" },
        { kind: "command", turnIndex: 1, command: "proof", exitCode: 0 }
      ],
      failedTurns: 0,
      stoppedReason: "operator_exit",
      artifactRefs: ["file:/workspace/omega/.omega/code-worker-repl-session.json"],
      evidenceRefs: ["omega://agent-mailbox-sessions/omega-code-worker-continuity"],
      metadata: {
        planId: "code-worker-plan",
        workItemId: "repl-continuity"
      }
    });
    const record = await store.save({
      id: "code-worker-repl-session-store-record",
      artifact: session,
      source: "omega-cli:code-worker-repl",
      tags: ["terminal-continuity"]
    });

    expect(record).toMatchObject({
      id: "code-worker-repl-session-store-record",
      kind: "code_worker_repl_session",
      protocol: "omega-code-worker-repl-session/v0",
      artifactId: "code-worker-repl-session-store",
      status: "succeeded",
      sessionId: "omega-code-worker-continuity",
      planId: "code-worker-plan",
      workItemId: "repl-continuity",
      tags: expect.arrayContaining(["delegated-work", "code_worker_repl_session", "terminal-continuity"]),
      summary: expect.objectContaining({
        replSessionId: "code-worker-repl-session-store",
        turnsProcessed: 2,
        failedTurns: 0,
        stoppedReason: "operator_exit",
        evidenceRefs: 1
      })
    });

    const reloaded = new FileOmegaDelegatedWorkArtifactStore(storePath);
    await expect(reloaded.list({ kind: "code_worker_repl_session" })).resolves.toEqual([
      expect.objectContaining({ id: record.id })
    ]);
    await expect(reloaded.list({ sessionId: "omega-code-worker-continuity" })).resolves.toEqual([
      expect.objectContaining({ id: record.id })
    ]);
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-code-worker-repl-session/v0",
      replSessionId: "code-worker-repl-session-store"
    });
    expect(agentReleaseDelegatedWorkArtifactRecordToEvidence(record)).toMatchObject({
      kind: "delegated_work_artifact",
      status: "passed",
      passed: true,
      metadata: expect.objectContaining({
        artifactKind: "code_worker_repl_session",
        recordKind: "code_worker_repl_session",
        turnsProcessed: 2
      })
    });
  });

  it("stores code-worker prototype proofs as release-ready continuity evidence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-code-worker-proof-store-"));
    const storePath = path.join(dir, "delegated-work.json");
    const store = new FileOmegaDelegatedWorkArtifactStore(storePath);
    const proof = createOmegaCodeWorkerPrototypeProof({
      proofId: "code-worker-proof-store",
      generatedAt: "2026-06-04T11:20:00.000Z",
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
      artifactRefs: ["file:/workspace/omega/.omega/code-worker-proof.json"]
    });
    const record = await store.save({
      id: "code-worker-proof-store-record",
      artifact: proof,
      source: "omega-cli:code-worker-proof",
      tags: ["code-worker-proof"]
    });

    expect(record).toMatchObject({
      id: "code-worker-proof-store-record",
      kind: "code_worker_prototype_proof",
      protocol: "omega-code-worker-prototype-proof/v0",
      artifactId: "code-worker-proof-store",
      status: "passed",
      sessionId: "omega-code-worker-continuity",
      tags: expect.arrayContaining([
        "delegated-work",
        "code_worker_prototype_proof",
        "omega-code-worker-prototype-proof/v0",
        "passed",
        "code-worker-proof"
      ]),
      summary: expect.objectContaining({
        proofId: "code-worker-proof-store",
        passed: true,
        readinessStatus: "ready",
        latestInteractiveSessionRecordId: "interactive-session-record",
        latestEvalRecordId: "interactive-session-eval-record"
      })
    });

    const reloaded = new FileOmegaDelegatedWorkArtifactStore(storePath);
    await expect(reloaded.list({ kind: "code_worker_prototype_proof" })).resolves.toEqual([
      expect.objectContaining({ id: record.id })
    ]);
    await expect(reloaded.list({ protocol: "omega-code-worker-prototype-proof/v0" })).resolves.toEqual([
      expect.objectContaining({ id: record.id })
    ]);
    await expect(reloaded.list({ sessionId: "omega-code-worker-continuity" })).resolves.toEqual([
      expect.objectContaining({ id: record.id })
    ]);
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-code-worker-prototype-proof/v0",
      proofId: "code-worker-proof-store"
    });
  });

  it("stores delegated-work team optimization profiles with plan and session filters", () => {
    const receipt = createOmegaDelegatedWorkDispatchRunReceipt({
      receiptId: "dispatch-run-store-optimization-source",
      createdAt: "2026-06-01T10:36:00.000Z",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      dispatchPlanRecordId: "dispatch-store-record",
      dispatchPlanRecordRef: "omega://delegated-work-artifact-records/dispatch-store-record",
      deliveryIds: ["delivery-dispatch-store-worker"],
      delegatedWorkRecordIds: ["dispatch-store-worker-record"],
      dispatched: 1,
      processed: 1,
      acknowledged: 1,
      pending: 0,
      workers: [
        {
          workerId: "subagent:store-worker",
          deliveryIds: ["delivery-dispatch-store-worker"],
          delegatedWorkRecordIds: ["dispatch-store-worker-record"],
          exitCode: 0
        }
      ]
    });
    const evaluation = evaluateOmegaDelegatedWorkDispatchRunReceipt(receipt, {
      evalId: "dispatch-run-store-optimization-eval",
      evaluatedAt: "2026-06-01T10:37:00.000Z",
      dispatchRunRecordId: "dispatch-run-store-optimization-record",
      dispatchRunRecordRef: "omega://delegated-work-artifact-records/dispatch-run-store-optimization-record"
    });
    const profile = createOmegaDelegatedWorkTeamOptimizationProfile({
      profileId: "dispatch-run-store-team-optimization",
      createdAt: "2026-06-01T10:38:00.000Z",
      evals: [evaluation]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: profile,
      source: "dispatch-run-optimize-cli",
      tags: ["dispatch-run-optimize"]
    });

    expect(record).toMatchObject({
      protocol: "omega-delegated-work-team-optimization/v0",
      kind: "team_optimization_profile",
      status: "ready",
      artifactId: "dispatch-run-store-team-optimization",
      planId: "dispatch-store-plan",
      sessionId: "dispatch_store_plan",
      tags: expect.arrayContaining(["delegated-work", "team_optimization_profile", "dispatch-run-optimize"])
    });
    expect(record.summary).toMatchObject({
      runs: 1,
      passed: 1,
      averageScore: 1,
      recommendations: 1
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-delegated-work-team-optimization/v0",
      profileId: "dispatch-run-store-team-optimization"
    });
  });

  it("stores interactive worker responder-policy optimization profiles", async () => {
    const snapshot = await createStoreInteractiveWorkerMailboxSnapshot();
    const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-worker-store-responder-session"
    });
    const evaluation = evaluateOmegaInteractiveWorkerSession(session, {
      evalId: "interactive-worker-store-responder-eval",
      evaluatedAt: "2026-06-01T10:39:00.000Z",
      interactiveSessionRecordId: "interactive-worker-store-responder-session-record",
      interactiveSessionRecordRef: "omega://delegated-work-artifact-records/interactive-worker-store-responder-session-record"
    });
    const profile = createOmegaInteractiveWorkerResponderPolicyOptimizationProfile({
      profileId: "interactive-worker-store-responder-optimization",
      createdAt: "2026-06-01T10:40:00.000Z",
      evals: [evaluation]
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      artifact: profile,
      source: "interactive-worker-responder-policy-optimize-cli",
      tags: ["responder-policy-optimize"]
    });

    expect(record).toMatchObject({
      protocol: "omega-interactive-worker-responder-policy-optimization/v0",
      kind: "responder_policy_optimization_profile",
      status: "ready",
      artifactId: "interactive-worker-store-responder-optimization",
      planId: "interactive-store-plan",
      sessionId: "interactive_store_session",
      tags: expect.arrayContaining(["delegated-work", "responder_policy_optimization_profile", "responder-policy-optimize"])
    });
    expect(record.summary).toMatchObject({
      sessions: 1,
      passed: 1,
      policies: 1,
      averageResponderPolicyCoverageRate: 1
    });
    expect(parseOmegaDelegatedWorkArtifact(record.artifact)).toMatchObject({
      protocol: "omega-interactive-worker-responder-policy-optimization/v0",
      profileId: "interactive-worker-store-responder-optimization"
    });
  });
});

async function createStoreInteractiveWorkerMailboxSnapshot() {
  const store = new InMemoryAgentMailboxStore();
  await store.saveSession({
    id: "interactive_store_session",
    objective: "Persist interactive worker-session evidence.",
    createdAt: "2026-06-01T10:35:10.000Z",
    updatedAt: "2026-06-01T10:35:10.000Z",
    participants: [
      {
        endpoint: { id: "agent:main", kind: "agent", agentId: "main" },
        role: "main",
        required: true
      },
      {
        endpoint: { id: "subagent:store-worker", kind: "subagent", agentId: "store-worker" },
        role: "worker",
        required: true
      }
    ],
    metadata: {
      planId: "interactive-store-plan",
      workItemId: "interactive-store-item"
    }
  });
  await appendStoreInteractiveDelivery(store, "interactive-store-delegation", 1, "agent:main", "subagent:store-worker", "delegation", "delegation", "artifact:store-input");
  await appendStoreInteractiveDelivery(store, "interactive-store-progress", 2, "subagent:store-worker", "agent:main", "status", "progress");
  await appendStoreInteractiveDelivery(store, "interactive-store-question", 3, "subagent:store-worker", "agent:main", "request", "question");
  await appendStoreInteractiveDelivery(store, "interactive-store-answer", 4, "agent:main", "subagent:store-worker", "response", "answer", "artifact:store-responder-policy", {
    workerControlResponderProtocol: "omega-worker-control-responder-profile/v0",
    workerControlResponderId: "profile:store-supervisor",
    workerControlResponderFile: "store-responder-profile.json",
    workerControlAnswerCommandSource: "profile",
    workerControlAnswerSource: "command",
    workerControlProtocol: "omega-worker-control-channel/v0"
  });
  await appendStoreInteractiveDelivery(store, "interactive-store-result", 5, "subagent:store-worker", "agent:main", "response", "result", "artifact:store-result");
  return store.snapshot("interactive_store_session");
}

async function appendStoreInteractiveDelivery(
  store: InMemoryAgentMailboxStore,
  id: string,
  sequence: number,
  from: string,
  to: string,
  intent: "delegation" | "status" | "request" | "response",
  kind: string,
  artifactRef?: string,
  metadata?: Record<string, string>
): Promise<void> {
  const delivery = await store.appendDelivery({
    id,
    sessionId: "interactive_store_session",
    sequence,
    threadId: "thread:interactive-store",
    message: {
      id: `msg-${id}`,
      from: { id: from, kind: from.startsWith("subagent:") ? "subagent" : "agent" },
      to: { id: to, kind: to.startsWith("subagent:") ? "subagent" : "agent" },
      intent,
      content: `${kind} turn`,
      artifactRefs: artifactRef !== undefined ? [artifactRef] : [],
      timestamp: `2026-06-01T10:35:1${sequence}.000Z`,
      metadata: { workerTurnKind: kind, ...(metadata ?? {}) }
    },
    requiresAck: true,
    evidenceRefs: [`proof:${id}`]
  });
  await store.acknowledgeDelivery(delivery.id, {
    by: { id: to, kind: to.startsWith("subagent:") ? "subagent" : "agent" },
    status: "handled",
    evidenceRefs: [`proof:ack:${id}`]
  });
}

function delegatedWorkArtifacts() {
  const integrator = createAgentEndpoint({ id: "agent:integrator", kind: "agent", agentId: "integrator" });
  const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
  const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer" });
  const plan = createAgentOrchestrationPlan({
    planId: "orchestration-delegated-work-store",
    objective: "Persist delegated work evidence.",
    createdAt: "2026-06-01T10:00:00.000Z",
    initiator: integrator,
    participants: [
      { endpoint: integrator, role: "integrator", required: true },
      { endpoint: worker, role: "owner", required: true },
      { endpoint: reviewer, role: "reviewer", required: true }
    ],
    workItems: [
      {
        id: "core-protocol",
        title: "Core protocol store",
        objective: "Persist delegated work records.",
        ownerId: "agent:worker",
        reviewerId: "agent:reviewer",
        contextRefs: ["context:delegated-work"],
        expectedEvidence: ["proof:delegated-work-store"]
      }
    ]
  });
  const lease = createOmegaWorktreeLease({
    createdAt: "2026-06-01T10:01:00.000Z",
    owner: worker,
    reviewer,
    mergeOwner: integrator,
    paths: ["packages/core/src/delegated-work-store.ts"],
    rollbackRef: "rollback:delegated-work-store"
  });
  const session = createDelegatedWorkSession({
    sessionId: "delegated-work-store-session",
    createdAt: "2026-06-01T10:02:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    status: "succeeded",
    plan,
    workItemId: "core-protocol",
    worktreeLeases: [lease],
    artifactRefs: ["artifact:delegated-work-store"],
    proofReceiptRefs: ["proof:delegated-work-store"],
    evidenceRefs: ["proof:delegated-work-store"]
  });
  const review = createOmegaCodeReviewReceipt({
    reviewedAt: "2026-06-01T10:06:00.000Z",
    session,
    reviewer,
    commands: [{ cmd: "pnpm --filter @omega/core exec vitest run src/delegated-work-store.test.ts", exitCode: 0 }]
  });
  const merge = createOmegaMergeReconciliationReceipt({
    reconciledAt: "2026-06-01T10:07:00.000Z",
    integrator,
    sessions: [session],
    reviews: [review],
    acceptedArtifactRefs: ["artifact:delegated-work-store"],
    proofReceiptRefs: ["proof:delegated-work-store"],
    rollbackRefs: ["rollback:delegated-work-store"]
  });
  const rest = createOmegaRestCycleConsolidation({
    consolidatedAt: "2026-06-01T10:08:00.000Z",
    sessions: [session],
    reviews: [review],
    merges: [merge],
    archivedTranscriptRefs: ["archive:delegated-work-store"],
    learningArtifactRefs: ["learning:delegated-work-store"],
    memoryRefs: ["memory:delegated-work-store"]
  });
  return { plan, lease, session, review, merge, rest };
}
