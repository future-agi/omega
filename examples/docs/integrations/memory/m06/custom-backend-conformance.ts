// Hold the SQLite backend to the conformance kit: the same bar every built-in backend meets.
// Run it from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { DatabaseSync } from "node:sqlite";
import { createForgeEmbedder } from "@omega/core";
import { runMemoryStoreConformance, seedMemoryStoreExact, type MemoryStore } from "@omega/memory";
import { NotesSqliteStore } from "./custom-backend-sqlite.ts";

export async function main() {
  const report = await runMemoryStoreConformance(
    {
      name: "notes-sqlite",
      legs: "options", // (1)
      async create(legs, bundle) {
        const store = new NotesSqliteStore(new DatabaseSync(":memory:"), {
          ...(legs.embedder ? { embedder: legs.embedder } : {}),
          graph: legs.graph === true,
          lexical: legs.lexical === true,
          ...(legs.selector ? { selector: legs.selector } : {})
        });
        await seedMemoryStoreExact(store, bundle); // (2)
        await store.indexVectors();
        return store;
      },
      async perturbStoredVector(store: MemoryStore, recordId: string) {
        const { db } = store as NotesSqliteStore; // (3)
        const row = db.prepare("SELECT space, vec FROM vectors WHERE id = ?").get(recordId);
        if (row === undefined) return false;
        const vector = JSON.parse(String(row.vec)) as number[];
        vector[0] = (vector[0] ?? 0) + 1e-9;
        db.prepare("UPDATE vectors SET vec = ? WHERE space = ? AND id = ?")
          .run(JSON.stringify(vector), String(row.space), recordId);
        return true;
      },
      dispose: (store) => (store as NotesSqliteStore).db.close()
    },
    { embedder: createForgeEmbedder(32), graph: true, lexical: true } // (4)
  );

  console.log(`verdict ${report.verdict} (legs: ${report.legsMode})`);
  for (const arm of report.arms) {
    const seen = arm.identical ? "identical" : "different";
    console.log(`  ${arm.arm.padEnd(22)} expected ${arm.expected.padEnd(9)} saw ${seen}`);
  }
  for (const world of report.worlds) {
    console.log(`  ${world.world.padEnd(6)} ${world.sweeps} sweeps, ${world.leaks} leaks`);
  }
  return report;
}

if (process.argv[1] === import.meta.filename) await main();
