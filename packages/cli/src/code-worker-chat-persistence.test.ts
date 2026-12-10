import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDelegatedWorkSession,
  createOmegaDelegatedWorkArtifactRecord,
  omegaDelegatedWorkArtifactRecordToJson,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord,
  type RunOutput
} from "@omega/core";
import type { OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import {
  codeWorkerChatPersistenceTargetFromArgs,
  saveCodeWorkerDelegatedSessionFromRun
} from "./code-worker-chat-persistence.js";
import type { SaveCodeWorkerDelegatedSessionFromRunInput } from "./code-worker-delegated-session-persistence.js";

describe("code-worker chat persistence", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => closeServer(server)));
    servers.length = 0;
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("does not save delegated-session evidence when no chat persistence target is configured", async () => {
    expect(codeWorkerChatPersistenceTargetFromArgs([])).toBeUndefined();
    await expect(saveCodeWorkerDelegatedSessionFromRun([], runInput())).resolves.toBeUndefined();
  });

  it("saves delegated-session evidence to a local delegated-work artifact store", async () => {
    const storePath = path.join(await tempDir(tempDirs), "delegated-work.json");

    const record = await saveCodeWorkerDelegatedSessionFromRun([
      "--store",
      storePath,
      "--record-id",
      "local-delegated-record"
    ], runInput());

    expect(record).toMatchObject({
      id: "local-delegated-record",
      kind: "delegated_work_session"
    });
    const stored = await withDelegatedWorkArtifactStore(storePath, (store) => store.get("local-delegated-record"));
    expect(stored).toMatchObject({
      id: "local-delegated-record",
      kind: "delegated_work_session"
    });
  });

  it("saves delegated-session evidence to hosted delegated-work routes through server-url aliases", async () => {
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

    const target = codeWorkerChatPersistenceTargetFromArgs([
      "--server-url",
      `${serverUrl}/`,
      "--server-api-key-env",
      "OMEGA_SERVER_KEY",
      "--store",
      "/tmp/should-not-win.json"
    ], { env: { OMEGA_SERVER_KEY: "  hosted-token  " } });
    expect(target).toMatchObject({
      kind: "server",
      storePath: `${serverUrl}/delegated-work-artifacts`
    });

    const record = await saveCodeWorkerDelegatedSessionFromRun([
      "--server-url",
      `${serverUrl}/`,
      "--server-api-key-env",
      "OMEGA_SERVER_KEY",
      "--store",
      "/tmp/should-not-win.json",
      "--record-id",
      "hosted-delegated-record"
    ], runInput(), { env: { OMEGA_SERVER_KEY: "  hosted-token  " } });

    expect(record).toMatchObject({
      id: "hosted-delegated-record",
      kind: "delegated_work_session"
    });
    expect(requests.map((request) => [request.method, request.path])).toEqual([
      ["POST", "/delegated-work-artifacts"]
    ]);
    expect(requests[0]!.authorization).toBe("Bearer hosted-token");
    expect(requests[0]!.body).toMatchObject({
      id: "hosted-delegated-record",
      artifact: {
        protocol: "omega-delegated-work-session/v0",
        sessionId: "delegated-code-worker-run-1"
      }
    });
  });

  it("fails hosted saves before posting when the configured auth env is missing", async () => {
    const requests: CapturedRequest[] = [];
    const serverUrl = await listen(servers, async (request, response) => {
      requests.push({ method: request.method ?? "GET", path: request.url ?? "/", authorization: request.headers.authorization, body: await readBody(request) });
      sendJson(response, 500, { error: "should_not_post" });
    });

    await expect(saveCodeWorkerDelegatedSessionFromRun([
      "--server",
      serverUrl,
      "--server-api-key-env",
      "MISSING_SERVER_KEY"
    ], runInput(), { env: {} })).rejects.toThrow("Environment variable MISSING_SERVER_KEY is required by --server-api-key-env.");
    expect(requests).toEqual([]);
  });
});

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: JsonObject | undefined;
}

function runInput(): SaveCodeWorkerDelegatedSessionFromRunInput {
  return {
    now: "2026-06-05T00:00:00.000Z",
    task: "Persist code-worker chat evidence.",
    sandboxRoot: "/tmp/omega-workspace",
    providerId: "provider-1",
    output: runOutput(),
    profile: profile()
  };
}

function runOutput(): RunOutput {
  return {
    id: "run-1",
    agentId: "omega-code-worker",
    sessionId: "runtime-session-1",
    content: "done",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-1"
  };
}

function profile(): OmegaTerminalWorkerProfile {
  return {
    profileId: "profile-1",
    name: "Profile One",
    adapterManifest: { adapterId: "adapter-1" }
  } as unknown as OmegaTerminalWorkerProfile;
}

function recordFromBody(body: JsonObject | undefined): OmegaDelegatedWorkArtifactRecord {
  const artifactInput = body?.artifact;
  return createOmegaDelegatedWorkArtifactRecord({
    id: typeof body?.id === "string" ? body.id : "hosted-delegated-record",
    artifact: createDelegatedWorkSession(
      typeof artifactInput === "object" && artifactInput !== null && !Array.isArray(artifactInput)
        ? artifactInput as Parameters<typeof createDelegatedWorkSession>[0]
        : {
            sessionId: "delegated-code-worker-run-1",
            objective: "Persist code-worker chat evidence.",
            status: "succeeded",
            worker: { id: "omega-code-worker", kind: "agent" },
            integrator: { id: "agent:main", kind: "agent" },
            createdAt: "2026-06-05T00:00:00.000Z",
            updatedAt: "2026-06-05T00:00:00.000Z"
          }
    ),
    createdAt: "2026-06-05T00:00:00.000Z",
    source: typeof body?.source === "string" ? body.source : "omega-cli:code-worker-chat",
    ...(Array.isArray(body?.tags) ? { tags: body.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
    ...(typeof body?.metadata === "object" && body.metadata !== null && !Array.isArray(body.metadata)
      ? { metadata: body.metadata as JsonObject }
      : {})
  });
}

function jsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

async function tempDir(tempDirs: string[]): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-chat-persistence-"));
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
