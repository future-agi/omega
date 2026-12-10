// Records the harness ingests carry no tags, so the check passes; one tagged by hand fails it, and
// the error names the scoring surfaces a tag reaches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./anti-fabrication.ts";

test("a harness tag on a scoring surface is refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { refused, message } = await main();
  assert.equal(refused, true);
  assert.match(message, /^REFUSING TO REPORT: 1 of 2 ingested records carry harness bookkeeping tags/);
  assert.match(message, /tagOverlap/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "REFUSING TO REPORT: 1 of 2 ingested records carry harness bookkeeping tags"
  ]);
});
