import { describe, expect, it } from "vitest";
import {
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  createAgentMailboxSnapshot,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  evaluateOmegaInteractiveWorkerSession,
  type AgentMailboxDelivery,
  type AgentReference,
  type OmegaInteractiveWorkerSession
} from "@omega/core";
import {
  codeWorkerSupervisorAnswerDeliveryPacket,
  codeWorkerSupervisorAnswerJsonResponse,
  codeWorkerSupervisorAnswerTextResponse
} from "./code-worker-supervisor-answer-response.js";

describe("code-worker supervisor-answer response", () => {
  it("builds acknowledged supervisor-answer deliveries with worker-control metadata", () => {
    const { snapshot, preAnswerSession } = unansweredSession();
    const unresolvedAsk = preAnswerSession.turns[0]!;

    const packet = codeWorkerSupervisorAnswerDeliveryPacket({
      args: [
        "--answer-delivery-id",
        "answer-delivery-custom",
        "--answer-source",
        "operator",
        "--message-metadata-json",
        "{\"urgency\":\"high\"}",
        "--context-ref",
        "omega://context/one",
        "--memory-ref",
        "omega://memory/one",
        "--artifact-ref",
        "omega://artifact/one",
        "--trace-ref",
        "omega://trace/one",
        "--evidence-ref",
        "omega://evidence/manual",
        "--evidence-ref",
        " omega://evidence/manual "
      ],
      sessionId: "answer-session",
      beforeSnapshot: snapshot,
      unresolvedAsk,
      answerContent: "Use the safer implementation path.",
      generatedAt: "2026-06-05T00:00:05.000Z"
    });

    expect(packet.questionDeliveryRef).toBe("omega://agent-mailbox-deliveries/question-delivery");
    expect(packet.evidenceRefs).toEqual([
      "omega://agent-mailbox-deliveries/question-delivery",
      "omega://evidence/manual"
    ]);
    expect(packet.artifactRefs).toEqual(["omega://artifact/one"]);
    expect(packet.deliveryInput).toMatchObject({
      id: "answer-delivery-custom",
      sessionId: "answer-session",
      status: "acknowledged",
      createdAt: "2026-06-05T00:00:05.000Z",
      parentDeliveryId: "question-delivery",
      threadId: "thread-1",
      message: {
        conversationId: "conversation-1",
        taskId: "task-1",
        from: main(),
        to: worker(),
        intent: "response",
        content: "Use the safer implementation path.",
        contextRefs: ["omega://context/one"],
        memoryRefs: ["omega://memory/one"],
        artifactRefs: ["omega://artifact/one"],
        traceRefs: ["omega://trace/one"],
        metadata: expect.objectContaining({
          urgency: "high",
          workerTurnKind: "answer",
          stage: "manual_supervisor_answer",
          workerControlAnswerSource: "operator",
          workerQuestionDeliveryId: "question-delivery"
        })
      },
      acknowledgement: {
        status: "handled",
        by: worker(),
        evidenceRefs: [
          "omega://agent-mailbox-deliveries/question-delivery",
          "omega://evidence/manual"
        ],
        artifactRefs: ["omega://artifact/one"],
        metadata: expect.objectContaining({
          workerControlAnswerSource: "operator",
          workerQuestionDeliveryId: "question-delivery"
        })
      },
      metadata: expect.objectContaining({
        direction: "main-to-worker",
        workerTurnKind: "answer",
        workerQuestionDeliveryId: "question-delivery"
      })
    });
  });

  it("renders hosted supervisor-answer JSON and text responses", () => {
    const { preAnswerSession, answerDelivery, refreshedSession } = answeredSessions();
    const unresolvedAsk = preAnswerSession.turns[0]!;
    const evaluation = evaluateOmegaInteractiveWorkerSession(refreshedSession, {
      evalId: "answer-eval",
      evaluatedAt: "2026-06-05T00:00:08.000Z",
      interactiveSessionRecordId: "answer-session-record",
      interactiveSessionRecordRef: "omega://delegated-work-artifact-records/answer-session-record"
    });
    const sessionRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "answer-session-record",
      artifact: refreshedSession,
      source: "test:answer-response"
    });
    const evalRecord = createOmegaDelegatedWorkArtifactRecord({
      id: "answer-eval-record",
      artifact: evaluation,
      source: "test:answer-response"
    });

    const response = codeWorkerSupervisorAnswerJsonResponse({
      baseDir: "/tmp/omega-workspace",
      storePath: "/tmp/delegated-work.json",
      mailboxStorePath: "/tmp/agent-mailboxes.json",
      serverUrl: "http://omega.server",
      sessionId: "answer-session",
      unresolvedAsk,
      questionDeliveryRef: "omega://agent-mailbox-deliveries/question-delivery",
      answerDelivery,
      answerDeliveryRef: "omega://agent-mailbox-deliveries/answer-delivery",
      preAnswerSession,
      refreshedSession,
      evaluation,
      sessionRecord,
      evalRecord,
      next: { continueCommand: "omega code-worker continue --task ..." }
    });

    expect(response).toMatchObject({
      protocol: "omega-code-worker-supervisor-answer-repair/v0",
      action: "code-worker.answer-supervisor-ask",
      transport: "server",
      serverUrl: "http://omega.server",
      storePath: "http://omega.server/delegated-work-artifacts",
      mailboxStorePath: "http://omega.server/agent-mailboxes",
      sessionId: "answer-session",
      questionDeliveryId: "question-delivery",
      answerDeliveryRef: "omega://agent-mailbox-deliveries/answer-delivery",
      before: {
        unresolvedWorkerAsks: 1,
        turns: 1
      },
      after: {
        status: "active",
        unresolvedWorkerAsks: 0,
        turns: 2
      },
      sessionRecord: {
        id: "answer-session-record"
      },
      evalRecord: {
        id: "answer-eval-record"
      },
      next: {
        continueCommand: "omega code-worker continue --task ..."
      }
    });

    expect(codeWorkerSupervisorAnswerTextResponse({
      baseDir: "/tmp/omega workspace",
      storePath: "/tmp/delegated-work.json",
      mailboxStorePath: "/tmp/agent-mailboxes.json",
      sessionId: "answer-session",
      unresolvedAsk,
      questionDeliveryRef: "omega://agent-mailbox-deliveries/question-delivery",
      answerDelivery,
      answerDeliveryRef: "omega://agent-mailbox-deliveries/answer-delivery",
      preAnswerSession,
      refreshedSession,
      evaluation,
      sessionRecord,
      evalRecord,
      next: {}
    })).toContain("Next: omega code-worker continue --task \"Use the supervisor answer and finish the blocked worker request.\" --sandbox-root \"/tmp/omega workspace\"");
  });
});

function unansweredSession(): {
  readonly snapshot: ReturnType<typeof createAgentMailboxSnapshot>;
  readonly preAnswerSession: OmegaInteractiveWorkerSession;
} {
  const session = createAgentMailboxSession({
    id: "answer-session",
    objective: "Answer the worker question.",
    createdAt: "2026-06-05T00:00:00.000Z",
    conversationId: "conversation-1",
    taskId: "task-1",
    participants: [
      { endpoint: main(), role: "main", required: true },
      { endpoint: worker(), role: "worker" }
    ]
  });
  const question = questionDelivery();
  const snapshot = createAgentMailboxSnapshot(session, [question], {
    generatedAt: "2026-06-05T00:00:02.000Z"
  });
  return {
    snapshot,
    preAnswerSession: createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "pre-answer-session",
      capturedAt: "2026-06-05T00:00:03.000Z"
    })
  };
}

function answeredSessions(): {
  readonly preAnswerSession: OmegaInteractiveWorkerSession;
  readonly answerDelivery: AgentMailboxDelivery;
  readonly refreshedSession: OmegaInteractiveWorkerSession;
} {
  const { snapshot, preAnswerSession } = unansweredSession();
  const packet = codeWorkerSupervisorAnswerDeliveryPacket({
    args: ["--answer-delivery-id", "answer-delivery"],
    sessionId: "answer-session",
    beforeSnapshot: snapshot,
    unresolvedAsk: preAnswerSession.turns[0]!,
    answerContent: "Use the safer path.",
    generatedAt: "2026-06-05T00:00:04.000Z"
  });
  const answerDelivery = createAgentMailboxDelivery({
    ...packet.deliveryInput,
    sequence: 2
  });
  const afterSnapshot = createAgentMailboxSnapshot(snapshot.session, [questionDelivery(), answerDelivery], {
    generatedAt: "2026-06-05T00:00:06.000Z"
  });
  return {
    preAnswerSession,
    answerDelivery,
    refreshedSession: createOmegaInteractiveWorkerSessionFromMailboxSnapshot(afterSnapshot, {
      receiptId: "refreshed-answer-session",
      capturedAt: "2026-06-05T00:00:07.000Z"
    })
  };
}

function questionDelivery(): AgentMailboxDelivery {
  return createAgentMailboxDelivery({
    id: "question-delivery",
    sessionId: "answer-session",
    createdAt: "2026-06-05T00:00:01.000Z",
    status: "acknowledged",
    threadId: "thread-1",
    message: {
      id: "question-message",
      from: worker(),
      to: main(),
      intent: "request",
      content: "Need supervisor guidance.",
      timestamp: "2026-06-05T00:00:01.000Z"
    },
    acknowledgement: {
      status: "handled",
      by: main(),
      at: "2026-06-05T00:00:02.000Z"
    }
  });
}

function main(): AgentReference {
  return { id: "agent:main", kind: "agent", agentId: "main", name: "Main Agent" };
}

function worker(): AgentReference {
  return { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker", name: "Omega Code Worker" };
}
