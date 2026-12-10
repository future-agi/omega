// For { currency: "EUR", vip: 0, items: [], quantity: 2 }: no coupon, vip 0 is falsy, the currency
// equals "EUR" (so `not` rejects it), an empty array is truthy, and 2 does not equal "2".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./conditions.ts";

test("each condition test against one output", async () => {
  assert.deepEqual(await main(), ["noCoupon", "euro", "anyItems"]);
});
