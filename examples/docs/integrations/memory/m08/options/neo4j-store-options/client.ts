// Bring your own transport: wrap the built-in Query API client to count the statements each call
// costs. With `client` set, the store never builds a client from `neo4j`.
import { Neo4jMemoryStore, createNeo4jQueryClient, type Neo4jQueryClient } from "@omega/memory";

export async function main() {
  const inner = createNeo4jQueryClient({ url: "http://127.0.0.1:7474" });
  const counts = new Map<string, number>();
  const client: Neo4jQueryClient = {
    run(statement, parameters) {
      const verb = statement.split(" ")[0]!; // (1)
      counts.set(verb, (counts.get(verb) ?? 0) + 1);
      return inner.run(statement, parameters);
    }
  };
  const store = await Neo4jMemoryStore.open({ client }); // (2)
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.search({ text: "receipts", scopes: ["global"] });
  await store.close();
  return Object.fromEntries(counts);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
