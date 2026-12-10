import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createTenantLeaseSqliteStore,
  runTenantLeaseConformance,
  summarizeTenantLeaseConformance,
  type TenantLeaseStore
} from "@omega/core";
import { main } from "./open-store.ts";

function tempFile(t: { after(fn: () => void): void }, name = "leases.sqlite") {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-conformance-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, name);
}

test("a SQLite file passes every case; one :memory: store per call fails the cases that need a second server", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { report, perHandle, left } = await main();
  assert.equal(report.passed, report.total);
  assert.equal(report.total, 12);
  assert.equal(report.failed, 0);
  assert.equal(report.label, "sqlite:file", "label names the run");
  assert.equal(report.storeKind, "sqlite");
  assert.equal(report.supportsMultiWriter, true);
  assert.equal(perHandle.label, "sqlite", "label defaults to the store's kind");
  assert.equal(perHandle.supportsMultiWriter, false);
  assert.equal(perHandle.passed, 3);
  assert.ok(perHandle.cases.some((result) => result.name === "second-live-owner-refused" && !result.passed));
  assert.ok(perHandle.cases.some((result) => result.name === "fenced-write-refused" && !result.passed));
  assert.equal(left?.acquiredAtMs, Date.UTC(2026, 0, 1), "baseNowMs is the first case's clock");
  assert.equal(left?.expiresAtMs, Date.UTC(2026, 0, 1) + 5_000, "ttlMs is every lease's lifetime");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "sqlite:file: 12/12 passed, multi-writer true",
    "sqlite: 3/12 passed, multi-writer false",
    "left in the file: conformance-0-acquire-mints-positive-token, expires 2026-01-01T00:00:05.000Z"
  ]);
});

test("openStore is called twice, and the suite closes both handles", (t) => {
  const databasePath = tempFile(t);
  const opened: string[] = [];
  const closed: string[] = [];
  const report = runTenantLeaseConformance({
    openStore: () => {
      const name = `handle-${opened.length + 1}`;
      opened.push(name);
      const store = createTenantLeaseSqliteStore({ databasePath });
      return Object.assign(Object.create(store) as TenantLeaseStore, {
        close: () => {
          closed.push(name);
          store.close();
        }
      });
    }
  });
  assert.equal(report.passed, 12);
  assert.deepEqual(opened, ["handle-1", "handle-2"]);
  assert.deepEqual(closed, ["handle-1", "handle-2"]);
});

test("defaults: ttlMs 30000 and baseNowMs 1700000000000", (t) => {
  const databasePath = tempFile(t);
  runTenantLeaseConformance({ openStore: () => createTenantLeaseSqliteStore({ databasePath }) });
  const store = createTenantLeaseSqliteStore({ databasePath });
  t.after(() => store.close());
  const first = store.read("conformance-0-acquire-mints-positive-token");
  assert.equal(first?.acquiredAtMs, 1_700_000_000_000);
  assert.equal(first?.expiresAtMs, 1_700_000_000_000 + 30_000);
});

test("the same object returned twice passes, so a pass alone does not prove two handles", (t) => {
  const databasePath = tempFile(t);
  const one = createTenantLeaseSqliteStore({ databasePath });
  const report = runTenantLeaseConformance({ openStore: () => one });
  assert.equal(report.passed, 12);
  assert.equal(report.supportsMultiWriter, true);
});

test("a second run over the same control plane fails: the first run's leases and journal stay", (t) => {
  const databasePath = tempFile(t);
  const openStore = () => createTenantLeaseSqliteStore({ databasePath });
  assert.equal(runTenantLeaseConformance({ openStore }).failed, 0);
  const again = runTenantLeaseConformance({ openStore });
  assert.equal(again.passed, 6);
  const later = runTenantLeaseConformance({ openStore, baseNowMs: 1_800_000_000_000 });
  assert.ok(later.failed > 0, "a later clock does not help: the journals still hold the first run's entries");
  assert.ok(later.cases.some((result) => result.name === "journal-is-ordered-and-cursor-readable" && !result.passed));
});

test("ttlMs 0 fails every case with the store's own refusal", (t) => {
  const databasePath = tempFile(t);
  const report = runTenantLeaseConformance({ openStore: () => createTenantLeaseSqliteStore({ databasePath }), ttlMs: 0 });
  assert.equal(report.passed, 0);
  for (const result of report.cases) {
    assert.equal(result.detail, "ttlMs must be a positive integer of milliseconds.");
  }
});

test("summarizeTenantLeaseConformance: one line, with the backend's isolation", async (t) => {
  t.mock.method(console, "log", () => {});
  const { report, perHandle } = await main();
  assert.equal(summarizeTenantLeaseConformance(report), "sqlite:file [multi-writer backend] 12/12 passed");
  assert.match(
    summarizeTenantLeaseConformance(perHandle),
    /^sqlite \[SINGLE-PROCESS backend \(contract shape only, not a two-server proof\)\] 3\/12 passed - FAILED: second-live-owner-refused: /
  );
});
