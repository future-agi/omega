/**
 * An erase through a file store object that holds a consolidation rollback ledger batch (P0, combined closure on 117abd13).
 *
 * The ledger keeps one `RecordedBatch` ({ touches, finalStates }) per batch id. An erase drops the erased id's touches and its
 * final state from every batch, and drops a batch left with no touches. Synthetic fixtures; the canary text is ERASURE_CANARY.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as stores from "./stores/memory.js";
import { FileMemoryStore, applyFileMemoryConsolidationBatch, rollbackFileMemoryConsolidationBatch } from "./stores/memory.js";
import type { MemoryConsolidationPlan, MemoryRecord } from "./stores/memory.js";

const ERASURE_CANARY = "Ivo hides the kiln schedule behind the blue tile";
const NO_LEGS = { embedder: null } as const;
const FIXED_TIME = "2030-01-01T00:00:00.000Z";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, tags: [], importance: 0.4 };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-ledger-batch-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
const ledgerIds = (store: FileMemoryStore): string[] =>
  (stores as unknown as { memoryConsolidationRollbackLedgerIds: (store: FileMemoryStore) => string[] }).memoryConsolidationRollbackLedgerIds(store);

/** Archive each record (working -> episodic) in one consolidation batch through `store`. */
async function archiveBatch(store: FileMemoryStore, records: readonly MemoryRecord[]) {
  const plan = {
    id: "plan_kiln", fingerprint: "fp_kiln", generatedAt: FIXED_TIME, sourceBundleId: "bundle_kiln", sourceSnapshotId: "snapshot_kiln", status: "ready",
    summary: {}, gates: [], rollback: {},
    actions: records.map((record, index) => ({
      id: `act_archive_${index}`, kind: "archive_working_memory", phase: "mutate", priority: "high", label: "Archive", detail: "",
      dependsOnActionIds: [], recordIds: [record.id], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
      proposedMutation: { kind: "archive_record", recordId: record.id, fromKind: "working", targetKind: "episodic", preserveProvenance: true }
    }))
  } as unknown as MemoryConsolidationPlan;
  const result = await applyFileMemoryConsolidationBatch(store, plan, records.map((record, index) => ({
    actionId: `act_archive_${index}`, kind: "archive_record" as const, recordId: record.id, transform: (current: MemoryRecord) => ({ ...current, kind: "episodic" as const })
  })));
  expect(result.touchedRecords?.map((touched) => touched.id)).toEqual(records.map((record) => record.id));
  return result;
}

describe("an erase through a store object holding a consolidation ledger batch", () => {
  it("P0-1: erasing an unrelated live record succeeds and lists it; the batch keeps its own touches", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const x = await store.put({ ...base, content: "Ivo's archived note" });
    const y = await store.put({ ...base, content: ERASURE_CANARY });
    await archiveBatch(store, [x]);
    expect(await store.delete(y.id, { redactContent: true })).toBe(true);
    expect(await store.erasedIds()).toEqual([y.id]);
    expect((await new FileMemoryStore(file, NO_LEGS).list()).map((held) => held.id)).not.toContain(y.id);
    expect(ledgerIds(store)).toEqual([x.id]);
  });

  it("P0-2: erasing a parked id lists it and removes its parked copy", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const x = await store.put({ ...base, content: "Ivo's archived note" });
    const parked = await store.put({ ...base, content: ERASURE_CANARY });
    await archiveBatch(store, [x]);
    expect(await store.tombstone(parked.id, { reason: "decay-eviction" })).toBeDefined();
    expect(await store.delete(parked.id, { redactContent: true })).toBe(true);
    const fresh = new FileMemoryStore(file, NO_LEGS);
    expect(await fresh.erasedIds()).toEqual([parked.id]);
    expect((await fresh.listTombstones()).map((entry) => entry.id)).not.toContain(parked.id);
    expect(ledgerIds(store)).toEqual([x.id]);
  });

  it("P0-3: erasing a record the batch touched drops its touches, and a later rollback of the batch is refused", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const x = await store.put({ ...base, content: ERASURE_CANARY });
    const z = await store.put({ ...base, content: "Ivo's other archived note" });
    const result = await archiveBatch(store, [x, z]);
    expect(await store.delete(x.id, { redactContent: true })).toBe(true);
    expect(ledgerIds(store)).toEqual([z.id]);
    await expect(rollbackFileMemoryConsolidationBatch(store, result)).rejects.toThrow(/erased/);
    const held = await new FileMemoryStore(file, NO_LEGS).list();
    expect(held.map((record) => record.id)).not.toContain(x.id);
    expect(held.some((record) => record.content === ERASURE_CANARY)).toBe(false);
  });

  it("P0-3: erasing the only record a batch touched drops the batch from the ledger", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const x = await store.put({ ...base, content: ERASURE_CANARY });
    const result = await archiveBatch(store, [x]);
    expect(await store.delete(x.id, { redactContent: true })).toBe(true);
    expect(ledgerIds(store)).toEqual([]);
    await expect(rollbackFileMemoryConsolidationBatch(store, result)).rejects.toThrow(/erased/);
    expect((await new FileMemoryStore(file, NO_LEGS).list()).map((record) => record.id)).not.toContain(x.id);
  });
});
