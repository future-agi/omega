// Open the Kuzu database yourself and hand it to the store, so your own code can take a second
// connection to the same database. `loadModule` supplies the `kuzu` module your own way.
import {
  KuzuLocalMemoryStore,
  openKuzuLocalDatabase,
  type MemoryStoreOptionalModuleLoader
} from "@omega/memory";

export async function main(databasePath: string, loadModule: MemoryStoreOptionalModuleLoader) {
  const database = await openKuzuLocalDatabase(databasePath, { loadModule }); // (1)
  const store = await KuzuLocalMemoryStore.open(databasePath, { database }); // (2)
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close(); // (3)

  const yours = database.connect(); // (4)
  const again = await KuzuLocalMemoryStore.open(databasePath, { connection: yours }); // (5)
  const listed = (await again.list()).map((record) => record.content);
  await again.close();
  const query = "MATCH (r:OmegaRecord) RETURN count(r) AS n";
  const result = await yours.query(query); // (6)
  const counted = await result.getAll();
  result.close?.(); // (7)
  await yours.close?.();
  await database.close?.(); // (8)
  return { listed, stored: Number(counted[0]?.["n"]) };
}
