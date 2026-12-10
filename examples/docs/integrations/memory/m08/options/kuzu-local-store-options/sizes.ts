// Size the embedded database: a 256 MiB buffer pool and a 1 GiB cap, for a process whose address
// space is limited (a container or a test runner).
import { KuzuLocalMemoryStore } from "@omega/memory";

const MiB = 1024 * 1024;

export async function main(databasePath = "./omega-kuzu") {
  const store = await KuzuLocalMemoryStore.open(databasePath, {
    bufferPoolSize: 256 * MiB, // (1)
    maxDatabaseSize: 1024 * MiB // (2)
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  const count = (await store.list()).length;
  await store.close();
  return count;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
