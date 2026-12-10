// The output script prints the two lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./multi-agent-patterns-output.ts";

test("the output script prints one line per maxHandoffs value", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "maxHandoffs 0: triage, asked for billing",
    "maxHandoffs 1: triage -> billing"
  ]);
});
