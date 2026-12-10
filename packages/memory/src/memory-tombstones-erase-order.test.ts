/**
 * An erase makes the erased id durable first (fi-security ruling, erase order).
 *
 * The record document that carries the erased-list entry is published inside the file lock first; only then does the erase remove
 * the parked copy from the sealed sidecar and drop the record from the store object's consolidation rollback ledger. A failure at
 * any step leaves either the whole record where it was (a failed document publish: the id is not listed, the parked copy stays,
 * the call rejects) or an erased id that restore, snapshot restore, import and rollback refuse, plus at most a leftover parked copy
 * that the store's next locked open removes. In no case is the record both gone from the sidecar and absent from the erased list.
 *
 * Failure injection: the document publish through the store's `flush`, the sidecar write through `node:fs` (its rename or unlink of
 * `<file>.tombstones.json`), and the erase steps through the store's erase-step probe. Synthetic fixtures; canary ERASURE_CANARY.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as stores from "./stores/memory.js";
import * as tombstones from "./stores/memory-tombstones.js";
import { FileMemoryStore, applyFileMemoryConsolidationBatch, createMemorySnapshotBundle, isSealedMemoryFile, rollbackFileMemoryConsolidationBatch } from "./stores/memory.js";
import type { MemoryConsolidationPlan, MemoryRecord } from "./stores/memory.js";
import { openMemoryTombstoneSidecar, sealedMemoryFileDocumentId } from "./stores/memory-file-encryption.js";

const sidecarFault = vi.hoisted(() => ({ armed: false, fired: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const refuse = (target: unknown): void => {
    if (sidecarFault.armed && String(target).endsWith(".tombstones.json")) {
      sidecarFault.fired += 1;
      throw Object.assign(new Error("injected: the sidecar write failed"), { code: "EIO" });
    }
  };
  const renameSync: typeof fs.renameSync = (from, to) => { refuse(to); fs.renameSync(from, to); };
  const unlinkSync: typeof fs.unlinkSync = (target) => { refuse(target); fs.unlinkSync(target); };
  return { ...fs, default: { ...fs, renameSync, unlinkSync }, renameSync, unlinkSync };
});

const ERASURE_CANARY = "Ode stores the cellar combination in the green ledger";
const NO_LEGS = { embedder: null } as const;
const FIXED_TIME = "2030-01-01T00:00:00.000Z";
const ANA = { orgId: "org-a", ownerId: "ana" } as const;
const ADMIN = { allTenants: true, actor: { userId: "cy-admin" } } as const;
const dirs: string[] = [];
afterEach(async () => {
  sidecarFault.armed = false; sidecarFault.fired = 0;
  const probe = probeOf();
  if (probe !== undefined) delete probe.step;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-order-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
const sidecarOf = (file: string) => `${file}.tombstones.json`;
const ledgerIds = (store: FileMemoryStore): string[] =>
  (stores as unknown as { memoryConsolidationRollbackLedgerIds: (store: FileMemoryStore) => string[] }).memoryConsolidationRollbackLedgerIds(store);
type Probe = { step?: (name: string, id: string) => void };
const probeOf = (): Probe | undefined => (tombstones as unknown as { memoryEraseStepProbe?: Probe }).memoryEraseStepProbe;

/** The two erase callers: an unscoped erase on a single-org store, and Ana's identity-scoped erase on a multi-tenant store. */
const CALLERS = [
  { name: "unscoped erase (single-org store)", options: {}, call: {}, admin: {} },
  { name: "identity-scoped erase (multi-tenant store)", options: { tenancy: "multi-tenant" }, call: { identity: ANA }, admin: ADMIN }
] as const;
type Caller = (typeof CALLERS)[number];

/** A store with one parked record, plus a pre-erase backup bundle and portable state that hold it live. */
async function parkedWithBackup(file: string, caller: Caller) {
  const store = new FileMemoryStore(file, { ...NO_LEGS, ...caller.options });
  const record = await store.put({ kind: "note", scope: "user", ...ANA, tags: [], importance: 0.5, content: ERASURE_CANARY });
  const exported = await store.exportSnapshot(caller.call);
  const bundle = createMemorySnapshotBundle({ snapshot: exported.snapshot, records: [record], blocks: [], operations: [] });
  const portable = { records: [record], blocks: [], links: [], operations: [] };
  expect(await store.tombstone(record.id, { reason: "decay-eviction", ...caller.call })).toBeDefined();
  return { store, record, bundle, portable };
}

/** Fail the document publish of any locked write whose staged erased list holds `id`: nothing of that write is published. */
function failPublishListing(store: FileMemoryStore, id: string): () => void {
  const internals = store as unknown as { flush: (apply: () => void, options?: object) => Promise<void>; erased: Map<string, string> };
  const real = internals.flush;
  internals.flush = function (apply, options) {
    return real.call(store, () => {
      apply();
      if (internals.erased.has(id)) throw new Error("injected: the document publish failed");
    }, options);
  };
  return () => { delete (internals as { flush?: unknown }).flush; };
}

async function onErasedList(file: string, id: string, options: object): Promise<boolean> {
  return (await new FileMemoryStore(file, { ...NO_LEGS, ...options }).erasedIds()).includes(id);
}

/** The ids parked in the sidecar, read by opening it (sealed with the store's key) without any store call that could change it. */
async function parkedIds(file: string, store: FileMemoryStore): Promise<string[]> {
  let raw: string;
  try { raw = await readFile(sidecarOf(file), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const text = isSealedMemoryFile(raw) ? openMemoryTombstoneSidecar(Buffer.from(await store.exportEncryptionKey(), "base64"), file, raw, sidecarOf(file), sealedMemoryFileDocumentId(await readFile(file, "utf8"))) : raw;
  const parsed = JSON.parse(text) as { tombstones?: { record: { id: string } }[] };
  return (parsed.tombstones ?? []).map((entry) => entry.record.id);
}

/** The sidecar's opened text ("" when there is no sidecar). */
async function sidecarText(file: string, store: FileMemoryStore): Promise<string> {
  let raw: string;
  try { raw = await readFile(sidecarOf(file), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
  return isSealedMemoryFile(raw) ? openMemoryTombstoneSidecar(Buffer.from(await store.exportEncryptionKey(), "base64"), file, raw, sidecarOf(file), sealedMemoryFileDocumentId(await readFile(file, "utf8"))) : raw;
}

/** Every way back for an erased id is refused: restore(id), a snapshot restore of a pre-erase backup, and an import. */
async function expectRefusedEverywhere(file: string, caller: Caller, id: string, bundle: object, portable: object): Promise<void> {
  const store = new FileMemoryStore(file, { ...NO_LEGS, ...caller.options });
  await expect(store.restore(id, caller.call)).rejects.toMatchObject({ name: "MemoryTombstoneErasedError", code: "MEM_TOMBSTONE_ERASED" });
  await expect(store.restoreSnapshot(bundle as Parameters<FileMemoryStore["restoreSnapshot"]>[0], caller.admin)).rejects.toThrow(/erased/);
  await expect(store.importPortableState(portable as Parameters<FileMemoryStore["importPortableState"]>[0])).rejects.toThrow(/erased/);
  const held = await new FileMemoryStore(file, { ...NO_LEGS, ...caller.options }).list(undefined, caller.admin);
  expect(held.map((record) => record.id)).not.toContain(id);
}

/** The next locked open of the file (a fresh store object) removes a leftover parked copy of a listed id. */
async function expectNextOpenRemovesLeftover(file: string, caller: Caller, id: string, store: FileMemoryStore): Promise<void> {
  const fresh = new FileMemoryStore(file, { ...NO_LEGS, ...caller.options });
  expect((await fresh.listTombstones(caller.call)).map((entry) => entry.id)).not.toContain(id);
  expect(await parkedIds(file, store)).not.toContain(id);
  const text = await sidecarText(file, store);
  expect(text).not.toContain(ERASURE_CANARY);
  expect(text).not.toContain(id);
}

describe("R1: a failed document publish leaves the record where it was", () => {
  for (const caller of CALLERS) {
    it(`${caller.name}: the parked copy stays, the id is not listed, and the call rejects`, async () => {
      const file = await filePath();
      const { store, record } = await parkedWithBackup(file, caller);
      const uninstall = failPublishListing(store, record.id);
      await expect(store.delete(record.id, { redactContent: true, ...caller.call })).rejects.toThrow();
      uninstall();
      const listed = await onErasedList(file, record.id, caller.options);
      const parked = (await parkedIds(file, store)).includes(record.id);
      expect(parked || listed, "the record is gone from the sidecar and absent from the erased list").toBe(true);
      expect(parked).toBe(true);
      expect(listed).toBe(false);
    });
  }
});

describe("R2: a failed sidecar step after the publish leaves a listed id that every way back refuses", () => {
  for (const caller of CALLERS) {
    it(`${caller.name}: the id is listed, refused by restore, restoreSnapshot and importPortableState, and the next open removes the parked copy`, async () => {
      const file = await filePath();
      const { store, record, bundle, portable } = await parkedWithBackup(file, caller);
      sidecarFault.armed = true;
      await expect(store.delete(record.id, { redactContent: true, ...caller.call })).rejects.toThrow(/injected: the sidecar write failed/);
      sidecarFault.armed = false;
      expect(await onErasedList(file, record.id, caller.options)).toBe(true);
      expect(await parkedIds(file, store)).toContain(record.id); // the leftover parked copy, before any later open
      await expectRefusedEverywhere(file, caller, record.id, bundle, portable);
      await expectNextOpenRemovesLeftover(file, caller, record.id, store);
    });
  }
});

/** Archive `record` (working -> episodic) in one consolidation batch through `store`. */
async function archiveBatch(store: FileMemoryStore, record: MemoryRecord) {
  const plan = {
    id: "plan_cellar", fingerprint: "fp_cellar", generatedAt: FIXED_TIME, sourceBundleId: "bundle_cellar", sourceSnapshotId: "snapshot_cellar", status: "ready",
    summary: {}, gates: [], rollback: {},
    actions: [{
      id: "act_archive", kind: "archive_working_memory", phase: "mutate", priority: "high", label: "Archive", detail: "",
      dependsOnActionIds: [], recordIds: [record.id], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
      proposedMutation: { kind: "archive_record", recordId: record.id, fromKind: "working", targetKind: "episodic", preserveProvenance: true }
    }]
  } as unknown as MemoryConsolidationPlan;
  return await applyFileMemoryConsolidationBatch(store, plan, [
    { actionId: "act_archive", kind: "archive_record", recordId: record.id, transform: (current) => ({ ...current, kind: "episodic" }) }
  ]);
}

/** A single-org store whose record a consolidation batch archived and which is then parked; plus a pre-erase backup and portable state. */
async function batchedAndParked(file: string) {
  const store = new FileMemoryStore(file, NO_LEGS);
  const record = await store.put({ scope: "workspace", workspaceId: "w", kind: "working", tags: [], importance: 0.4, content: ERASURE_CANARY });
  const result = await archiveBatch(store, record);
  const exported = await store.exportSnapshot();
  const archived = (await store.list()).find((held) => held.id === record.id)!;
  const bundle = createMemorySnapshotBundle({ snapshot: exported.snapshot, records: [archived], blocks: [], operations: [] });
  const portable = { records: [archived], blocks: [], links: [], operations: [] };
  expect(await store.tombstone(record.id, { reason: "decay-eviction" })).toBeDefined();
  return { store, record, result, bundle, portable };
}

describe("R3: the rollback before-image entry follows the same order", () => {
  it("a failed document publish keeps the before-image and the parked copy, and lists nothing", async () => {
    const file = await filePath();
    const { store, record } = await batchedAndParked(file);
    const uninstall = failPublishListing(store, record.id);
    await expect(store.delete(record.id, { redactContent: true })).rejects.toThrow();
    uninstall();
    const listed = await onErasedList(file, record.id, {});
    const parked = (await parkedIds(file, store)).includes(record.id);
    expect(parked || listed, "the record is gone from the sidecar and absent from the erased list").toBe(true);
    expect(listed).toBe(false);
    expect(parked).toBe(true);
    expect(ledgerIds(store)).toEqual([record.id]); // dropped only after the erased id is published
  });

  it("a failed sidecar step after the publish drops the before-image, and the erased id does not come back through a rollback", async () => {
    const file = await filePath();
    const { store, record, result, bundle, portable } = await batchedAndParked(file);
    sidecarFault.armed = true;
    await expect(store.delete(record.id, { redactContent: true })).rejects.toThrow(/injected: the sidecar write failed/);
    sidecarFault.armed = false;
    expect(await onErasedList(file, record.id, {})).toBe(true);
    expect(ledgerIds(store)).toEqual([]);
    await expect(rollbackFileMemoryConsolidationBatch(store, result)).rejects.toThrow(/erased/);
    await expectRefusedEverywhere(file, CALLERS[0], record.id, bundle, portable);
    await expectNextOpenRemovesLeftover(file, CALLERS[0], record.id, store);
  });
});

describe("every erase step that can throw runs after the erased id is published", () => {
  for (const step of ["rollback-ledger", "before-image", "parked-copy"] as const) {
    it(`a throw in the ${step} step leaves the id listed and refused by restore, restoreSnapshot, importPortableState and rollback`, async () => {
      const file = await filePath();
      const { store, record, result, bundle, portable } = await batchedAndParked(file);
      const fired: string[] = [];
      const probe = probeOf();
      if (probe !== undefined) probe.step = (name, id) => { if (name === step && id === record.id) { fired.push(name); throw new Error(`injected: the ${step} step failed`); } };
      await expect(store.delete(record.id, { redactContent: true })).rejects.toThrow();
      if (probe !== undefined) delete probe.step;
      expect(await onErasedList(file, record.id, {})).toBe(true);
      await expectRefusedEverywhere(file, CALLERS[0], record.id, bundle, portable);
      await expect(rollbackFileMemoryConsolidationBatch(store, result)).rejects.toThrow(/erased/);
      expect((await new FileMemoryStore(file, NO_LEGS).list()).map((held) => held.id)).not.toContain(record.id);
      await expectNextOpenRemovesLeftover(file, CALLERS[0], record.id, store);
      expect(fired, "the erase-step probe fired at the injected step").toEqual([step]);
    });
  }
});

describe("a plain delete of a parked id keeps the erase-wins rule", () => {
  it("a restore that lands between the delete's locked steps does not bring the record back", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const record = await store.put({ scope: "workspace", workspaceId: "w", tags: [], importance: 0.5, content: ERASURE_CANARY });
    expect(await store.tombstone(record.id, { reason: "decay-eviction" })).toBeDefined();
    const internals = store as unknown as { flush: (apply: () => void, options?: object) => Promise<void> };
    const real = internals.flush;
    let calls = 0;
    // A second store object restores the record right after the delete's first locked write.
    internals.flush = async function (apply, options) {
      calls += 1;
      if (calls === 2) await new FileMemoryStore(file, NO_LEGS).restore(record.id);
      return await real.call(store, apply, options);
    };
    expect(await store.delete(record.id)).toBe(true);
    delete (internals as { flush?: unknown }).flush;
    const fresh = new FileMemoryStore(file, NO_LEGS);
    expect((await fresh.list()).map((held) => held.id)).not.toContain(record.id);
    expect((await fresh.listTombstones()).map((entry) => entry.id)).not.toContain(record.id);
  });
});

describe("an erase answers for the copies it reached, and removes leftovers on every path", () => {
  it("an erase whose parked copy a concurrent leftover sweep removed between its steps answers true", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const record = await store.put({ scope: "workspace", workspaceId: "w", tags: [], importance: 0.5, content: ERASURE_CANARY });
    expect(await store.tombstone(record.id, { reason: "decay-eviction" })).toBeDefined();
    const internals = store as unknown as { flush: (apply: () => void, options?: object) => Promise<void> };
    const real = internals.flush;
    let calls = 0;
    // A second store object opens the sidecar after the id is listed and before this erase's parked-copy step.
    internals.flush = async function (apply, options) {
      calls += 1;
      if (calls === 3) await new FileMemoryStore(file, NO_LEGS).listTombstones();
      return await real.call(store, apply, options);
    };
    expect(await store.delete(record.id, { redactContent: true })).toBe(true);
    delete (internals as { flush?: unknown }).flush;
    expect(await store.erasedIds()).toEqual([record.id]);
    expect(JSON.stringify(store.operations)).not.toContain(ERASURE_CANARY);
  });

  for (const next of ["a live record's erase", "an absent id's erase", "a plain delete of a live record"] as const) {
    it(`${next} removes a leftover parked copy of a listed id`, async () => {
      const file = await filePath();
      const store = new FileMemoryStore(file, NO_LEGS);
      const leftover = await store.put({ scope: "workspace", workspaceId: "w", tags: [], importance: 0.5, content: ERASURE_CANARY });
      const other = await store.put({ scope: "workspace", workspaceId: "w", tags: [], importance: 0.5, content: "Ode's other note" });
      expect(await store.tombstone(leftover.id, { reason: "decay-eviction" })).toBeDefined();
      const probe = probeOf();
      if (probe !== undefined) probe.step = (name) => { if (name === "parked-copy") throw new Error("injected: the parked-copy step failed"); };
      await expect(store.delete(leftover.id, { redactContent: true })).rejects.toThrow();
      if (probe !== undefined) delete probe.step;
      expect(await parkedIds(file, store)).toContain(leftover.id);
      if (next === "a live record's erase") expect(await store.delete(other.id, { redactContent: true })).toBe(true);
      else if (next === "an absent id's erase") expect(await store.delete("mem_absent_cellar", { redactContent: true })).toBe(false);
      else expect(await store.delete(other.id)).toBe(true);
      expect(await parkedIds(file, store)).not.toContain(leftover.id);
      expect(await sidecarText(file, store)).not.toContain(ERASURE_CANARY);
    });
  }
});
