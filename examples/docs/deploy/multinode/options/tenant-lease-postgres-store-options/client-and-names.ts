// Where the Postgres lease store sends its SQL: through your `client`, or through `psql` with the
// connection string; and which tables it uses: `schema` and `tablePrefix`.
import { createTenantLeasePostgresStore, type TenantLeasePostgresQueryClient } from "@omega/core";

/** A stand-in driver that records each statement and returns no rows. */
function recordingClient(statements: string[]): TenantLeasePostgresQueryClient {
  return {
    query(sql) {
      statements.push(sql.replace(/\s+/g, " ").trim());
      return [];
    }
  };
}

export async function main(psqlCommand: string) {
  const viaClient: string[] = [];
  const named = createTenantLeasePostgresStore({
    client: recordingClient(viaClient), // (1)
    schema: "agents", // (2)
    tablePrefix: "desk_lease"
  });
  named.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 30_000 });
  named.close();

  const viaPsql = createTenantLeasePostgresStore({
    connectionString: "postgres://omega@db.internal:5432/omega", // (3)
    psqlCommand // (4)
  });
  viaPsql.close();

  const tables = [...new Set(viaClient.join(" ").match(/"agents"\."[a-z_]+"/g))];
  console.log(`tables: ${tables.join(", ")}`);
  console.log(`statements through the client: ${viaClient.length}`);
  return { tables, statements: viaClient };
}
