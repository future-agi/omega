import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportPortableMemoryBundleFromStore, importPortableMemoryBundle, verifiablyDeleteMemory, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list review r2 (iv): what SqliteMemoryStore exports carries its erased-id list (ids only, no record text), so a restore or an import
// into ANOTHER store lists those ids there and refuses a bundle that brings them back. The names are synthetic.

const ANA = "Ana keeps ERASURE_CANARY_R2_CARRY";
const REFUSED = /Memory restore refused: 1 record id\(s\) were erased from this store/;

async function scratch<T>(run: (a: string, b: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-carry-"));
  try {
    return await run(join(dir, "a"), join(dir, "b"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}
const put = (store: SqliteMemoryStore, content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });
const snapshotOf = async (store: SqliteMemoryStore): Promise<MemorySnapshotBundle> => JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false })));

describe("SqliteMemoryStore exports carry the erased-id list (erased-list r2, iv)", () => {
  it("a snapshot exported after an erase lists the id, and a restore of it into another store refuses the pre-erase snapshot afterwards", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const a = await SqliteMemoryStore.open(join(aDir, "mem.db"));
      await put(a, "Bo keeps a plain note");
      const ana = await put(a, ANA);
      const before = await snapshotOf(a);
      expect((await verifiablyDeleteMemory(a, ana.id)).verified).toBe(true);
      const after = await snapshotOf(a);
      expect(after.erasedIds).toEqual([ana.id]);
      expect(JSON.stringify(after)).not.toContain("ERASURE_CANARY_R2_CARRY"); // ids only

      const b = await SqliteMemoryStore.open(join(bDir, "mem.db"));
      expect(await b.erasedIds()).toEqual([]);
      await b.restoreSnapshot(after);
      expect(await b.erasedIds()).toEqual([ana.id]);
      await expect(b.restoreSnapshot(before)).rejects.toThrow(REFUSED);
      expect((await b.list()).map((record) => record.content)).toEqual(["Bo keeps a plain note"]);
      a.close();
      b.close();
      expect(await filesContaining(bDir, "ERASURE_CANARY_R2_CARRY")).toEqual([]);
    });
  });

  it("a restore of a bundle that carries an id as erased keeps the id's text out of the log it writes", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const a = await SqliteMemoryStore.open(join(aDir, "mem.db"));
      await put(a, "Bo keeps a plain note");
      const ana = await put(a, ANA);
      await a.delete(ana.id); // a plain delete: the log still holds the record
      const plain: MemorySnapshotBundle = JSON.parse(JSON.stringify(await a.exportSnapshot()));
      expect(JSON.stringify(plain)).toContain("ERASURE_CANARY_R2_CARRY");
      expect(plain.records.map((record) => record.id)).not.toContain(ana.id);
      const carrying: MemorySnapshotBundle = { ...plain, erasedIds: [ana.id] }; // another store erased the id and says so

      const b = await SqliteMemoryStore.open(join(bDir, "mem.db"));
      await b.restoreSnapshot(carrying, { allowFingerprintMismatch: true });
      expect(await b.erasedIds()).toEqual([ana.id]);
      expect(JSON.stringify(await b.listOperations())).not.toContain("ERASURE_CANARY_R2_CARRY");
      a.close();
      b.close();
      expect(await filesContaining(bDir, "ERASURE_CANARY_R2_CARRY")).toEqual([]);
    });
  });

  it("a bundle that carries an id as erased and holds it as a record leaves the id off the list", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const a = await SqliteMemoryStore.open(join(aDir, "mem.db"));
      const ana = await put(a, "Ana keeps a plain note");
      const held = await snapshotOf(a);
      const b = await SqliteMemoryStore.open(join(bDir, "mem.db"));
      await b.restoreSnapshot({ ...held, erasedIds: [ana.id] }, { allowFingerprintMismatch: true });
      expect(await b.erasedIds()).toEqual([]); // an id the restored records hold stays off the list, as in the file store
      expect((await b.list()).map((record) => record.id)).toEqual([ana.id]);
      a.close();
      b.close();
    });
  });

  it("a restore scrubs only the carried ids that the bundle names outside its erasedIds list", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const a = await SqliteMemoryStore.open(join(aDir, "mem.db"));
      await put(a, "Bo keeps a plain note");
      const ana = await put(a, ANA);
      await a.delete(ana.id);
      const plain: MemorySnapshotBundle = JSON.parse(JSON.stringify(await a.exportSnapshot()));
      const fake = Array.from({ length: 50 }, (_, index) => `mem-never-written-${index}`);
      const b = await SqliteMemoryStore.open(join(bDir, "mem.db"));
      const scrubbed: string[][] = [];
      const inner = b as unknown as { scrubSqliteOperationRows(ids: readonly string[], options?: object): number };
      const original = inner.scrubSqliteOperationRows.bind(b);
      inner.scrubSqliteOperationRows = (ids, options) => { scrubbed.push([...ids]); return original(ids, options); };
      await b.restoreSnapshot({ ...plain, erasedIds: [...fake, ana.id] }, { allowFingerprintMismatch: true });
      expect(await b.erasedIds()).toEqual([...fake, ana.id]); // every carried id joins the list
      expect(scrubbed).toEqual([[ana.id]]); // one pass over the log for the union of the ids the bundle names elsewhere (r4, P2-5), not one per carried id: the restore holds the write lock
      a.close();
      b.close();
    });
  });

  it("a store with nothing erased exports a bundle without the field, and a scoped export carries no list", { timeout: 60_000 }, async () => {
    await scratch(async (aDir) => {
      const a = await SqliteMemoryStore.open(join(aDir, "mem.db"));
      await put(a, "Bo keeps a plain note");
      const ana = await put(a, ANA);
      expect(Object.hasOwn(await snapshotOf(a), "erasedIds")).toBe(false);
      expect((await verifiablyDeleteMemory(a, ana.id)).verified).toBe(true);
      const scoped: MemorySnapshotBundle = JSON.parse(JSON.stringify(await a.exportSnapshot({ includeOperations: false, agentId: "a1" })));
      expect(Object.hasOwn(scoped, "erasedIds")).toBe(false); // a tombstone cannot be shown to belong to a scoped export's owner
      a.close();
    });
  });

  it("a portable export carries the list, and an import into another store refuses a pre-erase bundle afterwards", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const a = await SqliteMemoryStore.open(join(aDir, "mem.db"));
      await put(a, "Bo keeps a plain note");
      const ana = await put(a, ANA);
      const before = JSON.parse(JSON.stringify(await exportPortableMemoryBundleFromStore(a, { exporterId: "erased-carry" })));
      expect((await verifiablyDeleteMemory(a, ana.id)).verified).toBe(true);
      const after = JSON.parse(JSON.stringify(await exportPortableMemoryBundleFromStore(a, { exporterId: "erased-carry" })));
      expect(after.erasedIds).toEqual([ana.id]);

      const b = await SqliteMemoryStore.open(join(bDir, "mem.db"));
      expect((await importPortableMemoryBundle(after, b)).refused).toBe(false);
      expect(await b.erasedIds()).toEqual([ana.id]);
      const result = await importPortableMemoryBundle(before, b);
      expect([result.refused, result.imported, result.erasedRecordIds]).toEqual([true, 0, [ana.id]]);
      a.close();
      b.close();
    });
  });
});
