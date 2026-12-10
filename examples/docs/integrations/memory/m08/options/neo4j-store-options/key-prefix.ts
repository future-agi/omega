// Two tenants on one Neo4j database, each under its own key prefix.
import { Neo4jMemoryStore } from "@omega/memory";

export async function main(url = "http://127.0.0.1:7474") {
  const acme = await Neo4jMemoryStore.open({ neo4j: { url }, keyPrefix: "acme" }); // (1)
  const globex = await Neo4jMemoryStore.open({ neo4j: { url }, keyPrefix: "globex" });
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const contents = async (store: Neo4jMemoryStore) => (await store.list()).map((r) => r.content);

  const before = { acme: await contents(acme), globex: await contents(globex) };
  await globex.dropPrefix(); // (2)
  const after = { acme: await contents(acme), globex: await contents(globex) };
  await acme.close();
  await globex.close();
  return { before, after };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
