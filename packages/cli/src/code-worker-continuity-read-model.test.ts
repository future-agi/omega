import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentMailboxSnapshotToJson,
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  createAgentMailboxSnapshot,
  createOmegaDelegatedWorkArtifactRecord,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  evaluateOmegaInteractiveWorkerSession,
  FileAgentMailboxStore,
  omegaDelegatedWorkArtifactRecordToJson,
  type AgentMailboxSnapshot,
  type AgentReference,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import {
  codeWorkerReadModelArtifactStorePath,
  codeWorkerReadModelInteractiveSessionRecords,
  codeWorkerReadModelMailboxSnapshot,
  codeWorkerReadModelMailboxStorePath,
  codeWorkerReadModelRecordById,
  codeWorkerReadModelRecordsByIds,
  codeWorkerReadModelRecordsForSession,
  codeWorkerReadModelTransport,
  latestCodeWorkerReadModelEvalRecord,
  latestCodeWorkerReadModelInteractiveSessionRecord
} from "./code-worker-continuity-read-model.js";

describe("code-worker continuity read model", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => closeServer(server)));
    servers.length = 0;
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("reads local interactive sessions, evals, mailbox snapshots, and records from file stores", async () => {
    const temp = await tempDir(tempDirs);
    const storePath = path.join(temp, "delegated-work.json");
    const mailboxStorePath = path.join(temp, "agent-mailboxes.json");
    const seed = await seedLocalStores(storePath, mailboxStorePath, "local-session");
    const source = { storePath, mailboxStorePath };

    expect(codeWorkerReadModelTransport(source)).toBe("file");
    expect(codeWorkerReadModelArtifactStorePath(source)).toBe(storePath);
    expect(codeWorkerReadModelMailboxStorePath(source)).toBe(mailboxStorePath);

    await expect(codeWorkerReadModelInteractiveSessionRecords(source, "local-session")).resolves.toMatchObject([
      { id: seed.sessionRecord.id, kind: "interactive_worker_session" }
    ]);
    await expect(latestCodeWorkerReadModelInteractiveSessionRecord(source, "local-session")).resolves.toMatchObject({
      id: seed.sessionRecord.id
    });
    await expect(latestCodeWorkerReadModelEvalRecord(source, seed.sessionRecord, "local-session")).resolves.toMatchObject({
      id: seed.evalRecord.id
    });
    await expect(codeWorkerReadModelMailboxSnapshot(source, "local-session")).resolves.toMatchObject({
      session: { id: "local-session" },
      summary: { deliveryCount: 1 }
    });
    await expect(codeWorkerReadModelRecordById({ storePath }, seed.sessionRecord.id)).resolves.toMatchObject({
      id: seed.sessionRecord.id
    });
    await expect(codeWorkerReadModelRecordsForSession({
      storePath,
      sessionId: "local-session",
      kind: "interactive_worker_session"
    })).resolves.toMatchObject([
      { id: seed.sessionRecord.id }
    ]);
    await expect(codeWorkerReadModelRecordsByIds({
      storePath,
      recordIds: [seed.sessionRecord.id, seed.sessionRecord.id]
    })).resolves.toHaveLength(1);
  });

  it("reads hosted interactive sessions, evals, mailbox snapshots, and records with auth headers", async () => {
    const seed = seedArtifacts("remote-session");
    const requests: CapturedRequest[] = [];
    const serverUrl = await listen(servers, async (request, response) => {
      requests.push({ method: request.method ?? "GET", path: request.url ?? "/", authorization: request.headers.authorization });
      if (request.method === "GET" && request.url === "/agent-mailboxes/remote-session") {
        sendJson(response, 200, { snapshot: jsonObject(agentMailboxSnapshotToJson(seed.snapshot)) });
        return;
      }
      if (request.method === "GET" && request.url === "/delegated-work-artifacts/remote-session-record") {
        sendJson(response, 200, { delegatedWorkArtifact: jsonObject(omegaDelegatedWorkArtifactRecordToJson(seed.sessionRecord)) });
        return;
      }
      if (request.method === "GET" && request.url?.startsWith("/delegated-work-artifacts?")) {
        const url = new URL(request.url, "http://127.0.0.1");
        const kind = url.searchParams.get("kind");
        const records = kind === "interactive_worker_session_eval"
          ? [seed.evalRecord]
          : kind === "interactive_worker_session"
            ? [seed.sessionRecord]
            : [];
        sendJson(response, 200, {
          delegatedWorkArtifacts: records.map((record) => jsonObject(omegaDelegatedWorkArtifactRecordToJson(record)))
        });
        return;
      }
      sendJson(response, 404, { error: "unexpected" });
    });
    const source = {
      storePath: "/tmp/not-used.json",
      mailboxStorePath: "/tmp/not-used-mailbox.json",
      serverUrl,
      auth: { enabled: true, headers: { authorization: "Bearer read-token" } }
    };

    expect(codeWorkerReadModelTransport(source)).toBe("server");
    expect(codeWorkerReadModelArtifactStorePath(source)).toBe(`${serverUrl}/delegated-work-artifacts`);
    expect(codeWorkerReadModelMailboxStorePath(source)).toBe(`${serverUrl}/agent-mailboxes`);

    await expect(codeWorkerReadModelInteractiveSessionRecords(source, "remote-session")).resolves.toMatchObject([
      { id: seed.sessionRecord.id }
    ]);
    await expect(latestCodeWorkerReadModelInteractiveSessionRecord(source, "remote-session")).resolves.toMatchObject({
      id: seed.sessionRecord.id
    });
    await expect(latestCodeWorkerReadModelEvalRecord(source, seed.sessionRecord, "remote-session")).resolves.toMatchObject({
      id: seed.evalRecord.id
    });
    await expect(codeWorkerReadModelMailboxSnapshot(source, "remote-session")).resolves.toMatchObject({
      session: { id: "remote-session" }
    });
    await expect(codeWorkerReadModelRecordById(source, "remote-session-record")).resolves.toMatchObject({
      id: "remote-session-record"
    });

    expect(requests.every((request) => request.authorization === "Bearer read-token")).toBe(true);
    expect(requests.map((request) => request.path)).toContain("/agent-mailboxes/remote-session");
    expect(requests.map((request) => request.path)).toContain("/delegated-work-artifacts/remote-session-record");
  });
});

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
}

async function seedLocalStores(
  storePath: string,
  mailboxStorePath: string,
  sessionId: string
): Promise<SeededArtifacts> {
  const artifacts = seedArtifacts(sessionId);
  const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
  await mailboxStore.saveSession(artifacts.snapshot.session);
  for (const delivery of artifacts.snapshot.deliveries) {
    await mailboxStore.appendDelivery(delivery);
  }
  await withDelegatedWorkArtifactStore(storePath, async (store) => {
    await store.save(artifacts.sessionRecord);
    await store.save(artifacts.evalRecord);
  });
  return artifacts;
}

interface SeededArtifacts {
  readonly snapshot: AgentMailboxSnapshot;
  readonly sessionRecord: OmegaDelegatedWorkArtifactRecord;
  readonly evalRecord: OmegaDelegatedWorkArtifactRecord;
}

function seedArtifacts(sessionId: string): SeededArtifacts {
  const supervisor: AgentReference = { id: "agent:main", kind: "agent", agentId: "main", name: "Main Agent" };
  const worker: AgentReference = { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker", name: "Omega Code Worker" };
  const session = createAgentMailboxSession({
    id: sessionId,
    objective: "Read continuity evidence.",
    createdAt: "2026-06-05T00:00:00.000Z",
    participants: [
      { endpoint: supervisor, role: "main", required: true },
      { endpoint: worker, role: "worker" }
    ]
  });
  const delivery = createAgentMailboxDelivery({
    id: `${sessionId}-delivery-1`,
    sessionId,
    createdAt: "2026-06-05T00:00:01.000Z",
    status: "acknowledged",
    message: {
      id: `${sessionId}-message-1`,
      from: supervisor,
      to: worker,
      intent: "delegation",
      content: "Read the continuity evidence.",
      timestamp: "2026-06-05T00:00:01.000Z"
    },
    acknowledgement: {
      status: "handled",
      by: worker,
      at: "2026-06-05T00:00:02.000Z"
    }
  });
  const snapshot = createAgentMailboxSnapshot(session, [delivery], {
    generatedAt: "2026-06-05T00:00:03.000Z"
  });
  const interactiveSession = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
    receiptId: `${sessionId}-receipt`,
    capturedAt: "2026-06-05T00:00:04.000Z"
  });
  const sessionRecord = createOmegaDelegatedWorkArtifactRecord({
    id: `${sessionId === "remote-session" ? "remote" : "local"}-session-record`,
    artifact: interactiveSession,
    createdAt: "2026-06-05T00:00:05.000Z",
    source: "test:continuity-read-model"
  });
  const evaluation = evaluateOmegaInteractiveWorkerSession(interactiveSession, {
    evalId: `${sessionId}-eval`,
    evaluatedAt: "2026-06-05T00:00:06.000Z",
    interactiveSessionRecordId: sessionRecord.id,
    interactiveSessionRecordRef: `omega://delegated-work-artifact-records/${sessionRecord.id}`
  });
  const evalRecord = createOmegaDelegatedWorkArtifactRecord({
    id: `${sessionId === "remote-session" ? "remote" : "local"}-eval-record`,
    artifact: evaluation,
    createdAt: "2026-06-05T00:00:07.000Z",
    source: "test:continuity-read-model"
  });
  return { snapshot, sessionRecord, evalRecord };
}

function jsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

async function tempDir(tempDirs: string[]): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-continuity-read-model-"));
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

function sendJson(response: ServerResponse, status: number, body: JsonObject): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}
