// Routing with branch and fallback edges: every matching branch is taken, and the fallback only
// when none matched.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./workflow-routing.ts";

test("each ticket takes every branch whose condition matches, or else the fallback", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const routes = await main();

  assert.deepEqual(routes, [["oncall"], ["billing"], ["oncall", "billing"], ["general"]]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "Checkout is down       -> oncall",
    "Refund my order        -> billing",
    "Charged twice today    -> oncall, billing",
    "How do I export data?  -> general"
  ]);
});
