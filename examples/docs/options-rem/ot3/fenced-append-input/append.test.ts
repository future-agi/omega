// FencedAppendInput: the store checks owner and token (not expiry) with the write, records nowMs as
// writtenAtMs, keeps the payload as JSON, and refuses a payload JSON cannot hold.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTenantLeasePostgresStore, createTenantLeaseSqliteStore, TenantLeaseError } from "@omega/core";
import { main } from "./append.ts";

test("current owner and token write; an expired lease nobody took still writes; a superseded one is refused", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(), [
    "t=100 node-a writes: seq 1",
    "t=1500 node-a writes: seq 2",
    "t=1700 node-a writes: fenced_out, owner node-b/2",
    "t=1800 node-b writes: seq 3",
    "t=1900 node-b writes: invalid_options",
    'journal 1: node-a#1 t=100 {"step":1}',
    'journal 2: node-a#1 t=1500 {"step":2,"at":"1970-01-01T00:00:01.500Z"}',
    'journal 3: node-b#2 t=1800 {"step":3}'
  ]);
});

test("the returned entry holds the payload you passed; a reader gets it back through JSON", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const lease = store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 1_000 })!;
  const payload = { at: new Date(0) };
  const entry = store.appendFenced({ tenantId: "acme", ownerId: "node-a", token: lease.token, nowMs: 5, payload });
  assert.equal(entry.payload, payload, "the entry returned by the write is your object");
  assert.deepEqual(store.readFenced("acme")[0]!.payload, { at: "1970-01-01T00:00:00.000Z" });
  assert.throws(
    () => store.appendFenced({ tenantId: "acme", ownerId: "node-a", token: lease.token, nowMs: 6, payload: { n: 1n } }),
    (error: TenantLeaseError) => error.code === "invalid_options" && /JSON-serializable/.test(error.message)
  );
  assert.throws(
    () => store.appendFenced({ tenantId: "never", ownerId: "node-a", token: 1, nowMs: 6, payload: {} }),
    (error: TenantLeaseError) => error.code === "fenced_out" && error.currentToken === undefined
  );
  store.close();
});

test("the Postgres store makes the authority check part of the insert", () => {
  const seen: string[] = [];
  const store = createTenantLeasePostgresStore({
    client: { query: (sql) => (seen.push(sql), /INSERT INTO .*_journal/.test(sql) ? [{ seq: 7 }] : []) }
  });
  const entry = store.appendFenced({ tenantId: "acme", ownerId: "node-a", token: 3, nowMs: 42, payload: { ok: true } });
  assert.equal(entry.seq, 7);
  assert.equal(entry.writtenAtMs, 42);
  assert.match(seen.at(-1)!, /WHERE EXISTS \(\s*SELECT 1 FROM .* WHERE tenant_id = \$1 AND owner_id = \$2 AND token = \$3/s);
  store.close();
});
