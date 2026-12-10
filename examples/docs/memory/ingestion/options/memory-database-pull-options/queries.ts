// MemoryDatabasePullOptions: `client` runs the SQL and `queries` lists what to read. Each query is
// one document, keyed by its name, so a re-sync replaces that query's records.
import {
  databasePuller,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  type MemoryDatabaseClient
} from "@omega/memory";

// Any driver fits behind one method. This one answers from arrays, as a Postgres adapter would.
const tables: Record<string, Record<string, string>[]> = {
  "select * from vendors": [{ vendor_id: "V-1", name: "Kestrel Logistics" }],
  "select * from warehouses": [{ site: "Porto", manager: "Dana Reyes" }]
};
const client: MemoryDatabaseClient = {
  dialect: "postgres", // (1)
  database: "erp",
  query: async (sql) => ({ rows: tables[sql] ?? [] })
};

export async function main() {
  const store = new InMemoryMemoryStore();
  const puller = databasePuller({
    client,
    queries: [
      { name: "erp.vendors", sql: "select * from vendors", keyColumns: ["vendor_id"] }, // (2)
      { name: "erp.warehouses", sql: "select * from warehouses", keyColumns: ["site"] }
    ]
  });
  const binding = { scope: "org", orgId: "acme" } as const;
  const spec = { feedId: "erp", binding, actor: "sync" };
  const receipt = await ingestMemoryFeed(puller, spec, { store });
  return {
    pullerId: receipt.pullerId, // (3)
    documents: receipt.documents.map((doc) => `${doc.documentId} <- ${doc.sourceUri}`)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
