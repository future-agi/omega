// Pins the event log the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { STREAM_LOG } from "./replies.ts";
import { main } from "./streaming-output.ts";

test("the output script prints one line per event", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[STREAM_LOG.join("\n")]]);
});
