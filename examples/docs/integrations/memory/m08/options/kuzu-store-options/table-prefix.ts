// Two tenants on one Kuzu API server, each in its own pair of node tables.
import { KuzuMemoryStore } from "@omega/memory";

export async function main(url = "http://127.0.0.1:8000") {
  const acme = await KuzuMemoryStore.open({ kuzu: { url }, tablePrefix: "acme_memory" }); // (1)
  const globex = await KuzuMemoryStore.open({ kuzu: { url }, tablePrefix: "globex_memory" });
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const seen = {
    acme: (await acme.list()).map((record) => record.content),
    globex: (await globex.list()).map((record) => record.content)
  };
  await globex.dropTables(); // (2)
  await acme.close();

  const refused = await KuzuMemoryStore.open({ kuzu: { url }, tablePrefix: "acme-memory" }) // (3)
    .then(() => "opened", (error: Error) => error.message);
  return { seen, refused };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
