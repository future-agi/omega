import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r4 (P1-1, P1-2, P2-a): an erase that asks for redaction must leave no page-boundary key of the full-text index and no byte of the
// erased record's tokens in `mem.db`, `mem.db-wal` or `mem.db-shm`. The fix rebuilds the index inside the erase whenever any segment has a
// non-empty boundary key, so the outcome never depends on which terms the erased record or the live rows happen to hold. The names are synthetic.
//
//   P1-1: a boundary key an older segment keeps for an erased token is "explained" by a live term of another segment that starts with it.
//   P1-2: the text of a record after a U+0000 is indexed, but a read of the column through node:sqlite stops at the U+0000.
//   P2-a: the plain case, read through the raw bytes of the three files and through the keys of the index.

const COUNT = 3000;
const IDS = Array.from({ length: COUNT }, (_, i) => String(i).padStart(5, "0"));
// Bo's tokens and Ana's sort next to each other, so leaf pages mix both and a page that starts with one of Ana's tokens is keyed by a prefix of it.
const BO_TOKENS = IDS.map((i) => `zzr4canary${i}secre`);
const ANA_TOKENS = IDS.map((i) => `zzr4canary${i}secretx`);

describe("a redacting erase rewrites the page-boundary keys of the full-text index (erased-list r4)", () => {
  it("rebuilds the index when a live term of a newer segment starts with the boundary key an older segment keeps for an erased token (P1-1)", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-r4-seg-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
      const ana = await put(store, `Ana note ${ANA_TOKENS.join(" ")}`, ["ERASURE_CANARY_R4"]);
      optimize(file); // one merged segment, as automerge makes over time: it keeps a key for each leaf page
      const anaKeys = anaOnlyKeys(file);
      expect(anaKeys.length).toBeGreaterThan(0); // some leaf pages start with one of Ana's tokens: a key only her tokens explain
      await put(store, `Cy note ${anaKeys.map((key) => `${key}live`).join(" ")}`, ["cy"]); // a newer segment: live terms that start with each of those keys
      expect(anaKeys.every((key) => boundaryKeys(file).includes(key))).toBe(true); // the keys are still in the older segment's pages

      const receipt = await verifiablyDeleteMemory(store, ana.id);
      expect(receipt.verified).toBe(true);
      store.close();
      expect(boundaryKeys(file)).toEqual(await keysAfterRebuild(dir, file)); // the keys a full rebuild from the live rows leaves
      expect(await filesContaining(dir, "secretx")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rebuilds the index when the erased text holds a U+0000 and the boundary keys come from the tokens after it (P1-2)", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-r4-nul-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
      const ana = await put(store, `visible\u0000${ANA_TOKENS.join(" ")}`, ["ERASURE_CANARY_R4"]); // the index holds the tokens after the U+0000
      optimize(file);
      expect(anaOnlyKeys(file).length).toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      expect(receipt.verified).toBe(true);
      store.close();
      expect(anaOnlyKeys(file)).toEqual([]);
      expect(boundaryKeys(file)).toEqual(await keysAfterRebuild(dir, file)); // the keys a full rebuild from the live rows leaves
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves no token that follows a U+0000 in the erased text in mem.db, mem.db-wal or mem.db-shm (P1-2)", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-r4-nulfiles-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
      const ana = await put(store, `visible\u0000${ANA_TOKENS.join(" ")}`, ["ERASURE_CANARY_R4"]);
      optimize(file);
      const keys = anaOnlyKeys(file); // each holds a prefix of a token of Ana's that no live term holds, such as zzr4canary00189secret
      expect(keys.length).toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      expect(receipt.verified).toBe(true);
      store.close();
      for (const key of keys) expect(await filesContaining(dir, key), key).toEqual([]);
      expect(await filesContaining(dir, "secretx")).toEqual([]);
      expect(await filesContaining(dir, "canary00")).not.toEqual([]); // Bo's live tokens stay: the scan is not blind
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves no boundary key and no erased token in mem.db, mem.db-wal or mem.db-shm after a verified erase (P2-a)", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-r4-plain-"));
    const file = join(dir, "mem.db");
    try {
      const store = await SqliteMemoryStore.open(file);
      await put(store, `Bo note ${BO_TOKENS.join(" ")}`, ["bo"]);
      const ana = await put(store, `Ana note ${ANA_TOKENS.join(" ")}`, ["ERASURE_CANARY_R4"]);
      optimize(file);
      const keys = anaOnlyKeys(file);
      expect(keys.length).toBeGreaterThan(0);
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      expect(receipt.verified).toBe(true);
      expect(receipt.physicalResidual).toBe(false);
      expect(anaOnlyKeys(file)).toEqual([]); // through a separate handle, while the store is open
      for (const key of keys) expect(await filesContaining(dir, key), key).toEqual([]);
      store.close();
      expect(anaOnlyKeys(file)).toEqual([]);
      expect(boundaryKeys(file)).toEqual(await keysAfterRebuild(dir, file)); // the keys a full rebuild from the live rows leaves
      for (const token of ["secretx", "ERASURE_CANARY_R4".toLowerCase()]) expect(await filesContaining(dir, token)).toEqual([]);
      for (const key of keys) expect(await filesContaining(dir, key), key).toEqual([]);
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
    raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('optimize');");
  } finally {
    raw.close();
  }
}

/** The boundary keys that no live token of Bo's starts with: only Ana's tokens explain them. */
function anaOnlyKeys(file: string): string[] {
  return boundaryKeys(file).filter((key) => key.startsWith("zzr4canary") && !BO_TOKENS.some((token) => token.startsWith(key)));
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

/** The boundary keys the index would have after a full rebuild from the live rows: a rebuild in a copy of the closed database. */
async function keysAfterRebuild(dir: string, file: string): Promise<string[]> {
  const copyDir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-r4-copy-"));
  try {
    for (const name of await readdir(dir)) await cp(join(dir, name), join(copyDir, name));
    const copy = join(copyDir, "mem.db");
    const raw = new DatabaseSync(copy);
    try {
      raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('rebuild');");
    } finally {
      raw.close();
    }
    return boundaryKeys(copy);
  } finally {
    await rm(copyDir, { recursive: true, force: true });
  }
}

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}
