// `database` names the Mochow database; `tablePrefix` names the two tables inside it. Both tables
// must exist before the store opens.
import { MochowMemoryStore, type MochowFetchClientOptions } from "@omega/memory";

export async function main(mochow: MochowFetchClientOptions) {
  const open = (database: string, tablePrefix?: string) =>
    MochowMemoryStore.open({ mochow, database, ...(tablePrefix ? { tablePrefix } : {}) });
  const acme = await open("omega", "acme_memory"); // (1)
  const globex = await open("omega", "globex_memory");
  const fact = (content: string) =>
    ({ scope: "global" as const, content, tags: [], importance: 0.5 });
  await acme.put(fact("Acme's fiscal year starts in April."));
  await globex.put(fact("Globex's fiscal year starts in July."));
  const seen = {
    acme: (await acme.list()).map((record) => record.content),
    globex: (await globex.list()).map((record) => record.content)
  };

  const refuse = (opening: Promise<unknown>) =>
    opening.then(() => "opened", (error: Error) => error.message);
  const refused = {
    noDatabase: await refuse(open("")), // (2)
    noTables: await refuse(open("omega", "initech_memory")) // (3)
  };
  return { seen, refused };
}
