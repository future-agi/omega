// What each built-in store can do, as its describe() reports it. SqliteVectorMemoryStore is not a
// MemoryConnector: it has no blocks, links or operation log.
import { FileMemoryStore, InMemoryMemoryStore, SqliteVectorMemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "@omega/core";

export async function main() {
  const core = await SqliteMemoryStore.open(":memory:");
  const vector = await SqliteVectorMemoryStore.open(":memory:");
  const stores = {
    InMemoryMemoryStore: new InMemoryMemoryStore().describe().capabilities,
    FileMemoryStore: new FileMemoryStore("memory.json").describe().capabilities, // (1)
    SqliteMemoryStore: core.describe().capabilities,
    SqliteVectorMemoryStore: vector.describe().capabilities
  };
  core.close();
  await vector.close();

  const flags = [
    "vectorSearch",
    "sharedBlocks",
    "operationLog",
    "restorableSnapshots",
    "transactions"
  ] as const;
  for (const [name, capabilities] of Object.entries(stores)) {
    const on = flags.filter((flag) => capabilities[flag]);
    console.log(`${name} (${capabilities.backend}): ${on.join(", ") || "none of these"}`);
  }
  return stores;
}

if (process.argv[1] === import.meta.filename) await main();
