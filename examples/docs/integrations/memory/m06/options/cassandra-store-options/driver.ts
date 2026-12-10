// Managed Cassandra that requires TLS, a cluster that needs QUORUM, or anything else past the built-in
// client, through the DataStax Node.js driver: a `cassandra-driver` `Client` fits `CassandraDriver`.
import { CassandraMemoryStore, type CassandraCqlClient } from "@omega/memory";

interface DriverOptions {
  readonly prepare: boolean;
  readonly consistency?: number;
  readonly pageState?: string;
}

interface DriverResult {
  readonly rows?: readonly Record<string, unknown>[];
  readonly columns?: readonly { readonly name: string }[] | null;
  readonly pageState?: string | null;
}

export interface CassandraDriver {
  execute(query: string, params: unknown[], options: DriverOptions): Promise<DriverResult>;
  shutdown(): Promise<void>;
}

export function fromDriver(driver: CassandraDriver, consistency?: number): CassandraCqlClient {
  return {
    async execute(query, values = []) {
      const prepare = values.length > 0; // (1)
      const options = consistency === undefined ? { prepare } : { prepare, consistency };
      let result = await driver.execute(query, [...values], options);
      if (result.rows === undefined || !result.columns) return { kind: "void" }; // (2)
      const columns = result.columns.map((column) => column.name);
      const rows: (string | null)[][] = [];
      for (;;) {
        for (const row of result.rows ?? []) {
          rows.push(columns.map((name) => (row[name] == null ? null : String(row[name])))); // (3)
        }
        if (!result.pageState) break;
        const next = { ...options, pageState: result.pageState };
        result = await driver.execute(query, [...values], next); // (4)
      }
      return { kind: "rows", columns, rows };
    },
    close: () => driver.shutdown() // (5)
  };
}

export async function main(driver: CassandraDriver, consistency?: number) {
  const store = await CassandraMemoryStore.open({ client: fromDriver(driver, consistency) });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Repairs run every Sunday." });
  await store.put({ ...note, content: "Tombstones are purged after ten days." });
  await store.put({ ...note, content: "Backups are taken with nodetool snapshot." });
  const records = await store.list();
  await store.close();
  return records;
}
