// Two ways to hand the store LanceDB yourself: an open `connection`, or a `loadModule` function
// that returns the package when the store would import it.
import {
  LanceDbMemoryStore,
  openLanceDbConnection,
  type LanceDbConnection,
  type MemoryStoreOptionalModuleLoader
} from "@omega/memory";

export async function main(uri: string, loadModule: MemoryStoreOptionalModuleLoader) {
  const connection: LanceDbConnection = await openLanceDbConnection(uri, { loadModule }); // (1)
  const shared = await LanceDbMemoryStore.open(uri, { connection }); // (2)
  const content = "Written through your connection.";
  await shared.put({ scope: "global", content, tags: [], importance: 0.5 });
  await shared.close(); // (3)

  const loaded = await LanceDbMemoryStore.open(uri, { loadModule }); // (4)
  const seen = (await loaded.list()).map((record) => record.content);
  await loaded.close();
  return { connection, seen };
}
