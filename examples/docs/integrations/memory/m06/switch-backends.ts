// The same records and the same question in three stores: the results are identical, because every
// store hands its records to the same ranking law. Only where the records live changes.
import { join } from "node:path";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  SqliteVectorMemoryStore,
  seedMemoryStoreExact,
  type MemoryStore
} from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main(dir = ".") {
  const origin = new InMemoryMemoryStore(); // (1)
  for (const note of NOTES) {
    await origin.put({ ...note, scope: "workspace", workspaceId: "acme", tags: [] });
  }
  const bundle = await origin.exportSnapshot();

  const stores: Record<string, MemoryStore> = {
    "in-memory": new InMemoryMemoryStore(),
    file: new FileMemoryStore(join(dir, "memory.json")),
    "sqlite-vector": await SqliteVectorMemoryStore.open(join(dir, "memory.db"))
  };
  const question = "Which invoices need a second signature?";
  const results: string[] = [];
  for (const [name, store] of Object.entries(stores)) {
    await seedMemoryStoreExact(store, bundle); // (2)
    const hits = await store.search({ text: question, scopes: ["workspace"], workspaceId: "acme" });
    results.push(JSON.stringify(hits)); // (3)
    const top = hits[0];
    console.log(`${name.padEnd(14)} ${top?.score.toFixed(2)} ${top?.record.content}`);
  }
  const identical = new Set(results).size === 1;
  console.log(`identical results: ${identical}`);
  await (stores["sqlite-vector"] as SqliteVectorMemoryStore).close();
  return identical;
}
