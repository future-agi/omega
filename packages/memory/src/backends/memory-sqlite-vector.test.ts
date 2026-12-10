import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { openSqliteVectorDatabase, SqliteVectorMemoryStore, sqliteVectorTablePrefix } from "./memory-sqlite-vector.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the SQLite full-legs store — and unlike every other backend's, it
 * needs no daemon, so it runs in the ORDINARY core suite rather than a reachability-gated docker
 * twin. That is the point of this store: the full bar, embedded, on any machine that can run Node.
 *
 * The stored-vector falsifier is applied through a SECOND raw `node:sqlite` connection to the same
 * file — genuinely out of band, never through the store's API, which is what that arm is for.
 */

const EMBEDDER = createForgeEmbedder(32);

describe("SqliteVectorMemoryStore", () => {
  it("refuses a table prefix that is not a SQL identifier", () => {
    expect(() => sqliteVectorTablePrefix("kit_1")).not.toThrow();
    expect(() => sqliteVectorTablePrefix("kit-1")).toThrow(/identifier/);
    expect(() => sqliteVectorTablePrefix('a"; DROP TABLE x; --')).toThrow(/identifier/);
    expect(() => sqliteVectorTablePrefix("1kit")).toThrow(/identifier/);
  });

  it("persists the record VERBATIM — the byte-identity property SqliteMemoryStore had to be repaired to hold", async () => {
    const store = await SqliteVectorMemoryStore.open(join(mkdtempSync(join(tmpdir(), "sqlitevec-")), "m.db"), { embedder: null, lexical: null });
    // Key order deliberately NOT the canonical one: a store that rebuilds records from typed
    // columns re-keys them, which is exactly what the kit caught in `SqliteMemoryStore`.
    const record = {
      content: "quarterly ledger reconciliation",
      id: "mem_verbatim_1",
      scope: "agent" as const,
      importance: 0.7,
      agentId: "agent-a",
      createdAt: "2026-08-08T00:00:00.000Z",
      updatedAt: "2026-08-08T00:00:00.000Z",
      tags: ["ownership"]
    };
    await store.putExact(record);
    const [loaded] = await store.list();
    expect(JSON.stringify(loaded)).toBe(JSON.stringify(record));
    await store.close();
  });

  it("keeps insertion order across a REOPEN — the seq is the database's, not this process's", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "sqlitevec-")), "m.db");
    const first = await SqliteVectorMemoryStore.open(path, { embedder: null, lexical: null });
    for (const content of ["alpha", "beta", "gamma"]) {
      await first.put({ scope: "agent", agentId: "a", content, tags: [], importance: 0.5 });
    }
    await first.close();
    // A fresh process learns nothing at open and still gets the order right, because `seq` was
    // computed by SQLite inside the insert rather than counted in memory.
    const second = await SqliteVectorMemoryStore.open(path, { embedder: null, lexical: null });
    expect((await second.list()).map((record) => record.content)).toEqual(["alpha", "beta", "gamma"]);
    await second.close();
  });

  it("leaves no trace of a deleted record's text in the database file or its WAL (physical erasure)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-vector-erase-"));
    const file = join(dir, "memory.db");
    const store = await SqliteVectorMemoryStore.open(file, { embedder: EMBEDDER });
    const secretText = "Erasure canary: the client codename is PELICAN-7741.";
    const keep = await store.put({ scope: "user", ownerId: "a", content: "Keep this one around.", tags: [], importance: 0.5 });
    const gone = await store.put({ scope: "user", ownerId: "a", content: secretText, tags: [], importance: 0.5 });
    await store.indexVectors();
    const bytesOf = () => readdirSync(dir).map((name) => readFileSync(join(dir, name)).toString("latin1")).join("");
    expect(bytesOf()).toContain("PELICAN-7741");
    expect(await store.delete(gone.id)).toBe(true);
    expect(bytesOf()).not.toContain("PELICAN-7741");
    expect((await store.list()).map((r) => r.id)).toEqual([keep.id]);
    await store.close();
    expect(bytesOf()).not.toContain("PELICAN-7741");
  });

  it("does not serve a vector embedded in ANOTHER embedder's space", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "sqlitevec-")), "m.db");
    const written = await SqliteVectorMemoryStore.open(path, { embedder: EMBEDDER, lexical: null });
    const record = await written.put({ scope: "agent", agentId: "a", content: "supplier audit", tags: [], importance: 0.5 });
    expect(await written.indexVectors()).toBe(1);
    await written.close();

    const otherSpace = { ...createForgeEmbedder(32), id: "forge-other-space" };
    const reader = await SqliteVectorMemoryStore.open(path, { embedder: otherSpace, lexical: null });
    const served = await reader.vectorSearch({ text: "supplier audit", recordIds: [record.id] });
    expect(served?.matches ?? []).toEqual([]);
    await reader.close();
  });

  it("meets the FULL conformance bar: byte-identical at all four legs, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const files = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "sqlite-vector",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const path = join(mkdtempSync(join(tmpdir(), "sqlitevec-kit-")), `m${counter}.db`);
          const store = await SqliteVectorMemoryStore.open(path, legs);
          files.set(store, path);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // OUT OF BAND: a second connection to the same file, opened here, writing SQL the store
        // never issues. A falsifier applied through the store's own API would prove nothing.
        perturbStoredVector: async (store, recordId) => {
          const path = files.get(store);
          if (path === undefined) {
            return false;
          }
          const raw = await openSqliteVectorDatabase(path);
          try {
            const row = raw.prepare("SELECT exact FROM omega_memory_vectors WHERE id = ?").get(recordId) as { exact?: unknown } | undefined;
            if (typeof row?.exact !== "string") {
              return false;
            }
            const vector = JSON.parse(row.exact) as number[];
            vector[0] = (vector[0] ?? 0) + 1e-9;
            raw.prepare("UPDATE omega_memory_vectors SET exact = ? WHERE id = ?").run(JSON.stringify(vector), recordId);
            return true;
          } finally {
            raw.close();
          }
        },
        dispose: async (store) => {
          await (store as SqliteVectorMemoryStore).close();
        }
      },
      { embedder: EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.legsMode).toBe("full");
    // The falsifiers are the evidence the base arm is not green by construction: every one of them
    // must have gone RED, the stored-vector arm included.
    expect(report.arms.filter((arm) => arm.expected === "different").length).toBeGreaterThanOrEqual(6);
    expect(report.arms.every((arm) => arm.ok)).toBe(true);
    expect(report.arms.find((arm) => arm.arm === "F-stored-perturb")?.identical).toBe(false);
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    expect(report.worlds.find((world) => world.world === "CLAMP")?.leaks).toBe(0);
  }, 120_000);
});
