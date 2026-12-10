import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./retention-class.ts";

test("an unstamped record decays as operational; a stamped taught one is never evicted", async (t) => {
  t.mock.method(console, "log", () => {});
  const { unstamped, stamped, usage } = await main();
  assert.equal(unstamped.retentionClass, "operational");
  assert.equal(unstamped.verdict, "evict-candidate");
  assert.equal(stamped.retentionClass, "taught");
  assert.equal(stamped.verdict, "retain");
  assert.deepEqual(usage, { citedUses: 1, lastCitedAt: "2026-07-01T00:00:00.000Z" });
});
