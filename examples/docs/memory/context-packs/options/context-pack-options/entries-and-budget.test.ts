// maxEntries caps the count; tokenBudget stops at the first record that would pass it, but always
// keeps the first record; with neither, every result is kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./entries-and-budget.ts";

test("maxEntries and tokenBudget bound the pack", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const packs = await main();
  assert.deepEqual(
    Object.values(packs).map((pack) => [pack.entries.length, pack.omitted, pack.totalEstimatedTokens]),
    [[3, 0, 35], [2, 1, 20], [1, 2, 10]]
  );
  assert.equal(packs["no bounds"]!.tokenBudget, Number.POSITIVE_INFINITY);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "no bounds: 3 kept, 0 omitted, 35 tokens",
    "maxEntries 2: 2 kept, 1 omitted, 20 tokens",
    "tokenBudget 5: 1 kept, 2 omitted, 10 tokens"
  ]);
});
