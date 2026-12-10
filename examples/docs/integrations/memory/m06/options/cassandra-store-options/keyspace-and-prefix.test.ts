// keyspace names where the tables are created; keyPrefix is a column value, so two prefixes share
// the tables and never each other's rows. A keyspace that is not a plain identifier is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startCassandraStandIn } from "../../cassandra-stand-in.ts";
import { main } from "./keyspace-and-prefix.ts";

test("one keyspace, two prefixes, separate rows; a hyphenated keyspace is refused", async (t) => {
  const server = await startCassandraStandIn();
  t.after(() => server.close());
  const { seen, refused } = await main({ port: server.port });
  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual([...server.keyspaces.keys()], ["support"]);
  const rows = server.tables.get("support.omega_records")!;
  assert.deepEqual(rows.map((row) => row.prefix).sort(), ["acme", "globex"]);
  assert.match(refused, /keyspace "support-memory" is not a plain identifier/);
});
