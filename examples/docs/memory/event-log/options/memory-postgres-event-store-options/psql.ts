// MemoryPostgresEventStoreOptions: `connectionString`, `psqlCommand`, `schema` and `table`. The
// default bridge runs one `psql` process per statement: SQL on stdin, the password in PGPASSWORD.
import {
  createMemoryEventLog,
  createMemoryPostgresEventStore,
  createMemoryScopeRef
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });

export async function main(
  connectionString = process.env.DATABASE_URL ?? "",
  psqlCommand = "psql"
) {
  const store = createMemoryPostgresEventStore({
    connectionString, // (1)
    psqlCommand, // (2)
    schema: "agent_memory", // (3)
    table: "events"
  });
  const log = createMemoryEventLog({ eventStore: store });
  log.append({
    kind: "observe",
    scope,
    producer: { id: "desk", source: "user" },
    content: { text: "Ada prefers email." }
  });
  log.close?.();
  return log.list().length;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
