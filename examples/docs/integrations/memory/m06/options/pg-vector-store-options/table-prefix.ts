// Two tenants in one database, each in its own pair of tables.
import { PgVectorMemoryStore, type PgVectorQueryClient } from "@omega/memory";

export async function main(client?: PgVectorQueryClient) {
  const open = (tablePrefix: string) =>
    PgVectorMemoryStore.open({ ...(client ? { client } : {}), tablePrefix }); // (1)
  const acme = await open("acme_memory");
  const globex = await open("globex_memory");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  return {
    acme: (await acme.list()).map((record) => record.content), // (2)
    globex: (await globex.list()).map((record) => record.content)
  };
}
