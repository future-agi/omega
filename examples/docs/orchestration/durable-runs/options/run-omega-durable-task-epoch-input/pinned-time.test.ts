// Every save, both handlers and the receipt carry the pinned time; the receipt keeps the metadata.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pinned-time.ts";

test("at pins the epoch's timestamps", async () => {
  const { receipt, seen, records } = await main();
  const at = "2026-09-25T02:00:00.000Z";
  assert.equal(receipt.at, at);
  assert.deepEqual(seen, [at, at]);
  assert.ok(records.every((r) => r.createdAt === at && r.updatedAt === at));
  assert.deepEqual(receipt.metadata, { trigger: "cron" });
  assert.equal(receipt.steps[1]!.result, "step 2");
});
