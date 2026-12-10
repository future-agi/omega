// Bring your own transport: wrap the built-in Bolt client to count the statements each call costs.
// With `client` set, the store never opens a connection of its own.
import { MemgraphMemoryStore, createBoltQueryClient, type BoltQueryClient } from "@omega/memory";

export async function main(port = 7687) {
  const inner = createBoltQueryClient({ host: "127.0.0.1", port });
  const counts = new Map<string, number>();
  const client: BoltQueryClient = {
    run(statement, parameters) {
      const verb = statement.split(" ")[0]!; // (1)
      counts.set(verb, (counts.get(verb) ?? 0) + 1);
      return inner.run(statement, parameters);
    },
    close: async () => inner.close?.() // (2)
  };
  const store = await MemgraphMemoryStore.open({ client });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.search({ text: "receipts", scopes: ["global"] });
  await store.close();
  return Object.fromEntries(counts);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
