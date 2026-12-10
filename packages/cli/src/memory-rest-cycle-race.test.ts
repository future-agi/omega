import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  applyConsolidation,
  rollbackConsolidation,
  type ConsolidationApplyPort,
  type MemoryConsolidationAction,
  type MemoryConsolidationPlan,
  type MemoryConsolidationProposedMutation,
  type MemoryRecord
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileMemoryStoreConsolidationPort } from "./memory-rest-cycle-apply.js";
import { ownField } from "./own-fields.js";

const NOW = "2026-11-01T00:00:00.000Z";
let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-race-"));
  storePath = path.join(tmp, "memory.json");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

function note(content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { content, scope: "workspace", workspaceId: "mem20b", kind: "working", importance: 0.3, tags: ["test"] };
}

// Same full action/plan fixture shape as packages/memory/src/memory-consolidation-apply.test.ts.
function action(
  id: string,
  kind: MemoryConsolidationAction["kind"],
  proposedMutation?: MemoryConsolidationProposedMutation
): MemoryConsolidationAction {
  return {
    id, kind, phase: "mutate", priority: "high", label: id, detail: "",
    dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [],
    evidenceRefs: [], suggestedArtifactKinds: [],
    ...(proposedMutation !== undefined ? { proposedMutation } : {})
  };
}

function plan(actions: readonly MemoryConsolidationAction[]): MemoryConsolidationPlan {
  return {
    id: "plan_mem20b", fingerprint: "plan_fp_mem20b", generatedAt: NOW,
    sourceBundleId: "bundle_src_mem20b", sourceSnapshotId: "snapshot_src_mem20b",
    status: "ready", summary: { description: "atomic apply race controls" }, actions, gates: [],
    rollback: { bundleId: "bundle_rollback_mem20b", snapshotId: "snapshot_rollback_mem20b" }
  };
}

function archive(id: string, actionId = "archive"): MemoryConsolidationAction {
  return action(actionId, "archive_working_memory", {
    kind: "archive_record", recordId: id, fromKind: "working", targetKind: "episodic", preserveProvenance: true
  });
}

function prune(id: string): MemoryConsolidationAction {
  return action("prune", "prune_memory", {
    kind: "prune_record", recordId: id, reason: "expired", preserveTombstone: true
  });
}

function apply(proposed: MemoryConsolidationPlan, store: ConsolidationApplyPort) {
  return applyConsolidation({ plan: proposed, store, apply: true, now: NOW, idFactory: (prefix) => `${prefix}_mem20b` });
}

async function diskRecord(id: string): Promise<MemoryRecord | undefined> {
  return (await new FileMemoryStore(storePath).list()).find((record) => record.id === id);
}

async function requiredDiskRecord(id: string): Promise<MemoryRecord> {
  const record = await diskRecord(id);
  if (record === undefined) throw new Error(`Missing test record ${id}`);
  return record;
}

describe("atomic file-store rest-cycle apply", () => {
  // RED-FIRST at BASE: the action lists this record, the second instance deletes it, and
  // applyConsolidationWrite then inserts the stale listed record under its old id.
  it("does not resurrect an archive target deleted after listing and before writing", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Delete this before the archive write."));
    const otherWriter = new FileMemoryStore(storePath);
    const port = fileMemoryStoreConsolidationPort(store);
    const restore = vi.spyOn(port, "restoreFromBundle");
    const originalList = port.listRecords.bind(port);
    let raced = false;
    let afterConcurrentWrite = "";
    let concurrentId = "";
    port.listRecords = async (scope) => {
      const listed = await originalList(scope);
      if (!raced) {
        raced = true;
        expect(listed.some((record) => record.id === target.id)).toBe(true);
        expect(await otherWriter.delete(target.id)).toBe(true);
        concurrentId = (await otherWriter.put(note("Keep this writer's new record too."))).id;
        afterConcurrentWrite = await readFile(storePath, "utf8");
      }
      return listed;
    };

    const receipt = await apply(plan([archive(target.id)]), port);

    expect(raced).toBe(true); // Positive control: the deterministic window actually ran.
    expect(await diskRecord(target.id)).toBeUndefined();
    expect(receipt.outcome).not.toBe("applied");
    expect(receipt.outcome).toBe("blocked");
    expect(receipt.applied).toBe(false);
    expect(receipt.appliedActions).toEqual([]);
    expect(ownField(receipt, "rollbackBundle")).toBeUndefined();
    expect(receipt.checks).toContainEqual({
      name: "plan_matches_store", status: "failed", label: "Plan matches the store",
      message: `${target.id} is not in the store; nothing was written.`
    });
    expect(restore).not.toHaveBeenCalled();
    expect(await diskRecord(concurrentId)).toBeDefined();
    expect(await readFile(storePath, "utf8")).toBe(afterConcurrentWrite);
  });

  // RED at BASE: library apply silently skips the missing target and still claims it was applied.
  it("blocks a library stale plan before any of its otherwise valid steps write", async () => {
    const store = new FileMemoryStore(storePath);
    const survivor = await store.put(note("This valid action must not write either."));
    const deleted = await store.put(note("Already deleted before apply."));
    const proposed = plan([archive(survivor.id, "archive-survivor"), archive(deleted.id, "archive-deleted")]);
    expect(await new FileMemoryStore(storePath).delete(deleted.id)).toBe(true);
    const before = await readFile(storePath, "utf8");
    const port = fileMemoryStoreConsolidationPort(store);
    const restore = vi.spyOn(port, "restoreFromBundle");

    const receipt = await apply(proposed, port);

    expect(receipt.outcome).toBe("blocked");
    expect(receipt.applied).toBe(false);
    expect(receipt.appliedActions).toEqual([]);
    expect(ownField(receipt, "rollbackBundle")).toBeUndefined();
    expect(receipt.checks).toContainEqual(expect.objectContaining({ name: "plan_matches_store", status: "failed" }));
    expect(restore).not.toHaveBeenCalled();
    expect(await readFile(storePath, "utf8")).toBe(before);
    expect(await requiredDiskRecord(survivor.id)).toEqual(survivor);
    expect(await diskRecord(deleted.id)).toBeUndefined();
  });

  it("applies a fresh plan with the existing kinds, tags, provenance and per-record log entries", async () => {
    const store = new FileMemoryStore(storePath);
    const working = await store.put({ ...note("Archive."), metadata: { kept: "archive" } });
    const episodic = await store.put({ ...note("Promote."), kind: "episodic", metadata: { kept: "promotion" } });
    const replay = await store.put({ ...note("Replay."), kind: "episodic", tags: ["test", "replayed"], metadata: { kept: "replay" } });
    const expired = await store.put(note("Prune."));
    const added: MemoryRecord = { ...note("Add."), id: "mem_mem20b_added", createdAt: NOW, updatedAt: NOW };
    const proposed = plan([
      archive(working.id),
      action("promote", "promote_procedural_memory", {
        kind: "promote_record_kind", recordId: episodic.id, fromKind: "episodic", toKind: "procedural", preserveProvenance: true
      }),
      action("replay", "replay_episode", { kind: "replay_record", recordId: replay.id, outputArtifactKinds: ["summary"] }),
      prune(expired.id),
      action("add", "write_memory_record", { kind: "add_record", record: added, preserveProvenance: true }),
      action("refresh", "refresh_retrieval_index", { kind: "refresh_retrieval_index", sourceActionIds: [], recordIds: [], blockIds: [] })
    ]);
    const operationCount = (await store.listOperations()).length;

    const receipt = await apply(proposed, fileMemoryStoreConsolidationPort(store));

    expect(receipt.outcome).toBe("applied");
    expect(receipt.applied).toBe(true);
    expect(receipt.appliedActions.map((item) => item.id)).toEqual(["archive", "promote", "replay", "prune", "add"]);
    expect(receipt.skippedActionIds).toEqual(["refresh"]);
    expect(receipt.archivedRecordIds).toEqual([working.id]);
    expect(receipt.promotedRecordIds).toEqual([episodic.id]);
    expect(receipt.prunedRecordIds).toEqual([expired.id]);
    const archived = await requiredDiskRecord(working.id);
    expect(ownField(archived, "kind")).toBe("episodic");
    expect(archived.tags).toEqual(working.tags);
    expect(archived.content).toBe(working.content);
    expect(archived.createdAt).toBe(working.createdAt);
    expect(ownField(archived, "metadata")).toEqual({
      kept: "archive", _provenance: { fromKind: "working", archivedAt: expect.any(String) }
    });
    const promoted = await requiredDiskRecord(episodic.id);
    expect(ownField(promoted, "kind")).toBe("procedural");
    expect(promoted.tags).toEqual(episodic.tags);
    expect(ownField(promoted, "metadata")).toEqual({
      kept: "promotion", _provenance: { fromKind: "episodic", promotedAt: expect.any(String) }
    });
    const replayed = await requiredDiskRecord(replay.id);
    expect(ownField(replayed, "kind")).toBe("episodic");
    expect(replayed.tags).toEqual(["test", "replayed"]);
    expect(ownField(replayed, "metadata")).toEqual({
      kept: "replay", _replay: { requestedAt: expect.any(String), outputArtifactKinds: ["summary"] }
    });
    expect(await diskRecord(expired.id)).toBeUndefined();
    const inserted = await requiredDiskRecord(added.id);
    expect(inserted.content).toBe(added.content);
    expect(inserted.tags).toEqual(added.tags);
    expect(ownField(inserted, "kind")).toBe("working");
    const newOperations = (await new FileMemoryStore(storePath).listOperations()).slice(operationCount);
    // Existing exportSnapshot logs snapshot.create before apply reaches the batch dispatch.
    expect(newOperations.filter((operation) => operation.kind === "snapshot.create")).toHaveLength(1);
    const operations = newOperations.filter((operation) => operation.kind !== "snapshot.create");
    expect(operations.map((operation) => [operation.kind, ownField(operation, "memoryId")])).toEqual([
      ["record.consolidate", working.id], ["record.consolidate", episodic.id],
      ["record.consolidate", replay.id], ["record.delete", expired.id], ["record.put", added.id]
    ]);
    expect(operations.every((operation) => ownField(operation, "before") !== undefined || operation.kind === "record.put")).toBe(true);
    expect(operations.some((operation) => operation.kind === "snapshot.restore")).toBe(false);
  });

  it("still lets an explicit operator rollback re-insert a pruned record", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Prune, then explicitly restore."));
    const port = fileMemoryStoreConsolidationPort(store);
    const restore = vi.spyOn(port, "restoreFromBundle");
    const receipt = await apply(plan([prune(target.id)]), port);

    expect(receipt.outcome).toBe("applied");
    expect(await diskRecord(target.id)).toBeUndefined();
    expect(restore).not.toHaveBeenCalled();
    expect(ownField(receipt, "rollbackBundle")).toBeDefined();
    const rollbackBatch = vi.spyOn(port as Required<Pick<ConsolidationApplyPort, "rollbackBatch">>, "rollbackBatch");
    expect((await rollbackConsolidation(receipt, port)).restored).toBe(true);
    expect(rollbackBatch).toHaveBeenCalledTimes(1); // a batch receipt rolls back through rollbackBatch (the store's restoreSnapshot)
    expect(restore).not.toHaveBeenCalled();
    expect(await requiredDiskRecord(target.id)).toEqual(target);
  });

  it("rechecks fromKind after listing instead of overwriting another writer's promotion", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Another writer promotes this first."));
    const port = fileMemoryStoreConsolidationPort(store);
    const restore = vi.spyOn(port, "restoreFromBundle");
    const originalList = port.listRecords.bind(port);
    let raced = false;
    let afterPromotion = "";
    port.listRecords = async (scope) => {
      const listed = await originalList(scope);
      if (!raced) {
        raced = true;
        await new FileMemoryStore(storePath).applyConsolidationWrite({ ...target, kind: "semantic" });
        afterPromotion = await readFile(storePath, "utf8");
      }
      return listed;
    };

    const receipt = await apply(plan([archive(target.id)]), port);

    expect(raced).toBe(true);
    expect(receipt.outcome).toBe("blocked");
    expect(receipt.checks).toContainEqual(expect.objectContaining({
      name: "plan_matches_store", status: "failed", message: `${target.id} is semantic now, not working; nothing was written.`
    }));
    expect(restore).not.toHaveBeenCalled();
    expect(ownField(await requiredDiskRecord(target.id), "kind")).toBe("semantic");
    expect(await readFile(storePath, "utf8")).toBe(afterPromotion);
  });

  it("refuses add_record when its planned id already exists", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("An existing record is not a new insertion."));
    const port = fileMemoryStoreConsolidationPort(store);
    const restore = vi.spyOn(port, "restoreFromBundle");
    const before = await readFile(storePath, "utf8");

    const receipt = await apply(plan([
      action("add", "write_memory_record", { kind: "add_record", record: target, preserveProvenance: true })
    ]), port);

    expect(receipt.outcome).toBe("blocked");
    expect(receipt.checks).toContainEqual(expect.objectContaining({
      name: "plan_matches_store", status: "failed", message: `${target.id} is already in the store; nothing was written.`
    }));
    expect(restore).not.toHaveBeenCalled();
    expect(await readFile(storePath, "utf8")).toBe(before);
  });

  it("transforms the locked current tags and metadata, not the earlier list result", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Concurrent metadata must survive."));
    const port = fileMemoryStoreConsolidationPort(store);
    const originalList = port.listRecords.bind(port);
    let raced = false;
    port.listRecords = async (scope) => {
      const listed = await originalList(scope);
      if (!raced) {
        raced = true;
        await new FileMemoryStore(storePath).applyConsolidationWrite({
          ...target, tags: ["concurrent"], metadata: { concurrent: true }
        });
      }
      return listed;
    };

    const receipt = await apply(plan([archive(target.id)]), port);

    expect(raced).toBe(true);
    expect(receipt.outcome).toBe("applied");
    const archived = await requiredDiskRecord(target.id);
    expect(archived.tags).toEqual(["concurrent"]);
    expect(ownField(archived, "metadata")).toMatchObject({ concurrent: true, _provenance: { fromKind: "working" } });
  });

  it("counts only written steps if an earlier step in the batch already removed a target", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Prune before a dependent replay."));
    const replay = {
      ...action("replay", "replay_episode", { kind: "replay_record", recordId: target.id, outputArtifactKinds: ["summary"] }),
      dependsOnActionIds: ["prune"]
    };
    const receipt = await apply(plan([replay, prune(target.id)]), fileMemoryStoreConsolidationPort(store));

    expect(receipt.outcome).toBe("applied");
    expect(receipt.appliedActions.map((item) => item.id)).toEqual(["prune"]);
    expect(receipt.skippedActionIds).toEqual(["replay"]);
    expect(await diskRecord(target.id)).toBeUndefined();
  });

  it("keeps the per-action path working for a port without the optional batch capability", async () => {
    const store = new FileMemoryStore(storePath);
    const target = await store.put(note("Legacy adapter positive control."));
    const original = fileMemoryStoreConsolidationPort(store);
    const putRecord = vi.fn(original.putRecord);
    const port: ConsolidationApplyPort = {
      takePriorBundle: original.takePriorBundle,
      restoreFromBundle: original.restoreFromBundle,
      putRecord, deleteRecord: original.deleteRecord, listRecords: original.listRecords
    };

    const receipt = await apply(plan([archive(target.id)]), port);

    expect(receipt.outcome).toBe("applied");
    expect(putRecord).toHaveBeenCalledTimes(1);
    expect(ownField(await requiredDiskRecord(target.id), "kind")).toBe("episodic");
  });
});
