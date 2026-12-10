// Two tenants in one embedded database, each in its own pair of node tables.
import { KuzuLocalMemoryStore, openKuzuLocalDatabase } from "@omega/memory";

export async function main(databasePath = "./omega-kuzu") {
  const database = await openKuzuLocalDatabase(databasePath); // (1)
  const open = (tablePrefix: string) =>
    KuzuLocalMemoryStore.open(databasePath, { database, tablePrefix }); // (2)
  const acme = await open("Acme");
  const globex = await open("Globex");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const seen = {
    acme: (await acme.list()).map((record) => record.content), // (3)
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();

  const refused = await open("acme-memory").then(
    () => "opened",
    (error: Error) => error.message
  ); // (4)
  return { seen, refused };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
