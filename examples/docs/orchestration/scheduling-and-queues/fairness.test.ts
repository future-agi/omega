// With acme weighted 2, the first eight leases go 4 : 2 : 2, and every job is served once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fairness.ts";

test("weighted fairness across three tenants", async (t) => {
  t.mock.method(console, "log", () => {});
  const rows = await main();
  const tenants = rows.slice(2).map((row) => row.split(" | ")[1]);
  assert.deepEqual(tenants, [
    "acme", "beta", "gamma", "acme", "beta", "gamma", "acme", "acme", "beta", "gamma", "beta", "gamma"
  ]);
  assert.equal(rows[9], "| 8 | acme | acme-4 | 4 | 2 | 2 |");
  assert.equal(rows.length, 14);
});
