// The store's SQLite handle: open it from a path (the store owns it and closes it), or pass your
// own handle in `database` (the store uses it and leaves it open). `timeoutMs` is how long a write
// waits for another connection's lock before it fails.
import { DatabaseSync } from "node:sqlite";
import { SqliteVectorMemoryStore } from "@omega/memory";

export async function main(databasePath = "./omega-memory.db") {
  const owned = await SqliteVectorMemoryStore.open(databasePath, { timeoutMs: 250 }); // (1)

  const db = new DatabaseSync(databasePath); // (2)
  const shared = await SqliteVectorMemoryStore.open(databasePath, { database: db });
  await shared.put({ scope: "global", content: "Handles stay open.", tags: [], importance: 0.5 });
  await shared.close(); // (3)
  const rows = db.prepare("SELECT COUNT(*) AS n FROM omega_memory_records").get();

  return { owned, db, rows };
}

if (process.argv[1] === import.meta.filename) await main();
