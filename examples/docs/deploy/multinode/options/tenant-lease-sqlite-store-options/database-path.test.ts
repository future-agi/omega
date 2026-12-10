import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DEFAULT_TENANT_LEASE_SQLITE_TIMEOUT_MS, TenantLeaseError, createTenantLeaseSqliteStore } from "@omega/core";
import { main } from "./database-path.ts";

test("handles on one file share leases; :memory: handles do not", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.shared, "refused");
  assert.equal(result.separate, "node-b");
  assert.deepEqual(result.multiWriter, [true, false]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "same file, node-b asks for acme: refused",
    '":memory:", node-b asks for acme: node-b',
    'multi-writer: file true, ":memory:" false'
  ]);
});

test("timeoutMs defaults to 5 seconds and must be a positive duration", () => {
  assert.equal(DEFAULT_TENANT_LEASE_SQLITE_TIMEOUT_MS, 5_000);
  assert.throws(() => createTenantLeaseSqliteStore({ databasePath: ":memory:", timeoutMs: -1 }), /timeoutMs/);
  assert.throws(() => createTenantLeaseSqliteStore({ databasePath: "" }), /databasePath/);
});

test("timeoutMs: a write waits that long for a file another handle holds locked, then throws SQLite's busy error", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-sqlite-"));
  const databasePath = join(dir, "leases.sqlite");
  const store = createTenantLeaseSqliteStore({ databasePath, timeoutMs: 200 });
  const holder = new DatabaseSync(databasePath); // another process's handle, holding the write lock
  t.after(() => {
    holder.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  holder.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  let caught: unknown;
  try {
    store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 30_000 });
  } catch (error) {
    caught = error;
  }
  const waited = Date.now() - started;
  assert.ok(caught instanceof Error && /database is locked/.test(caught.message), String(caught));
  assert.ok(!(caught instanceof TenantLeaseError), "the SQLite error is not wrapped");
  assert.equal((caught as { errcode?: number }).errcode, 5, "SQLITE_BUSY");
  assert.ok(waited >= 180 && waited < DEFAULT_TENANT_LEASE_SQLITE_TIMEOUT_MS, `waited ${waited} ms`);
  assert.equal(store.read("acme"), undefined, "reads do not wait for the write lock");
  holder.exec("ROLLBACK");
  assert.equal(store.acquire({ tenantId: "acme", ownerId: "node-a", nowMs: 0, ttlMs: 30_000 })?.token, 1);
});
