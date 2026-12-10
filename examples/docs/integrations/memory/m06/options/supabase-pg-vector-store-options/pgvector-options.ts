// Everything after the connection is PgVectorMemoryStore's: the table prefix, the ANN settings and
// the retrieval legs pass through unchanged.
import { openSupabasePgVectorStore, type MemoryEmbedder } from "@omega/memory";
import type { PgVectorQueryClient } from "@omega/memory";

export async function main(embedder: MemoryEmbedder, client?: PgVectorQueryClient) {
  const connectionString = process.env.SUPABASE_DATABASE_URL ?? "";
  const store = await openSupabasePgVectorStore({
    ...(client ? { client } : { supabase: { connectionString } }),
    tablePrefix: "support_memory", // (1)
    retrievalMode: "ann", // (2)
    vectorDimensions: 3,
    annLimit: 16,
    embedder, // (3)
    graph: true,
    lexical: true
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Refund requests over 500 EUR go to finance." });
  await store.indexVectors();
  const hits = await store.search({ text: "large refund approval", scopes: ["global"] });
  await store.close();
  return hits;
}
