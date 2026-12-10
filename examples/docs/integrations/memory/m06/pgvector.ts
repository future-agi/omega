// Keep agent memory in PostgreSQL with pgvector: open the store, write two records, recall one.
import { PgVectorMemoryStore, type PgVectorStoreOptions } from "@omega/memory";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://postgres@127.0.0.1:5432/postgres";
const LOCAL: PgVectorStoreOptions = { psql: { connectionString: DATABASE_URL } };

export async function main(options: PgVectorStoreOptions = LOCAL) {
  const store = await PgVectorMemoryStore.open(options); // (1)
  const note = { scope: "workspace" as const, workspaceId: "sales", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Enterprise quotes need a signed NDA first." }); // (2)
  await store.put({ ...note, content: "The sales kickoff is in Lisbon this year." });

  const query = { text: "What do enterprise quotes need?", scopes: ["workspace" as const] };
  const hits = await store.search({ ...query, workspaceId: "sales" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
