// The Cassandra page's minimal example against a REAL Cassandra node, through the store's own CQL
// v4 client (no driver package). The page's output block is `cassandra.output.txt`; both tests
// below must print exactly that file.
//
//   scripts/memory-live/run-sql-stores.sh cassandra       # starts cassandra:5, runs this, removes it
//
// Or against your own node: OMEGA_DOCS_CASSANDRA_PORT (default 59042) on 127.0.0.1. Each run uses a
// new keyspace and drops it afterwards.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCassandraCqlClient } from "@omega/memory";
import { startCassandraStandIn } from "./cassandra-stand-in.ts";
import { main } from "./cassandra.ts";
import { captureLog, freshPrefix, liveGate, pinnedOutput, portOpen, withTimeout } from "./live-output.ts";

const PORT = Number(process.env.OMEGA_DOCS_CASSANDRA_PORT ?? 59042);

async function cql(statement: string): Promise<unknown[][]> {
  const client = createCassandraCqlClient({ host: "127.0.0.1", port: PORT });
  try {
    const result = await client.execute(statement);
    return result.kind === "rows" ? result.rows.map((row) => [...row]) : [];
  } finally {
    await client.close?.();
  }
}

const release = (await portOpen(PORT)) ? await withTimeout(cql("SELECT release_version FROM system.local"), 10_000).then((rows) => rows[0]?.[0], () => undefined) : undefined;

test("the stand-in run prints the page's output block", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  const lines = captureLog(t);
  await main({ cassandra: { host: "127.0.0.1", port: server.port } });
  assert.deepEqual(lines, pinnedOutput("cassandra.output.txt"));
});

test(
  "the page's example against a real node prints the page's output block",
  { skip: liveGate(release !== undefined, `no Cassandra answers on 127.0.0.1:${PORT}; run scripts/memory-live/run-sql-stores.sh cassandra`) },
  async (t) => {
    assert.ok(release !== undefined, `OMEGA_DOCS_REQUIRE_LIVE=1, but no Cassandra answers on 127.0.0.1:${PORT}`);
    const keyspace = freshPrefix("omega_docs_cass");
    t.after(() => cql(`DROP KEYSPACE IF EXISTS ${keyspace}`));
    const lines = captureLog(t);
    const hits = await main({ cassandra: { host: "127.0.0.1", port: PORT }, keyspace });

    assert.deepEqual(lines, pinnedOutput("cassandra.output.txt"));
    const rows = await cql(`SELECT id, record FROM ${keyspace}.omega_records`);
    assert.equal(rows.length, 2);
    const stored = rows.find((row) => row[0] === hits[0]!.record.id);
    assert.equal(stored?.[1], JSON.stringify(hits[0]!.record), "the record is stored as its exact JSON text");
  }
);
