import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  FileOmegaDelegatedWorkerAdapterStore,
  InMemoryOmegaDelegatedWorkerAdapterStore,
  createOmegaDelegatedWorkerAdapterManifest,
  createOmegaDelegatedWorkerAdapterRecord,
  filterOmegaDelegatedWorkerAdapterRecords,
  parseOmegaDelegatedWorkerAdapterManifest
} from "./index.js";

describe("delegated worker adapter store", () => {
  it("persists worker adapter manifests with capability filters and summaries", async () => {
    const implementer = createOmegaDelegatedWorkerAdapterManifest({
      adapterId: "worker-adapter:implementer",
      createdAt: "2026-06-01T12:00:00.000Z",
      name: "Implementer Worker",
      runtimeKind: "code_worker",
      command: "agent-cli",
      args: ["--patch"],
      roles: ["implementer"],
      capabilityRefs: ["code_edit", "test_execution", "shell"]
    });
    const reviewer = createOmegaDelegatedWorkerAdapterManifest({
      adapterId: "worker-adapter:reviewer",
      createdAt: "2026-06-01T12:01:00.000Z",
      name: "Reviewer Worker",
      runtimeKind: "review_worker",
      command: "review-cli",
      roles: ["reviewer"],
      capabilityRefs: ["code_review", "test_execution"]
    });
    const store = new InMemoryOmegaDelegatedWorkerAdapterStore();
    const implementerRecord = await store.save({ manifest: implementer, source: "unit", tags: ["primary"] });
    const reviewerRecord = await store.save({ manifest: reviewer, source: "unit", tags: ["review"] });

    expect(implementerRecord).toMatchObject({
      adapterId: "worker-adapter:implementer",
      runtimeKind: "code_worker",
      mode: "single_command",
      source: "unit",
      tags: expect.arrayContaining(["delegated-worker-adapter", "code_worker", "implementer", "code_edit", "primary"]),
      summary: expect.objectContaining({
        adapterId: "worker-adapter:implementer",
        releaseGate: "delegated_work_ready",
        reviewRequired: true,
        mergeRequired: true,
        restCycleRequired: true
      })
    });
    await expect(store.save({ manifest: implementer, source: "unit", tags: ["primary"] })).resolves.toMatchObject({
      id: implementerRecord.id,
      fingerprint: implementerRecord.fingerprint
    });
    await expect(store.list({ role: "reviewer" })).resolves.toEqual([expect.objectContaining({ id: reviewerRecord.id })]);
    await expect(store.list({ capability: "code_edit" })).resolves.toEqual([expect.objectContaining({ id: implementerRecord.id })]);
    expect(filterOmegaDelegatedWorkerAdapterRecords(
      [implementerRecord, reviewerRecord],
      { runtimeKind: "review_worker", capability: "code_review" }
    )).toEqual([expect.objectContaining({ id: reviewerRecord.id })]);
  });

  it("round-trips records through the file store and rejects identity conflicts", async () => {
    const manifest = createOmegaDelegatedWorkerAdapterManifest({
      adapterId: "worker-adapter:file-store",
      createdAt: "2026-06-01T12:05:00.000Z",
      name: "File Store Worker",
      command: "agent-cli",
      envVarRefs: ["OMEGA_WORKER_TOKEN"],
      roles: ["implementer"],
      capabilityRefs: ["code_edit", "shell"]
    });
    const dir = await mkdtemp(path.join(tmpdir(), "omega-delegated-worker-adapter-"));
    const storePath = path.join(dir, "delegated-worker-adapters.json");
    const store = new FileOmegaDelegatedWorkerAdapterStore(storePath);
    const record = await store.save({ id: "worker-adapter-record", manifest, source: "unit" });

    await expect(store.get("worker-adapter-record")).resolves.toMatchObject({
      adapterId: "worker-adapter:file-store",
      fingerprint: record.fingerprint
    });
    const reloaded = new FileOmegaDelegatedWorkerAdapterStore(storePath);
    await expect(reloaded.list({ source: "unit" })).resolves.toEqual([
      expect.objectContaining({ id: "worker-adapter-record" })
    ]);
    expect(parseOmegaDelegatedWorkerAdapterManifest(record.manifest)).toMatchObject({
      protocol: "omega-delegated-worker-adapter-manifest/v0",
      adapterId: "worker-adapter:file-store"
    });

    const conflicting = createOmegaDelegatedWorkerAdapterManifest({
      adapterId: "worker-adapter:file-store",
      createdAt: "2026-06-01T12:06:00.000Z",
      name: "File Store Worker Changed",
      command: "changed-cli",
      roles: ["implementer"],
      capabilityRefs: ["code_edit", "shell"]
    });
    await expect(reloaded.save({ id: "worker-adapter-record", manifest: conflicting, source: "unit" }))
      .rejects.toThrow(/identity conflict/);
  });

  it("creates normalized records directly for CLI wrappers", () => {
    const manifest = createOmegaDelegatedWorkerAdapterManifest({
      adapterId: "worker-adapter:wrapper",
      createdAt: "2026-06-01T12:10:00.000Z",
      command: "agent-cli",
      roles: ["researcher"],
      capabilityRefs: ["research", "planning"]
    });
    const record = createOmegaDelegatedWorkerAdapterRecord({
      manifest,
      source: "cli",
      tags: ["research"],
      createdAt: "2026-06-01T12:11:00.000Z"
    });

    expect(record).toMatchObject({
      adapterId: "worker-adapter:wrapper",
      runtimeKind: "terminal_worker",
      source: "cli",
      tags: expect.arrayContaining(["delegated-worker-adapter", "researcher", "research"]),
      summary: expect.objectContaining({
        taskDelivery: "stdin",
        capabilities: ["research", "planning"]
      })
    });
  });
});
