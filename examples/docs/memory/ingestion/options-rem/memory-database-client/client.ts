// MemoryDatabaseClient: your driver behind one `query` method. `dialect` and `database` name the
// source, and `columns` fixes the order each row is rendered in.
import {
  databasePuller,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  type MemoryDatabaseClient
} from "@omega/memory";

const sql = "select vendor_id, name, terms from vendors where region = ?";
// A driver that hands back rows as objects whose key order it does not promise.
const driverRows = [{ terms: "net 30", name: "Kestrel Logistics", vendor_id: "V-1" }];

const mysql: MemoryDatabaseClient = {
  dialect: "mysql", // (1)
  database: "erp",
  query: (_sql, params) => ({
    columns: ["vendor_id", "name", "terms"], // (2)
    rows: params?.[0] === "EU" ? driverRows : []
  })
};
const unnamed: MemoryDatabaseClient = {
  dialect: "mysql", // (3)
  query: () => ({ rows: driverRows })
};

export async function main() {
  const sync = async (client: MemoryDatabaseClient) => {
    const store = new InMemoryMemoryStore();
    const queries = [{ name: "erp.vendors", sql, params: ["EU"], keyColumns: ["vendor_id"] }];
    const receipt = await ingestMemoryFeed(
      databasePuller({ client, queries }),
      { feedId: "erp", binding: { scope: "org", orgId: "acme" }, actor: "nightly-sync" },
      { store }
    );
    const [record] = await store.list("org");
    return { uri: receipt.documents[0]?.sourceUri, row: record?.content.split("\n") };
  };
  return { named: await sync(mysql), unnamed: await sync(unnamed) };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
