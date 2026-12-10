// The MySQL example against a stand-in server that speaks the MySQL client protocol: the real
// driver and the real protocol-41 client run unchanged. Records are written as hex literals and
// read back through HEX(), so their bytes are never touched by a character set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mysql.ts";
import { startMySqlStandIn } from "./mysql-stand-in.ts";

test("the example creates two tables, writes hex literals and recalls the contract rule", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  t.mock.method(console, "log", () => {});
  const hits = await main({ mysql: { host: "127.0.0.1", port: server.port, database: "omega" } });

  assert.equal(hits[0]?.record.content, "Contracts renew unless cancelled in writing.");
  assert.deepEqual(server.handshakes, [{ user: "root", database: "omega" }]);
  assert.match(server.statements[0]!, /^CREATE TABLE IF NOT EXISTS `omega_memory_records` \(`id` VARCHAR\(191\) NOT NULL PRIMARY KEY, `record` LONGTEXT NOT NULL, `seq` BIGINT NOT NULL AUTO_INCREMENT UNIQUE\)/);
  const insert = server.statements.find((statement) => statement.startsWith("INSERT INTO"))!;
  assert.match(insert, /VALUES \(X'[0-9a-f]+', X'[0-9a-f]+'\) ON DUPLICATE KEY UPDATE/);
  const row = server.tables.get("omega.omega_memory_records")!.find((candidate) => candidate.cells.id === hits[0]!.record.id)!;
  assert.equal(row.cells.record, JSON.stringify(hits[0]!.record), "stored as its exact JSON text");
});
