// MemoryDatabaseQuerySpec: one query becomes one document. `keyColumns` gives each row a stable
// key, `excludeColumns` keeps columns out of memory, and `maxRowChars` splits wide rows.
import { DatabaseSync } from "node:sqlite";
import {
  databasePuller,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  nodeSqliteClient
} from "@omega/memory";

const db = new DatabaseSync(":memory:");
db.exec(`
  create table tickets (id text, status text, secret text, summary text);
  insert into tickets values
    ('T-1', 'open', 's1', 'Printer on floor 2 jams on A3 paper.'),
    ('T-2', 'closed', 's2', 'VPN drops every hour.'),
    ('T-3', 'open', 's3', 'Badge reader at the loading dock rejects new badges since the update.');
`);

export async function main() {
  const store = new InMemoryMemoryStore();
  const puller = databasePuller({
    client: nodeSqliteClient(db, "helpdesk"),
    queries: [
      {
        name: "open_tickets", // (1)
        sql: "select id, status, secret, summary from tickets where status = ? order by id",
        params: ["open"], // (2)
        keyColumns: ["id"], // (3)
        excludeColumns: ["SECRET"], // (4)
        maxRowChars: 60 // (5)
      }
    ]
  });
  const binding = { scope: "workspace", workspaceId: "it" } as const;
  await ingestMemoryFeed(puller, { feedId: "helpdesk", binding, actor: "sync" }, { store });
  return (await store.list("workspace")).map((record) => {
    const unit = (record.metadata?.ingest as { sourceUnit: { label: string } }).sourceUnit;
    return `${unit.label} => ${record.content.replaceAll("\n", " | ")}`;
  });
}

if (process.argv[1] === import.meta.filename) console.log(await main());
