// Pins the lines the compaction output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./compaction-output.ts";

test("the output script prints each decision and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "turn 0: continue",
    "turn 1: continue",
    "turn 2: continue",
    "turn 3: compact",
    "turn 3: compacted 10 messages into 4",
    "answer: The report covers revenue, costs and notes on four pages."
  ]);
});
