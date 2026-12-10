// A username and password run the SCRAM-SHA-256 exchange in `authSource` before any other command;
// the stand-in verifies the proof. A wrong password fails open; no username sends no exchange.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MongoDbMemoryStore } from "@omega/memory";
import { startMongoStandIn } from "../../mongodb-stand-in.ts";
import { main } from "./connection.ts";

test("SCRAM-SHA-256 in authSource, then the store's commands", async (t) => {
  const server = await startMongoStandIn({ username: "omega", password: "test-only-password" });
  t.after(() => server.close());
  t.after(() => delete process.env.MONGO_PASSWORD);
  process.env.MONGO_PASSWORD = "test-only-password";

  const records = await main(server.port);
  assert.deepEqual(records.map((record) => record.content), ["Backups run at 03:00 UTC."]);
  assert.deepEqual(
    server.commands.slice(0, 3).map((command) => `${command.database}.${command.name}`),
    ["admin.hello", "admin.saslStart", "admin.saslContinue"]
  );
  assert.equal(server.commands[1]?.command.mechanism, "SCRAM-SHA-256");
});

test("a wrong password fails the handshake with the server's error", async (t) => {
  const server = await startMongoStandIn({ username: "omega", password: "right" });
  t.after(() => server.close());
  const opening = MongoDbMemoryStore.open({ mongo: { port: server.port, username: "omega", password: "wrong" } });
  await assert.rejects(opening, /Authentication failed/);
});

test("without a username no authentication is attempted", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  const store = await MongoDbMemoryStore.open({ mongo: { port: server.port, password: "ignored" } });
  await store.close();
  assert.deepEqual(server.commands.map((command) => command.name), ["hello", "find"]);
});
