// Two tenants in one database, each in its own pair of tables; a prefix that is not a plain
// identifier is refused.
import { MySqlMemoryStore, type MySqlClientOptions } from "@omega/memory";

export async function main(mysql: MySqlClientOptions = { database: "omega" }) {
  const open = (tablePrefix: string) => MySqlMemoryStore.open({ mysql, tablePrefix });
  const acme = await open("acme"); // (1)
  const globex = await open("globex");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const seen = {
    acme: (await acme.list()).map((record) => record.content),
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();
  const opening = open("acme-memory"); // (2)
  const refused = await opening.then(() => "opened", (error: Error) => error.message);
  return { seen, refused };
}
