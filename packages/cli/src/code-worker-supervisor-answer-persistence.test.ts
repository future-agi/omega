import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  createAgentMailboxSnapshot,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  omegaDelegatedWorkArtifactRecordToJson,
  type AgentReference,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaInteractiveWorkerSession
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import {
  saveCodeWorkerSupervisorAnswerEvidence,
  shouldSaveSupervisorAnswerEvalRecord,
  shouldSaveSupervisorAnswerSessionRecord
} from "./code-worker-supervisor-answer-persistence.js";

describe("code-worker supervisor-answer persistence", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => closeServer(server)));
    servers.length = 0;
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("saves local supervisor-answer session and eval records", async () => {
    const storePath = path.join(await tempDir(tempDirs), "delegated-work.json");

    const result = await saveCodeWorkerSupervisorAnswerEvidence({
      args: [
        "--interactive-session-record-id",
        "answer-session-record",
        "--eval-record-id",
        "answer-eval-record",
        "--eval-id",
        "answer-eval",
        "--evaluated-at",
        "2026-06-05T00:00:10.000Z",
        "--evidence-ref",
        "omega://evidence/manual",
        "--evidence-ref",
        " omega://evidence/manual "
      ],
      storePath,
      session: interactiveSession(),
      sessionId: "answer-session",
      answeredQuestionDeliveryId: "question-delivery",
      answerDeliveryId: "answer-delivery",
      generatedAt: "2026-06-05T00:00:09.000Z",
      questionDeliveryRef: "omega://agent-mailbox-deliveries/question-delivery",
      answerDeliveryRef: "omega://agent-mailbox-deliveries/answer-delivery"
    });

    expect(result.sessionRecord).toMatchObject({
      id: "answer-session-record",
      kind: "interactive_worker_session",
      metadata: expect.objectContaining({
        answeredQuestionDeliveryId: "question-delivery",
        answerDeliveryId: "answer-delivery",
        transport: "file"
      })
    });
    expect(result.evaluation).toMatchObject({
      evalId: "answer-eval",
      evaluatedAt: "2026-06-05T00:00:10.000Z",
      interactiveSessionRecordId: "answer-session-record",
      evidenceRefs: [
        "omega://delegated-work-artifact-records/answer-session-record",
        "omega://agent-mailbox-sessions/answer-session",
        "omega://agent-mailbox-deliveries/question-delivery",
        "omega://agent-mailbox-deliveries/answer-delivery",
        "omega://evidence/manual"
      ],
      metadata: expect.objectContaining({
        surface: "code-worker-answer-supervisor-ask",
        answeredQuestionDeliveryId: "question-delivery",
        answerDeliveryId: "answer-delivery"
      })
    });
    expect(result.evalRecord).toMatchObject({
      id: "answer-eval-record",
      kind: "interactive_worker_session_eval"
    });
    const stored = await withDelegatedWorkArtifactStore(storePath, (store) => store.list());
    expect(stored.map((record) => record.id).sort()).toEqual([
      "answer-eval-record",
      "answer-session-record"
    ]);
  });

  it("honors supervisor-answer no-save flags without suppressing evaluation", async () => {
    expect(shouldSaveSupervisorAnswerSessionRecord(["--no-save-interactive-session"])).toBe(false);
    expect(shouldSaveSupervisorAnswerEvalRecord(["--no-save-eval"])).toBe(false);

    const storePath = path.join(await tempDir(tempDirs), "delegated-work.json");
    const unsaved = await saveCodeWorkerSupervisorAnswerEvidence({
      args: ["--no-save-interactive-session", "--eval-record-id", "should-not-save"],
      storePath,
      session: interactiveSession(),
      sessionId: "answer-session",
      answeredQuestionDeliveryId: "question-delivery",
      answerDeliveryId: "answer-delivery",
      generatedAt: "2026-06-05T00:00:09.000Z",
      questionDeliveryRef: "omega://agent-mailbox-deliveries/question-delivery",
      answerDeliveryRef: "omega://agent-mailbox-deliveries/answer-delivery"
    });

    expect(unsaved.sessionRecord).toBeUndefined();
    expect(unsaved.evalRecord).toBeUndefined();
    expect(unsaved.evaluation).toMatchObject({
      sessionId: "answer-session"
    });
    const stored = await withDelegatedWorkArtifactStore(storePath, (store) => store.list());
    expect(stored).toEqual([]);
  });

  it("saves hosted supervisor-answer evidence with auth headers", async () => {
    const requests: CapturedRequest[] = [];
    const serverUrl = await listen(servers, async (request, response) => {
      const body = await readBody(request);
      requests.push({ method: request.method ?? "GET", path: request.url ?? "/", authorization: request.headers.authorization, body });
      if (request.method === "POST" && request.url === "/delegated-work-artifacts") {
        sendJson(response, 201, {
          delegatedWorkArtifact: jsonObject(omegaDelegatedWorkArtifactRecordToJson(recordFromBody(body)))
        });
        return;
      }
      sendJson(response, 404, { error: "unexpected" });
    });

    const result = await saveCodeWorkerSupervisorAnswerEvidence({
      args: [
        "--record-id",
        "hosted-answer-session-record",
        "--eval-record-id",
        "hosted-answer-eval-record",
        "--tag",
        "hosted"
      ],
      storePath: "/tmp/not-used.json",
      serverUrl,
      auth: { enabled: true, headers: { authorization: "Bearer answer-token" } },
      session: interactiveSession(),
      sessionId: "answer-session",
      answeredQuestionDeliveryId: "question-delivery",
      answerDeliveryId: "answer-delivery",
      generatedAt: "2026-06-05T00:00:09.000Z",
      questionDeliveryRef: "omega://agent-mailbox-deliveries/question-delivery",
      answerDeliveryRef: "omega://agent-mailbox-deliveries/answer-delivery"
    });

    expect(result.sessionRecord).toMatchObject({
      id: "hosted-answer-session-record"
    });
    expect(result.evalRecord).toMatchObject({
      id: "hosted-answer-eval-record"
    });
    expect(requests.map((request) => [request.method, request.path])).toEqual([
      ["POST", "/delegated-work-artifacts"],
      ["POST", "/delegated-work-artifacts"]
    ]);
    expect(requests.every((request) => request.authorization === "Bearer answer-token")).toBe(true);
    expect(requests[0]!.body).toMatchObject({
      id: "hosted-answer-session-record",
      source: "omega-cli:code-worker-answer-supervisor-ask",
      tags: expect.arrayContaining(["manual-supervisor-answer", "hosted"])
    });
    expect(requests[1]!.body).toMatchObject({
      id: "hosted-answer-eval-record",
      artifact: {
        protocol: "omega-interactive-worker-session-eval/v0",
        interactiveSessionRecordId: "hosted-answer-session-record"
      }
    });
  });
});

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: JsonObject | undefined;
}

function interactiveSession(): OmegaInteractiveWorkerSession {
  const main: AgentReference = { id: "agent:main", kind: "agent", agentId: "main", name: "Main Agent" };
  const worker: AgentReference = { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker", name: "Omega Code Worker" };
  const session = createAgentMailboxSession({
    id: "answer-session",
    objective: "Answer a blocked supervisor ask.",
    createdAt: "2026-06-05T00:00:00.000Z",
    participants: [
      { endpoint: main, role: "main", required: true },
      { endpoint: worker, role: "worker" }
    ]
  });
  const question = createAgentMailboxDelivery({
    id: "question-delivery",
    sessionId: "answer-session",
    createdAt: "2026-06-05T00:00:01.000Z",
    status: "acknowledged",
    message: {
      id: "question-message",
      from: worker,
      to: main,
      intent: "request",
      content: "Need supervisor guidance.",
      timestamp: "2026-06-05T00:00:01.000Z"
    },
    acknowledgement: {
      status: "handled",
      by: main,
      at: "2026-06-05T00:00:02.000Z"
    }
  });
  const answer = createAgentMailboxDelivery({
    id: "answer-delivery",
    sessionId: "answer-session",
    createdAt: "2026-06-05T00:00:03.000Z",
    status: "acknowledged",
    parentDeliveryId: "question-delivery",
    message: {
      id: "answer-message",
      from: main,
      to: worker,
      intent: "response",
      content: "Use the safer path.",
      timestamp: "2026-06-05T00:00:03.000Z"
    },
    acknowledgement: {
      status: "handled",
      by: worker,
      at: "2026-06-05T00:00:04.000Z"
    }
  });
  const snapshot = createAgentMailboxSnapshot(session, [question, answer], {
    generatedAt: "2026-06-05T00:00:05.000Z"
  });
  return createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
    receiptId: "answer-session-receipt",
    capturedAt: "2026-06-05T00:00:06.000Z"
  });
}

function recordFromBody(body: JsonObject | undefined): OmegaDelegatedWorkArtifactRecord {
  const input: OmegaDelegatedWorkArtifactRecordCreateInput = {
    ...(typeof body?.id === "string" ? { id: body.id } : {}),
    artifact: body?.artifact as OmegaDelegatedWorkArtifactRecordCreateInput["artifact"],
    ...(typeof body?.source === "string" ? { source: body.source } : {}),
    ...(Array.isArray(body?.tags) ? { tags: body.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
    ...(typeof body?.metadata === "object" && body.metadata !== null && !Array.isArray(body.metadata)
      ? { metadata: body.metadata as JsonObject }
      : {})
  };
  return createOmegaDelegatedWorkArtifactRecord(input);
}

function jsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

async function tempDir(tempDirs: string[]): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-supervisor-answer-persistence-"));
  tempDirs.push(dir);
  return dir;
}

async function listen(
  servers: Server[],
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
): Promise<string> {
  const server = createServer((request, response) => {
    void handler(request, response).catch((error) => {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error));
  });
}

async function readBody(request: IncomingMessage): Promise<JsonObject | undefined> {
  let body = "";
  for await (const chunk of request) {
    body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  }
  return body.trim().length > 0 ? jsonObject(JSON.parse(body)) : undefined;
}

function sendJson(response: ServerResponse, status: number, body: JsonObject): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}
