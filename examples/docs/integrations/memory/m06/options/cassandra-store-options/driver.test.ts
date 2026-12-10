// A driver adapter maps named rows back to positional ones, follows every page, prepares only the
// statements that carry values, passes the consistency level on, and shuts the driver down on close.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCassandraCqlClient } from "@omega/memory";
import { startCassandraStandIn } from "../../cassandra-stand-in.ts";
import { main, type CassandraDriver } from "./driver.ts";

// A stand-in driver shaped like cassandra-driver's `Client`: named rows, `columns`, and pages of
// `pageSize` rows with a `pageState` to continue from. It runs each statement on the stand-in server.
function driverOver(port: number, pageSize: number) {
  const cql = createCassandraCqlClient({ port });
  const calls: { query: string; options: Parameters<CassandraDriver["execute"]>[2] }[] = [];
  let shutDown = false;
  const driver: CassandraDriver = {
    async execute(query, params, options) {
      calls.push({ query, options });
      const result = await cql.execute(query, params as (string | null)[]);
      if (result.kind !== "rows") return { columns: null, pageState: null };
      const named = result.rows.map((row) => Object.fromEntries(result.columns.map((name, i) => [name, row[i]])));
      const start = Number(options.pageState ?? 0);
      const end = start + pageSize;
      return {
        rows: named.slice(start, end),
        columns: result.columns.map((name) => ({ name })),
        pageState: end < named.length ? String(end) : null
      };
    },
    async shutdown() {
      shutDown = true;
      await cql.close?.();
    }
  };
  return { driver, calls, shutDown: () => shutDown };
}

const LOCAL_QUORUM = 6;

test("every page is read, values are prepared, and the consistency level reaches every statement", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  const { driver, calls, shutDown } = driverOver(server.port, 2);
  const records = await main(driver, LOCAL_QUORUM);

  assert.deepEqual(records.map((record) => record.content).sort(), [
    "Backups are taken with nodetool snapshot.",
    "Repairs run every Sunday.",
    "Tombstones are purged after ten days."
  ]);
  assert.ok(calls.some((call) => call.options.pageState === "2"), "the second page was requested");
  assert.ok(calls.every((call) => call.options.consistency === LOCAL_QUORUM));
  const ddl = calls.filter((call) => call.query.startsWith("CREATE"));
  assert.equal(ddl.length, 4);
  assert.ok(ddl.every((call) => call.options.prepare === false), "schema statements are not prepared");
  assert.ok(calls.filter((call) => call.query.startsWith("INSERT")).every((call) => call.options.prepare));
  assert.equal(shutDown(), true, "closing the store shuts the driver down");
});

test("with one row per page the store still sees every record", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  const records = await main(driverOver(server.port, 1).driver);
  assert.equal(records.length, 3);
});
