// SqliteVectorStoreOptions: tablePrefix gives each store its own tables in one file, timeoutMs is
// the busy timeout of the handle the store opens, and database injects a handle you own instead.
import { DatabaseSync } from "node:sqlite";
import { SqliteVectorMemoryStore } from "@omega/memory";

export async function main(databasePath = ".omega/vectors.db") {
  const acme = await SqliteVectorMemoryStore.open(databasePath, {
    tablePrefix: "acme_memory", // (1)
    timeoutMs: 5000,
    lexical: true // (2)
  });
  const globex = await SqliteVectorMemoryStore.open(databasePath, { tablePrefix: "globex_memory" });
  await acme.put({ scope: "global", content: "Acme ships on Fridays.", tags: [], importance: 0.5 });
  const inAcme = await acme.search({ text: "When does Acme ship?", scopes: ["global"] });
  const inGlobex = await globex.list(); // (3)
  await acme.close();
  await globex.close();

  let refused = "";
  try {
    await SqliteVectorMemoryStore.open(databasePath, { tablePrefix: "acme-memory" });
  } catch (error) {
    refused = (error as Error).message; // (4)
  }

  const database = new DatabaseSync(":memory:");
  const injected = await SqliteVectorMemoryStore.open(":memory:", { database }); // (5)
  await injected.put({ scope: "global", content: "In your handle.", tags: [], importance: 0.5 });
  await injected.close();
  const count = database.prepare("SELECT COUNT(*) AS n FROM omega_memory_records").get();
  database.close();
  return { inAcme, inGlobex, refused, rowsAfterClose: (count as { n: number }).n };
}

if (process.argv[1] === import.meta.filename) await main();
