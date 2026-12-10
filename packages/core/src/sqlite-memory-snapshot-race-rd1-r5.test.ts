import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createMemoryVersionSnapshot, verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// RD-1 (r5, second-connection race): `snapshot()` read the records, then awaited other reads, then wrote its `snapshot.create` entry in a
// later transaction. An erase on a second connection to the same database file that commits in between left the erased record's version
// ref (its fingerprint and tags) in the entry written after it. The read and the write are one BEGIN IMMEDIATE transaction: the erase
// commits either before the read (the record is not captured) or after the write (its scrub rewrites the entry). The names are synthetic.

const CONTENT = "Ana keeps SNAPSHOT_RACE_CANARY_RD1";
const TAG = "SNAPSHOT_RACE_TAG_RD1";

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

const put = (store: SqliteMemoryStore, content: string, tags: string[]) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags, importance: 0.5 });

describe("SqliteMemoryStore snapshot() against an erase on a second connection (RD-1, r5)", () => {
  it("an erase that commits during snapshot() leaves no fingerprint, tag or content of the record in the log or the database files", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-snapshot-race-rd1-"));
    try {
      const file = join(dir, "mem.db");
      const snapshotter = await SqliteMemoryStore.open(file);
      const eraser = await SqliteMemoryStore.open(file);
      await put(snapshotter, "Bo keeps a plain note", ["bo"]);
      const ana = await put(snapshotter, CONTENT, [TAG]);
      const fingerprint = createMemoryVersionSnapshot({ records: [ana], blocks: [] }).records[0]!.fingerprint;
      expect(fingerprint.length).toBeGreaterThan(0);

      // The interleave: the second connection's verified erase runs at the first await snapshot() reaches after it began (a read it awaits on
      // this instance). Where snapshot() awaits no such read, the erase runs right after it returns: the serial order the fix guarantees.
      let erased = false;
      const erase = async () => {
        if (erased) return;
        erased = true;
        const receipt = await verifiablyDeleteMemory(eraser, ana.id); // the full erase: the delete, then the log scrub (snapshot entries included)
        expect(receipt.verified).toBe(true);
      };
      const seam = snapshotter as unknown as Record<"listBlocks" | "listOperations", (...args: unknown[]) => Promise<unknown>>;
      for (const name of ["listBlocks", "listOperations"] as const) {
        const original = seam[name].bind(snapshotter);
        seam[name] = async (...args: unknown[]) => { await erase(); return original(...args); };
      }
      await snapshotter.snapshot();
      await erase();
      expect(erased).toBe(true);
      expect((await snapshotter.list()).map((record) => record.id)).not.toContain(ana.id);

      const raw = new DatabaseSync(file, { readOnly: true });
      const rows = JSON.stringify(raw.prepare("SELECT * FROM omega_memory_operations").all());
      raw.close();
      const log = JSON.stringify(await snapshotter.listOperations());
      for (const [where, text] of [["raw rows", rows], ["listOperations", log]] as const) {
        expect({ where, holdsFingerprint: text.includes(fingerprint) }).toEqual({ where, holdsFingerprint: false });
        expect({ where, holdsTag: text.includes(TAG) }).toEqual({ where, holdsTag: false });
        expect({ where, holdsContent: text.includes(CONTENT) }).toEqual({ where, holdsContent: false });
      }
      snapshotter.close();
      eraser.close();
      expect(await filesContaining(dir, TAG)).toEqual([]);
      expect(await filesContaining(dir, CONTENT)).toEqual([]);
      expect(await filesContaining(dir, fingerprint)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
