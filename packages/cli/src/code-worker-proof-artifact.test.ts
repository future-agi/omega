import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AgentMailboxSnapshot,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import {
  createCodeWorkerProofArtifactPacket,
  type CodeWorkerProofArtifactRequirements
} from "./code-worker-proof-artifact.js";
import { type CodeWorkerPatchIntegrationProof } from "./code-worker-patch-integration-proof.js";

describe("code-worker proof artifact packet", () => {
  it("builds local proof artifacts with readiness, continuity refs, and artifact refs", () => {
    const latestSession = interactiveSession();
    const latestEval = interactiveEval("passed");
    const packet = createCodeWorkerProofArtifactPacket({
      generatedAt: "2026-06-05T00:00:00.000Z",
      baseDir: "/workspace",
      storePath: ".omega/delegated-work.json",
      mailboxStorePath: ".omega/agent-mailboxes.json",
      sessionId: "session-1",
      latestRecord: delegatedRecord({
        id: "session-record",
        kind: "interactive_worker_session",
        status: "ready",
        artifact: latestSession
      }),
      latestSession,
      latestEvalRecord: delegatedRecord({
        id: "eval-record",
        kind: "interactive_worker_session_eval",
        status: "passed",
        artifact: latestEval
      }),
      latestEval,
      latestReplSessionRecord: delegatedRecord({
        id: "repl-record",
        kind: "code_worker_repl_session",
        status: "ready",
        summary: { turnsProcessed: 3 },
        artifact: { turnsProcessed: 3, failedTurns: 0 }
      }),
      mailbox: mailboxSnapshot({ pendingCount: 0 }),
      patchIntegration: patchIntegrationProof({
        status: "passed",
        passed: true,
        evidenceRefs: ["omega://patch-integration/review"]
      }),
      requirements: requirements({
        requireReplSession: true,
        requirePatchIntegration: true,
        requirePatchLifecycle: true
      }),
      proofOut: ".omega/code-worker-proof.json",
      proofReleaseEvidenceOut: ".omega/code-worker-proof-release-evidence.json",
      next: { continueCommand: "omega code-worker continue --task ..." }
    });

    expect(packet).toMatchObject({
      readinessStatus: "ready",
      proofStatus: "passed",
      blockers: []
    });
    expect(packet.evidenceRefs).toEqual([
      "omega://delegated-work-artifact-records/session-record",
      "omega://evidence/session",
      "omega://delegated-work-artifact-records/eval-record",
      "omega://evidence/eval",
      "omega://delegated-work-artifact-records/repl-record",
      "omega://agent-mailbox-sessions/session-1",
      "omega://patch-integration/review"
    ]);
    expect(packet.proofJson).toMatchObject({
      protocol: "omega-code-worker-prototype-proof/v0",
      action: "code-worker.proof",
      generatedAt: "2026-06-05T00:00:00.000Z",
      status: "passed",
      passed: true,
      readinessStatus: "ready",
      baseDir: "/workspace",
      storePath: ".omega/delegated-work.json",
      mailboxStorePath: ".omega/agent-mailboxes.json",
      sessionId: "session-1",
      gates: expect.objectContaining({
        hasInteractiveSession: true,
        hasEval: true,
        hasReplSession: true,
        replSessionRequired: true,
        patchIntegrationRequired: true,
        patchIntegrationStatus: "passed",
        patchLifecycleRequired: true
      }),
      latestSession: expect.objectContaining({
        id: "session-record",
        ref: "omega://delegated-work-artifact-records/session-record",
        status: "ready"
      }),
      latestEval: expect.objectContaining({
        id: "eval-record",
        ref: "omega://delegated-work-artifact-records/eval-record",
        status: "passed"
      }),
      latestReplSession: expect.objectContaining({
        id: "repl-record",
        ref: "omega://delegated-work-artifact-records/repl-record",
        status: "ready"
      }),
      mailbox: {
        found: true,
        summary: expect.objectContaining({ pendingCount: 0 })
      },
      next: { continueCommand: "omega code-worker continue --task ..." },
      metadata: expect.objectContaining({
        source: "omega-cli",
        surface: "code-worker-proof",
        noUiPrototype: true,
        transport: "file",
        requireReplSession: true,
        requirePatchIntegration: true,
        requirePatchLifecycle: true
      })
    });
    expect(packet.proofJson.artifactRefs).toEqual([
      `file:${path.resolve(".omega/code-worker-proof.json")}`,
      `file:${path.resolve(".omega/code-worker-proof-release-evidence.json")}`
    ]);
  });

  it("builds hosted blocked proof artifacts with server evidence stores", () => {
    const packet = createCodeWorkerProofArtifactPacket({
      generatedAt: "2026-06-05T00:00:00.000Z",
      baseDir: "/workspace",
      storePath: "ignored-local-store.json",
      mailboxStorePath: "ignored-mailbox-store.json",
      sessionId: "hosted-session",
      serverUrl: "http://omega.server",
      patchIntegration: patchIntegrationProof({ status: "not_required", passed: true }),
      requirements: requirements({ requireReplSession: true }),
      next: {}
    });

    expect(packet.proofStatus).toBe("blocked");
    expect(packet.blockers).toEqual([
      "No interactive code-worker session exists yet.",
      "No saved code-worker REPL session evidence exists."
    ]);
    expect(packet.proofJson).toMatchObject({
      status: "blocked",
      readinessStatus: "not_started",
      storePath: "http://omega.server/delegated-work-artifacts",
      mailboxStorePath: "http://omega.server/agent-mailboxes",
      mailbox: { found: false },
      metadata: expect.objectContaining({
        transport: "server",
        serverUrl: "http://omega.server",
        requireReplSession: true
      })
    });
  });
});

function delegatedRecord(input: {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly artifact: unknown;
  readonly summary?: Record<string, unknown>;
}): OmegaDelegatedWorkArtifactRecord {
  return {
    id: input.id,
    artifactId: `${input.id}-artifact`,
    protocol: "omega-test-artifact/v0",
    kind: input.kind,
    status: input.status,
    createdAt: "2026-06-05T00:00:00.000Z",
    artifactCreatedAt: "2026-06-05T00:00:00.000Z",
    fingerprint: `${input.id}-fingerprint`,
    tags: [],
    summary: input.summary ?? {},
    artifact: input.artifact
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}

function interactiveSession(): OmegaInteractiveWorkerSession {
  return {
    protocol: "omega-interactive-worker-session/v0",
    receiptId: "receipt-1",
    fingerprint: "session-fingerprint",
    createdAt: "2026-06-05T00:00:00.000Z",
    capturedAt: "2026-06-05T00:01:00.000Z",
    status: "ready",
    sessionId: "session-1",
    mailboxSessionId: "session-1",
    objective: "Implement code-worker proof artifacts.",
    supervisor: { id: "supervisor", kind: "agent", agentId: "supervisor" },
    workers: [{ id: "worker", kind: "agent", agentId: "worker" }],
    reviewers: [],
    turns: [],
    responderPolicies: [],
    metrics: {
      turns: 1,
      supervisorToWorkerTurns: 1,
      workerToSupervisorTurns: 1,
      workerToWorkerTurns: 0,
      externalTurns: 0,
      workerProgressEvents: 1,
      workerQuestions: 0,
      supervisorResponses: 1,
      workerResults: 1,
      acknowledgedTurns: 1,
      pendingTurns: 0,
      blockedTurns: 0,
      failedTurns: 0,
      evidenceBearingTurns: 1,
      artifactBearingTurns: 1,
      responderPolicyAnswers: 0,
      responderPolicyEvidenceBearingAnswers: 0,
      responderPolicyArtifactBearingAnswers: 0,
      uniqueResponderPolicies: 0,
      unresolvedWorkerAsks: 0,
      bidirectional: true,
      acknowledgementRate: 1,
      responseCoverageRate: 1,
      evidenceCoverageRate: 1,
      artifactCoverageRate: 1,
      responderPolicyCoverageRate: 0,
      responderPolicyEvidenceCoverageRate: 0
    },
    evidenceRefs: ["omega://evidence/session"],
    artifactRefs: ["omega://artifact/session"],
    summary: "Ready interactive session."
  } as unknown as OmegaInteractiveWorkerSession;
}

function interactiveEval(status: OmegaInteractiveWorkerSessionEval["status"]): OmegaInteractiveWorkerSessionEval {
  return {
    protocol: "omega-interactive-worker-session-eval/v0",
    evalId: "eval-1",
    fingerprint: "eval-fingerprint",
    evaluatedAt: "2026-06-05T00:02:00.000Z",
    status,
    score: status === "passed" ? 1 : 0.5,
    receiptId: "receipt-1",
    sessionId: "session-1",
    metrics: {
      ...interactiveSession().metrics,
      score: status === "passed" ? 1 : 0.5
    },
    responderPolicies: [],
    findings: [],
    evidenceRefs: ["omega://evidence/eval"],
    summary: "Evaluated."
  } as unknown as OmegaInteractiveWorkerSessionEval;
}

function mailboxSnapshot(input: {
  readonly pendingCount: number;
}): AgentMailboxSnapshot {
  return {
    protocol: "omega-agent-mailbox-snapshot/v0",
    id: "snapshot-1",
    generatedAt: "2026-06-05T00:03:00.000Z",
    session: {
      protocol: "omega-agent-mailbox-session/v0",
      id: "session-1",
      fingerprint: "mailbox-session-fingerprint",
      status: "open",
      objective: "Coordinate code-worker proof artifacts.",
      createdAt: "2026-06-05T00:00:00.000Z",
      updatedAt: "2026-06-05T00:03:00.000Z",
      participants: [],
      evidenceRefs: []
    },
    summary: {
      id: "session-1",
      status: "open",
      objective: "Coordinate code-worker proof artifacts.",
      participantCount: 0,
      roles: [],
      deliveryCount: input.pendingCount,
      pendingCount: input.pendingCount,
      claimedCount: 0,
      blockedCount: 0,
      failedCount: 0,
      acknowledgedCount: 0,
      lastSequence: input.pendingCount,
      updatedAt: "2026-06-05T00:03:00.000Z"
    },
    deliveries: []
  } as unknown as AgentMailboxSnapshot;
}

function patchIntegrationProof(input: {
  readonly status: CodeWorkerPatchIntegrationProof["status"];
  readonly passed: boolean;
  readonly evidenceRefs?: readonly string[];
}): CodeWorkerPatchIntegrationProof {
  return {
    required: input.status !== "not_required",
    lifecycleRequired: false,
    status: input.status,
    passed: input.passed,
    patchCaptures: input.status === "passed" ? 1 : 0,
    capturedPatchRecordRefs: [],
    patchPolicyEvals: input.status === "passed" ? 1 : 0,
    patchPolicyRecordRefs: [],
    patchPolicyPassed: input.status === "passed",
    codeReviewReceipts: input.status === "passed" ? 1 : 0,
    codeReviewRecordRefs: [],
    reviewApproved: input.status === "passed",
    mergeReceipts: input.status === "passed" ? 1 : 0,
    mergeRecordRefs: [],
    mergeAcceptedPatch: input.status === "passed",
    restCycleConsolidations: input.status === "passed" ? 1 : 0,
    restCycleReady: input.status === "passed",
    patchReleaseGates: input.status === "passed" ? 1 : 0,
    patchReleaseGateConsolidated: input.status === "passed",
    restCycleRecordRefs: [],
    patchReleaseGateRecordRefs: [],
    evidenceRefs: input.evidenceRefs ?? [],
    blockers: []
  };
}

function requirements(overrides: Partial<CodeWorkerProofArtifactRequirements> = {}): CodeWorkerProofArtifactRequirements {
  return {
    requireNoUiPrototypeReady: false,
    requireReplSession: false,
    requirePatchIntegration: false,
    requirePatchLifecycle: false,
    requireBenchmarkReady: false,
    requireBenchmarkLeaderboardReady: false,
    requireRealtimeSpeech: false,
    requireSpeechProviderConformanceReady: false,
    requireAgentOrchestrationReady: false,
    requireDispatchRunEvalReady: false,
    requireWorkerSupervisorPoolEvalReady: false,
    requireWorkerRecoveryExecutionReady: false,
    ...overrides
  };
}
