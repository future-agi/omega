// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

test("the output script prints the queued run, its result and why the worker stopped", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["submitted ticket-triage: queued"],
    ["succeeded: Billing, high urgency: refund the duplicate charge today."],
    ["worker-1 ran 1, then stopped: idle"]
  ]);
});
