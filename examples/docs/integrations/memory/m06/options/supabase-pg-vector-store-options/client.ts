// Your own transport, such as a client over a connection pool. `client` wins over `supabase` and
// `psql`: the target is not resolved and psql never runs.
import { openSupabasePgVectorStore, type PgVectorQueryClient } from "@omega/memory";

export async function main(pool?: PgVectorQueryClient) {
  const password = process.env.SUPABASE_DB_PASSWORD;
  const store = await openSupabasePgVectorStore({
    supabase: {
      projectRef: "abcdefghijklmnopqrst",
      ...(password !== undefined ? { password } : {}) // (1)
    },
    ...(pool !== undefined ? { client: pool } : {}) // (2)
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Support replies within four business hours." });
  const hits = await store.search({ text: "support reply time", scopes: ["global"] });
  await store.close();
  return hits.map((hit) => hit.record.content);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
