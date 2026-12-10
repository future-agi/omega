import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { exportPortableMemoryBundle, importPortableMemoryBundle, verifiablyDeleteMemory, type MemoryDeletionReceipt } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// SQLite r5 R-1 (fi-security P1, R1-LISTED-ID): an id that is listed as erased after a plain delete removed its record must not keep the
// page-boundary keys of its text in the full-text index. A plain delete, then `recordErasedIds([X])` (directly, or through an import whose
// bundle carries X in `erasedIds`), then `verifiablyDeleteMemory(X)`: the receipt reads `verified: true` only when no boundary key and no
// byte of X's tokens stays in `mem.db`, `mem.db-wal` or `mem.db-shm`. The listing itself leaves the index clean too. The names are synthetic.

const COUNT = 3000;
const IDS = Array.from({ length: COUNT }, (_, i) => String(i).padStart(5, "0"));
// Bo's tokens and Ana's sort next to each other, so leaf pages mix both and a page that starts with one of Ana's tokens is keyed by a prefix of it.
const BO_TOKENS = IDS.map((i) => `zzr5canary${i}secre`);
const ANA_TOKENS = IDS.map((i) => `zzr5canary${i}secretx`);

describe("an id listed as erased after a plain SQLite delete keeps no page-boundary key of its text (SQLite r5 R-1, listed id)", () => {
  it("plain delete, then recordErasedIds, then verifiablyDeleteMemory: no residue, and the receipt is verified", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r5-r1-listed-", async (dir, file) => {
      const store = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(store, file);
      expect(await store.delete(ana.id)).toBe(true); // plain
      await store.recordErasedIds([ana.id]);
      expect(await store.erasedIds()).toContain(ana.id);
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      await expectNoResidue(store, dir, file, keys, receipt);
    });
  });

  it("plain delete, then an import whose bundle lists the id in erasedIds, then verifiablyDeleteMemory: no residue, and the receipt is verified", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r5-r1-import-", async (dir, file) => {
      const store = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(store, file);
      expect(await store.delete(ana.id)).toBe(true); // plain
      const bundle = JSON.parse(JSON.stringify(exportPortableMemoryBundle([], { exporterId: "listed-id-r1-safe", erasedIds: [ana.id] })));
      const imported = await importPortableMemoryBundle(bundle, store);
      expect(imported.refused).toBe(false);
      expect(await store.erasedIds()).toContain(ana.id); // the import listed it (memory-portability-transfer.ts recordErasedIds)
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      await expectNoResidue(store, dir, file, keys, receipt);
    });
  });

  it("plain delete, then recordErasedIds alone: the listing leaves no boundary key of the listed id's text", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r5-r1-listonly-", async (_dir, file) => {
      const store = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(store, file);
      expect(await store.delete(ana.id)).toBe(true); // plain
      await store.recordErasedIds([ana.id]);
      expect(await store.erasedIds()).toContain(ana.id);
      expect(anaOnlyKeys(file)).toEqual([]); // through a separate handle, while the store is open
      store.close();
      expect(anaOnlyKeys(file)).toEqual([]);
      expect(idxTermsContaining(file, "secretx")).toEqual([]);
      // No scan of the files here: a plain delete's log entry still holds the record's content until an erasure scrubs it (cases 1 and 2).
      for (const key of keys) expect(boundaryKeys(file), key).not.toContain(key);
    });
  });

  it("a delete another connection tries during the open's rebuild is blocked by the open's transaction, and the later erase leaves no residue", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r5-r1-openrace-", async (dir, file) => {
      const first = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(first, file);
      first.close();
      const raw = new DatabaseSync(file);
      raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts, rank) VALUES ('secure-delete', 0);"); // the next open takes the upgrade path and rebuilds
      raw.close();
      // Another connection tries a plain delete of Ana right after the opening connection's rebuild statement: the open's BEGIN IMMEDIATE
      // holds the write lock, so the delete fails at once (busy timeout 0), and the open cannot clear a mark that a delete set.
      const exec = DatabaseSync.prototype.exec;
      let raced: "landed" | "blocked" | undefined;
      const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
        const result = exec.call(this, sql);
        if (raced === undefined && /VALUES \('rebuild'\)/.test(sql)) {
          const other = new DatabaseSync(file);
          try {
            exec.call(other, "PRAGMA busy_timeout = 0;");
            try { other.prepare("DELETE FROM omega_memory WHERE id = ?").run(ana.id); raced = "landed"; } catch { raced = "blocked"; }
          } finally {
            other.close();
          }
        }
        return result;
      });
      let store: SqliteMemoryStore;
      try {
        store = await SqliteMemoryStore.open(file);
      } finally {
        spy.mockRestore();
      }
      expect(raced, "the other connection's delete during the open's rebuild").toBe("blocked");
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      await expectNoResidue(store, dir, file, keys, receipt);
    });
  });

  // r2 E-1 (lens #16303): an outside writer drops the marker's trigger while a store is open; a plain delete then leaves no mark.
  it("trigger dropped by another connection while the store is open, then a plain delete, then verifiablyDeleteMemory: no residue, and the receipt is verified", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r2-e1-dropped-", async (dir, file) => {
      const store = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(store, file);
      dropDirtyTrigger(file);
      expect(await store.delete(ana.id)).toBe(true); // plain
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      await expectNoResidue(store, dir, file, keys, receipt);
    });
  });

  it("trigger dropped by another connection, a plain delete, then a reopen that creates the trigger again: the erase still rebuilds", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r2-e1-reopen-", async (dir, file) => {
      const first = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(first, file);
      dropDirtyTrigger(file);
      expect(await first.delete(ana.id)).toBe(true); // plain
      first.close();
      const store = await SqliteMemoryStore.open(file);
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      await expectNoResidue(store, dir, file, keys, receipt);
    });
  });

  // r2 R-3 (lens #16303): the erase of an id with no live record (`tombstoneAbsentId`) rebuilds while the marker is set, listed or not.
  it("plain delete, then a redactContent delete of the absent id: the erase leaves no boundary key", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r2-r3-absent-", async (_dir, file) => {
      const store = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(store, file);
      expect(await store.delete(ana.id)).toBe(true); // plain
      expect(await store.delete(ana.id, { redactContent: true })).toBe(false); // no live record: tombstoneAbsentId
      expect(await store.erasedIds()).toContain(ana.id);
      await expectNoKeysAfterAbsentErase(store, file, keys);
    });
  });

  it("plain delete, the id listed by another connection with no rebuild, then a redactContent delete of the listed id: the erase leaves no boundary key", { timeout: 120_000 }, async () => {
    await scratch("omega-sqlite-r2-r3-listed-", async (_dir, file) => {
      const store = await SqliteMemoryStore.open(file);
      const { ana, keys } = await seeded(store, file);
      expect(await store.delete(ana.id)).toBe(true); // plain
      const raw = new DatabaseSync(file);
      try {
        raw.prepare("INSERT INTO omega_memory_erased_ids (id, org_id, any_tenant, erased_at) VALUES (?, '', 1, ?)").run(ana.id, new Date(0).toISOString()); // listed, as a version without the rebuild lists it
      } finally {
        raw.close();
      }
      expect(anaOnlyKeys(file).length, "the listing alone left Ana's keys").toBeGreaterThan(0);
      expect(await store.delete(ana.id, { redactContent: true })).toBe(false); // already listed: tombstoneAbsentId returns early, after the rebuild
      await expectNoKeysAfterAbsentErase(store, file, keys);
    });
  });
});

/** After an erase of an id with no live record: no boundary key of Ana's text in the index or the files. The plain delete's log entry still holds Ana's content (only `redactMemoryOperations` scrubs it), so the index is read for the keys, not the files. */
async function expectNoKeysAfterAbsentErase(store: SqliteMemoryStore, file: string, keys: readonly string[]): Promise<void> {
  expect(anaOnlyKeys(file), "Ana-only boundary keys after the erase (store open)").toEqual([]);
  expect(idxTermsContaining(file, "secretx")).toEqual([]);
  store.close();
  expect(anaOnlyKeys(file)).toEqual([]);
  for (const key of keys) expect(boundaryKeys(file), key).not.toContain(key);
}

function dropDirtyTrigger(file: string): void {
  const raw = new DatabaseSync(file);
  try {
    raw.exec("DROP TRIGGER omega_memory_fts_dirty_ad;");
  } finally {
    raw.close();
  }
}

async function scratch(prefix: string, run: (dir: string, file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(dir, join(dir, "mem.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Bo and Ana with interleaved canary tokens, merged into one multi-page segment; Ana's own boundary keys, captured before any delete. */
async function seeded(store: SqliteMemoryStore, file: string) {
  await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
  const ana = await put(store, `Ana note ${ANA_TOKENS.join(" ")}`, ["ana"]);
  optimize(file);
  const keys = anaOnlyKeys(file);
  expect(keys.length, "the index spans more than one leaf page with a key only Ana's text explains").toBeGreaterThan(0);
  return { ana, keys };
}

async function expectNoResidue(store: SqliteMemoryStore, dir: string, file: string, keys: readonly string[], receipt: MemoryDeletionReceipt): Promise<void> {
  const residueOpen = { anaOnly: anaOnlyKeys(file), idx: idxTermsContaining(file, "secretx"), files: await keysInFiles(dir, keys) };
  const clean = residueOpen.anaOnly.length === 0 && residueOpen.idx.length === 0 && residueOpen.files.length === 0;
  // Consistency first: a receipt that reads verified must not rest on residue that is still there.
  if (!clean) expect(receipt.verified, `a verified receipt with residue left: ${JSON.stringify(residueOpen).slice(0, 400)}`).toBe(false);
  expect(residueOpen.anaOnly, "Ana-only boundary keys after the receipt (store open)").toEqual([]);
  expect(residueOpen.idx, "index terms holding Ana's suffix after the receipt (store open)").toEqual([]);
  expect(residueOpen.files, "Ana's boundary keys in mem.db / -wal / -shm after the receipt (store open)").toEqual([]);
  expect(receipt.verified).toBe(true);
  store.close();
  expect(anaOnlyKeys(file)).toEqual([]);
  expect(idxTermsContaining(file, "secretx")).toEqual([]);
  expect(await keysInFiles(dir, keys)).toEqual([]);
  expect(await filesContaining(dir, "secretx")).toEqual([]);
  expect(await filesContaining(dir, "canary00")).not.toEqual([]); // Bo's live tokens stay: the scan is not blind
}

const put = (store: SqliteMemoryStore, content: string, tags: string[]) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags, importance: 0.5 });

function optimize(file: string): void {
  const raw = new DatabaseSync(file);
  try {
    raw.exec("PRAGMA secure_delete = ON;"); // as the store runs it
    raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('optimize');"); // one merged segment, as automerge makes over time
  } finally {
    raw.close();
  }
}

/** The boundary keys that no live token of Bo's starts with: only Ana's tokens explain them. */
function anaOnlyKeys(file: string): string[] {
  return boundaryKeys(file).filter((key) => key.startsWith("zzr5canary") && !BO_TOKENS.some((token) => token.startsWith(key)));
}

/** The non-empty page-boundary keys of every segment of the index, through a separate handle, sorted, byte for byte (latin1). */
function boundaryKeys(file: string): string[] {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare("SELECT term FROM omega_memory_fts_idx WHERE term IS NOT NULL AND length(term) > 1").all() as { term: Uint8Array }[])
      .map((row) => Buffer.from(row.term).subarray(1).toString("latin1")) // the first byte names the index; the rest is the key
      .sort();
  } finally {
    db.close();
  }
}

function idxTermsContaining(file: string, token: string): string[] {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare("SELECT term FROM omega_memory_fts_idx WHERE term IS NOT NULL").all() as { term: Uint8Array }[])
      .map((row) => Buffer.from(row.term).toString("latin1"))
      .filter((term) => term.includes(token));
  } finally {
    db.close();
  }
}

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

async function keysInFiles(dir: string, keys: readonly string[]): Promise<string[]> {
  const hits: string[] = [];
  for (const key of keys) for (const name of await filesContaining(dir, key)) hits.push(`${name}:${key}`);
  return hits;
}
