// search withholds a user record from a query with no owner; list returns it anyway; delete returns
// false for an unknown id; a put of a changed record gets a new id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./store-interface.ts";

test("search checks identity, list and delete do not, and a change is delete plus put", async () => {
  assert.deepEqual(await main(), {
    anonymous: 0,
    forAda: ["Ada prefers aisle seats."],
    listed: 1,
    byId: "Ada prefers aisle seats.",
    deletedAgain: false,
    now: ["Ada prefers window seats."],
    newId: true
  });
});
