import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportPortableMemoryBundle, importPortableMemoryBundle, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r4 (P1-3, P2-d): an erased id is scrubbed from a restore, and refused by a restore or import, by the id alone, whatever organization
// the erase listed it under and whatever organization the bundle names. The names are synthetic.

const ADMIN = { userId: "platform-admin" } as const;
const CANARY = "ERASURE_CANARY_R4_ORG";
const ANA = `Ana keeps ${CANARY}`;
const REFUSED = /Memory restore refused: 1 record id\(s\) were erased from this store/;

async function scratch<T>(run: (a: string, b: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-org-r4-"));
  try {
    return await run(join(dir, "a"), join(dir, "b"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("a restore scrubs an erased id by the id alone, whatever organization the erase listed (erased-list r4, P1-3)", () => {
  for (const replaceOperations of [true, false]) {
    for (const shape of ["globex-only", "empty"] as const) {
      it(`replaceOperations ${replaceOperations}, ${shape} records: Ana's log history of an id erased under acme stays out of the log and the files`, { timeout: 60_000 }, async () => {
        await scratch(async (aDir, bDir) => {
          const target = await SqliteMemoryStore.open(join(bDir, "mem.db"), { tenancy: "multi-tenant" });
          const ana = await target.put({ scope: "user", orgId: "acme", ownerId: "ana", content: ANA, tags: [], importance: 0.5 });
          expect(await target.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true })).toBe(true);
          await target.redactMemoryOperations(ana.id);
          expect(erasedRows(target)).toEqual([{ id: ana.id, org_id: "acme", any_tenant: 0 }]); // listed for acme only: the org filter is what is under test
          const bundle = await postDeleteExport(aDir, ana.id, shape);
          expect(JSON.stringify(bundle)).toContain(CANARY); // the bundle's log carries Ana's content
          expect(bundle.records.map((record) => record.id)).not.toContain(ana.id);

          await target.restoreSnapshot(bundle, { actor: ADMIN, replaceOperations, allowFingerprintMismatch: true, allowOrgRehome: true });
          expect(JSON.stringify(await target.listOperations(undefined, { allTenants: true }))).not.toContain(CANARY);
          expect(await target.list(undefined, { allTenants: true })).toHaveLength(shape === "globex-only" ? 1 : 0);
          target.close();
          expect(await filesHolding(bDir, CANARY)).toEqual([]);
        });
      });
    }
  }
});

describe("a restore or import matches an erased id by the id alone, not by its organization (erased-list r4, P2-d)", () => {
  /** A multi-tenant store that erased Ana (acme), and the snapshot bundle exported before, with its record moved to globex. */
  async function erasedAcme(dir: string) {
    const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
    const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana keeps a note", tags: [], importance: 0.5 });
    const before: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false })));
    expect(await store.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true })).toBe(true);
    expect(erasedRows(store)).toEqual([{ id: ana.id, org_id: "acme", any_tenant: 0 }]);
    const moved: MemorySnapshotBundle = { ...before, records: before.records.map((record) => ({ ...record, orgId: "globex" })) };
    return { store, ana, before, moved };
  }

  it("restoreSnapshot refuses an erased id whose record the bundle moved to another organization, as with the same one", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, before, moved } = await erasedAcme(dir);
      await expect(store.restoreSnapshot(before, { actor: ADMIN })).rejects.toThrow(REFUSED); // guard: the same organization is refused
      await expect(store.restoreSnapshot(moved, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true })).rejects.toThrow(REFUSED);
      expect(await store.list(undefined, { allTenants: true })).toEqual([]);
      store.close();
    });
  });

  it("erasedRecordIdsAmong reports the id for a record whose organization differs", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, ana } = await erasedAcme(dir);
      expect(await store.erasedRecordIdsAmong([{ ...ana, orgId: "acme" }])).toEqual([ana.id]); // guard
      expect(await store.erasedRecordIdsAmong([{ ...ana, orgId: "globex" }])).toEqual([ana.id]);
      expect(await store.erasedRecordIdsAmong([{ ...ana, id: "mem_r4-never-erased", orgId: "globex" }])).toEqual([]); // guard: an unlisted id is not reported
      store.close();
    });
  });

  it("a portable import refuses an erased id whose record names another organization, unless allowErased", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, ana } = await erasedAcme(dir);
      const portable = (org: string) => JSON.parse(JSON.stringify(exportPortableMemoryBundle([{ ...ana, orgId: org }], { exporterId: "erased-list-r4" })));
      const same = await importPortableMemoryBundle(portable("acme"), store);
      expect([same.refused, same.imported, same.erasedRecordIds]).toEqual([true, 0, [ana.id]]); // guard: the same organization is refused
      const moved = await importPortableMemoryBundle(portable("globex"), store);
      expect([moved.refused, moved.imported, moved.erasedRecordIds]).toEqual([true, 0, [ana.id]]);
      expect(await store.list(undefined, { allTenants: true })).toEqual([]);
      const allowed = await importPortableMemoryBundle(portable("globex"), store, { allowErased: true });
      expect([allowed.refused, allowed.imported]).toEqual([false, 1]);
      expect((await store.list(undefined, { allTenants: true })).map((held) => held.orgId)).toEqual(["globex"]);
      store.close();
    });
  });

  it("allowErased still brings the moved record back through restoreSnapshot and takes its id off the list", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, ana, moved } = await erasedAcme(dir);
      await store.restoreSnapshot(moved, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true, allowErased: true });
      expect((await store.list(undefined, { allTenants: true })).map((held) => [held.id, held.orgId])).toEqual([[ana.id, "globex"]]);
      expect(await store.erasedIds()).toEqual([]);
      await store.restoreSnapshot(moved, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true }); // off the list: a plain restore goes through
      store.close();
    });
  });
});

/** A bundle exported from another store after its Ana (acme) was deleted without an erase, so its log still holds her content; the id is renamed to `id`. */
async function postDeleteExport(dir: string, id: string, shape: "globex-only" | "empty"): Promise<MemorySnapshotBundle> {
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
  const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: ANA, tags: [], importance: 0.5 });
  if (shape === "globex-only") await store.put({ scope: "user", orgId: "globex", ownerId: "bo", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
  expect(await store.delete(ana.id, { allTenants: true, actor: ADMIN })).toBe(true);
  const bundle: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()).split(ana.id).join(id));
  store.close();
  return bundle;
}

function erasedRows(store: SqliteMemoryStore): Array<Record<string, unknown>> {
  const db = (store as unknown as { db: { prepare(sql: string): { all(): Array<Record<string, unknown>> } } }).db;
  return db.prepare("SELECT id, org_id, any_tenant FROM omega_memory_erased_ids ORDER BY id").all();
}

/** The database files in `dir` (the main file and its write-ahead log) that hold `token` as raw bytes. */
async function filesHolding(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of ["mem.db", "mem.db-wal"]) {
    const bytes = await readFile(join(dir, name)).catch(() => Buffer.alloc(0));
    if (bytes.includes(Buffer.from(token))) hits.push(name);
  }
  return hits;
}
