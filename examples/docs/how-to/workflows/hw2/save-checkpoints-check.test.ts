// Pins the lines the "Check that it works" output block of "Save checkpoints to your own store" shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./save-checkpoints-check.ts";

test("the check prints the stored rows before and after the resume", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  const printed = log.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  assert.equal(printed, [
    "first run: failed (CMS returned 503)",
    "   1  after_superstep round 0  next collect",
    "   2  after_superstep round 1  next draft",
    "   3  after_superstep round 2  next publish",
    "   4  failed          round 3  next -",
    "resumed from row 4: succeeded",
    "   5  after_superstep round 4  next final",
    "   6  after_superstep round 5  next -",
    "   7  finished        round 5  next -",
    "tools called: collect_changes, draft_notes, publish_notes, publish_notes"
  ].join("\n"));
});
