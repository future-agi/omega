// Two tenants on one Memgraph server, each under its own key prefix.
import { MemgraphMemoryStore } from "@omega/memory";

export async function main(port = 7687) {
  const acme = await MemgraphMemoryStore.open({ memgraph: { port }, keyPrefix: "acme" }); // (1)
  const globex = await MemgraphMemoryStore.open({ memgraph: { port }, keyPrefix: "globex" });
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const contents = async (store: MemgraphMemoryStore) => (await store.list()).map((r) => r.content);

  const before = { acme: await contents(acme), globex: await contents(globex) };
  await globex.dropPrefix(); // (2)
  const after = { acme: await contents(acme), globex: await contents(globex) };
  await acme.close();
  await globex.close();
  return { before, after };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
