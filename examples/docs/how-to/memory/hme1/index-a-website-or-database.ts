// How-to: index a website or a database. Crawl a site and sync a SQL query into one tenant's
// memory, then search both and cite the page or the row each answer came from.
import { DatabaseSync } from "node:sqlite";
import {
  crawlPuller,
  databasePuller,
  httpCrawlFetch,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  nodeSqliteClient,
  type MemoryStore
} from "@omega/memory";

const ACME = { scope: "org", orgId: "acme" } as const;

export async function syncWebsite(store: MemoryStore, seed: string) {
  const puller = crawlPuller({ seeds: [seed], fetch: httpCrawlFetch() }); // (1)
  const receipt = await ingestMemoryFeed(puller, {
    feedId: "acme-site", binding: ACME, actor: "nightly-crawler" // (2)
  }, { store });
  return { receipt, log: puller.log() };
}

export async function syncDatabase(store: MemoryStore, db: DatabaseSync) {
  const puller = databasePuller({
    client: nodeSqliteClient(db, "erp"),
    queries: [{
      name: "erp.supplier_contracts",
      sql: `select s.id as supplier_id, s.name as supplier, c.owner, c.renews_on
            from suppliers s join contracts c on c.supplier_id = s.id`, // (1)
      keyColumns: ["supplier_id"] // (2)
    }]
  });
  return ingestMemoryFeed(puller, { feedId: "erp", binding: ACME, actor: "erp-sync" }, { store });
}

export async function cite(store: MemoryStore, text: string) {
  const [hit] = await store.search({ text, scopes: ["org"], orgId: "acme", limit: 1 });
  const ingest = hit?.record.metadata?.ingest as {
    sourceUri: string; sourceUnit?: { key?: string }
  };
  const row = ingest.sourceUnit?.key !== undefined ? `, row ${ingest.sourceUnit.key}` : "";
  return `${hit?.record.content.replaceAll("\n", "; ")} <- ${ingest.sourceUri}${row}`; // (1)
}

export function erpDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    create table suppliers (id text primary key, name text);
    create table contracts (supplier_id text, owner text, renews_on text);
    insert into suppliers values ('S-100', 'Tejo Pulp'), ('S-200', 'Ebro Fibres');
    insert into contracts values ('S-100', 'Dana Reyes', '2027-03-31'),
                                 ('S-200', 'Eli Moreau', '2026-11-30');
  `);
  return db;
}

export async function main(seed: string, db = erpDatabase()) {
  const store = new InMemoryMemoryStore();
  const local = (url: string) => (url.startsWith(seed) ? `/${url.slice(seed.length)}` : url);

  const web = await syncWebsite(store, seed);
  console.log(`website: ${web.receipt.documentCount} pages, ${web.receipt.recordCount} records`);
  for (const skip of web.log?.skipped ?? []) {
    console.log(`  skipped ${local(skip.url)}: ${skip.reason}`);
  }
  for (const block of web.log?.boilerplate?.evidence ?? []) {
    console.log(`  removed from ${block.pages} pages: ${block.sample}`);
  }
  const erp = await syncDatabase(store, db);
  console.log(`database: ${erp.documentCount} query, ${erp.recordCount} records`);

  console.log((await cite(store, "return unopened paper refund")).replace(seed, "/"));
  console.log(await cite(store, "Who owns the Tejo Pulp contract?"));
  return store;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "http://localhost/");
