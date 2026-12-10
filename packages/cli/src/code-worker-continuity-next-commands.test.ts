import { describe, expect, it } from "vitest";
import {
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  createAgentMailboxSnapshot,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  type AgentMailboxDelivery,
  type AgentReference,
  type OmegaInteractiveWorkerSession
} from "@omega/core";
import {
  codeWorkerBriefNextCommands,
  codeWorkerSelectedUnresolvedSupervisorAsk,
  codeWorkerUnresolvedSupervisorAsks
} from "./code-worker-continuity-next-commands.js";

describe("code-worker continuity next commands", () => {
  it("builds local handoff commands with unresolved supervisor-answer repair", () => {
    const { snapshot, session } = unansweredSession();

    const next = codeWorkerBriefNextCommands({
      baseDir: "/tmp/omega workspace",
      storePath: "/tmp/delegated work.json",
      mailboxStorePath: "/tmp/agent-mailboxes.json",
      sessionId: "session one",
      providerArgs: "--provider echo",
      latestSession: session,
      mailbox: snapshot
    });

    expect(next.continueCommand).toBe("omega code-worker continue --task \"...\" --sandbox-root \"/tmp/omega workspace\" --store \"/tmp/delegated work.json\" --mailbox-store /tmp/agent-mailboxes.json --mailbox-session-id \"session one\" --provider echo");
    expect(next.statusCheckCommand).toBe("omega code-worker status --sandbox-root \"/tmp/omega workspace\" --store \"/tmp/delegated work.json\" --mailbox-store /tmp/agent-mailboxes.json --mailbox-session-id \"session one\" --check --json");
    expect(next.daemonCommand).toBe("omega code-worker daemon \"session one\" --mailbox-store /tmp/agent-mailboxes.json --store \"/tmp/delegated work.json\"");
    expect(next.explicitChatCommand).toBe("omega code-worker chat --task \"...\" --sandbox-root \"/tmp/omega workspace\" --provider echo --store \"/tmp/delegated work.json\" --mailbox-store /tmp/agent-mailboxes.json --mailbox-session-id \"session one\" --save-interactive-session");
    expect(next.answerUnresolvedWorkerAskCommand).toBe("omega code-worker answer-supervisor-ask \"session one\" --answer ... --question-delivery-id question-open --sandbox-root \"/tmp/omega workspace\" --store \"/tmp/delegated work.json\" --mailbox-store /tmp/agent-mailboxes.json --mailbox-session-id \"session one\" --json");
    expect(next.continueAfterSupervisorAnswerCommand).toBe("omega code-worker continue --task \"Use the supervisor answer and finish the blocked worker request.\" --sandbox-root \"/tmp/omega workspace\" --store \"/tmp/delegated work.json\" --mailbox-store /tmp/agent-mailboxes.json --mailbox-session-id \"session one\" --provider echo");
    expect(next).toMatchObject({
      unresolvedWorkerAskDeliveryId: "question-open",
      unresolvedWorkerAskDeliveryRef: "omega://agent-mailbox-deliveries/question-open",
      unresolvedWorkerAskSummary: "Need supervisor guidance.",
      unresolvedWorkerAskCount: 1,
      mailboxDeliveryCount: 1
    });
  });

  it("builds hosted handoff commands with auth-env handles and no local mailbox source", () => {
    const { snapshot, session } = unansweredSession();

    const next = codeWorkerBriefNextCommands({
      baseDir: "/tmp/omega",
      storePath: "/tmp/ignored-delegated-work.json",
      mailboxStorePath: "/tmp/ignored-mailboxes.json",
      serverUrl: "http://127.0.0.1:8787",
      serverApiKeyEnv: "OMEGA_SERVER_KEY",
      sessionId: "hosted session",
      providerArgs: "--provider echo",
      latestSession: session,
      mailbox: snapshot
    });

    expect(next.continueCommand).toBe("omega code-worker continue --task \"...\" --sandbox-root /tmp/omega --server http://127.0.0.1:8787 --server-api-key-env OMEGA_SERVER_KEY --mailbox-session-id \"hosted session\" --provider echo");
    expect(next.statusCheckCommand).toBe("omega code-worker status --sandbox-root /tmp/omega --server http://127.0.0.1:8787 --server-api-key-env OMEGA_SERVER_KEY --mailbox-session-id \"hosted session\" --check --json");
    expect(next.daemonCommand).toBe("omega code-worker daemon \"hosted session\" --server http://127.0.0.1:8787 --server-api-key-env OMEGA_SERVER_KEY");
    expect(next.explicitChatCommand).toBe("omega code-worker chat --task \"...\" --sandbox-root /tmp/omega --provider echo --server http://127.0.0.1:8787 --server-api-key-env OMEGA_SERVER_KEY --mailbox-session-id \"hosted session\" --save-interactive-session");
    expect(next.answerUnresolvedWorkerAskCommand).toBe("omega code-worker answer-supervisor-ask \"hosted session\" --answer ... --question-delivery-id question-open --sandbox-root /tmp/omega --server http://127.0.0.1:8787 --server-api-key-env OMEGA_SERVER_KEY --mailbox-session-id \"hosted session\" --json");
    expect(next.continueAfterSupervisorAnswerCommand).toBe("omega code-worker continue --task \"Use the supervisor answer and finish the blocked worker request.\" --sandbox-root /tmp/omega --server http://127.0.0.1:8787 --server-api-key-env OMEGA_SERVER_KEY --mailbox-session-id \"hosted session\" --provider echo");
    expect(String(next.continueCommand)).not.toContain("--mailbox-store");
    expect(String(next.answerUnresolvedWorkerAskCommand)).not.toContain("--store /tmp/ignored");
  });

  it("selects only unresolved supervisor asks and honors delivery-id aliases", () => {
    const session = mixedSupervisorAskSession();

    expect(codeWorkerUnresolvedSupervisorAsks(session).map((turn) => turn.deliveryId)).toEqual(["question-open"]);
    expect(codeWorkerSelectedUnresolvedSupervisorAsk(session, [])?.deliveryId).toBe("question-open");
    expect(codeWorkerSelectedUnresolvedSupervisorAsk(session, ["--question-delivery-id", "question-open"])?.deliveryId).toBe("question-open");
    expect(codeWorkerSelectedUnresolvedSupervisorAsk(session, ["--worker-question-delivery-id", "question-open"])?.deliveryId).toBe("question-open");
    expect(codeWorkerSelectedUnresolvedSupervisorAsk(session, ["--delivery-id", "question-open"])?.deliveryId).toBe("question-open");
    expect(codeWorkerSelectedUnresolvedSupervisorAsk(session, ["--question-delivery-id", "question-resolved"])).toBeUndefined();
    expect(codeWorkerSelectedUnresolvedSupervisorAsk(undefined, [])).toBeUndefined();
  });
});

function unansweredSession(): {
  readonly snapshot: ReturnType<typeof createAgentMailboxSnapshot>;
  readonly session: OmegaInteractiveWorkerSession;
} {
  const mailboxSession = createAgentMailboxSession({
    id: "session one",
    objective: "Resolve worker questions.",
    createdAt: "2026-06-05T00:00:00.000Z",
    participants: [
      { endpoint: main(), role: "main", required: true },
      { endpoint: worker(), role: "worker" }
    ]
  });
  const question = questionDelivery({
    id: "question-open",
    sequence: 1,
    threadId: "thread-open",
    content: "Need supervisor guidance."
  });
  const snapshot = createAgentMailboxSnapshot(mailboxSession, [question], {
    generatedAt: "2026-06-05T00:00:02.000Z"
  });
  return {
    snapshot,
    session: createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
      receiptId: "interactive-session",
      capturedAt: "2026-06-05T00:00:03.000Z"
    })
  };
}

function mixedSupervisorAskSession(): OmegaInteractiveWorkerSession {
  const mailboxSession = createAgentMailboxSession({
    id: "mixed-session",
    objective: "Resolve worker questions.",
    createdAt: "2026-06-05T00:00:00.000Z",
    participants: [
      { endpoint: main(), role: "main", required: true },
      { endpoint: worker(), role: "worker" }
    ]
  });
  const deliveries = [
    questionDelivery({
      id: "question-resolved",
      sequence: 1,
      sessionId: "mixed-session",
      threadId: "thread-resolved",
      content: "Can I use the risky path?"
    }),
    answerDelivery({
      id: "answer-resolved",
      sequence: 2,
      sessionId: "mixed-session",
      threadId: "thread-resolved",
      content: "No, use the reviewed path."
    }),
    questionDelivery({
      id: "question-open",
      sequence: 3,
      sessionId: "mixed-session",
      threadId: "thread-open",
      content: "Need supervisor guidance."
    })
  ];
  const snapshot = createAgentMailboxSnapshot(mailboxSession, deliveries, {
    generatedAt: "2026-06-05T00:00:04.000Z"
  });
  return createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
    receiptId: "mixed-interactive-session",
    capturedAt: "2026-06-05T00:00:05.000Z"
  });
}

function questionDelivery(input: {
  readonly id: string;
  readonly sequence: number;
  readonly sessionId?: string;
  readonly threadId: string;
  readonly content: string;
}): AgentMailboxDelivery {
  return createAgentMailboxDelivery({
    id: input.id,
    sequence: input.sequence,
    sessionId: input.sessionId ?? "session one",
    createdAt: `2026-06-05T00:00:0${input.sequence}.000Z`,
    status: "acknowledged",
    threadId: input.threadId,
    message: {
      id: `${input.id}-message`,
      from: worker(),
      to: main(),
      intent: "request",
      content: input.content,
      timestamp: `2026-06-05T00:00:0${input.sequence}.000Z`
    },
    acknowledgement: {
      status: "handled",
      by: main(),
      at: `2026-06-05T00:00:0${input.sequence}.500Z`
    }
  });
}

function answerDelivery(input: {
  readonly id: string;
  readonly sequence: number;
  readonly sessionId?: string;
  readonly threadId: string;
  readonly content: string;
}): AgentMailboxDelivery {
  return createAgentMailboxDelivery({
    id: input.id,
    sequence: input.sequence,
    sessionId: input.sessionId ?? "session one",
    createdAt: `2026-06-05T00:00:0${input.sequence}.000Z`,
    status: "acknowledged",
    threadId: input.threadId,
    message: {
      id: `${input.id}-message`,
      from: main(),
      to: worker(),
      intent: "response",
      content: input.content,
      timestamp: `2026-06-05T00:00:0${input.sequence}.000Z`
    },
    acknowledgement: {
      status: "handled",
      by: worker(),
      at: `2026-06-05T00:00:0${input.sequence}.500Z`
    }
  });
}

function main(): AgentReference {
  return { id: "agent:main", kind: "agent", agentId: "main", name: "Main Agent" };
}

function worker(): AgentReference {
  return { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker", name: "Omega Code Worker" };
}
