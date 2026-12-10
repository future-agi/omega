// A variation on the how-to "Move memory between backends": copy every record from one store to
// another with its id and timestamps intact, instead of through put(), which assigns new ones.
import {
  InMemoryMemoryStore,
  seedMemoryStoreExact,
  type MemoryConnector,
  type MemoryStore
} from "@omega/memory";

export async function copyRecords(source: MemoryConnector, destination: MemoryStore) {
  const snapshot = await source.exportSnapshot(); // (1)
  await seedMemoryStoreExact(destination, snapshot); // (2)
}

export async function main() {
  const source = new InMemoryMemoryStore();
  await source.put({
    scope: "user",
    ownerId: "alice",
    content: "Alice prefers dark mode.",
    tags: [],
    importance: 0.5
  });
  const destination = new InMemoryMemoryStore(); // (3)
  await copyRecords(source, destination);

  const [original] = await source.list();
  const [copy] = await destination.list();
  const sameId = copy?.id === original?.id;
  console.log(`same id: ${sameId}; same createdAt: ${copy?.createdAt === original?.createdAt}`);
  return { original, copy, destination };
}

if (process.argv[1] === import.meta.filename) await main();
