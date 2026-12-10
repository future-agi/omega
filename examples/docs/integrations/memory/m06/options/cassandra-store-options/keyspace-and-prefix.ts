// Where the rows live: the keyspace holding the three tables, and the prefix every row carries.
import { CassandraMemoryStore, type CassandraClientOptions } from "@omega/memory";

export async function main(cassandra: CassandraClientOptions = {}) {
  const open = (keyPrefix: string) =>
    CassandraMemoryStore.open({ cassandra, keyspace: "support", keyPrefix }); // (1)
  const acme = await open("acme");
  const globex = await open("globex");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const seen = {
    acme: (await acme.list()).map((record) => record.content), // (2)
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();

  const opening = CassandraMemoryStore.open({ cassandra, keyspace: "support-memory" }); // (3)
  const refused = await opening.then(() => "opened", (error: Error) => error.message);
  return { seen, refused };
}
