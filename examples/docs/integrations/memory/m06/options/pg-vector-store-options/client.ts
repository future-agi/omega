// Bring your own transport: any object with query(sql, payload) that returns the JSON value the
// statement selected, for example over a connection pool. `psql` is ignored when `client` is set.
import { PgVectorMemoryStore, createPsqlBridge, type PgVectorQueryClient } from "@omega/memory";

export async function main(inner: PgVectorQueryClient = createPsqlBridge()) {
  const statements: string[] = [];
  const client: PgVectorQueryClient = {
    query: (sql, payload) => {
      statements.push(sql.trim().split(/\s+/)[0] ?? ""); // (1)
      return inner.query(sql, payload); // (2)
    },
    close: () => inner.close?.()
  };
  const store = await PgVectorMemoryStore.open({ client, psql: { command: "unused" } }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Quarterly reviews start in the second week." });
  await store.close();
  return statements;
}
