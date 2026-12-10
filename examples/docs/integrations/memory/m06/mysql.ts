// Keep agent memory in MySQL: open the store on a server, write two records, recall one.
import { MySqlMemoryStore, type MySqlStoreOptions } from "@omega/memory";

const password = process.env.MYSQL_PASSWORD; // the root password the server was started with
const LOCAL: MySqlStoreOptions = {
  mysql: { host: "127.0.0.1", port: 3306, database: "omega", ...(password ? { password } : {}) }
};

export async function main(options: MySqlStoreOptions = LOCAL) {
  const store = await MySqlMemoryStore.open(options); // (1)
  const note = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Contracts renew unless cancelled in writing." });
  await store.put({ ...note, content: "The office closes between Christmas and New Year." }); // (2)

  const query = { text: "How are contracts cancelled?", scopes: ["org" as const] };
  const hits = await store.search({ ...query, orgId: "acme" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
