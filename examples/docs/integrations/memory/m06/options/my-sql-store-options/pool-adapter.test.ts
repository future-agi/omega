// The adapter against a pool that answers the way mysql2's promise API does: a result set comes back
// as `[rows, fields]` with string cells (rowsAsArray), a statement without rows as a header with
// `affectedRows`. Underneath, the stand-in server answers the store's SQL. The store reads its
// records back byte for byte, `delete` sees `affectedRows`, and `close` ends the pool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMySqlClient } from "@omega/memory";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { fromPool, main, type Mysql2Pool } from "./pool-adapter.ts";

function mysql2ShapedPool(port: number) {
  const wire = createMySqlClient({ host: "127.0.0.1", port, database: "omega" });
  const calls = { queries: [] as { sql: string; rowsAsArray: boolean }[], ended: 0 };
  const pool: Mysql2Pool = {
    async query(options) {
      calls.queries.push(options);
      const result = await wire.query(options.sql);
      if (result.columns.length === 0) return [{ affectedRows: result.affectedRows }];
      const rows = result.rows.map((row) => row.map((cell) => (cell === undefined ? null : cell.toString("utf8"))));
      return [rows, result.columns.map((name) => ({ name }))];
    },
    async end() {
      calls.ended += 1;
      await wire.close?.();
    }
  };
  return { pool, calls };
}

test("records round-trip through the pool, and delete reads affectedRows", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  const { pool, calls } = mysql2ShapedPool(server.port);
  const { kept, deleted, records } = await main(pool);

  assert.equal(deleted, true, "affectedRows 1 from the DELETE");
  assert.deepEqual(records.map((record) => record.content), ["Quarterly reports are due on the fifth."]);
  const row = server.tables.get("omega.omega_memory_records")!.find((candidate) => candidate.cells.id === kept)!;
  assert.equal(row.cells.record, JSON.stringify(records[0]), "the record read back is the stored text");
  assert.ok(calls.queries.every((call) => call.rowsAsArray === true));
  assert.equal(calls.ended, 1, "close ended the pool");
});

test("string cells become Buffers and NULL becomes undefined", async () => {
  const pool: Mysql2Pool = {
    query: async () => [[["41", null]], [{ name: "a" }, { name: "b" }]],
    end: async () => {}
  };
  const result = await fromPool(pool).query("SELECT 1");
  assert.deepEqual(result, { columns: ["a", "b"], rows: [[Buffer.from("41"), undefined]], affectedRows: 0 });
});
