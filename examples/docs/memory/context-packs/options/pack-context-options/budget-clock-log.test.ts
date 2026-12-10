// now dates the pack; the log is consulted at pack time, so a month delete drops the item; a budget
// that is not a positive number is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./budget-clock-log.ts";

test("packContext reads the clock and the log at pack time and refuses a zero budget", async () => {
  const { today, month, afterDelete, refused } = await main();

  assert.equal(today.packedAt, "2026-09-25T09:00:00.000Z");
  assert.equal(month.packedAt, "2026-10-25T09:00:00.000Z");
  assert.deepEqual(today.items.map((item) => item.content), [
    "Deploys run from the release branch.",
    "Roll back a deploy with the undo command."
  ]);
  assert.deepEqual(month.items.map((item) => item.content), today.items.map((item) => item.content));
  assert.equal(today.protocol, "omega-memory-pack/v0");

  assert.deepEqual(afterDelete.items.map((item) => item.content), ["Deploys run from the release branch."]);
  assert.deepEqual(afterDelete.dropped.map((drop) => drop.reason), ["tombstoned"]);
  assert.equal(refused, "MEMREAD_INVALID_BUDGET");
});
