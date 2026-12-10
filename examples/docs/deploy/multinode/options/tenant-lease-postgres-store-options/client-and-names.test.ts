// The Postgres lease store's connection options, checked without a database: a recording client, and
// a stand-in `psql` that records the arguments the default bridge passes.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTenantLeasePostgresStore, TenantLeaseError } from "@omega/core";
import { main } from "./client-and-names.ts";

function fakePsql(dir: string): { command: string; log: string } {
  const log = join(dir, "argv.log");
  const command = join(dir, "psql");
  writeFileSync(command, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done >> "${log}"\nprintf 'PGPASSWORD=%s\\n' "$PGPASSWORD" >> "${log}"\necho '---' >> "${log}"\necho '[]'\n`);
  chmodSync(command, 0o755);
  return { command, log };
}

test("the client takes every statement, into the schema and prefix you name", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-pg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const psql = fakePsql(dir);
  const log = t.mock.method(console, "log", () => {});
  const { tables, statements } = await main(psql.command);
  assert.deepEqual(tables, ['"agents"."desk_leases"', '"agents"."desk_lease_journal"']);
  assert.match(statements[0]!, /^BEGIN; SELECT pg_advisory_xact_lock\(/);
  assert.match(statements[1]!, /^INSERT INTO "agents"\."desk_leases" AS l/);
  assert.equal(log.mock.calls.length, 2);
});

test("without a client, each statement runs one psql with the connection string, minus its password, as --dbname", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-pg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const psql = fakePsql(dir);
  const store = createTenantLeasePostgresStore({
    connectionString: "postgres://omega:s3cret@db.internal:5432/omega",
    psqlCommand: psql.command
  });
  store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 30_000 });
  store.close();
  const calls = readFileSync(psql.log, "utf8").split("---\n").filter((call) => call.trim() !== "");
  assert.equal(calls.length, 2, "setup, then acquire: one psql each");
  const argv = calls[1]!.trim().split("\n");
  assert.deepEqual(argv.slice(0, 7), [
    "--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align",
    "--dbname", "postgres://omega@db.internal:5432/omega"
  ]);
  assert.ok(argv.includes("PGPASSWORD=s3cret"), "the password reaches psql as PGPASSWORD");
  assert.ok(!argv.slice(0, -1).some((arg) => arg.includes("s3cret")), "and never as an argument");
});

test("a store needs a client or a connection string, and names that are Postgres identifiers", () => {
  assert.throws(() => createTenantLeasePostgresStore({}), (error: TenantLeaseError) =>
    error.code === "invalid_options" && /connectionString/.test(error.message));
  assert.throws(() => createTenantLeasePostgresStore({ client: { query: () => [] }, tablePrefix: "bad-name" }),
    /tablePrefix/);
});

test("the store calls the client's close once, when it closes, and refuses work after that", (t) => {
  const close = t.mock.fn();
  const store = createTenantLeasePostgresStore({ client: { query: () => [], close } });
  assert.equal(close.mock.callCount(), 0, "opening does not close");
  store.close();
  store.close();
  assert.equal(close.mock.callCount(), 1);
  assert.throws(() => store.read("acme"), (error: TenantLeaseError) => error.code === "store_unavailable");
});

test("a client without close is fine: close is optional", () => {
  const store = createTenantLeasePostgresStore({ client: { query: () => [] } });
  assert.doesNotThrow(() => store.close());
});
