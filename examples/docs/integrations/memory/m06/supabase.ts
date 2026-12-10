// Keep agent memory in a Supabase project's Postgres: open the store, write two records, recall
// one.
import { openSupabasePgVectorStore, type SupabasePgVectorStoreOptions } from "@omega/memory";

const url = process.env.SUPABASE_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const PROJECT: SupabasePgVectorStoreOptions = { supabase: { connectionString: url } }; // (1)

export async function main(options: SupabasePgVectorStoreOptions = PROJECT) {
  const store = await openSupabasePgVectorStore(options); // (2)
  const note = { scope: "user" as const, ownerId: "lee", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Lee wants weekly usage reports on Mondays." });
  await store.put({ ...note, content: "Lee's workspace is on the Pro plan." });

  const query = { text: "When does Lee want usage reports?", scopes: ["user" as const] };
  const hits = await store.search({ ...query, ownerId: "lee" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
