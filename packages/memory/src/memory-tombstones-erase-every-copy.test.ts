/**
 * An erase reaches every copy of a record (fi-security ruling, Part 2 item 2).
 *
 * `restore(id)` refuses an id on the store's erased list with a typed error. An erase (`delete` with `redactContent: true`)
 * of a parked record removes the parked copy, puts the id on the erased list and drops the record from the consolidation
 * rollback before-images the store holds, in one locked step. One test per copy: the live record, the parked sidecar copy,
 * the rollback before-image, and the erased-list membership after a restart.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as stores from "./stores/memory.js";
import { FileMemoryStore, applyFileMemoryConsolidationBatch, createMemorySnapshotBundle } from "./stores/memory.js";
import type { MemoryConsolidationPlan } from "./stores/memory.js";

const ERASURE_CANARY = "Bo keeps the boathouse code on a card in the red tin";
const NO_LEGS = { embedder: null } as const;
const NOW = "2030-01-01T00:00:00.000Z";
const ANA = { orgId: "org-a", ownerId: "ana" } as const;
const ADMIN = { allTenants: true, actor: { userId: "cy-admin" } } as const;
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-every-copy-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
const ledgerIds = (store: FileMemoryStore): string[] =>
  (stores as unknown as { memoryConsolidationRollbackLedgerIds: (store: FileMemoryStore) => string[] }).memoryConsolidationRollbackLedgerIds(store);

/** Ana's record, parked by her own identity-scoped tombstone, in a multi-tenant store. */
async function anaParked(file: string) {
  const store = new FileMemoryStore(file, { ...NO_LEGS, tenancy: "multi-tenant" });
  const record = await store.put({ kind: "note", scope: "user", ...ANA, tags: [], importance: 0.5, content: ERASURE_CANARY });
  const exported = await store.exportSnapshot({ identity: ANA });
  const bundle = createMemorySnapshotBundle({ snapshot: exported.snapshot, records: [record], blocks: [], operations: [] });
  expect(await store.tombstone(record.id, { reason: "decay-eviction", identity: ANA })).toBeDefined();
  return { store, record, bundle };
}

describe("restore(id) refuses an erased id", () => {
  it("a parked record whose id is on the erased list is not restored", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, { ...NO_LEGS, encryption: false });
    const record = await store.put({ scope: "workspace", workspaceId: "w", tags: [], importance: 0.5, content: ERASURE_CANARY });
    await store.tombstone(record.id, { reason: "decay-eviction" });
    // The id reached the erased list while its parked copy stayed (an interrupted erase, or a writer of another release).
    const document = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    document["erased"] = [{ id: record.id, at: NOW }];
    await writeFile(file, JSON.stringify(document));
    const reopened = new FileMemoryStore(file, { ...NO_LEGS, encryption: false });
    await expect(reopened.restore(record.id)).rejects.toMatchObject({ name: "MemoryTombstoneErasedError", code: "MEM_TOMBSTONE_ERASED" });
    expect((await reopened.list()).map((held) => held.id)).not.toContain(record.id);
  });
});

describe("an erase of a parked record reaches every copy (file store)", () => {
  it("live record: a snapshot restore after the owner's erase does not bring the record back", async () => {
    const file = await filePath();
    const { store, record, bundle } = await anaParked(file);
    expect(await store.delete(record.id, { redactContent: true, identity: ANA })).toBe(true);
    const admin = new FileMemoryStore(file, NO_LEGS);
    await expect(admin.restoreSnapshot(bundle, ADMIN)).rejects.toThrow(/erased/);
    expect((await admin.list()).map((held) => held.id)).not.toContain(record.id);
  });

  it("parked sidecar copy: the erase removes it in the same locked step that lists the id", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const record = await store.put({ scope: "workspace", workspaceId: "w", tags: [], importance: 0.5, content: ERASURE_CANARY });
    await store.tombstone(record.id, { reason: "decay-eviction" });
    // The process stops after the erase's first locked write: whatever that write published must hold no parked copy of a listed id.
    const internals = store as unknown as { flush: (apply: () => void, options?: object) => Promise<void> };
    const real = internals.flush;
    let calls = 0;
    internals.flush = function (this: unknown, apply, options) {
      calls += 1;
      if (calls > 1) return Promise.reject(new Error("the process stopped"));
      return real.call(store, apply, options);
    };
    await store.delete(record.id, { redactContent: true, actor: { userId: "cy-admin" } }).catch(() => undefined);
    const fresh = new FileMemoryStore(file, NO_LEGS);
    expect(await fresh.erasedIds()).toEqual([record.id]);
    expect((await fresh.listTombstones()).map((entry) => entry.id)).not.toContain(record.id);
    await expect(fresh.restore(record.id)).resolves.toBeUndefined();
  });

  it("rollback before-image: the erase drops the record from the batch ledger the store holds", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const record = await store.put({ scope: "workspace", workspaceId: "w", kind: "working", tags: [], importance: 0.4, content: ERASURE_CANARY });
    const plan: MemoryConsolidationPlan = {
      id: "plan_ana", fingerprint: "fp_ana", generatedAt: NOW, sourceBundleId: "bundle_ana", sourceSnapshotId: "snapshot_ana", status: "ready",
      summary: {}, gates: [], rollback: {},
      actions: [{
        id: "act_archive", kind: "archive_working_memory", phase: "mutate", priority: "high", label: "Archive", detail: "",
        dependsOnActionIds: [], recordIds: [record.id], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
        proposedMutation: { kind: "archive_record", recordId: record.id, fromKind: "working", targetKind: "episodic", preserveProvenance: true }
      }]
    } as unknown as MemoryConsolidationPlan;
    const result = await applyFileMemoryConsolidationBatch(store, plan, [
      { actionId: "act_archive", kind: "archive_record", recordId: record.id, transform: (current) => ({ ...current, kind: "episodic" }) }
    ]);
    expect(result.touchedRecords?.map((touched) => touched.id)).toEqual([record.id]);
    expect(ledgerIds(store)).toEqual([record.id]);
    await store.tombstone(record.id, { reason: "decay-eviction" });
    expect(await store.delete(record.id, { redactContent: true })).toBe(true);
    expect(ledgerIds(store)).toEqual([]);
  });

  it("erased list: the owner's erase of a parked record keeps the id listed after a restart", async () => {
    const file = await filePath();
    const { store, record } = await anaParked(file);
    expect(await store.delete(record.id, { redactContent: true, identity: ANA })).toBe(true);
    const restarted = new FileMemoryStore(file, NO_LEGS);
    expect(await restarted.erasedIds()).toEqual([record.id]);
    expect(await restarted.listTombstones()).toEqual([]);
    await expect(restarted.restore(record.id)).resolves.toBeUndefined();
  });
});
