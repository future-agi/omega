// Sync a SQL query into memory: one record per row, keyed by its id column, under a tenant you name.
import { DatabaseSync } from "node:sqlite";
import {
  databasePuller,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  nodeSqliteClient
} from "@omega/memory";

export function erpDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    create table suppliers (id text primary key, name text, api_token text);
    create table contracts (supplier_id text, owner text, renews_on text, ended_at text);
    insert into suppliers values ('S-100', 'Tejo Pulp', 'tok_1'), ('S-200', 'Ebro Fibres', 'tok_2');
    insert into contracts values ('S-100', 'Dana Reyes', '2027-03-31', null),
                                 ('S-200', 'Eli Moreau', '2026-11-30', null);
  `);
  return db;
}

export async function main(db = erpDatabase()) {
  const store = new InMemoryMemoryStore();
  const puller = databasePuller({
    client: nodeSqliteClient(db, "erp"), // (1)
    queries: [
      {
        name: "erp.supplier_contracts", // (2)
        sql: `select s.id as supplier_id, s.name, s.api_token, c.owner, c.renews_on, c.ended_at
              from suppliers s join contracts c on c.supplier_id = s.id order by s.id`,
        keyColumns: ["supplier_id"], // (3)
        excludeColumns: ["api_token"] // (4)
      }
    ]
  });
  const receipt = await ingestMemoryFeed(
    puller,
    { feedId: "erp", binding: { scope: "org", orgId: "acme" }, actor: "nightly-sync" },
    { store }
  );
  for (const record of await store.list("org")) {
    const unit = (record.metadata?.ingest as { sourceUnit: { label: string } }).sourceUnit;
    console.log(`${unit.label}: ${record.content.replaceAll("\n", " | ")}`);
  }
  console.log(receipt.warnings.join("\n"));
  return receipt;
}

if (process.argv[1] === import.meta.filename) await main();
