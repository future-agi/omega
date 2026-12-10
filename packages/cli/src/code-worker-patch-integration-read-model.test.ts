import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  omegaDelegatedWorkArtifactRecordToJson,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaDelegatedWorkArtifactStore,
  type OmegaInteractiveWorkerSession
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { delegatedWorkRecordRef } from "./code-worker-patch-integration-proof.js";
import { loadCodeWorkerPatchIntegrationProof } from "./code-worker-patch-integration-read-model.js";

describe("code-worker patch integration read model", () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => closeServer(server)));
    servers.length = 0;
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("loads direct patch refs and related lifecycle records from candidate sessions", async () => {
    const patch = delegatedRecord({
      id: "patch-direct",
      sessionId: "patch-session",
      status: "captured",
      artifact: { sessionId: "patch-session" }
    });
    const patchRef = delegatedWorkRecordRef(patch);
    const policy = delegatedRecord({
      id: "policy-direct",
      kind: "worker_patch_policy_eval",
      sessionId: "patch-session",
      status: "passed",
      artifact: { metadata: { patchRecordId: "patch-direct" }, evidenceRefs: [patchRef] }
    });
    const review = delegatedRecord({
      id: "review-direct",
      kind: "code_review_receipt",
      sessionId: "patch-session",
      status: "approved",
      artifact: { patchRefs: [patchRef] }
    });
    const merge = delegatedRecord({
      id: "merge-direct",
      kind: "merge_reconciliation_receipt",
      sessionId: "patch-session",
      status: "merged",
      artifact: { acceptedPatchRefs: [patchRef], receiptId: "merge-direct" }
    });
    const rest = delegatedRecord({
      id: "rest-direct",
      kind: "rest_cycle_consolidation",
      sessionId: "patch-session",
      status: "ready",
      artifact: { mergeReceiptIds: ["merge-direct"] }
    });
    const gate = delegatedRecord({
      id: "gate-direct",
      kind: "code_worker_patch_release_gate",
      sessionId: "patch-session",
      status: "consolidated",
      artifact: { metadata: { patchRecordRef: patchRef } }
    });

    const proof = await loadCodeWorkerPatchIntegrationProof({
      store: inMemoryStore([patch, policy, review, merge, rest, gate]),
      sessionId: "main-session",
      latestSession: interactiveSession({ artifactRefs: [patchRef] }),
      required: true,
      requireLifecycle: true
    });

    expect(proof).toMatchObject({
      status: "passed",
      passed: true,
      patchCaptures: 1,
      patchPolicyPassed: true,
      reviewApproved: true,
      mergeAcceptedPatch: true,
      restCycleReady: true,
      patchReleaseGateConsolidated: true,
      blockers: []
    });
    expect(proof.capturedPatchRecordRefs).toEqual([patchRef]);
    expect(proof.patchPolicyRecordRefs).toEqual([delegatedWorkRecordRef(policy)]);
    expect(proof.codeReviewRecordRefs).toEqual([delegatedWorkRecordRef(review)]);
    expect(proof.mergeRecordRefs).toEqual([delegatedWorkRecordRef(merge)]);
    expect(proof.restCycleRecordRefs).toEqual([delegatedWorkRecordRef(rest)]);
    expect(proof.patchReleaseGateRecordRefs).toEqual([delegatedWorkRecordRef(gate)]);
  });

  it("falls back to the requested continuity session when no direct patch ref exists", async () => {
    const patch = delegatedRecord({
      id: "patch-session",
      sessionId: "main-session",
      status: "captured",
      artifact: { sessionId: "main-session" }
    });

    const proof = await loadCodeWorkerPatchIntegrationProof({
      store: inMemoryStore([patch]),
      sessionId: "main-session",
      latestSession: interactiveSession({
        evidenceRefs: [
          "omega://delegated-work-artifact-records/missing-record",
          "omega://unrelated/not-a-record"
        ]
      }),
      required: false,
      requireLifecycle: false
    });

    expect(proof).toMatchObject({
      status: "needs_review",
      passed: true,
      patchCaptures: 1,
      patchPolicyPassed: false,
      reviewApproved: false,
      mergeAcceptedPatch: false
    });
    expect(proof.capturedPatchRecordRefs).toEqual([delegatedWorkRecordRef(patch)]);
    expect(proof.blockers).toEqual([
      "Patch policy eval is missing or not passed for 1 captured patch.",
      "No approved code review receipt covers the captured patch.",
      "No merge reconciliation receipt accepts the captured patch."
    ]);
  });

  it("loads patch records from a local store path", async () => {
    const temp = await tempDir(tempDirs);
    const storePath = path.join(temp, "delegated-work.json");
    const patch = delegatedRecord({
      id: "patch-store-path",
      sessionId: "store-session",
      status: "captured",
      artifact: workerPatchCaptureArtifact("patch-store-path", "store-session")
    });
    await withDelegatedWorkArtifactStore(storePath, async (store) => {
      await store.save(patch);
    });

    const proof = await loadCodeWorkerPatchIntegrationProof({
      storePath,
      sessionId: "store-session",
      required: false,
      requireLifecycle: false
    });

    expect(proof.patchCaptures).toBe(1);
    expect(proof.capturedPatchRecordRefs).toEqual([delegatedWorkRecordRef(patch)]);
  });

  it("loads patch records from hosted direct fetches and session/kind listings with auth", async () => {
    const patch = delegatedRecord({
      id: "patch-hosted",
      sessionId: "hosted-patch-session",
      status: "captured",
      artifact: { sessionId: "hosted-patch-session" }
    });
    const patchRef = delegatedWorkRecordRef(patch);
    const policy = delegatedRecord({
      id: "policy-hosted",
      kind: "worker_patch_policy_eval",
      sessionId: "hosted-patch-session",
      status: "passed",
      artifact: { metadata: { patchRecordId: "patch-hosted" }, evidenceRefs: [patchRef] }
    });
    const requests: CapturedRequest[] = [];
    const records = [patch, policy];
    const serverUrl = await listen(servers, async (request, response) => {
      requests.push({
        method: request.method ?? "GET",
        path: request.url ?? "/",
        authorization: request.headers.authorization
      });
      if (request.method === "GET" && request.url === "/delegated-work-artifacts/patch-hosted") {
        sendJson(response, 200, { delegatedWorkArtifact: jsonObject(omegaDelegatedWorkArtifactRecordToJson(patch)) });
        return;
      }
      if (request.method === "GET" && request.url?.startsWith("/delegated-work-artifacts?")) {
        const url = new URL(request.url, "http://127.0.0.1");
        const sessionId = url.searchParams.get("sessionId");
        const kind = url.searchParams.get("kind");
        sendJson(response, 200, {
          delegatedWorkArtifacts: records
            .filter((record) => record.sessionId === sessionId && record.kind === kind)
            .map((record) => jsonObject(omegaDelegatedWorkArtifactRecordToJson(record)))
        });
        return;
      }
      sendJson(response, 404, { error: "unexpected" });
    });

    const proof = await loadCodeWorkerPatchIntegrationProof({
      serverUrl,
      auth: { enabled: true, headers: { authorization: "Bearer patch-token" } },
      sessionId: "hosted-main-session",
      latestSession: interactiveSession({ evidenceRefs: [patchRef] }),
      required: false,
      requireLifecycle: false
    });

    expect(proof.capturedPatchRecordRefs).toEqual([patchRef]);
    expect(proof.patchPolicyPassed).toBe(true);
    expect(requests.every((request) => request.authorization === "Bearer patch-token")).toBe(true);
    expect(requests.map((request) => request.path)).toContain("/delegated-work-artifacts/patch-hosted");
    expect(requests.some((request) =>
      request.path.includes("sessionId=hosted-patch-session") &&
      request.path.includes("kind=worker_patch_policy_eval")
    )).toBe(true);
  });

  it("discovers candidate sessions independently from artifact and record session ids", async () => {
    const artifactPatch = delegatedRecord({
      id: "patch-artifact-session",
      status: "captured",
      artifact: { sessionId: "artifact-only-session" }
    });
    const recordPatch = delegatedRecord({
      id: "patch-record-session",
      sessionId: "record-only-session",
      status: "captured",
      artifact: {}
    });
    const artifactPolicy = delegatedRecord({
      id: "policy-artifact-session",
      kind: "worker_patch_policy_eval",
      sessionId: "artifact-only-session",
      status: "passed",
      artifact: {
        metadata: { patchRecordId: "patch-artifact-session" },
        evidenceRefs: [delegatedWorkRecordRef(artifactPatch)]
      }
    });
    const recordPolicy = delegatedRecord({
      id: "policy-record-session",
      kind: "worker_patch_policy_eval",
      sessionId: "record-only-session",
      status: "passed",
      artifact: {
        metadata: { patchRecordId: "patch-record-session" },
        evidenceRefs: [delegatedWorkRecordRef(recordPatch)]
      }
    });
    const proof = await loadCodeWorkerPatchIntegrationProof({
      store: inMemoryStore([artifactPatch, recordPatch, artifactPolicy, recordPolicy]),
      sessionId: "main-session",
      latestSession: interactiveSession({
        evidenceRefs: [delegatedWorkRecordRef(artifactPatch)],
        artifactRefs: [delegatedWorkRecordRef(recordPatch)]
      }),
      required: false,
      requireLifecycle: false
    });

    expect(proof.capturedPatchRecordRefs).toEqual([
      delegatedWorkRecordRef(artifactPatch),
      delegatedWorkRecordRef(recordPatch)
    ]);
    expect(proof.patchPolicyPassed).toBe(true);
    expect(proof.patchPolicyRecordRefs).toEqual([
      delegatedWorkRecordRef(artifactPolicy),
      delegatedWorkRecordRef(recordPolicy)
    ]);
  });
});

interface CapturedRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
}

function inMemoryStore(records: readonly OmegaDelegatedWorkArtifactRecord[]): OmegaDelegatedWorkArtifactStore {
  const byId = new Map(records.map((record) => [record.id, record]));
  return {
    get: async (id: string) => byId.get(id),
    list: async (filter?: { readonly kind?: string; readonly sessionId?: string }) => records.filter((record) =>
      (filter?.kind === undefined || record.kind === filter.kind) &&
      (filter?.sessionId === undefined || record.sessionId === filter.sessionId)
    )
  } as unknown as OmegaDelegatedWorkArtifactStore;
}

function interactiveSession(input: {
  readonly evidenceRefs?: readonly string[];
  readonly artifactRefs?: readonly string[];
}): OmegaInteractiveWorkerSession {
  return {
    evidenceRefs: input.evidenceRefs ?? [],
    artifactRefs: input.artifactRefs ?? []
  } as unknown as OmegaInteractiveWorkerSession;
}

function delegatedRecord(input: {
  readonly id: string;
  readonly kind?: string;
  readonly status?: string;
  readonly sessionId?: string;
  readonly createdAt?: string;
  readonly artifact?: unknown;
}): OmegaDelegatedWorkArtifactRecord {
  const kind = input.kind ?? "worker_patch_capture";
  const status = input.status ?? "captured";
  const createdAt = input.createdAt ?? "2026-06-05T00:00:00.000Z";
  return {
    id: input.id,
    artifactId: `${input.id}-artifact`,
    protocol: "omega-test-artifact/v0",
    kind,
    status,
    createdAt,
    artifactCreatedAt: createdAt,
    sessionId: input.sessionId,
    fingerprint: `${input.id}-fingerprint`,
    tags: [],
    summary: {},
    artifact: input.artifact ?? { protocol: "omega-test-artifact/v0", kind, status, createdAt }
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}

function workerPatchCaptureArtifact(captureId: string, sessionId: string): JsonObject {
  return {
    protocol: "omega-worker-patch-capture/v0",
    captureId,
    fingerprint: `${captureId}-fingerprint`,
    createdAt: "2026-06-05T00:00:00.000Z",
    method: "git_diff",
    status: "captured",
    sessionId,
    files: [],
    stats: {
      filesChanged: 0,
      additions: 0,
      deletions: 0,
      modified: 0,
      added: 0,
      deleted: 0,
      renamed: 0,
      binaryFiles: 0
    },
    diffTruncated: false,
    diffRedacted: false,
    diffByteLength: 0,
    omittedFiles: 0,
    evidenceRefs: [],
    summary: "Captured empty test patch."
  };
}

function jsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

async function tempDir(tempDirs: string[]): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-patch-integration-read-model-"));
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
