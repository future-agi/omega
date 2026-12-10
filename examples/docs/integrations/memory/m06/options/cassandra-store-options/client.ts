// Bring your own transport: any object with execute(query, values) and an optional close(), for
// example one that uses QUORUM. This one wraps the built-in client to log each statement.
import { CassandraMemoryStore, createCassandraCqlClient } from "@omega/memory";
import type { CassandraCqlClient } from "@omega/memory";

export async function main(port = 9042) {
  const cql = createCassandraCqlClient({ host: "127.0.0.1", port }); // (1)
  const sent: string[] = [];
  const client: CassandraCqlClient = {
    execute: (query, values) => {
      sent.push(query.split(" ").slice(0, 2).join(" ")); // (2)
      return cql.execute(query, values);
    },
    close: async () => cql.close?.()
  };
  const store = await CassandraMemoryStore.open({ client, cassandra: { port: 1 } }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Hot partitions are split at 100 MB." });
  await store.close();
  return sent;
}
