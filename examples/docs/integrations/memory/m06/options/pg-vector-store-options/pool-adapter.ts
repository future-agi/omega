// PostgreSQL through a connection pool you already run, such as a node-postgres `Pool`: the pool
// receives each statement as text, with the payload bound in, and the adapter returns `out`.
import {
  PgVectorMemoryStore,
  bindPayload,
  type MemoryEmbedder,
  type PgVectorQueryClient
} from "@omega/memory";

interface PgResult {
  readonly rows: readonly Record<string, unknown>[];
}

export interface PgPool {
  query(text: string): Promise<PgResult | PgResult[]>;
  end(): Promise<void>;
}

export function fromPool(pool: PgPool): PgVectorQueryClient {
  return {
    async query(sql, payload) {
      const result = await pool.query(bindPayload(sql, payload)); // (1)
      const last = (Array.isArray(result) ? result : [result]).filter((entry) => entry.rows.length > 0).at(-1); // (2)
      const out = last?.rows[0]?.out; // (3)
      return typeof out === "string" ? JSON.parse(out) : out; // (4)
    },
    close: () => pool.end() // (5)
  };
}

export async function main(pool: PgPool, embedder: MemoryEmbedder) {
  const store = await PgVectorMemoryStore.open({ client: fromPool(pool), embedder });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Invoices above 50,000 USD need a second signature." });
  await store.put({ ...note, content: "The espresso machine is descaled every March." });
  const indexed = await store.indexVectors();
  const hits = await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  await store.close();
  return { indexed, hits };
}
