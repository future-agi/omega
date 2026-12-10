// MemoryPostgresEventStoreOptions: `client`, your own synchronous bridge in place of `psql`. This
// one keeps rows in an array, which is enough to see every statement the store sends.
import {
  createMemoryEventLog,
  createMemoryPostgresEventStore,
  createMemoryScopeRef,
  type MemoryPostgresQueryClient
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });

export function arrayClient() {
  const statements: string[] = [];
  const rows: string[] = [];
  let anchor: string | undefined;
  const client: MemoryPostgresQueryClient = {
    query(sql, params = []) {
      statements.push(sql.trim().split(/\s+/).slice(0, 3).join(" ")); // (1)
      const anchorTable = /_anchor"/.test(sql); // (2)
      if (/^\s*INSERT/i.test(sql)) {
        if (anchorTable) anchor = String(params[0]);
        else rows.push(String(params[23])); // (3)
      }
      if (/^\s*SELECT/i.test(sql)) {
        if (anchorTable) return anchor === undefined ? [] : [{ payload_json: anchor }];
        return rows.map((payload_json) => ({ payload_json }));
      }
      return [];
    }
  };
  return { client, statements, rows };
}

export async function main() {
  const bridge = arrayClient();
  const log = createMemoryEventLog({
    eventStore: createMemoryPostgresEventStore({ client: bridge.client }) // (4)
  });
  log.append({
    kind: "observe",
    scope,
    producer: { id: "desk", source: "user" },
    content: { text: "Ada prefers email." }
  });
  const reopened = createMemoryEventLog({
    eventStore: createMemoryPostgresEventStore({ client: bridge.client })
  });
  return {
    statements: bridge.statements,
    replayed: reopened.list().length,
    verified: reopened.loadReport()?.verified, // (5)
    anchor: reopened.loadReport()?.anchor
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
