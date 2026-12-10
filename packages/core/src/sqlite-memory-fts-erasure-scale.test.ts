import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r3 (P2): an erase that asks for redaction rebuilt the whole full-text index whenever a segment had a page-boundary key, so its cost
// grew with the store (about a second at 10 000 records) while it held the write lock. The index is rebuilt only when a key that a live term does
// not also start with is left behind. The names are synthetic.

const CANARY = "qxzvwombatr3scale";
const TAG_CANARY = "anaprivtagr3scale";

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

/** Page-boundary keys of the full-text index that no live term starts with: what a delete can leave behind. */
function unexplainedKeys(file: string): string[] {
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE VIRTUAL TABLE temp.live_terms USING fts5vocab(main, omega_memory_fts, 'row');");
    const live = db.prepare("SELECT 1 AS present FROM temp.live_terms WHERE term >= ? AND term < ? LIMIT 1");
    return (db.prepare("SELECT term FROM omega_memory_fts_idx WHERE term IS NOT NULL AND length(term) > 1").all() as { term: Uint8Array }[])
      .map((row) => Buffer.from(row.term).subarray(1).toString("utf8"))
      .filter((key) => live.get(key, `${key}\u{10ffff}`) === undefined);
  } finally {
    db.close();
  }
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const WORDS = Array.from({ length: 3000 }, (_, i) => `w${((i * 7919) % 100_000).toString(36)}q`);

async function filled(file: string, count: number): Promise<{ store: SqliteMemoryStore; ids: string[] }> {
  const store = await SqliteMemoryStore.open(file);
  let seed = 12_345;
  const next = () => (seed = (seed * 1_664_525 + 1_013_904_223) >>> 0) / 2 ** 32;
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const content = `${Array.from({ length: 20 }, () => WORDS[Math.floor(next() * WORDS.length)]).join(" ")} uniq${i.toString(36)}z${Math.floor(next() * 1e9).toString(36)}`;
    ids.push((await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [`t${i % 50}`], importance: 0.5 })).id);
  }
  return { store, ids };
}

describe("a redacting erase of a large store leaves no residue; its cost is a known limit (erased-list r4, reverting the r3 partial rebuild)", () => {
  it("leaves no token of the erased record in the database files and no boundary key only its tokens explain, at 10 000 records", { timeout: 300_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-scale-"));
    const file = join(dir, "mem.db");
    try {
      const { store } = await filled(file, 10_000);
      const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: `Ana note ${CANARY} ${WORDS[7]} ${WORDS[8]}`, tags: [TAG_CANARY], importance: 0.5 });
      const raw = new DatabaseSync(file);
      raw.exec("PRAGMA secure_delete = ON;");
      raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('optimize');"); // one merged segment, as automerge makes over time
      raw.close();
      const receipt = await verifiablyDeleteMemory(store, ana.id);
      expect(receipt.verified).toBe(true);
      expect(receipt.physicalResidual).toBe(false);
      store.close();
      expect(unexplainedKeys(file)).toEqual([]);
      for (const token of [CANARY, TAG_CANARY]) expect(await filesContaining(dir, token)).toEqual([]); // the database, -wal and -shm
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an erase costs about one rebuild of the index, at 1 000 and 10 000 records (known limit: bounded, not a fraction of it)", { timeout: 300_000 }, async () => {
    const table: string[] = [];
    let tenThousand = { erase: 0, rebuild: 1 };
    for (const count of [1000, 10_000]) {
      const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-fts-scale-perf-"));
      const file = join(dir, "mem.db");
      try {
        const { store, ids } = await filled(file, count);
        const raw = new DatabaseSync(file);
        raw.exec("PRAGMA secure_delete = ON;");
        raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('optimize');");
        const rebuilds: number[] = [];
        for (let i = 0; i < 3; i++) { const start = performance.now(); raw.exec("INSERT INTO omega_memory_fts(omega_memory_fts) VALUES ('rebuild');"); rebuilds.push(performance.now() - start); }
        raw.close();
        const erases: number[] = [];
        for (let i = 0; i < 7; i++) { const start = performance.now(); await store.delete(ids[i * 97 + 3]!, { redactContent: true }); erases.push(performance.now() - start); }
        store.close();
        table.push(`${count} records: erase median ${median(erases).toFixed(0)} ms, full rebuild median ${median(rebuilds).toFixed(0)} ms`);
        if (count === 10_000) tenThousand = { erase: median(erases), rebuild: median(rebuilds) };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    console.log(`erase cost (r4, full rebuild back):\n${table.join("\n")}`);
    expect(tenThousand.erase).toBeLessThan(20 * tenThousand.rebuild + 5_000); // the erase rebuilds the index inside its transaction: a few rebuilds at most, so its cost is bounded by the store's size
  });
});
