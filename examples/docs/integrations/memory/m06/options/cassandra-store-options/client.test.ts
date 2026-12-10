// An injected client carries every statement, the schema included; `cassandra` is ignored.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startCassandraStandIn } from "../../cassandra-stand-in.ts";
import { main } from "./client.ts";

test("the store sends every statement through the injected client", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  assert.deepEqual(await main(server.port), [
    "CREATE KEYSPACE",
    "CREATE TABLE",
    "CREATE TABLE",
    "CREATE TABLE",
    "SELECT id,",
    "INSERT INTO"
  ]);
});
