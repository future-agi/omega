/**
 * A restore or an import that would make a parked id live is refused whole, before any write (fi-security ruling, parked
 * restore, item (b)).
 *
 * A parked (tombstoned) id is not live, so a snapshot bundle or a portable state taken before the tombstone can hold it. Putting
 * that record back next to its parked copy would leave the id live and parked at once. `restoreSnapshot` (in memory and file)
 * and `importPortableState` decide in the same locked read whether any record id of the bundle is parked, and refuse the whole
 * operation with `MemoryTombstoneParkedConflictError` (code `parked_conflict`, a count and no ids or text) before anything is
 * written. The caller first takes the explicit unpark (`restore(id)`) or the erase. An erased id is refused as before, and the
 * write gate still screens what a restore changes. Synthetic fixtures (Ana, Bo, Cy); canary ERASURE_CANARY.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as tombstones from "./stores/memory-tombstones.js";
import { FileMemoryStore, InMemoryMemoryStore, MemoryTombstoneErasedError } from "./stores/memory.js";
import type { MemoryRecord, MemorySnapshotBundle } from "./stores/memory.js";

const ERASURE_CANARY = "Bo keeps the greenhouse key under the slate";
const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, tags: [], importance: 0.5 };
const PARKED_CONFLICT = { code: "parked_conflict", count: 1 } as const;
type Probe = { step?: (name: string, id: string) => void };
const probeOf = (): Probe | undefined => (tombstones as unknown as { memoryEraseStepProbe?: Probe }).memoryEraseStepProbe;
const dirs: string[] = [];
afterEach(async () => {
  const probe = probeOf();
  if (probe !== undefined) delete probe.step;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-parked-restore-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
async function bytes(file: string): Promise<string | undefined> {
  try { return await readFile(file, "utf8"); } catch { return undefined; }
}
const portable = (records: readonly MemoryRecord[]) => ({ records, blocks: [], links: [], operations: [] });
const ids = (records: readonly MemoryRecord[]) => records.map((record) => record.id).sort();

/** A file store with Ana's and Cy's records live and Bo's parked, plus a bundle and a portable state taken while Bo's was live. */
async function fileWithParkedBo() {
  const file = await filePath();
  const store = new FileMemoryStore(file, NO_LEGS);
  const ana = await store.put({ ...base, content: "Ana waters the ferns on Mondays" });
  const bo = await store.put({ ...base, content: ERASURE_CANARY });
  const cy = await store.put({ ...base, content: "Cy restocks the seed trays" });
  const bundle = await store.exportSnapshot();
  expect(await store.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
  return { file, store, ana, bo, cy, bundle };
}

/** Every byte the store keeps: the record document and the sealed sidecar. */
async function onDisk(file: string) {
  return { document: await bytes(file), sidecar: await bytes(`${file}.tombstones.json`) };
}

/** What a fresh store object on `file` holds: live ids and parked ids. */
async function heldBy(file: string) {
  const fresh = new FileMemoryStore(file, NO_LEGS);
  return { live: ids(await fresh.list()), parked: (await fresh.listTombstones()).map((entry) => entry.id).sort() };
}

describe("a file store refuses a restore or an import that would make a parked id live", () => {
  it("PB-1: restoreSnapshot of a bundle holding a parked id refuses with parked_conflict and writes nothing", async () => {
    const { file, store, ana, bo, cy, bundle } = await fileWithParkedBo();
    const before = await onDisk(file);
    const refusal = await store.restoreSnapshot(bundle).then(() => undefined, (error: unknown) => error);
    expect(refusal).toMatchObject(PARKED_CONFLICT);
    expect(refusal).toBeInstanceOf(tombstones.MemoryTombstoneParkedConflictError);
    expect(String((refusal as Error).message), "the refusal names no id and no text").not.toContain(bo.id);
    expect(String((refusal as Error).message)).not.toContain(ERASURE_CANARY);
    expect(await onDisk(file), "zero writes").toEqual(before);
    expect(await heldBy(file)).toEqual({ live: [ana.id, cy.id].sort(), parked: [bo.id] });
  });

  it("PB-1: importPortableState of a state holding a parked id refuses with parked_conflict and writes nothing", async () => {
    const { file, store, ana, bo, cy, bundle } = await fileWithParkedBo();
    const boRecord = bundle.records.find((record) => record.id === bo.id)!;
    const before = await onDisk(file);
    await expect(store.importPortableState(portable([boRecord]))).rejects.toMatchObject(PARKED_CONFLICT);
    expect(await onDisk(file), "zero writes").toEqual(before);
    expect(await heldBy(file)).toEqual({ live: [ana.id, cy.id].sort(), parked: [bo.id] });
  });

  it("PB-2: after the explicit unpark, the same restoreSnapshot leaves exactly one live copy and no parked copy", async () => {
    const { file, store, ana, bo, cy, bundle } = await fileWithParkedBo();
    expect(await store.restore(bo.id)).toBeDefined();
    await store.restoreSnapshot(bundle);
    const fresh = new FileMemoryStore(file, NO_LEGS);
    expect((await fresh.list()).filter((record) => record.id === bo.id)).toHaveLength(1);
    expect(await heldBy(file)).toEqual({ live: [ana.id, bo.id, cy.id].sort(), parked: [] });
    expect((await bytes(`${file}.tombstones.json`)) ?? "", "the sidecar holds no copy of the record").not.toContain(ERASURE_CANARY);
  });

  it("PB-2: after the explicit unpark and a plain delete, the same import leaves exactly one live copy and no parked copy", async () => {
    const { file, store, ana, bo, cy, bundle } = await fileWithParkedBo();
    expect(await store.restore(bo.id)).toBeDefined();
    expect(await store.delete(bo.id)).toBe(true);
    await store.importPortableState(portable([bundle.records.find((record) => record.id === bo.id)!]));
    expect(await heldBy(file)).toEqual({ live: [ana.id, bo.id, cy.id].sort(), parked: [] });
  });

  it("PB-3: an erased and parked id is refused by restoreSnapshot, importPortableState and restore(id), with or without allowErased, writing nothing", async () => {
    const { file, store, ana, bo, cy, bundle } = await fileWithParkedBo();
    // An erase whose parked-copy step fails leaves the id listed and its parked copy behind.
    const probe = probeOf()!;
    probe.step = (name) => { if (name === "parked-copy") throw new Error("injected: the parked-copy step failed"); };
    await expect(store.delete(bo.id, { redactContent: true })).rejects.toThrow(/parked-copy/);
    delete probe.step;
    expect(await store.erasedIds()).toEqual([bo.id]);
    const before = await onDisk(file);
    const boRecord = bundle.records.find((record) => record.id === bo.id)!;
    await expect(store.restoreSnapshot(bundle)).rejects.toThrow(/erased/);
    await expect(store.restoreSnapshot(bundle, { allowErased: true })).rejects.toMatchObject(PARKED_CONFLICT);
    await expect(store.importPortableState(portable([boRecord]))).rejects.toThrow(/erased/);
    await expect(store.importPortableState(portable([boRecord]), { allowErased: true })).rejects.toMatchObject(PARKED_CONFLICT);
    await expect(store.restore(bo.id)).rejects.toBeInstanceOf(MemoryTombstoneErasedError);
    expect(await onDisk(file), "zero writes across every refused path").toEqual(before);
    const fresh = new FileMemoryStore(file, NO_LEGS);
    expect(ids(await fresh.list())).toEqual([ana.id, cy.id].sort());
    expect(await fresh.erasedIds()).toEqual([bo.id]);
  });

  it("PB-4: a mixed bundle (records not held plus one parked id) refuses atomically: nothing is written", async () => {
    const { file, store, ana, bo, cy, bundle } = await fileWithParkedBo();
    const dee = { ...bundle.records.find((record) => record.id === ana.id)!, id: "mem_dee_new", content: "Dee labels the compost bins" };
    const before = await onDisk(file);
    const resealed = await resealedBundle([...bundle.records.filter((record) => record.id !== cy.id), dee]);
    await expect(store.restoreSnapshot(resealed)).rejects.toMatchObject(PARKED_CONFLICT);
    await expect(store.importPortableState(portable([{ ...dee, id: "mem_eli_new" }, bundle.records.find((record) => record.id === bo.id)!])))
      .rejects.toMatchObject(PARKED_CONFLICT);
    expect(await onDisk(file), "zero writes").toEqual(before);
    expect(await heldBy(file)).toEqual({ live: [ana.id, cy.id].sort(), parked: [bo.id] });
  });
});

describe("a consolidation write that would insert a parked id is refused before any write", () => {
  it("PB-5: applyConsolidationWrite of a new record under a parked id refuses with parked_conflict (file and in-memory)", async () => {
    const { file, store, ana, bo, cy, bundle } = await fileWithParkedBo();
    const { createdAt: _created, updatedAt: _updated, ...fresh } = bundle.records.find((record) => record.id === bo.id)!;
    const write = { ...fresh, content: "Bo's later note" } as unknown as MemoryRecord;
    const before = await onDisk(file);
    await expect(store.applyConsolidationWrite(write)).rejects.toMatchObject({ code: "parked_conflict", count: 1, operation: "consolidation" });
    expect(await onDisk(file), "zero writes").toEqual(before);
    expect(await heldBy(file)).toEqual({ live: [ana.id, cy.id].sort(), parked: [bo.id] });
    const memory = new InMemoryMemoryStore(NO_LEGS);
    const held = await memory.put({ ...base, content: ERASURE_CANARY });
    expect(await memory.tombstone(held.id, { reason: "decay-eviction" })).toBeDefined();
    const { createdAt: _c, updatedAt: _u, ...again } = held;
    await expect(memory.applyConsolidationWrite({ ...again, content: "Bo's later note" } as unknown as MemoryRecord)).rejects.toMatchObject({ code: "parked_conflict" });
    expect(await memory.list()).toEqual([]);
  });
});

/** A bundle of `records`, fingerprinted by a scratch in-memory store, so only its content decides a restore. */
async function resealedBundle(records: readonly MemoryRecord[]): Promise<MemorySnapshotBundle> {
  const scratch = new InMemoryMemoryStore(NO_LEGS);
  await scratch.importPortableState(portable(records));
  return await scratch.exportSnapshot();
}

describe("an in-memory store refuses a restore or an import that would make a parked id live", () => {
  async function memoryWithParkedBo() {
    const store = new InMemoryMemoryStore(NO_LEGS);
    const ana = await store.put({ ...base, content: "Ana waters the ferns on Mondays" });
    const bo = await store.put({ ...base, content: ERASURE_CANARY });
    const bundle = await store.exportSnapshot();
    expect(await store.tombstone(bo.id, { reason: "decay-eviction" })).toBeDefined();
    const state = async () => ({ live: ids(await store.list()), parked: (await store.listTombstones()).map((entry) => entry.id), log: (await store.listOperations()).length });
    return { store, ana, bo, bundle, state };
  }

  it("PB-1: restoreSnapshot and importPortableState of a parked id refuse with parked_conflict and change nothing", async () => {
    const { store, ana, bo, bundle, state } = await memoryWithParkedBo();
    const before = await state();
    expect(before).toMatchObject({ live: [ana.id], parked: [bo.id] });
    await expect(store.restoreSnapshot(bundle)).rejects.toMatchObject(PARKED_CONFLICT);
    await expect(store.importPortableState(portable([bundle.records.find((record) => record.id === bo.id)!]))).rejects.toMatchObject(PARKED_CONFLICT);
    expect(await state(), "nothing changed").toEqual(before);
  });

  it("PB-2: after the explicit unpark, the same restoreSnapshot leaves exactly one live copy and no parked copy", async () => {
    const { store, ana, bo, bundle } = await memoryWithParkedBo();
    expect(await store.restore(bo.id)).toBeDefined();
    await store.restoreSnapshot(bundle);
    expect(ids(await store.list())).toEqual([ana.id, bo.id].sort());
    expect(await store.listTombstones()).toEqual([]);
  });

  it("PB-4: a mixed import (a new record plus the parked id) refuses atomically", async () => {
    const { store, bo, bundle, state } = await memoryWithParkedBo();
    const boRecord = bundle.records.find((record) => record.id === bo.id)!;
    const before = await state();
    await expect(store.importPortableState(portable([{ ...boRecord, id: "mem_cy_new", content: "Cy restocks the seed trays" }, boRecord])))
      .rejects.toMatchObject(PARKED_CONFLICT);
    expect(await state(), "nothing changed").toEqual(before);
  });
});
