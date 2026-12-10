// Pins the lines the Approvals page's first output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

test("the output script prints what the example prints", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['deploy {"version":"2.4.0","environment":"staging","deployed":true}'],
    ['deploy {"approval":"rejected","reason":"Prod is frozen until Thursday."}'],
    ["answer: 2.4.0 is on staging. Prod was not deployed: prod is frozen until Thursday."]
  ]);
});
