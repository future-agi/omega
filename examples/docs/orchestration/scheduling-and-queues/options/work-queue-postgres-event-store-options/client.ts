// WorkQueuePostgresEventStoreOptions: the PostgreSQL event store runs its SQL through `psql` with a
// `connectionString`, or through a `client` you supply. This client keeps rows in memory so you can
// see the calls; a real one would pass them to your PostgreSQL driver.
import { createWorkQueue, createWorkQueuePostgresEventStore } from "@omega/core";

export async function main() {
  const statements: string[] = [];
  const rows: { payload_json: string }[] = [];
  const client = { // (1)
    query(sql: string, params: readonly unknown[] = []) {
      statements.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      if (sql.includes("INSERT INTO")) rows.push({ payload_json: String(params[14]) });
      return sql.trimStart().startsWith("SELECT") ? rows : [];
    }
  };
  const open = () =>
    createWorkQueue({
      eventStore: createWorkQueuePostgresEventStore({
        client,
        schema: "ops", // (2)
        table: "queue_events"
      })
    });

  const queue = open();
  queue.enqueue({ idempotencyKey: "sync-crm", kind: "sync", payload: {} });
  const reopened = open(); // (3)
  return { statements, size: reopened.size() };
}

if (process.argv[1] === import.meta.filename) await main();
