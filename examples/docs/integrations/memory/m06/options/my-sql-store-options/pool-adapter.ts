// A connection pool as the store's transport: an adapter for a pool shaped like the promise API of
// the mysql2 package, which returns `[rows, fields]` and string cells.
import { MySqlMemoryStore, type MySqlQueryClient } from "@omega/memory";

type Cell = string | number | Buffer | null;
type Mysql2Result = Cell[][] | { affectedRows: number };

export interface Mysql2Pool {
  query(options: { sql: string; rowsAsArray: true }): Promise<[Mysql2Result, { name: string }[]?]>;
  end(): Promise<void>;
}

export function fromPool(pool: Mysql2Pool): MySqlQueryClient {
  return {
    async query(sql) {
      const [result, fields = []] = await pool.query({ sql, rowsAsArray: true }); // (1)
      if (!Array.isArray(result)) {
        return { columns: [], rows: [], affectedRows: result.affectedRows }; // (2)
      }
      const rows = result.map((row) =>
        row.map((cell) => (cell === null ? undefined : Buffer.from(String(cell), "utf8"))) // (3)
      );
      return { columns: fields.map((field) => field.name), rows, affectedRows: 0 };
    },
    close: () => pool.end() // (4)
  };
}

export async function main(pool: Mysql2Pool) {
  const store = await MySqlMemoryStore.open({ client: fromPool(pool) });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  const kept = await store.put({ ...note, content: "Quarterly reports are due on the fifth." });
  const dropped = await store.put({ ...note, content: "The old VPN shuts down in June." });
  const deleted = await store.delete(dropped.id);
  const records = await store.list();
  await store.close();
  return { kept: kept.id, deleted, records };
}
