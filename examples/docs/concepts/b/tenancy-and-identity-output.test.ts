// The output script prints the three lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tenancy-and-identity-output.ts";

test("the output script prints one recall count per identity", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "alice: recalled 1",
    "bob: recalled 0",
    "no userId: recalled 0"
  ]);
});
