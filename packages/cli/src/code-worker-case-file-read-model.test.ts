import { describe, expect, it } from "vitest";
import {
  type AgentMailboxSnapshot,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import {
  codeWorkerCaseFileRefsFromRecords,
  codeWorkerContinuityEvidenceRefs,
  codeWorkerInteractiveSessionRecordSummary,
  codeWorkerLatestEvalBrief,
  codeWorkerLatestEvalRef,
  codeWorkerLatestInteractiveSessionBrief,
  codeWorkerLatestInteractiveSessionRef,
  codeWorkerLatestReplSessionBrief,
  codeWorkerLatestReplSessionRef,
  codeWorkerMailboxSnapshotBrief,
  delegatedWorkArtifactRecordRef
} from "./code-worker-case-file-read-model.js";

describe("code-worker case-file read model", () => {
  it("projects delegated-work records and interactive session summaries", () => {
    const session = interactiveSession();
    const record = delegatedRecord({
      id: "interactive-record",
      kind: "interactive_worker_session",
      status: "ready",
      artifact: session
    });

    expect(delegatedWorkArtifactRecordRef(record)).toBe("omega://delegated-work-artifact-records/interactive-record");
    expect(codeWorkerCaseFileRefsFromRecords([record])).toEqual([
      expect.objectContaining({
        id: "interactive-record",
        ref: "omega://delegated-work-artifact-records/interactive-record",
        kind: "interactive_worker_session",
        status: "ready"
      })
    ]);
    expect(codeWorkerInteractiveSessionRecordSummary(record)).toMatchObject({
      recordId: "interactive-record",
      receiptId: "receipt-1",
      sessionId: "session-1",
      workerQuestions: 1,
      unresolvedWorkerAsks: 0,
      evidenceCoverageRate: 1
    });
  });

  it("projects latest session brief and case-file ref with bounded recent turns", () => {
    const session = interactiveSession();
    const record = delegatedRecord({
      id: "interactive-record",
      kind: "interactive_worker_session",
      status: "ready",
      artifact: session
    });
    const brief = codeWorkerLatestInteractiveSessionBrief({
      record,
      session,
      recentTurnsLimit: 1
    });
    const ref = codeWorkerLatestInteractiveSessionRef({ record, session });

    expect(brief).toMatchObject({
      recordId: "interactive-record",
      recordRef: "omega://delegated-work-artifact-records/interactive-record",
      recentTurns: [
        expect.objectContaining({
          id: "turn-2",
          contentSummary: expect.stringContaining("[omega truncated")
        })
      ]
    });
    expect(ref).toMatchObject({
      id: "interactive-record",
      ref: "omega://delegated-work-artifact-records/interactive-record",
      kind: "interactive_worker_session",
      status: "ready",
      summary: expect.objectContaining({
        artifactId: "interactive-record-artifact",
        receiptId: "receipt-1"
      })
    });
  });

  it("projects eval and repl records for brief and case-file refs", () => {
    const evalArtifact = interactiveEval();
    const evalRecord = delegatedRecord({
      id: "eval-record",
      kind: "interactive_worker_session_eval",
      status: "passed",
      artifact: evalArtifact
    });
    const replRecord = delegatedRecord({
      id: "repl-record",
      kind: "code_worker_repl_session",
      status: "ready",
      summary: { turnsProcessed: 3 },
      artifact: {
        turnsProcessed: 3,
        failedTurns: 0,
        stoppedReason: "exit",
        out: ".omega/repl.json"
      }
    });

    expect(codeWorkerLatestEvalBrief({ record: evalRecord, evalArtifact })).toMatchObject({
      recordId: "eval-record",
      summary: expect.objectContaining({
        status: "passed",
        evalId: "eval-1"
      }),
      findings: [
        expect.objectContaining({
          id: "finding-1",
          severity: "info"
        })
      ]
    });
    expect(codeWorkerLatestEvalRef({ record: evalRecord, evalArtifact })).toMatchObject({
      id: "eval-record",
      status: "passed",
      summary: expect.objectContaining({ artifactId: "eval-record-artifact" })
    });
    expect(codeWorkerLatestReplSessionBrief(replRecord)).toMatchObject({
      recordId: "repl-record",
      turnsProcessed: 3,
      failedTurns: 0,
      stoppedReason: "exit",
      out: ".omega/repl.json"
    });
    expect(codeWorkerLatestReplSessionRef(replRecord)).toMatchObject({
      id: "repl-record",
      ref: "omega://delegated-work-artifact-records/repl-record",
      summary: expect.objectContaining({
        artifactId: "repl-record-artifact",
        turnsProcessed: 3
      })
    });
  });

  it("projects mailbox snapshots and continuity evidence refs", () => {
    const session = interactiveSession();
    const record = delegatedRecord({
      id: "interactive-record",
      kind: "interactive_worker_session",
      status: "ready",
      artifact: session
    });
    const evalArtifact = interactiveEval();
    const evalRecord = delegatedRecord({
      id: "eval-record",
      kind: "interactive_worker_session_eval",
      status: "passed",
      artifact: evalArtifact
    });
    const mailbox = mailboxSnapshot();

    expect(codeWorkerMailboxSnapshotBrief(mailbox, 1)).toMatchObject({
      found: true,
      session: expect.objectContaining({ id: "session-1" }),
      summary: expect.objectContaining({ deliveryCount: 2 }),
      recentDeliveries: [
        expect.objectContaining({ id: "delivery-2" })
      ]
    });
    expect(codeWorkerMailboxSnapshotBrief(undefined, 1)).toEqual({ found: false });
    expect(codeWorkerContinuityEvidenceRefs({
      latestRecord: record,
      latestSession: session,
      latestEvalRecord: evalRecord,
      latestEval: evalArtifact,
      mailbox,
      recentDeliveriesLimit: 1,
      extraRefs: ["omega://extra/ref", "omega://extra/ref"]
    })).toEqual([
      "omega://delegated-work-artifact-records/interactive-record",
      "omega://evidence/session",
      "omega://delegated-work-artifact-records/eval-record",
      "omega://evidence/eval",
      "omega://agent-mailbox-sessions/session-1",
      "omega://agent-mailbox-deliveries/delivery-2",
      "omega://extra/ref"
    ]);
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
    objective: "Implement the next code-worker slice.",
    supervisor: { id: "supervisor", kind: "agent", agentId: "supervisor" },
    workers: [{ id: "worker", kind: "agent", agentId: "worker" }],
    reviewers: [],
    turns: [
      interactiveTurn("turn-1", 1, "worker started"),
      interactiveTurn("turn-2", 2, `${"x".repeat(520)}`)
    ],
    responderPolicies: [],
    metrics: {
      turns: 2,
      supervisorToWorkerTurns: 1,
      workerToSupervisorTurns: 1,
      workerToWorkerTurns: 0,
      externalTurns: 0,
      workerProgressEvents: 1,
      workerQuestions: 1,
      supervisorResponses: 1,
      workerResults: 1,
      acknowledgedTurns: 2,
      pendingTurns: 0,
      blockedTurns: 0,
      failedTurns: 0,
      evidenceBearingTurns: 2,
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
      artifactCoverageRate: 0.5,
      responderPolicyCoverageRate: 0,
      responderPolicyEvidenceCoverageRate: 0
    },
    evidenceRefs: ["omega://evidence/session"],
    artifactRefs: ["omega://artifact/session"],
    summary: "Ready interactive session."
  } as unknown as OmegaInteractiveWorkerSession;
}

function interactiveTurn(id: string, sequence: number, contentSummary: string): OmegaInteractiveWorkerSession["turns"][number] {
  return {
    id,
    deliveryId: `delivery-${sequence}`,
    sequence,
    at: "2026-06-05T00:00:00.000Z",
    direction: sequence === 1 ? "supervisor_to_worker" : "worker_to_supervisor",
    kind: sequence === 1 ? "delegation" : "question",
    intent: "request",
    status: "acknowledged",
    acknowledgementStatus: "acknowledged",
    requiresAck: true,
    taskId: "task-1",
    contentSummary,
    evidenceRefs: [`omega://evidence/${id}`],
    artifactRefs: []
  } as unknown as OmegaInteractiveWorkerSession["turns"][number];
}

function interactiveEval(): OmegaInteractiveWorkerSessionEval {
  return {
    protocol: "omega-interactive-worker-session-eval/v0",
    evalId: "eval-1",
    fingerprint: "eval-fingerprint",
    evaluatedAt: "2026-06-05T00:02:00.000Z",
    status: "passed",
    score: 1,
    receiptId: "receipt-1",
    sessionId: "session-1",
    metrics: {
      ...interactiveSession().metrics,
      score: 1
    },
    responderPolicies: [],
    findings: [
      {
        id: "finding-1",
        severity: "info",
        metric: "coverage",
        summary: "Evidence is present.",
        evidenceRefs: ["omega://evidence/eval"]
      }
    ],
    evidenceRefs: ["omega://evidence/eval"],
    summary: "Passed."
  } as unknown as OmegaInteractiveWorkerSessionEval;
}

function mailboxSnapshot(): AgentMailboxSnapshot {
  return {
    protocol: "omega-agent-mailbox-snapshot/v0",
    id: "snapshot-1",
    generatedAt: "2026-06-05T00:03:00.000Z",
    session: {
      protocol: "omega-agent-mailbox-session/v0",
      id: "session-1",
      fingerprint: "mailbox-session-fingerprint",
      status: "open",
      objective: "Coordinate code-worker work.",
      createdAt: "2026-06-05T00:00:00.000Z",
      updatedAt: "2026-06-05T00:03:00.000Z",
      participants: [],
      evidenceRefs: []
    },
    summary: {
      id: "session-1",
      status: "open",
      objective: "Coordinate code-worker work.",
      participantCount: 0,
      roles: [],
      deliveryCount: 2,
      pendingCount: 0,
      claimedCount: 0,
      blockedCount: 0,
      failedCount: 0,
      acknowledgedCount: 2,
      lastSequence: 2,
      updatedAt: "2026-06-05T00:03:00.000Z"
    },
    deliveries: [
      mailboxDelivery("delivery-1", 1),
      mailboxDelivery("delivery-2", 2)
    ]
  } as unknown as AgentMailboxSnapshot;
}

function mailboxDelivery(id: string, sequence: number): unknown {
  return {
    protocol: "omega-agent-mailbox-delivery/v0",
    id,
    fingerprint: `${id}-fingerprint`,
    sessionId: "session-1",
    sequence,
    status: "acknowledged",
    message: {
      id: `${id}-message`,
      protocol: "omega-agent-message/v0",
      from: { id: "supervisor", kind: "agent", agentId: "supervisor" },
      to: { id: "worker", kind: "agent", agentId: "worker" },
      intent: "request",
      content: "Do the work.",
      createdAt: "2026-06-05T00:00:00.000Z"
    },
    createdAt: "2026-06-05T00:00:00.000Z",
    updatedAt: "2026-06-05T00:00:00.000Z",
    requiresAck: true,
    attempts: 0,
    evidenceRefs: []
  };
}
