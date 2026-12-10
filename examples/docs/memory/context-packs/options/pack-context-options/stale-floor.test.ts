// With the default floor 0 nothing is hidden; a floor drops the four-month-old claim as stale.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stale-floor.ts";

test("staleScoreFloor drops a memory whose decay score is below it", async () => {
  const { everything, fresh } = await main();
  assert.equal(everything.items.length, 2);
  assert.deepEqual(everything.dropped, []);
  assert.deepEqual(fresh.items.map((item) => item.content), ["The on-call rota changed this week."]);
  assert.deepEqual(fresh.dropped.map((drop) => drop.reason), ["stale"]);
});
