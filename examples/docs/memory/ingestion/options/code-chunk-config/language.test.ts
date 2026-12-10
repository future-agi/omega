import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./language.ts";

test("python keeps each def with its body; the brace scanner separates them", async () => {
  assert.deepEqual(await main(), {
    asPython: ["def fee(total): |     return total * 0.02", "def tax(total): |     return total * 0.2"],
    asBraces: ["def fee(total):", "return total * 0.02", "def tax(total):", "return total * 0.2"]
  });
});
