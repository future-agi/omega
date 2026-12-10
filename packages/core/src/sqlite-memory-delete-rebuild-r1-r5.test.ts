import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { SqliteMemoryStore } from "./index.js";

// SQLite r5 R-1: the full rebuild of the full-text index (review P0 of C2, #15069 P1-1/P1-2) is the price of an erasure, not of every delete.
// A plain delete (no `redactContent`) must not run it; a `redactContent` delete still must, and so must a later `redactMemoryOperations` of a
// record a plain delete removed, so the erasure that comes after a plain delete still leaves no page-boundary key and no byte of the record's
// tokens in `mem.db`, `mem.db-wal` or `mem.db-shm`. The names are synthetic.

const COUNT = 3000;
const IDS = Array.from({ length: COUNT }, (_, i) => String(i).padStart(5, "0"));
// Bo's tokens and Ana's sort next to each other, so leaf pages mix both and a page that starts with one of Ana's tokens is keyed by a prefix of it.
const BO_TOKENS = IDS.map((i) => `zzr5canary${i}secre`);
const ANA_TOKENS = IDS.map((i) => `zzr5canary${i}secretx`);

describe("the full rebuild of the full-text index runs for an erasure, not for every delete (SQLite r5 R-1)", () => {
  it("a plain delete does not run the full rebuild; a redactContent delete does", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-r5-r1-spy-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
      const plain = await put(store, "Cy note plain", ["cy"]);
      const erased = await put(store, `Ana note ${ANA_TOKENS.join(" ")}`, ["ana"]);
      optimize(file);
      expect(boundaryKeys(file).length).toBeGreaterThan(0); // the index has a key that is not empty: the rebuild's own condition holds
      const exec = vi.spyOn((store as unknown as { db: DatabaseSync }).db, "exec");
      const rebuilds = () => exec.mock.calls.filter(([sql]) => /VALUES \('rebuild'\)/.test(String(sql))).length;

      expect(await store.delete(plain.id)).toBe(true);
      expect(rebuilds(), "full rebuilds run by a plain delete").toBe(0);

      expect(await store.delete(erased.id, { redactContent: true })).toBe(true);
      expect(rebuilds(), "full rebuilds run by a redactContent delete").toBe(1);
      exec.mockRestore();
      store.close();
      expect(anaOnlyKeys(file)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a redactContent delete leaves no boundary key and no erased token in the index", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-r5-r1-redact-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
      const ana = await put(store, `Ana note ${ANA_TOKENS.join(" ")}`, ["ana"]);
      optimize(file);
      const keys = anaOnlyKeys(file);
      expect(keys.length).toBeGreaterThan(0);
      expect(await store.delete(ana.id, { redactContent: true })).toBe(true);
      expect(anaOnlyKeys(file)).toEqual([]); // through a separate handle, while the store is open
      expect(store.physicalErasureResidual()).toBe(false);
      store.close();
      expect(anaOnlyKeys(file)).toEqual([]);
      expect(idxTermsContaining(file, "secretx")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("redactMemoryOperations of a record a plain delete removed leaves no boundary key and no erased token in the index or the files", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-r5-r1-later-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
      const ana = await put(store, `Ana note ${ANA_TOKENS.join(" ")}`, ["ana"]);
      optimize(file);
      const keys = anaOnlyKeys(file);
      expect(keys.length).toBeGreaterThan(0);
      expect(await store.delete(ana.id)).toBe(true); // plain: its log entry keeps the record, and the index may keep its boundary keys
      expect(await store.redactMemoryOperations(ana.id)).toBeGreaterThan(0); // the erasure, later
      expect(store.physicalErasureResidual()).toBe(false);
      expect(anaOnlyKeys(file)).toEqual([]);
      for (const key of keys) expect(await filesContaining(dir, key), key).toEqual([]);
      store.close();
      expect(anaOnlyKeys(file)).toEqual([]);
      expect(idxTermsContaining(file, "secretx")).toEqual([]);
      for (const key of keys) expect(await filesContaining(dir, key), key).toEqual([]);
      expect(await filesContaining(dir, "secretx")).toEqual([]);
      expect(await filesContaining(dir, "canary00")).not.toEqual([]); // Bo's live tokens stay: the scan is not blind
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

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
