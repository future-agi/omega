import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TENANT_LEASE_RENEW_MS,
  DEFAULT_TENANT_LEASE_TTL_MS,
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  TenantLeaseError
} from "@omega/core";
import { main } from "./ttl-renew-and-clock.ts";

test("a renew keeps the lease past its first TTL; without one it expires and the store fences the old owner", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lost } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "t=1000, after a renew at t=900: node-b asks for acme: refused",
    "t=1900, no renew since: node-b asks for acme: 2",
    "node-a writes: fenced_out",
    "node-a's onFenced: acme: fenced"
  ]);
  assert.deepEqual(lost, ["acme: fenced"]);
});

test("the defaults, and the rules the options must meet", () => {
  assert.equal(DEFAULT_TENANT_LEASE_TTL_MS, 30_000);
  assert.equal(DEFAULT_TENANT_LEASE_RENEW_MS, 10_000);
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const invalid = (options: Partial<Parameters<typeof createTenantLeaseManager>[0]>) =>
    assert.throws(() => createTenantLeaseManager({ store, ownerId: "node-a", ...options }), (error: TenantLeaseError) =>
      error.code === "invalid_options" || error.code === "invalid_id");
  invalid({ ttlMs: 1_000, renewIntervalMs: 1_000 });
  invalid({ ttlMs: 0 });
  invalid({ ownerId: "" });
  invalid({ ownerId: "node a" });
  store.close();
});

test("release and a refused renew are reported to onFenced with their own reasons", () => {
  let now = 0;
  const reasons: string[] = [];
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  const a = createTenantLeaseManager({ store, ownerId: "node-a", ttlMs: 100, clock: () => now,
    onFenced: (tenant, reason) => reasons.push(`${tenant}:${reason}`) });
  const b = createTenantLeaseManager({ store, ownerId: "node-b", ttlMs: 100, clock: () => now });
  a.acquire("acme");
  a.acquire("globex");
  a.release("globex");
  now = 200;
  b.acquire("acme");
  assert.deepEqual(a.renewAll(), { renewed: [], lost: ["acme"] });
  assert.deepEqual(reasons, ["globex:released", "acme:renew_refused"]);
  store.close();
});

test("renewIntervalMs: the heartbeat renews every held lease on that cadence, and a stopped heartbeat lets it lapse", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  t.after(() => store.close());
  const nodeA = createTenantLeaseManager({ store, ownerId: "node-a", ttlMs: 1_000, renewIntervalMs: 300 });
  const nodeB = createTenantLeaseManager({ store, ownerId: "node-b", ttlMs: 1_000 });
  nodeA.acquire("acme");
  nodeA.startHeartbeat();
  t.mock.timers.tick(3_000); // ten renews, at t=300, 600, ..., 3000
  assert.equal(nodeA.held()[0]!.expiresAtMs, 4_000, "the last renew ran at t=3000");
  assert.equal(nodeB.tryAcquire("acme"), undefined, "three TTLs later, node-a still holds acme");
  nodeA.stopHeartbeat();
  t.mock.timers.tick(1_000); // one TTL with no renew
  assert.equal(nodeB.tryAcquire("acme")?.token, 2);
});

test("renewIntervalMs defaults to a third of ttlMs, at most 10 seconds", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  t.after(() => store.close());
  const short = createTenantLeaseManager({ store, ownerId: "node-a", ttlMs: 900 });
  const long = createTenantLeaseManager({ store, ownerId: "node-b", ttlMs: 60_000 });
  short.acquire("acme");
  long.acquire("globex");
  short.startHeartbeat();
  long.startHeartbeat();
  t.mock.timers.tick(299);
  assert.equal(short.held()[0]!.expiresAtMs, 900, "no renew before 300 ms");
  t.mock.timers.tick(1);
  assert.equal(short.held()[0]!.expiresAtMs, 1_200, "renewed at 300 ms: 900 / 3");
  assert.equal(long.held()[0]!.expiresAtMs, 60_000, "not renewed yet");
  t.mock.timers.tick(9_700);
  assert.equal(long.held()[0]!.expiresAtMs, 70_000, "renewed at 10,000 ms: the cap, not 60,000 / 3");
  short.stopHeartbeat();
  long.stopHeartbeat();
});

test("a renew that throws does not stop the heartbeat: the next tick renews", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const store = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
  t.after(() => store.close());
  let failures = 1;
  const flaky = new Proxy(store, {
    get(target, property) {
      if (property === "renew" && failures > 0) {
        return () => {
          failures -= 1;
          throw new Error("store unreachable");
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const nodeA = createTenantLeaseManager({ store: flaky, ownerId: "node-a", ttlMs: 1_000, renewIntervalMs: 300 });
  nodeA.acquire("acme");
  nodeA.startHeartbeat();
  t.mock.timers.tick(300);
  assert.equal(nodeA.held()[0]!.expiresAtMs, 1_000, "the first renew failed");
  t.mock.timers.tick(300);
  assert.equal(nodeA.held()[0]!.expiresAtMs, 1_600, "the next tick renewed");
  nodeA.stopHeartbeat();
});
