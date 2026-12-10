// Each filter narrows the same four records; limit keeps the newest, and 0 returns none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./list.ts";

test("list filters by every field given, oldest first", async () => {
  const lists = await main();
  assert.equal(lists.all.length, 4);
  assert.deepEqual(lists.oneEpoch, ["night-2/collect", "night-2/send"]);
  assert.deepEqual(lists.failed, ["night-2/send"]);
  assert.deepEqual(lists.sends.sort(), ["night-1/send", "night-2/send"]);
  assert.equal(lists.newest.length, 1);
  assert.deepEqual(lists.none, []);
});
