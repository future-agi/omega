import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./visibility.ts";

test("each envelope field moves a fact in or out of view on the axis it belongs to", async (t) => {
  t.mock.method(console, "log", () => {});
  const { table, untimed } = await main();
  const at = (label: string) => table[label]!.map((cell) => cell.split(": ")[1]);
  assert.deepEqual(at("open"), ["visible", "visible", "visible"]);
  // recordedAt bounds the transaction axis: before it, the store had not learned the fact.
  assert.deepEqual(at("learned late"), ["not-yet-known", "visible", "not-yet-known"]);
  // A validTo stated when the fact was written was always known, whatever the transaction time.
  assert.deepEqual(at("time-boxed"), ["visible", "no-longer-valid", "no-longer-valid"]);
  // A retraction hides the fact only from the instant it was retracted onward.
  assert.deepEqual(at("retracted"), ["visible", "no-longer-believed", "visible"]);
  // A superseded fact's validTo is applied only once the supersession was learned.
  assert.deepEqual(at("superseded"), ["visible", "no-longer-valid", "visible"]);
  assert.deepEqual(at("contested"), ["visible (contested)", "visible (contested)", "visible (contested)"]);
  assert.deepEqual(untimed, { visible: true, reason: "untimed-visible", coverage: "untimed", contested: false });
});
