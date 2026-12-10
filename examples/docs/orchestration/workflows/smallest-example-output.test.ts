// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

test("the output script prints the status, the step order and the reply", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["succeeded: input -> lookup -> reply -> final"],
    ["Sorry for the wait: order A-1042 is delayed and should now arrive on 4 October."]
  ]);
});
