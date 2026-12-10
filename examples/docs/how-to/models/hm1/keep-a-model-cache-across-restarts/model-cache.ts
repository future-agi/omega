// How-to "Keep a model cache across restarts"
// (docs/public-docs/how-to/models/keep-a-model-cache-across-restarts.md): a provider whose
// responses are stored in SQLite, so a second process answers a repeated request without a model call.
// The stand-in provider counts its calls. Nothing here uses the network.
import { DatabaseSync } from "node:sqlite";
import {
  RedisModelResponseCache,
  SqliteModelResponseCache,
  withModelResponseCache,
  type ModelProvider, type ModelRequest, type PersistentCacheRedisClient
} from "@omega/core";

/** A provider that answers without a vendor and counts how often it is asked. */
export function standInProvider() {
  const calls = { count: 0 };
  const provider: ModelProvider = {
    id: "stand-in:echo",
    supports: ["text"],
    async generate(request: ModelRequest) {
      calls.count += 1;
      return { content: `Lisbon (answer ${calls.count})` };
    }
  };
  return { provider, calls };
}

/** The request a runtime sends for an agent named Helper; `question` is the user message. */
export const ask = (question: string): ModelRequest => ({
  agent: { id: "helper", name: "Helper", instructions: "Answer in one sentence.", model: "stand-in:echo" },
  messages: [{ role: "user", content: question }],
  tools: [],
  modalities: ["text"]
});

export const request = ask("Capital of Portugal?");

// Step 1: store responses in a SQLite database.
export function sqliteCache(database: DatabaseSync) {
  return new SqliteModelResponseCache({
    database, // (1)
    namespace: "tenant-a", // (2)
    ttlSeconds: 3_600, // (3)
    maxEntries: 10_000 // (4)
  });
}

// Step 2: put the cache in front of the provider.
export function cached(provider: ModelProvider, database: DatabaseSync) {
  return withModelResponseCache(provider, sqliteCache(database));
}

// Variation: Redis, shared by every worker that uses the same client and namespace.
export function redisCache(client: PersistentCacheRedisClient) {
  return new RedisModelResponseCache({ client, namespace: "tenant-a", ttlSeconds: 3_600 });
}

export async function main() {
  const database = new DatabaseSync(":memory:"); // (1) a file path keeps it across restarts
  const { provider, calls } = standInProvider();
  const first = await cached(provider, database).generate(request);
  // A new provider and a new cache on the same database stand in for a restart.
  const second = await cached(provider, database).generate(request);
  console.log(`first: ${first.content}`);
  console.log(`second: ${second.content}`);
  console.log(`model calls: ${calls.count}`);
  return { first, second, calls: calls.count };
}

if (process.argv[1] === import.meta.filename) await main();
