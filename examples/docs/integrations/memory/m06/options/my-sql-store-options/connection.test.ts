// user and password pass the server's mysql_native_password check (the stand-in verifies the
// scramble); database is selected at connect; a wrong password is refused; timeoutMs bounds the
// wait for a server that never answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MySqlMemoryStore } from "@omega/memory";
import { startMySqlStandIn } from "../../mysql-stand-in.ts";
import { main } from "./connection.ts";

test("user, password and database reach the server", async (t) => {
  const server = await startMySqlStandIn({ user: "omega", password: "test-only-password" });
  t.after(() => server.close());
  process.env.MYSQL_PASSWORD = "test-only-password";
  t.after(() => delete process.env.MYSQL_PASSWORD);
  const records = await main(server.port);
  assert.deepEqual(records.map((record) => record.content), ["Chat support is staffed until 20:00 CET."]);
  assert.deepEqual(server.handshakes, [{ user: "omega", database: "support" }]);
  assert.ok(server.tables.has("support.omega_memory_records"));
});

test("a wrong password is refused with the server's error", async (t) => {
  const server = await startMySqlStandIn({ user: "omega", password: "right" });
  t.after(() => server.close());
  await assert.rejects(
    MySqlMemoryStore.open({ mysql: { port: server.port, user: "omega", password: "wrong" } }),
    /server error 1045 \(28000\): Access denied for user 'omega'/
  );
});

test("timeoutMs bounds the wait for a server that never answers", async (t) => {
  const server = await startMySqlStandIn({ silent: true });
  t.after(() => server.close());
  const started = Date.now();
  await assert.rejects(
    MySqlMemoryStore.open({ mysql: { port: server.port, timeoutMs: 200 } }),
    /timed out after 200ms waiting for a server packet/
  );
  assert.ok(Date.now() - started < 3000);
});
