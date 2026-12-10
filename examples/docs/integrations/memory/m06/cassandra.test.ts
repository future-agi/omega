// The Cassandra example against a stand-in CQL v4 server: the real driver and the real CQL client
// run unchanged. open creates the keyspace and three tables, records are rows keyed by (prefix,
// id) holding the exact JSON text, and a store opened later learns their order back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CassandraMemoryStore } from "@omega/memory";
import { main } from "./cassandra.ts";
import { startCassandraStandIn } from "./cassandra-stand-in.ts";

test("the example creates the schema, stores two rows and recalls the order number", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  t.mock.method(console, "log", () => {});
  const hits = await main({ cassandra: { host: "127.0.0.1", port: server.port } });

  assert.equal(hits[0]?.record.content, "The customer's order number is 88-1204.");
  assert.equal(server.keyspaces.get("omega_memory"), "{'class': 'SimpleStrategy', 'replication_factor': 1}");
  assert.deepEqual(
    server.statements.slice(1, 4).map((statement) => statement.query.split("(")[0]!.trim()),
    ["CREATE TABLE IF NOT EXISTS omega_memory.omega_records", "CREATE TABLE IF NOT EXISTS omega_memory.omega_vectors", "CREATE TABLE IF NOT EXISTS omega_memory.omega_spaces"]
  );
  const rows = server.tables.get("omega_memory.omega_records")!;
  const stored = rows.find((row) => row.id === hits[0]!.record.id)!;
  assert.equal(stored.record, JSON.stringify(hits[0]!.record), "stored as its exact JSON text");
  assert.equal(stored.prefix, "omega_memory");
});

test("a store opened later learns the order of existing rows", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  t.mock.method(console, "log", () => {});
  await main({ cassandra: { port: server.port } });
  const reopened = await CassandraMemoryStore.open({ cassandra: { port: server.port } });
  const next = await reopened.put({ scope: "global", content: "third", tags: [], importance: 0.5 });
  const row = server.tables.get("omega_memory.omega_records")!.find((candidate) => candidate.id === next.id);
  assert.equal(row?.seq, "3");
  await reopened.close();
});
