// Three matched words (5.90) beat two words and a stem match (5.50) until procedural records get +2
// (7.50); a floor of 6 then drops the episodic record, because a result must score strictly more than minScore.
// The "who is" question picks the entity law (entityWeight 4.5). Setting entityWeight replaces it:
// 9 adds (9 - 4.5) x 1 matched entity = 4.5 points, and 0 turns the entity term off, which lets the
// record with more matched words overtake.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./weights.ts";

test("kindBoosts reorders and minScore filters", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.deepEqual(ranked.defaults, [
    "5.90  The deploy freeze in December came up at the offsite.",
    "5.50  Deploys pause during the December freeze."
  ]);
  assert.deepEqual(ranked.boosted, [
    "7.50  Deploys pause during the December freeze.",
    "5.90  The deploy freeze in December came up at the offsite."
  ]);
  assert.deepEqual(ranked.floored, ["7.50  Deploys pause during the December freeze."]);
});

test("a weight set on the query replaces the strategy law's value", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const wiki = "The platform team says the codename is on the wiki and the owner is listed there.";
  assert.deepEqual(ranked.laws, ["entity", "entity", "entity"]);
  assert.deepEqual(ranked["entity law"], ["7.75  Orion ships the billing rewrite.", `6.85  ${wiki}`]);
  assert.deepEqual(ranked["entity law, entityWeight 9"], ["12.25  Orion ships the billing rewrite.", `6.85  ${wiki}`]);
  assert.deepEqual(ranked["entity law, entityWeight 0"], [`6.85  ${wiki}`, "3.25  Orion ships the billing rewrite."]);
});
