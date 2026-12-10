// Two tenants on one FalkorDB server, each in its own graph key.
import { FalkorDbMemoryStore } from "@omega/memory";

export async function main(port = 6379) {
  const acme = await FalkorDbMemoryStore.open({ redis: { port }, graphName: "acme:memory" }); // (1)
  const globex = await FalkorDbMemoryStore.open({ redis: { port }, graphName: "globex:memory" });
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const contents = async (store: FalkorDbMemoryStore) => (await store.list()).map((r) => r.content);

  const before = { acme: await contents(acme), globex: await contents(globex) };
  await globex.dropGraph(); // (2)
  const after = { acme: await contents(acme), globex: await contents(globex) };
  await acme.close();
  await globex.close();
  return { before, after };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
