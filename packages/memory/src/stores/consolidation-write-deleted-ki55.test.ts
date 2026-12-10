import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConsolidationRecordWrite } from "./memory.js";
import type { MemoryRecord } from "../types.js";
import { applyConsolidation, type ConsolidationApplyPort } from "../memory-consolidation-apply.js";

/**
 * Known issue 55: `applyConsolidationWrite` inserts a record it does not find, so a consolidation write carrying a copy
 * its caller read before a delete put the deleted record back, whether the delete committed before the call or while the
 * write waited for the file lock. A write that is a copy of the deleted record (its `createdAt`, content, scope, tenancy and
 * importance) is refused, and the record stays deleted. A new record written under the deleted id after a fresh read, or
 * a replacement with other content, is still inserted: tests elsewhere replace a record that way.
 */
let tmp: string;
let file: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ki55-consolidation-"));
  file = path.join(tmp, "memory.json");
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

const note = (content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> =>
  ({ content, scope: "workspace", workspaceId: "acme", kind: "working", importance: 0.3, tags: [] });

/**
 * The write a consolidation makes from a record it read: the listed record spread, archived and tagged, as the legacy
 * apply's `archive_record` and the conversation-fact update build it (its `createdAt` and `updatedAt` travel with it).
 */
function archived(record: MemoryRecord) {
  return { ...record, kind: "episodic" as const, tags: [...record.tags, "archived"] };
}

describe("applyConsolidationWrite after a delete", () => {
  it("FileMemoryStore does not bring back a record another store deleted after this one read it", async () => {
    const store = new FileMemoryStore(file, { embedder: null });
    const read = await store.put(note("Delete this before the consolidation write."));
    expect((await store.list()).map((record) => record.id)).toContain(read.id);
    expect(await new FileMemoryStore(file, { embedder: null }).delete(read.id)).toBe(true);
    await expect(store.applyConsolidationWrite(archived(read))).rejects.toThrow(/was deleted/);
    expect((await new FileMemoryStore(file, { embedder: null }).list()).map((record) => record.id)).not.toContain(read.id);
    expect((await store.list()).map((record) => record.id)).not.toContain(read.id);
  });

  it("FileMemoryStore does not bring back a record it deleted itself before the write was called", async () => {
    const store = new FileMemoryStore(file, { embedder: null });
    const read = await store.put(note("Deleted, then consolidated from an old copy."));
    expect(await store.delete(read.id)).toBe(true);
    await expect(store.applyConsolidationWrite(archived(read))).rejects.toThrow(/was deleted/);
    expect((await new FileMemoryStore(file, { embedder: null }).list()).map((record) => record.id)).not.toContain(read.id);
  });

  it("InMemoryMemoryStore does not bring back a record deleted after its caller read it", async () => {
    const store = new InMemoryMemoryStore();
    const read = await store.put(note("Deleted, then consolidated from an old copy."));
    expect(await store.delete(read.id)).toBe(true);
    await expect(store.applyConsolidationWrite(archived(read))).rejects.toThrow(/was deleted/);
    expect((await store.list()).map((record) => record.id)).not.toContain(read.id);
  });

  it("InMemoryMemoryStore refuses a copy read before a delete, and inserts a write made after the delete from a fresh read", async () => {
    const store = new InMemoryMemoryStore();
    const read = await store.put(note("Read, then deleted, then written back."));
    expect(await store.delete(read.id)).toBe(true);
    await expect(store.applyConsolidationWrite(archived(read))).rejects.toMatchObject({ code: "consolidation_copy_of_deleted" });
    const fresh = await store.list();
    expect(fresh.map((record) => record.id)).not.toContain(read.id);
    const written = await store.applyConsolidationWrite({ ...note("A new record under the deleted id."), id: read.id });
    expect(written).toMatchObject({ id: read.id, content: "A new record under the deleted id." });
    const listed = (await store.list()).find((record) => record.id === read.id);
    expect(listed?.content).toBe("A new record under the deleted id.");
    expect((await store.applyConsolidationWrite(archived(listed!))).kind).toBe("episodic");
  });

  it("FileMemoryStore refuses a copy read before another store's delete, and inserts a write made after it from a fresh read", async () => {
    const store = new FileMemoryStore(file, { embedder: null });
    const read = await store.put(note("Read here, deleted by another store."));
    expect(await new FileMemoryStore(file, { embedder: null }).delete(read.id)).toBe(true);
    await expect(store.applyConsolidationWrite(archived(read))).rejects.toMatchObject({ code: "consolidation_copy_of_deleted" });
    expect((await store.list()).map((record) => record.id)).not.toContain(read.id);
    const writer = new FileMemoryStore(file, { embedder: null });
    expect((await writer.list()).map((record) => record.id)).not.toContain(read.id);
    await writer.applyConsolidationWrite({ ...note("A new record under the deleted id."), id: read.id });
    const reopened = (await new FileMemoryStore(file, { embedder: null }).list()).find((record) => record.id === read.id);
    expect(reopened?.content).toBe("A new record under the deleted id.");
  });

  it("a copy read before a delete that kept no copy of the record (redacted) is refused; a new record under the id is inserted", async () => {
    const store = new InMemoryMemoryStore();
    const read = await store.put(note("Erased content that must not come back."));
    expect(await store.delete(read.id, { redactContent: true })).toBe(true);
    await expect(store.applyConsolidationWrite(archived(read))).rejects.toMatchObject({ code: "consolidation_copy_of_deleted" });
    expect(JSON.stringify(await store.list())).not.toContain("Erased content");
    const written = await store.applyConsolidationWrite({ ...note("A new record under the erased id."), id: read.id });
    expect(written.content).toBe("A new record under the erased id.");
  });

  /** A write built field by field, not spread from the listed record: only `createdAt` says it is a copy. */
  function fieldByField(record: MemoryRecord, createdAt?: string): MemoryConsolidationRecordWrite {
    return { id: record.id, content: record.content, scope: record.scope, workspaceId: "acme", kind: "episodic",
      importance: record.importance, tags: ["archived"], ...(createdAt === undefined ? {} : { createdAt }) };
  }

  it.each(["memory", "file"] as const)("%s: a write built field by field that sets the listed record's createdAt is refused after the delete; without it, it is inserted", async (backend) => {
    const store = backend === "memory" ? new InMemoryMemoryStore() : new FileMemoryStore(file, { embedder: null });
    const read = await store.put(note("Copied field by field after its delete."));
    expect(await store.delete(read.id)).toBe(true);
    await expect(store.applyConsolidationWrite(fieldByField(read, read.createdAt))).rejects.toMatchObject({ code: "consolidation_copy_of_deleted" });
    expect((await store.list()).map((record) => record.id)).not.toContain(read.id);
    const inserted = await store.applyConsolidationWrite(fieldByField(read));
    expect(inserted).toMatchObject({ id: read.id, kind: "episodic", tags: ["archived"] });
  });

  it("the refusal is a plain Error with code consolidation_copy_of_deleted that holds none of the record's content, and nothing is logged", async () => {
    const store = new InMemoryMemoryStore();
    const read = await store.put(note("Private words the refusal must not repeat."));
    expect(await store.delete(read.id)).toBe(true);
    const before = (await store.listOperations()).length;
    const error: unknown = await store.applyConsolidationWrite(archived(read)).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect(error).toMatchObject({ code: "consolidation_copy_of_deleted" });
    expect((error as Error).message).not.toContain("Private words");
    expect((await store.listOperations()).length).toBe(before);
  });

  it("the legacy consolidation apply reports a refused copy as skipped with code consolidation_copy_of_deleted, not as applied", async () => {
    const store = new InMemoryMemoryStore();
    const victim = await store.put(note("Deleted after the apply listed it."));
    const kept = await store.put(note("Archived as planned."));
    const port: ConsolidationApplyPort = {
      takePriorBundle: (label) => store.exportSnapshot({ label }),
      restoreFromBundle: async (bundle) => { await store.restoreSnapshot(bundle); },
      // The apply listed the victim; another writer deletes it before the apply's write lands.
      putRecord: async (record) => { if (record.id === victim.id) expect(await store.delete(victim.id)).toBe(true); return store.applyConsolidationWrite(record); },
      deleteRecord: (id) => store.delete(id),
      listRecords: () => store.list()
    };
    const archive = (id: string, recordId: string) => ({ id, kind: "archive_working_memory" as const, phase: "mutate" as const, priority: "high" as const,
      label: id, detail: "", dependsOnActionIds: [], recordIds: [recordId], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
      proposedMutation: { kind: "archive_record" as const, recordId, fromKind: "working" as const, targetKind: "episodic" as const, preserveProvenance: false } });
    const receipt = await applyConsolidation({ apply: true, store: port, plan: {
      id: "plan_ki55", fingerprint: "plan_ki55_fp", generatedAt: "2026-11-20T00:00:00.000Z", sourceBundleId: "bundle_ki55",
      sourceSnapshotId: "snap_ki55", status: "ready", summary: {}, gates: [],
      rollback: { bundleId: "bundle_ki55_rollback", snapshotId: "snap_ki55_rollback" },
      actions: [archive("act_victim", victim.id), archive("act_kept", kept.id)]
    } });
    expect(receipt.outcome).toBe("applied");
    expect(receipt.appliedActions.map((action) => action.id)).toEqual(["act_kept"]);
    expect(receipt.skippedActionIds).toEqual(["act_victim"]);
    expect(receipt.archivedRecordIds).toEqual([kept.id]);
    expect(receipt.summary["skippedReasons"]).toEqual({ act_victim: "consolidation_copy_of_deleted" });
    expect(receipt.summary["skippedActionCount"]).toBe(1);
    expect((await store.list()).map((record) => record.id)).toEqual([kept.id]);
  });
});
