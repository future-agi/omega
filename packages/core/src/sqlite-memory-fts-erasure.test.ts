import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// C2: the external-content FTS5 index wrote only a delete marker on erase, so the record's tokens stayed in its segments on disk.
// Single-token canaries: a hyphenated or underscored token is split by the tokenizer and would not show the residual.

const CONTENT_TOKEN = "qxzvwombat";
const TAG_TOKEN = "anaprivtagzz";

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

function ftsDataHolds(file: string, token: string): boolean {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare("SELECT block FROM omega_memory_fts_data").all() as { block: Uint8Array | null }[])
      .some((row) => row.block !== null && Buffer.from(row.block).includes(Buffer.from(token)));
  } finally {
    db.close();
  }
}

const put = (store: SqliteMemoryStore, content: string, tags: string[]) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags, importance: 0.5 });

describe("SqliteMemoryStore full-text index erasure (C2)", () => {
  it("a verified erase leaves no token of the record in the FTS index or the database files", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-erase-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, "Bo filler note", ["bo"]);
      const ana = await put(store, `Ana note ERASURE_CANARY_1 ${CONTENT_TOKEN}`, ["ERASURE_CANARY_2", TAG_TOKEN]);
      await put(store, "Cy filler note", ["cy"]);
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      expect(receipt.verified).toBe(true);
      expect(receipt.physicalResidual).toBe(false);
      store.close();
      expect(ftsDataHolds(file, CONTENT_TOKEN)).toBe(false);
      expect(ftsDataHolds(file, TAG_TOKEN)).toBe(false);
      expect(await filesContaining(dir, CONTENT_TOKEN)).toEqual([]);
      expect(await filesContaining(dir, TAG_TOKEN)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reopening a database whose index was written without secure-delete rewrites the old segments", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-legacy-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      store.close();
      const raw = new DatabaseSync(file);
      raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts, rank) VALUES('secure-delete', 0);"); // an index from an earlier release
      raw.close();
      const legacy = await SqliteMemoryStore.open(file);
      await put(legacy, "Bo filler note", ["bo"]);
      const ana = await put(legacy, `Ana note ${CONTENT_TOKEN}`, [TAG_TOKEN]);
      const raw2 = new DatabaseSync(file);
      raw2.exec("INSERT INTO omega_memory_fts(omega_memory_fts, rank) VALUES('secure-delete', 0);");
      raw2.close();
      await legacy.delete(ana.id, { redactContent: true });
      await legacy.redactMemoryOperations(ana.id, { includeLinks: true }); // the log holds no copy: only the index can
      legacy.close();
      expect(ftsDataHolds(file, CONTENT_TOKEN)).toBe(true); // the legacy index kept the tokens behind a delete marker

      const reopened = await SqliteMemoryStore.open(file);
      expect((await reopened.list()).map((record) => record.content)).toEqual(["Bo filler note"]);
      reopened.close();
      expect(ftsDataHolds(file, CONTENT_TOKEN)).toBe(false);
      expect(ftsDataHolds(file, TAG_TOKEN)).toBe(false);
      expect(await filesContaining(dir, CONTENT_TOKEN)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a verified erase leaves no page-boundary key of the index that only the erased record's tokens explain", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-idx-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      const ids = Array.from({ length: 3000 }, (_, i) => String(i).padStart(5, "0"));
      const boTokens = ids.map((i) => `zzana${i}`); // Ana's tokens sort between Bo's, so leaf pages mix both
      await put(store, `Bo note ${boTokens.join(" ")}`, ["bo"]);
      const ana = await put(store, `Ana note ${ids.map((i) => `zzana${i}secret`).join(" ")}`, ["ERASURE_CANARY_2"]);
      const raw = new DatabaseSync(file);
      raw.exec("PRAGMA secure_delete = ON;"); // as the store runs it
      raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('optimize');"); // one merged segment, as automerge makes over time
      raw.close();
      const unexplained = () => {
        const db = new DatabaseSync(file);
        try {
          return (db.prepare("SELECT term FROM omega_memory_fts_idx").all() as { term: Uint8Array | null }[])
            .map((row) => (row.term === null ? "" : Buffer.from(row.term).toString("latin1").slice(1)))
            .filter((key) => key.startsWith("zz") && !boTokens.some((token) => token.startsWith(key)));
        } finally {
          db.close();
        }
      };
      expect(unexplained().length).toBeGreaterThan(0); // Ana's tokens key some pages before the erase
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      expect(receipt.verified).toBe(true);
      store.close();
      expect(unexplained()).toEqual([]);
      expect(ftsDataHolds(file, "secret")).toBe(false);
      expect(await filesContaining(dir, "0secret")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// Review P3-5: the upgrade rebuild writes new index pages to the WAL and leaves the old ones in the main file, so the erased tokens
// stay in `mem.db` and `mem.db-wal` for as long as the store is open unless open() folds the WAL after the rebuild.
describe("SqliteMemoryStore opens a legacy full-text index (P3-5)", () => {
  it("leaves no token of an erased record in the database files while the upgraded store is still open", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-legacy-open-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      store.close();
      const raw = new DatabaseSync(file);
      raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts, rank) VALUES('secure-delete', 0);");
      raw.close();
      const legacy = await SqliteMemoryStore.open(file);
      await put(legacy, "Bo filler note", ["bo"]);
      const ana = await put(legacy, `Ana note ${CONTENT_TOKEN}`, [TAG_TOKEN]);
      const raw2 = new DatabaseSync(file);
      raw2.exec("INSERT INTO omega_memory_fts(omega_memory_fts, rank) VALUES('secure-delete', 0);");
      raw2.close();
      await legacy.delete(ana.id, { redactContent: true });
      await legacy.redactMemoryOperations(ana.id, { includeLinks: true });
      legacy.close();
      expect(ftsDataHolds(file, CONTENT_TOKEN)).toBe(true);

      const reopened = await SqliteMemoryStore.open(file);
      try {
        expect(await filesContaining(dir, CONTENT_TOKEN)).toEqual([]);
        expect(await filesContaining(dir, TAG_TOKEN)).toEqual([]);
        expect((await readFile(`${file}-wal`).catch(() => Buffer.alloc(0))).length).toBe(0);
      } finally {
        reopened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
