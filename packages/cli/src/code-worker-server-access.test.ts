import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  createAgentEndpoint,
  createAgentMailboxDelivery,
  createAgentMailboxSession,
  createDelegatedWorkSession,
  createOmegaDelegatedWorkArtifactRecord,
  omegaDelegatedWorkArtifactRecordToJson,
  type JsonObject
} from "@omega/core";
import {
  appendRemoteAgentMailboxDelivery,
  codeWorkerServerAuthFromArgs,
  codeWorkerServerUrlFromArgs,
  ensureRemoteAgentMailboxSession,
  normalizeCodeWorkerServerUrl,
  saveRemoteDelegatedWorkArtifactRecord
} from "./code-worker-server-access.js";

describe("code-worker server access", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => closeServer(server)));
    servers.length = 0;
  });

  it("normalizes server urls and builds auth from environment handles", () => {
    expect(codeWorkerServerUrlFromArgs(["--server", "http://127.0.0.1:8787///"])).toBe("http://127.0.0.1:8787");
    expect(codeWorkerServerUrlFromArgs(["--server-url", "http://127.0.0.1:8788/"])).toBe("http://127.0.0.1:8788");
    expect(codeWorkerServerUrlFromArgs([])).toBeUndefined();
    expect(normalizeCodeWorkerServerUrl("http://127.0.0.1:8789///")).toBe("http://127.0.0.1:8789");

    expect(codeWorkerServerAuthFromArgs([], { env: {} })).toEqual({ enabled: false, headers: {} });
    expect(codeWorkerServerAuthFromArgs(["--server-api-key-env", "OMEGA_SERVER_KEY"], {
      env: { OMEGA_SERVER_KEY: "  server-secret  " }
    })).toEqual({
      enabled: true,
      headers: { authorization: "Bearer server-secret" }
    });
    expect(() => codeWorkerServerAuthFromArgs(["--server-api-key-env", "MISSING_KEY"], { env: {} })).toThrow(
      "Environment variable MISSING_KEY is required by --server-api-key-env."
    );
  });

  it("creates remote mailbox sessions only when missing", async () => {
    const requests: CapturedRequest[] = [];
    const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main" });
    const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
    const session = createAgentMailboxSession({
      id: "server-session",
      participants: [
        { endpoint: main, role: "main", required: true },
        { endpoint: worker, role: "worker" }
      ],
      objective: "Server access session"
    });
    const serverUrl = await listen(servers, async (request, response) => {
      const body = await readBody(request);
      requests.push({ method: request.method ?? "GET", path: request.url ?? "/", authorization: request.headers.authorization, body });
      if (request.method === "GET" && request.url === "/agent-mailboxes/server-session") {
        sendJson(response, 404, { error: "not_found" });
        return;
      }
      if (request.method === "POST" && request.url === "/agent-mailboxes") {
        sendJson(response, 201, { agentMailbox: jsonObject(agentMailboxSessionToJson(session)) });
        return;
      }
      sendJson(response, 404, { error: "unexpected" });
    });

    const result = await ensureRemoteAgentMailboxSession(serverUrl, auth(), "server-session", {
      id: "server-session",
      participants: session.participants,
      objective: "Server access session"
    });

    expect(result).toMatchObject({ id: "server-session", objective: "Server access session" });
    expect(requests.map((request) => [request.method, request.path])).toEqual([
      ["GET", "/agent-mailboxes/server-session"],
      ["POST", "/agent-mailboxes"]
    ]);
    expect(requests[1]!.authorization).toBe("Bearer server-token");
    expect(requests[1]!.body).toMatchObject({ id: "server-session", objective: "Server access session" });
  });

  it("reuses existing remote mailbox sessions without posting a create request", async () => {
    const requests: CapturedRequest[] = [];
    const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main" });
    const session = createAgentMailboxSession({
      id: "existing-session",
      participants: [
        { endpoint: main, role: "main", required: true }
      ],
      objective: "Existing server access session"
    });
    const serverUrl = await listen(servers, async (request, response) => {
      const body = await readBody(request);
      requests.push({ method: request.method ?? "GET", path: request.url ?? "/", authorization: request.headers.authorization, body });
      if (request.method === "GET" && request.url === "/agent-mailboxes/existing-session") {
        sendJson(response, 200, {
          snapshot: {
            protocol: "omega-agent-mailbox-snapshot/v0",
            session: jsonObject(agentMailboxSessionToJson(session)),
            deliveries: [],
            summary: { deliveryCount: 0 }
          }
        });
        return;
      }
      sendJson(response, 404, { error: "unexpected" });
    });

    const result = await ensureRemoteAgentMailboxSession(serverUrl, auth(), "existing-session", {
      id: "existing-session",
      participants: session.participants,
      objective: "Existing server access session"
    });

    expect(result).toMatchObject({ id: "existing-session", objective: "Existing server access session" });
    expect(requests.map((request) => [request.method, request.path])).toEqual([
      ["GET", "/agent-mailboxes/existing-session"]
    ]);
  });

  it("appends remote mailbox deliveries and saves delegated-work records as JSON objects", async () => {
    const requests: CapturedRequest[] = [];
    const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main" });
    const worker = createAgentEndpoint({ id: "agent:worker", kind: "agent", agentId: "worker" });
    const delivery = createAgentMailboxDelivery({
      id: "delivery-1",
      sessionId: "server-session",
      message: {
        id: "message-1",
        from: main,
        to: worker,
        intent: "delegation",
        content: "Run the server access test",
        timestamp: "2026-06-05T00:00:00.000Z"
      },
      createdAt: "2026-06-05T00:00:00.000Z"
    });
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "delegated-record-1",
      artifact: createDelegatedWorkSession({
        sessionId: "delegated-session-1",
        objective: "Prove server access save",
        status: "succeeded",
        worker: { id: "agent:worker", kind: "agent" },
        integrator: { id: "agent:main", kind: "agent" },
        createdAt: "2026-06-05T00:00:00.000Z",
        updatedAt: "2026-06-05T00:00:00.000Z"
      }),
      createdAt: "2026-06-05T00:00:00.000Z",
      source: "test:server-access"
    });
    const serverUrl = await listen(servers, async (request, response) => {
      const body = await readBody(request);
      requests.push({ method: request.method ?? "GET", path: request.url ?? "/", authorization: request.headers.authorization, body });
      if (request.method === "POST" && request.url === "/agent-mailboxes/server-session/deliveries") {
        sendJson(response, 201, { delivery: jsonObject(agentMailboxDeliveryToJson(delivery)) });
        return;
      }
      if (request.method === "POST" && request.url === "/delegated-work-artifacts") {
        sendJson(response, 201, { delegatedWorkArtifact: jsonObject(omegaDelegatedWorkArtifactRecordToJson(record)) });
        return;
      }
      sendJson(response, 404, { error: "unexpected" });
    });

    const deliveryResult = await appendRemoteAgentMailboxDelivery(serverUrl, auth(), "server-session", {
      id: "delivery-1",
      sessionId: "server-session",
      message: delivery.message,
      createdAt: "2026-06-05T00:00:00.000Z"
    });
    const recordResult = await saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth(), {
      id: "delegated-record-1",
      artifact: record.artifact,
      source: "test:server-access"
    });

    expect(deliveryResult).toMatchObject({ id: "delivery-1", sessionId: "server-session" });
    expect(recordResult).toMatchObject({ id: "delegated-record-1", kind: "delegated_work_session" });
    expect(requests.map((request) => [request.method, request.path])).toEqual([
      ["POST", "/agent-mailboxes/server-session/deliveries"],
      ["POST", "/delegated-work-artifacts"]
    ]);
    expect(requests.every((request) => request.authorization === "Bearer server-token")).toBe(true);
    expect(requests[0]!.body).toMatchObject({
      id: "delivery-1",
      message: {
        content: "Run the server access test"
      }
    });
    expect(requests[1]!.body).toMatchObject({ id: "delegated-record-1", source: "test:server-access" });
  });

  it("rejects non-object remote save bodies before posting", async () => {
    await expect(saveRemoteDelegatedWorkArtifactRecord("http://127.0.0.1:1", auth(), ["not", "object"])).rejects.toThrow(
      "Expected JSON object."
    );
  });
});

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: JsonObject | undefined;
}

function auth() {
  return { enabled: true, headers: { authorization: "Bearer server-token" } };
}

async function listen(
  servers: Server[],
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
): Promise<string> {
  const server = createServer((request, response) => {
    handler(request, response).catch((error) => {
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
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function readBody(request: IncomingMessage): Promise<JsonObject | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") {
    return undefined;
  }
  return JSON.parse(text) as JsonObject;
}

function sendJson(response: ServerResponse, status: number, body: JsonObject): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

function jsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
