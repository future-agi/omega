// The default transport runs the `psql` command once per statement. `connectionString` says where
// to connect; its password is handed to psql as PGPASSWORD, never as an argument.
import { PgVectorMemoryStore } from "@omega/memory";

export async function main(command = "psql") {
  const connectionString = process.env.DATABASE_URL ?? "postgresql://postgres@127.0.0.1/postgres";
  const store = await PgVectorMemoryStore.open({
    psql: {
      connectionString, // (1)
      command, // (2)
      timeoutMs: 10_000 // (3)
    }
  });
  const records = await store.list();
  await store.close();
  return records;
}
