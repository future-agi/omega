// Template: the test beside a how-to's check script pins the lines its output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

test("the check prints the answer the task reports", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.content, "One widget costs $10.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["One widget costs $10."]]);
});
