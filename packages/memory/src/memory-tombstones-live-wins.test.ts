/**
 * F2 and F3 (security lens, ruling 2: a parked id is never both live and parked), with the lane owner's addendum.
 *
 * - A `tombstone()` whose document publish fails rolls the sidecar back and rejects with the publish error.
 * - A `restore(id)` whose second step (the parked-copy removal) fails rejects with a typed partial outcome that holds no record text.
 * - The next locked open (`listTombstones`, `purgeTombstones`, `claimMaintenanceSweep`, `tombstone`) removes the parked copy of an id
 *   that is live and not erased ("live wins"); an id that is erased, live and parked is purged from both ("erased wins").
 * - Each repair writes exactly one value-free operation-log entry: the op, the reason, a count and keyed id hashes, and no id,
 *   content, tag or canary.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ documentRename: 0, directorySync: 0, sidecarRename: 0, sidecarPasses: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The record document's publish (temp + rename) fails with EIO the next `documentRename` times.
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.documentRename > 0 && String(to).endsWith("memory.json")) {
        inject.documentRename -= 1;
        throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    },
    // The directory sync after the document rename fails: the rename landed, the call still rejects.
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const original = handle.sync.bind(handle);
      handle.sync = async () => {
        if (inject.directorySync > 0 && (await handle.stat()).isDirectory()) {
          inject.directorySync -= 1;
          throw Object.assign(new Error("injected EIO on the directory sync"), { code: "EIO" });
        }
        return original();
      };
      return handle;
    }
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // The sidecar's publish fails with EIO the next `sidecarRename` times, after `sidecarPasses` publishes that land.
    renameSync: (from: string, to: string) => {
      if (inject.sidecarRename > 0 && to.endsWith(".tombstones.json")) {
        if (inject.sidecarPasses > 0) { inject.sidecarPasses -= 1; return actual.renameSync(from, to); }
        inject.sidecarRename -= 1;
        throw Object.assign(new Error("injected EIO on the sidecar rename"), { code: "EIO" });
      }
      return actual.renameSync(from, to);
    }
  };
});

const { FileMemoryStore, isSealedMemoryFile } = await import("./stores/memory.js");
const { openMemoryTombstoneSidecar, sealedMemoryFileDocumentId } = await import("./stores/memory-file-encryption.js");
const { memoryParkedIds } = await import("./stores/memory-tombstones.js");
type Store = InstanceType<typeof FileMemoryStore>;
type Record = Awaited<ReturnType<Store["put"]>>;

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.documentRename = 0; inject.directorySync = 0; inject.sidecarRename = 0; inject.sidecarPasses = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_1";
const BO = "Bo keeps the spare key ERASURE_CANARY_2";
const CY = "Cy hides the boathouse key ERASURE_CANARY_3";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const POSTURES = [{ name: "sealed", options: {} }, { name: "clear", options: { encryption: false } }] as const;

async function fresh(options: object) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-live-wins-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { dir, file, sidecar: `${file}.tombstones.json`, open: () => new FileMemoryStore(file, { embedder: null, ...options }) };
}

async function seeded(options: object) {
  const at = await fresh(options);
  const store = at.open();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["tag-ERASURE_CANARY_4", "Bo"] });
  return { ...at, store, ana, bo };
}

/** The sidecar's opened text ("" when there is none). */
async function sidecarText(file: string, store: Store): Promise<string> {
  let raw: string;
  try { raw = await readFile(`${file}.tombstones.json`, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
  return isSealedMemoryFile(raw) ? openMemoryTombstoneSidecar(Buffer.from(await store.exportEncryptionKey(), "base64"), file, raw, `${file}.tombstones.json`, sealedMemoryFileDocumentId(await readFile(file, "utf8"))) : raw;
}

/** The repair entries of the operation log. */
async function repairEntries(store: Store) {
  return (await store.listOperations()).filter((op) => op.metadata?.op === "parked_copy_repair");
}

/** Exactly `expected` repair entries, each value-free: no id, content, tag or canary of any fixture. */
async function expectRepairEntries(store: Store, expected: readonly { reason: string; count: number }[], fixtures: readonly Record[]): Promise<void> {
  const entries = await repairEntries(store);
  expect(entries.map((entry) => ({ reason: entry.metadata?.reason, count: entry.metadata?.count }))).toEqual(expected);
  for (const entry of entries) {
    const text = JSON.stringify(entry);
    expect(text).not.toContain("ERASURE_CANARY");
    expect(entry).not.toHaveProperty("memoryId");
    expect(entry).not.toHaveProperty("before");
    expect(entry).not.toHaveProperty("after");
    for (const record of fixtures) {
      expect(text).not.toContain(record.id);
      expect(text).not.toContain(record.content);
      expect(text).not.toContain(createHash("sha256").update(record.id).digest("hex")); // keyed: not the plain digest of the id
    }
    const hashes = entry.metadata?.idHashes as unknown[];
    expect(hashes).toHaveLength(entry.metadata?.count as number);
    for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  }
}

/** A fresh store object on the file: after its locked open, `id` is live with `record`'s content and version, and not parked. */
async function expectLiveNotParked(at: { file: string; open: () => Store }, record: Record, others: readonly Record[] = []): Promise<Store> {
  const reopened = at.open();
  expect((await reopened.listTombstones()).map((entry) => entry.id)).not.toContain(record.id);
  expect(memoryParkedIds(reopened).has(record.id)).toBe(false);
  const live = await reopened.get(record.id);
  expect(live?.content).toBe(record.content);
  expect(live?.updatedAt).toBe(record.updatedAt);
  expect(live?.tags).toEqual(record.tags);
  const text = await sidecarText(at.file, reopened);
  expect(text).not.toContain(record.content);
  expect(text).not.toContain(record.id);
  for (const other of others) expect(text).toContain(other.id);
  return reopened;
}

describe("F2: a tombstone whose document publish fails", () => {
  for (const posture of POSTURES) {
    it(`F2-rollback-${posture.name}: rolls the sidecar back and rejects; the record stays live once, with one value-free repair entry`, async () => {
      const at = await seeded(posture.options);
      inject.documentRename = 1;
      await expect(at.store.tombstone(at.bo.id, { reason: "decay-eviction" })).rejects.toThrow(/injected EIO on the document rename/);
      expect(memoryParkedIds(at.store).has(at.bo.id), "the rollback removed the parked copy").toBe(false);
      const reopened = await expectLiveNotParked(at, at.bo);
      expect((await reopened.list()).filter((record) => record.id === at.bo.id)).toHaveLength(1);
      await expectRepairEntries(reopened, [{ reason: "live_wins", count: 1 }], [at.ana, at.bo]);
    });

    it(`F2-repair-${posture.name}: when the rollback fails too, the next locked open removes the parked copy of the live id`, async () => {
      const at = await seeded(posture.options);
      await at.store.tombstone(at.ana.id, { reason: "decay-eviction" }); // Ana stays parked throughout
      inject.documentRename = 2; // the tombstone's document publish fails after its sidecar save landed, then the rollback's first step
      await expect(at.store.tombstone(at.bo.id, { reason: "decay-eviction" })).rejects.toThrow(/injected EIO on the document rename/);
      expect(memoryParkedIds(at.store).has(at.bo.id), "the failed rollback left the copy").toBe(true);
      const reopened = await expectLiveNotParked(at, at.bo, [at.ana]);
      expect(memoryParkedIds(reopened).has(at.ana.id)).toBe(true);
      await expectRepairEntries(reopened, [{ reason: "live_wins", count: 1 }], [at.ana, at.bo]);
      // A second open finds nothing to repair and writes no second entry.
      await expectRepairEntries(await expectLiveNotParked(at, at.bo, [at.ana]), [{ reason: "live_wins", count: 1 }], [at.ana, at.bo]);
    });

    it(`F2-landed-${posture.name}: a publish that landed before its directory sync failed keeps the parked copy (no loss)`, async () => {
      const at = await seeded(posture.options);
      inject.directorySync = 1;
      await expect(at.store.tombstone(at.bo.id, { reason: "decay-eviction" })).rejects.toThrow(/injected EIO on the directory sync/);
      const reopened = at.open();
      expect((await reopened.listTombstones()).map((entry) => entry.id)).toContain(at.bo.id);
      expect(await reopened.get(at.bo.id)).toBeUndefined();
      expect((await reopened.restore(at.bo.id))?.content).toBe(BO);
      expect(await repairEntries(reopened)).toEqual([]);
    });
  }
});

describe("F3: a restore whose second step fails", () => {
  for (const posture of POSTURES) {
    it(`F3-partial-${posture.name}: rejects with a typed partial outcome and no record text; the next locked open leaves the id live and not parked`, async () => {
      const at = await seeded(posture.options);
      await at.store.tombstone(at.ana.id, { reason: "decay-eviction" });
      await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
      inject.sidecarRename = 1; // step 1 publishes the record (the sidecar is untouched); step 2's sidecar write fails
      const error = await at.store.restore(at.bo.id).then(() => undefined, (caught: unknown) => caught);
      expect(error).toMatchObject({ name: "MemoryTombstoneRestorePartialError", code: "MEM_TOMBSTONE_RESTORE_PARTIAL", restored: true, parkedCopyRemoved: false });
      const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
      expect(text).not.toContain("ERASURE_CANARY");
      expect(text).not.toContain(at.bo.id);
      const restored = { ...at.bo, ...(await at.open().get(at.bo.id)) } as Record;
      expect(restored.content).toBe(BO);
      const reopened = await expectLiveNotParked(at, restored, [at.ana]);
      expect(memoryParkedIds(reopened).has(at.ana.id)).toBe(true);
      expect((await reopened.list()).filter((record) => record.id === at.bo.id)).toHaveLength(1);
      await expectRepairEntries(reopened, [{ reason: "live_wins", count: 1 }], [at.ana, at.bo]);
    });
  }

  it("F3-stale: restore(id) of an id that is live and parked drops the stale copy, restores nothing, and writes one live-wins entry", async () => {
    const at = await seeded({});
    await at.store.tombstone(at.ana.id, { reason: "decay-eviction" }); // Ana stays parked, so the rollback rewrites the sidecar
    inject.documentRename = 2; // the tombstone's publish and its rollback's first step fail: Bo is live and parked
    await expect(at.store.tombstone(at.bo.id, { reason: "decay-eviction" })).rejects.toThrow(/injected EIO/);
    expect(memoryParkedIds(at.store).has(at.bo.id), "live and parked before the restore").toBe(true);
    expect(await repairEntries(at.store)).toEqual([]);
    const reopened = at.open();
    expect(await reopened.restore(at.bo.id)).toBeUndefined();
    expect(memoryParkedIds(reopened).has(at.bo.id)).toBe(false);
    expect((await reopened.get(at.bo.id))?.content).toBe(BO);
    await expectRepairEntries(reopened, [{ reason: "live_wins", count: 1 }], [at.ana, at.bo]);
  });

  it("F3-paths: purgeTombstones, claimMaintenanceSweep and tombstone each run the live-wins repair as their locked open", async () => {
    for (const run of [
      (store: Store) => store.purgeTombstones({ now: () => "2000-01-01T00:00:00.000Z" }),
      (store: Store) => store.claimMaintenanceSweep(Date.parse("2030-01-01T00:00:00.000Z"), 1000),
      async (store: Store) => { const cy = await store.put({ ...base, content: CY, tags: [] }); await store.tombstone(cy.id, { reason: "decay-eviction" }); }
    ]) {
      const at = await seeded({});
      await at.store.tombstone(at.ana.id, { reason: "decay-eviction" }); // Ana stays parked, so step 2 rewrites the sidecar
      await at.store.tombstone(at.bo.id, { reason: "decay-eviction" });
      inject.sidecarRename = 1;
      await expect(at.store.restore(at.bo.id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
      const reopened = at.open();
      await run(reopened);
      expect(memoryParkedIds(reopened).has(at.bo.id)).toBe(false);
      expect((await reopened.get(at.bo.id))?.content).toBe(BO);
      expect((await repairEntries(reopened)).map((entry) => entry.metadata?.reason)).toEqual(["live_wins"]);
    }
  });
});

describe("a repair publishes its entry before it removes a copy", () => {
  it("TWO-STEP: a repair whose sidecar step fails leaves the entry and the copy; the next open removes the copy (no copy goes without an entry)", async () => {
    const at = await seeded({});
    await at.store.tombstone(at.ana.id, { reason: "decay-eviction" }); // Ana stays parked, so the repair rewrites the sidecar
    inject.documentRename = 2;
    await expect(at.store.tombstone(at.bo.id, { reason: "decay-eviction" })).rejects.toThrow(/injected EIO/);
    inject.sidecarRename = 1; // the next open's repair: its document step publishes the entry, its sidecar step fails
    await expect(at.open().listTombstones()).rejects.toThrow(/injected EIO on the sidecar rename/);
    const between = at.open();
    expect((await repairEntries(between)).map((entry) => entry.metadata?.reason)).toEqual(["live_wins"]);
    const reopened = await expectLiveNotParked(at, at.bo, [at.ana]);
    expect((await repairEntries(reopened)).map((entry) => entry.metadata?.reason), "the repair that was tried again keeps its one entry (lens round 2, P3-c)").toEqual(["live_wins"]);
  });
});

describe("erased wins over live wins", () => {
  it("ERASED-1: an id that is erased, live and parked is purged from both on the next locked open, with one value-free entry", async () => {
    const at = await seeded({ encryption: false });
    const bo = at.bo;
    await at.store.tombstone(bo.id, { reason: "decay-eviction" });
    // Craft the state a defect would leave: Bo back in the document's records AND on its erased list, with the parked copy kept.
    const document = JSON.parse(await readFile(at.file, "utf8")) as { records: unknown[]; erased?: { id: string; at: string }[] };
    document.records.push(bo);
    document.erased = [...(document.erased ?? []), { id: bo.id, at: "2030-01-01T00:00:00.000Z" }];
    await writeFile(at.file, `${JSON.stringify(document, null, 2)}\n`);
    expect(await at.open().get(bo.id)).toBeDefined(); // the crafted state: live
    const reopened = at.open();
    expect((await reopened.listTombstones()).map((entry) => entry.id)).not.toContain(bo.id);
    expect(memoryParkedIds(reopened).has(bo.id)).toBe(false);
    expect(await reopened.get(bo.id)).toBeUndefined();
    expect(await reopened.erasedIds()).toContain(bo.id);
    const after = at.open();
    expect(await after.get(bo.id)).toBeUndefined();
    expect((await after.list()).map((record) => record.id)).toEqual([at.ana.id]);
    for (const name of await readdir(at.dir)) expect(await readFile(path.join(at.dir, name), "utf8"), name).not.toContain("ERASURE_CANARY_2");
    await expectRepairEntries(after, [{ reason: "erased", count: 1 }], [at.ana, bo]);
  });

  it("ERASED-2: a failed publish of the erased-wins repair leaves both copies and no entry; the next open purges both", async () => {
    const at = await seeded({ encryption: false });
    const bo = at.bo;
    await at.store.tombstone(bo.id, { reason: "decay-eviction" });
    const document = JSON.parse(await readFile(at.file, "utf8")) as { records: unknown[]; erased?: { id: string; at: string }[] };
    document.records.push(bo);
    document.erased = [...(document.erased ?? []), { id: bo.id, at: "2030-01-01T00:00:00.000Z" }];
    await writeFile(at.file, `${JSON.stringify(document, null, 2)}\n`);
    inject.documentRename = 1;
    await expect(at.open().listTombstones()).rejects.toThrow(/injected EIO on the document rename/);
    const between = at.open();
    expect(await between.get(bo.id)).toBeDefined(); // nothing moved: the parked copy is kept for the next repair to find
    expect(memoryParkedIds(between).has(bo.id)).toBe(true);
    const reopened = at.open();
    await reopened.listTombstones();
    expect(await reopened.get(bo.id)).toBeUndefined();
    expect(memoryParkedIds(reopened).has(bo.id)).toBe(false);
    await expectRepairEntries(at.open(), [{ reason: "erased", count: 1 }], [at.ana, bo]);
  });
});
