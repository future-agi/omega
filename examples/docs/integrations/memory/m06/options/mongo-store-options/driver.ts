// MongoDB Atlas, or any deployment the built-in client cannot reach, through the official driver:
// a `MongoClient` built with `{ useBigInt64: true }` from the `mongodb` package fits `MongoDriver`.
import { MongoDbMemoryStore, type BsonDocument, type MongoCommandClient } from "@omega/memory";

export interface MongoDriver {
  db(name: string): { command(command: Record<string, unknown>): Promise<BsonDocument> };
  close(): Promise<void>;
}

export function fromDriver(driver: MongoDriver): MongoCommandClient {
  return {
    command: (database, command) => driver.db(database).command({ ...command }), // (1)
    close: () => driver.close() // (2)
  };
}

export async function main(driver: MongoDriver) {
  const store = await MongoDbMemoryStore.open({ client: fromDriver(driver) }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  const content = "Access reviews are due in the first week of each quarter.";
  await store.put({ ...note, content });
  const records = await store.list();
  await store.close();
  return records;
}
