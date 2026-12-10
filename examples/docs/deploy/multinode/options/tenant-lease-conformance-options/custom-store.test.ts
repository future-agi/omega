import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createTenantLeaseSqliteStore, runTenantLeaseConformance, type TenantLeaseStore } from "@omega/core";
import { main, readThenWrite } from "./custom-store.ts";

test("a store that reads the token and then writes fails fenced-write-refused and three more cases", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await main();
  assert.equal(report.label, "read-then-write");
  assert.equal(report.passed, 8);
  assert.deepEqual(
    report.cases.filter((result) => !result.passed).map((result) => result.name),
    [
      "fenced-write-refused",
      "released-token-is-fenced",
      "same-owner-reacquire-fences-the-old-epoch",
      "tenants-are-independent"
    ]
  );
  assert.equal(log.mock.calls[0]!.arguments[0], "read-then-write: 8/12 passed");
  assert.equal(log.mock.calls[1]!.arguments[0], "  fenced-write-refused: a fenced write must throw TenantLeaseError");
});

test("the same wrapper with the token check left to the store passes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-custom-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checked = (store: TenantLeaseStore): TenantLeaseStore => ({
    ...readThenWrite(store),
    appendFenced: (input) => store.appendFenced(input)
  });
  const report = runTenantLeaseConformance({
    openStore: () => checked(createTenantLeaseSqliteStore({ databasePath: join(dir, "leases.sqlite") }))
  });
  assert.equal(report.passed, report.total);
});

test("a release that deletes the row fails: the next acquire mints token 1 again", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-custom-test-"));
  const databasePath = join(dir, "leases.sqlite");
  const raw = new DatabaseSync(databasePath); // the same file, to delete the row as such a store would
  t.after(() => {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const deletesOnRelease = (store: TenantLeaseStore): TenantLeaseStore => ({
    ...readThenWrite(store),
    appendFenced: (input) => store.appendFenced(input),
    release: (input) => {
      if (store.read(input.tenantId)?.token !== input.token) return;
      raw.prepare("DELETE FROM omega_tenant_leases WHERE tenant_id = ?").run(input.tenantId);
    }
  });
  const report = runTenantLeaseConformance({
    openStore: () => deletesOnRelease(createTenantLeaseSqliteStore({ databasePath }))
  });
  const takeover = report.cases.find((result) => result.name === "release-enables-immediate-takeover");
  assert.equal(takeover?.passed, false);
  assert.equal(takeover?.detail, "takeover after release must still raise the token");
  assert.deepEqual(report.cases.filter((result) => !result.passed).map((result) => result.name), [
    "release-enables-immediate-takeover"
  ]);
});

test("an error a store throws inside a case fails that case and the run goes on", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-lease-custom-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const noRenew = (store: TenantLeaseStore): TenantLeaseStore => ({
    ...readThenWrite(store),
    appendFenced: (input) => store.appendFenced(input),
    renew: () => {
      throw new Error("renew is not implemented");
    }
  });
  const report = runTenantLeaseConformance({
    openStore: () => noRenew(createTenantLeaseSqliteStore({ databasePath: join(dir, "leases.sqlite") }))
  });
  assert.equal(report.total, 12);
  assert.deepEqual(
    report.cases.filter((result) => !result.passed).map((result) => [result.name, result.detail]),
    [
      ["fenced-renew-refused", "renew is not implemented"],
      ["holder-renew-extends-without-changing-token", "renew is not implemented"]
    ]
  );
});
