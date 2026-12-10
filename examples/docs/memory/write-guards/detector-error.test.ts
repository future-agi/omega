import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./detector-error.ts";

test("a crashing detector never reads as a clean scan", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.verdict, "flagged");
  assert.equal(result.blocked, true);
  assert.deepEqual(result.blockedBy, ["custom.broken"]);
  assert.equal(result.findings[0]?.class, "detector-error");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "verdict flagged, blocked true, by custom.broken",
    'finding: detector-error, (detector crashed), "pattern engine failed"'
  ]);
});
