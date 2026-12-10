import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  SqliteOmegaDelegatedWorkArtifactStore,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  evaluateOmegaInteractiveWorkerSession,
  type AgentReference,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactStore,
  type OmegaInteractiveWorkerSession
} from "@omega/core";
import {
  codeWorkerManualSupervisorAnswerSessionRecordInput,
  codeWorkerHasPriorInteractiveSession,
  codeWorkerInteractiveSessionResumeContextFromArgs,
  codeWorkerInteractiveSessionStorePath,
  latestCodeWorkerInteractiveSessionEvalRecord,
  latestCodeWorkerInteractiveSessionRecord,
  maybeSaveCodeWorkerManualSupervisorAnswerSessionRecord,
  saveCodeWorkerInteractiveSessionFromRun,
  shouldSaveCodeWorkerInteractiveSession
} from "./code-worker-interactive-session.js";

describe("code-worker interactive-session helpers", () => {
  it("keeps implicit save policy scoped to mailbox-backed evidence", () => {
    expect(shouldSaveCodeWorkerInteractiveSession([
      "--interactive-session-store",
      "sessions.json",
      "--mailbox-store",
      "mailboxes.json"
    ])).toBe(true);
    expect(shouldSaveCodeWorkerInteractiveSession([
      "--server",
      "http://127.0.0.1:8787",
      "--mailbox-session-id",
      "hosted-session"
    ])).toBe(true);
    expect(shouldSaveCodeWorkerInteractiveSession([
      "--server",
      "http://127.0.0.1:8787"
    ])).toBe(false);
    expect(shouldSaveCodeWorkerInteractiveSession(["--save-interactive-session"])).toBe(true);
    expect(shouldSaveCodeWorkerInteractiveSession([
      "--save-interactive-session",
      "--no-save-interactive-session"
    ])).toBe(false);

    expect(codeWorkerInteractiveSessionStorePath(["--store", "delegated.json"], { forSave: true })).toBe("delegated.json");
    expect(codeWorkerInteractiveSessionStorePath(["--store", "delegated.json"], { forSave: false })).toBeUndefined();
    expect(codeWorkerInteractiveSessionStorePath([
      "--store",
      "delegated.json",
      "--resume-interactive-session",
      "latest"
    ], { forSave: false })).toBe("delegated.json");
  });

  it("saves a local interactive worker-session record from mailbox evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-interactive-save-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const delegatedStorePath = path.join(tmp, "delegated-work.sqlite");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      const session = await saveMailboxSession(mailboxStore, {
        id: "save-session",
        content: "persist this worker conversation",
        timestamp: "2026-06-04T00:00:00.000Z"
      });

      const record = await saveCodeWorkerInteractiveSessionFromRun([
        "--interactive-session-store",
        delegatedStorePath,
        "--mailbox-store",
        mailboxStorePath,
        "--interactive-session-record-id",
        "interactive-save-record",
        "--interactive-session-tag",
        "module-test"
      ], {
        now: "2026-06-04T00:01:00.000Z",
        output: {
          id: "code-worker-run-1",
          traceId: "trace-1"
        },
        mailboxBridge: {
          transport: "file",
          storePath: mailboxStorePath,
          session,
          deliveryRefs: ["omega://agent-mailbox-deliveries/save-session-delivery"]
        }
      });

      expect(record).toMatchObject({
        id: "interactive-save-record",
        kind: "interactive_worker_session",
        source: "omega-cli:code-worker-chat-interactive-session",
        tags: expect.arrayContaining(["code-worker", "interactive-worker-session", "no-ui-prototype", "save-session", "module-test"]),
        artifact: expect.objectContaining({
          protocol: "omega-interactive-worker-session/v0",
          sessionId: "save-session",
          mailboxSessionId: "save-session"
        })
      });
      expect(await codeWorkerHasPriorInteractiveSession(delegatedStorePath)).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds manual supervisor-answer session record inputs", () => {
    const session = manualSupervisorSession();
    const input = codeWorkerManualSupervisorAnswerSessionRecordInput({
      args: [
        "--session-record-id",
        "answer-session-record",
        "--interactive-session-source",
        "omega-cli:test-answer",
        "--interactive-session-tag",
        "repair",
        "--interactive-session-tag",
        " repair ",
        "--tag",
        "operator",
        "--tag",
        " operator ",
        "--tag",
        "operator"
      ],
      session,
      sessionId: "session-1",
      answeredQuestionDeliveryId: "question-delivery",
      answerDeliveryId: "answer-delivery",
      transport: "server",
      serverUrl: "http://omega.server"
    });

    expect(input).toMatchObject({
      id: "answer-session-record",
      artifact: session,
      source: "omega-cli:test-answer",
      tags: ["code-worker", "interactive-worker-session", "manual-supervisor-answer", "no-ui-prototype", "session-1", "repair", "operator"],
      metadata: {
        source: "omega-cli",
        surface: "code-worker-answer-supervisor-ask",
        sessionId: "session-1",
        mailboxSessionId: "session-1",
        answeredQuestionDeliveryId: "question-delivery",
        answerDeliveryId: "answer-delivery",
        transport: "server",
        serverUrl: "http://omega.server"
      }
    });
  });

  it("treats missing manual supervisor-answer session values as defaults", () => {
    const input = codeWorkerManualSupervisorAnswerSessionRecordInput({
      args: [
        "--interactive-session-record-id",
        "--interactive-session-source",
        "--interactive-session-tag",
        "",
        "--tag",
        "--json"
      ],
      session: manualSupervisorSession(),
      sessionId: "session-1",
      answeredQuestionDeliveryId: "question-delivery",
      answerDeliveryId: "answer-delivery",
      transport: "file"
    });

    expect(input).not.toHaveProperty("id");
    expect(input.source).toBe("omega-cli:code-worker-answer-supervisor-ask");
    expect(input.tags).toEqual(["code-worker", "interactive-worker-session", "manual-supervisor-answer", "no-ui-prototype", "session-1"]);
  });

  it("skips manual supervisor-answer session saves when disabled", async () => {
    await expect(maybeSaveCodeWorkerManualSupervisorAnswerSessionRecord({
      saveSessionRecord: false,
      saveRecord: async () => {
        throw new Error("saveRecord should not be called");
      },
      args: [],
      session: manualSupervisorSession(),
      sessionId: "session-1",
      answeredQuestionDeliveryId: "question-delivery",
      answerDeliveryId: "answer-delivery",
      transport: "file"
    })).resolves.toBeUndefined();
  });

  it("saves manual supervisor-answer session records through the injected saver", async () => {
    let savedInput: unknown;
    const record = await maybeSaveCodeWorkerManualSupervisorAnswerSessionRecord({
      saveSessionRecord: true,
      saveRecord: async (input) => {
        savedInput = input;
        return delegatedRecord({
          id: input.id ?? "saved-answer-session",
          kind: "interactive_worker_session",
          status: "ready",
          artifact: input.artifact,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
        });
      },
      args: ["--record-id", "saved-answer-session", "--tag", "saved"],
      session: manualSupervisorSession(),
      sessionId: "session-1",
      answeredQuestionDeliveryId: "question-delivery",
      answerDeliveryId: "answer-delivery",
      transport: "file"
    });

    expect(savedInput).toMatchObject({
      id: "saved-answer-session",
      tags: expect.arrayContaining(["saved"]),
      metadata: expect.objectContaining({
        answeredQuestionDeliveryId: "question-delivery",
        answerDeliveryId: "answer-delivery"
      })
    });
    expect(record).toMatchObject({
      id: "saved-answer-session",
      kind: "interactive_worker_session"
    });
  });

  it("selects latest sessions and matching evals for resume continuity", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-interactive-latest-"));
    try {
      const mailboxStore = new FileAgentMailboxStore(path.join(tmp, "agent-mailboxes.json"));
      const delegatedStorePath = path.join(tmp, "delegated-work.sqlite");
      const delegatedStore = await SqliteOmegaDelegatedWorkArtifactStore.open(delegatedStorePath);
      try {
        const older = await saveInteractiveRecord({
          mailboxStore,
          delegatedStore,
          sessionId: "older-session",
          recordId: "older-record",
          receiptId: "older-receipt",
          capturedAt: "2026-06-04T00:00:00.000Z",
          content: "older task"
        });
        const newer = await saveInteractiveRecord({
          mailboxStore,
          delegatedStore,
          sessionId: "newer-session",
          recordId: "newer-record",
          receiptId: "newer-receipt",
          capturedAt: "2026-06-04T00:02:00.000Z",
          content: "newer task"
        });

        await delegatedStore.save({
          id: "older-eval-record",
          artifact: evaluateOmegaInteractiveWorkerSession(older, {
            evaluatedAt: "2026-06-04T00:05:00.000Z",
            interactiveSessionRecordId: "older-record"
          }),
          source: "test",
          tags: ["older-session"]
        });
        await delegatedStore.save({
          id: "newer-eval-record",
          artifact: evaluateOmegaInteractiveWorkerSession(newer, {
            evaluatedAt: "2026-06-04T00:03:00.000Z",
            interactiveSessionRecordId: "newer-record"
          }),
          source: "test",
          tags: ["newer-session"]
        });

        const latest = await latestCodeWorkerInteractiveSessionRecord(delegatedStore);
        expect(latest?.id).toBe("newer-record");
        const latestEval = await latestCodeWorkerInteractiveSessionEvalRecord(delegatedStore, latest);
        expect(latestEval?.id).toBe("newer-eval-record");

        const resume = await codeWorkerInteractiveSessionResumeContextFromArgs([
          "--interactive-session-store",
          delegatedStorePath,
          "--resume-interactive-session",
          "latest",
          "--interactive-context-turns",
          "1"
        ], "continue the current code-worker mission");
        expect(resume?.record.id).toBe("newer-record");
        expect(resume?.contextPrompt).toContain("Previous interactive session receipt: newer-receipt");
        expect(resume?.contextPrompt).toContain("Recent turns:");
        expect(resume?.contextPrompt).toContain("Current task:");
        expect(resume?.contextPrompt).toContain("continue the current code-worker mission");
      } finally {
        delegatedStore.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function saveInteractiveRecord(input: {
  readonly mailboxStore: FileAgentMailboxStore;
  readonly delegatedStore: OmegaDelegatedWorkArtifactStore;
  readonly sessionId: string;
  readonly recordId: string;
  readonly receiptId: string;
  readonly capturedAt: string;
  readonly content: string;
}): Promise<OmegaInteractiveWorkerSession> {
  await saveMailboxSession(input.mailboxStore, {
    id: input.sessionId,
    content: input.content,
    timestamp: input.capturedAt
  });
  const snapshot = await input.mailboxStore.snapshot(input.sessionId);
  const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
    receiptId: input.receiptId,
    createdAt: input.capturedAt,
    capturedAt: input.capturedAt
  });
  await input.delegatedStore.save({
    id: input.recordId,
    artifact: session,
    source: "test",
    tags: [input.sessionId]
  });
  return session;
}

function delegatedRecord(input: {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly artifact: unknown;
  readonly source?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly metadata?: unknown;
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
    source: input.source,
    tags: input.tags ?? [],
    summary: {},
    metadata: input.metadata,
    artifact: input.artifact
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}

function manualSupervisorSession(): OmegaInteractiveWorkerSession {
  return {
    protocol: "omega-interactive-worker-session/v0",
    receiptId: "receipt-1",
    sessionId: "session-1"
  } as unknown as OmegaInteractiveWorkerSession;
}

async function saveMailboxSession(
  mailboxStore: FileAgentMailboxStore,
  input: {
    readonly id: string;
    readonly content: string;
    readonly timestamp: string;
  }
) {
  const main: AgentReference = { id: "agent:main", kind: "agent", agentId: "main", name: "Main Agent" };
  const worker: AgentReference = { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker", name: "Omega Code Worker" };
  const session = await mailboxStore.saveSession({
    id: input.id,
    objective: input.content,
    createdAt: input.timestamp,
    updatedAt: input.timestamp,
    participants: [
      { endpoint: main, role: "main", required: true },
      { endpoint: worker, role: "worker", required: true }
    ]
  });
  await mailboxStore.appendDelivery({
    id: `${input.id}-delivery`,
    sessionId: input.id,
    createdAt: input.timestamp,
    updatedAt: input.timestamp,
    message: {
      from: main,
      to: worker,
      intent: "delegation",
      content: input.content,
      timestamp: input.timestamp
    }
  });
  return session;
}
