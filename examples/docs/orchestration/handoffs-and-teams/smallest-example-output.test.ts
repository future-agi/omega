// The output script prints the route and billing's answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

test("the output script prints the route and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "route: triage -> billing",
    "answer: The duplicate March charge is refunded in full within 5 business days."
  ]);
});
