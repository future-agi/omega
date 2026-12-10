// TenantLeaseRenewInput: a renew extends from the nowMs it is given, keeps the token, works on an
// expired lease nobody took, and is refused for another owner or a superseded token.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTenantLeaseSqliteStore, TenantLeaseError } from "@omega/core";
import { main } from "./renew.ts";

test("renew extends from nowMs; a lease nobody took still renews; others and old tokens are refused", (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(main(), [
    "t=900 node-a renews token 1: expires t=1900",
    "t=2500 node-a renews token 1: expires t=3500",
    "t=2600 node-b renews token 1: refused",
    "t=3700 node-a renews token 1: refused"
  ]);
});

test("a renew keeps the token and the acquire time, and never takes a tenant nobody held", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const lease = store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 100, ttlMs: 1_000 })!;
  const renewed = store.renew({ tenantId: "acme", ownerId: "node-a", token: lease.token, nowMs: 500, ttlMs: 5_000 })!;
  assert.equal(renewed.token, lease.token);
  assert.equal(renewed.acquiredAtMs, 100);
  assert.equal(renewed.expiresAtMs, 5_500, "the new ttlMs applies from this renew's nowMs");
  assert.equal(store.renew({ tenantId: "other", ownerId: "node-a", token: 1, nowMs: 0, ttlMs: 1_000 }), undefined);
  assert.equal(store.read("other"), undefined);
  store.close();
});

test("token must be a positive safe integer; ttlMs and nowMs are checked as for acquire", () => {
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  for (const token of [0, -1, 1.5]) {
    assert.throws(
      () => store.renew({ tenantId: "acme", ownerId: "node-a", token, nowMs: 0, ttlMs: 1 }),
      (error: TenantLeaseError) => error.code === "invalid_options" && /token/.test(error.message)
    );
  }
  assert.throws(
    () => store.renew({ tenantId: "acme", ownerId: "node-a", token: 1, nowMs: 0, ttlMs: 0 }),
    (error: TenantLeaseError) => error.code === "invalid_options"
  );
  store.close();
});
