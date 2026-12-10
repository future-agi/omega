// Template: the test beside an output script pins what it prints, the lines the page's block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./output.ts";

test("the output script prints the example's answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["27 + 15 = 42."]]);
});
