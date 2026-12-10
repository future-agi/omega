import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./traps.ts";

test("an unproduced relation id demotes the claim; without a declared fallback the claim is dropped", async () => {
  assert.deepEqual(await main(), {
    renamed: ["co_occurs_with (demoted, claimed requires)"],
    bare: [],
    bareDropped: 1
  });
});
