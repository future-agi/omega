// TenantLeaseReleaseInput: only the current owner and token release; a release expires the lease in
// place, so the next acquire is immediate and gets a higher token; a stale release changes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTenantLeaseSqliteStore, TenantLeaseError } from "@omega/core";
import { main } from "./release.ts";

test("a non-holder's release is a no-op; the holder's expires the lease; the token keeps rising", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(), [
    "node-b releases: node-a token 1, expires t=30000",
    "node-a releases: node-a token 1, expires t=0",
    "t=10 node-b acquires: token 2",
    "node-a releases again: node-b token 2, expires t=30010"
  ]);
});

test("release returns nothing and throws nothing for a tenant never held; ids and token are checked", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  assert.equal(store.release({ tenantId: "never", ownerId: "node-a", token: 1 }), undefined);
  assert.equal(store.read("never"), undefined, "a release never creates a lease");
  assert.throws(
    () => store.release({ tenantId: "acme", ownerId: "node-a", token: 0 }),
    (error: TenantLeaseError) => error.code === "invalid_options"
  );
  assert.throws(
    () => store.release({ tenantId: "ac me", ownerId: "node-a", token: 1 }),
    (error: TenantLeaseError) => error.code === "invalid_id"
  );
  store.close();
});

test("after a release the old owner's writes are refused once another owner holds the tenant", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const lease = store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 30_000 })!;
  store.release({ tenantId: "acme", ownerId: "node-a", token: lease.token });
  store.acquire({ tenantId: "acme", ownerId: "node-b", nowMs: 1, ttlMs: 30_000 });
  assert.throws(
    () => store.appendFenced({ tenantId: "acme", ownerId: "node-a", token: lease.token, nowMs: 2, payload: {} }),
    (error: TenantLeaseError) => error.code === "fenced_out"
  );
  store.close();
});
