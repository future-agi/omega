// With a username and password the client answers PasswordAuthenticator's challenge with SASL
// PLAIN; a wrong password fails open; a server that demands a user refuses a client without one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CassandraMemoryStore } from "@omega/memory";
import { startCassandraStandIn } from "../../cassandra-stand-in.ts";
import { main } from "./connection.ts";

test("username and password sign in to a PasswordAuthenticator server", async (t) => {
  const server = await startCassandraStandIn({ username: "omega", password: "test-only-password" });
  t.after(() => server.close());
  process.env.CASSANDRA_PASSWORD = "test-only-password";
  t.after(() => delete process.env.CASSANDRA_PASSWORD);
  const records = await main(server.port);
  assert.deepEqual(records.map((record) => record.content), ["Nightly compaction starts at 01:00."]);
});

test("a wrong password, and no user at all, are both refused", async (t) => {
  const server = await startCassandraStandIn({ username: "omega", password: "right" });
  t.after(() => server.close());
  await assert.rejects(
    CassandraMemoryStore.open({ cassandra: { port: server.port, username: "omega", password: "wrong" } }),
    /Provided username omega and\/or password are incorrect/
  );
  await assert.rejects(
    CassandraMemoryStore.open({ cassandra: { port: server.port } }),
    /server demands authentication \(org\.apache\.cassandra\.auth\.PasswordAuthenticator\) and no credentials were given/
  );
});
