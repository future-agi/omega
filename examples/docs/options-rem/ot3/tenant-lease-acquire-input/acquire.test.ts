// TenantLeaseAcquireInput: the takeover decision reads the caller's nowMs, a re-acquire by the holder
// mints a new token, and each field is checked before the store is touched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTenantLeasePostgresStore, createTenantLeaseSqliteStore, TenantLeaseError } from "@omega/core";
import { main } from "./acquire.ts";

test("a live lease refuses others; the holder re-takes under a new token; expiry at nowMs frees it", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(), [
    "t=0 node-a: token 1, expires t=1000, handovers 0",
    "t=500 node-b: refused",
    "t=600 node-a: token 2, expires t=1600, handovers 0",
    "t=1600 node-b: token 3, expires t=2600, handovers 1",
    'tenant "acme corp": invalid_id'
  ]);
});

test("expiry is judged by the nowMs passed in: a caller whose clock runs ahead takes a live lease", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const held = store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 30_000 });
  assert.equal(held?.token, 1);
  assert.equal(store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 29_999, ttlMs: 30_000 }), undefined);
  const early = store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 30_000, ttlMs: 30_000 });
  assert.equal(early?.token, 2, "a lease is takeable from the instant expiresAtMs equals nowMs");
  store.close();
});

test("ids are trimmed and checked; ttlMs must be a positive integer; nowMs a non-negative integer", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const code = (input: Parameters<typeof store.acquire>[0]) => {
    try {
      store.acquire(input);
      return "accepted";
    } catch (error) {
      return (error as TenantLeaseError).code;
    }
  };
  assert.equal(code({ tenantId: "", ownerId: "node-a", nowMs: 0, ttlMs: 1 }), "invalid_id");
  assert.equal(code({ tenantId: "acme", ownerId: "node a", nowMs: 0, ttlMs: 1 }), "invalid_id");
  assert.equal(code({ tenantId: "x".repeat(257), ownerId: "node-a", nowMs: 0, ttlMs: 1 }), "invalid_id");
  assert.equal(code({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 0 }), "invalid_options");
  assert.equal(code({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 1.5 }), "invalid_options");
  assert.equal(code({ tenantId: "acme", ownerId: "node-a", nowMs: -1, ttlMs: 1 }), "invalid_options");
  const trimmed = store.acquire({ tenantId: " acme ", ownerId: " node-a ", nowMs: 0, ttlMs: 1 });
  assert.equal(trimmed?.tenantId, "acme");
  assert.equal(trimmed?.ownerId, "node-a");
  store.close();
});

test("the Postgres store takes the same input and decides takeover in its statement, with nowMs", () => {
  const seen: { sql: string; params: readonly unknown[] }[] = [];
  const store = createTenantLeasePostgresStore({
    client: { query: (sql, params = []) => (seen.push({ sql, params }), []) }
  });
  assert.equal(store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 500, ttlMs: 1_000 }), undefined);
  const statement = seen.at(-1)!;
  assert.match(statement.sql, /WHERE l\.expires_at_ms <= \$3 OR l\.owner_id = EXCLUDED\.owner_id/);
  assert.deepEqual(statement.params, ["acme", "node-b", 500, 1_500]);
  assert.throws(
    () => store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 0, ttlMs: 0 }),
    (error: TenantLeaseError) => error.code === "invalid_options"
  );
  store.close();
});
