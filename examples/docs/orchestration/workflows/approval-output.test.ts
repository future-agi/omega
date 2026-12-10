// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./approval-output.ts";

test("the output script prints the wait, the decision and the tools that ran", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first run: waiting, approval id release-approval",
    "  reason: A release manager signs off before anything ships.",
    "resumed run: succeeded, approved=true, reason \"Ship it.\"",
    "tools that ran: draft_notes 2.4.0, publish_release 2.4.0"
  ]);
});
