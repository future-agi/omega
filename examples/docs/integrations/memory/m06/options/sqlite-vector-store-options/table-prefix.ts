// Two tenants in one database file, each in its own pair of tables.
import { SqliteVectorMemoryStore } from "@omega/memory";

export async function main(databasePath = "./omega-memory.db") {
  const open = (tablePrefix: string) => SqliteVectorMemoryStore.open(databasePath, { tablePrefix });
  const acme = await open("acme_memory"); // (1)
  const globex = await open("globex_memory");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });

  const seen = {
    acme: (await acme.list()).map((record) => record.content),
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();

  const refused = await open("acme-memory").then( // (2)
    () => "opened",
    (error: Error) => error.message
  );
  return { seen, refused };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
