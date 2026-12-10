// The MySQL page's minimal example against a REAL MySQL server, through the store's own
// protocol-41 client (no driver package). The page's output block is `mysql.output.txt`; both tests
// below must print exactly that file.
//
//   scripts/memory-live/run-sql-stores.sh mysql           # starts mysql:9, runs this, removes it
//
// Or against your own server: OMEGA_DOCS_MYSQL_PORT (default 53306), OMEGA_DOCS_MYSQL_USER
// (default omega), OMEGA_DOCS_MYSQL_PASSWORD (default omega-conformance) and OMEGA_DOCS_MYSQL_DB
// (default omega_memory) on 127.0.0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMySqlClient, type MySqlClientOptions } from "@omega/memory";
import { captureLog, freshPrefix, liveGate, pinnedOutput, portOpen, withTimeout } from "./live-output.ts";
import { main } from "./mysql.ts";
import { startMySqlStandIn } from "./mysql-stand-in.ts";

const SERVER: MySqlClientOptions = {
  host: "127.0.0.1",
  port: Number(process.env.OMEGA_DOCS_MYSQL_PORT ?? 53306),
  user: process.env.OMEGA_DOCS_MYSQL_USER ?? "omega",
  password: process.env.OMEGA_DOCS_MYSQL_PASSWORD ?? "omega-conformance",
  database: process.env.OMEGA_DOCS_MYSQL_DB ?? "omega_memory"
};

async function sql(statement: string): Promise<string[][]> {
  const client = createMySqlClient(SERVER);
  try {
    const result = await client.query(statement);
    return result.rows.map((row) => row.map((cell) => cell?.toString("utf8") ?? ""));
  } finally {
    await client.close?.();
  }
}

const version = (await portOpen(SERVER.port!)) ? await withTimeout(sql("SELECT VERSION()"), 10_000).then((rows) => rows[0]?.[0], () => undefined) : undefined;

test("the stand-in run prints the page's output block", async (t) => {
  const server = await startMySqlStandIn();
  t.after(() => server.close());
  const lines = captureLog(t);
  await main({ mysql: { host: "127.0.0.1", port: server.port, database: "omega" } });
  assert.deepEqual(lines, pinnedOutput("mysql.output.txt"));
});

test(
  "the page's example against a real server prints the page's output block",
  { skip: liveGate(version !== undefined, `no MySQL answers on 127.0.0.1:${SERVER.port}; run scripts/memory-live/run-sql-stores.sh mysql`) },
  async (t) => {
    assert.ok(version !== undefined, `OMEGA_DOCS_REQUIRE_LIVE=1, but no MySQL answers on 127.0.0.1:${SERVER.port}`);
    const tablePrefix = freshPrefix("omega_docs_mysql");
    t.after(() => sql(`DROP TABLE IF EXISTS \`${tablePrefix}_records\`, \`${tablePrefix}_vectors\``));
    const lines = captureLog(t);
    const hits = await main({ mysql: SERVER, tablePrefix });

    assert.deepEqual(lines, pinnedOutput("mysql.output.txt"));
    const stored = await sql(`SELECT record FROM \`${tablePrefix}_records\` WHERE id = '${hits[0]!.record.id}'`);
    assert.equal(stored[0]?.[0], JSON.stringify(hits[0]!.record), "the record is stored as its exact JSON text");
    assert.equal((await sql(`SELECT COUNT(*) FROM \`${tablePrefix}_records\``))[0]?.[0], "2");
  }
);
