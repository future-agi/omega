// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./conversation-output.ts";

test("the output script prints both turns and the history length", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "user: My flight to Lisbon leaves at 07:40.",
    "assistant: Noted: your flight to Lisbon leaves at 07:40.",
    "user: When does my flight leave?",
    "assistant: Your flight to Lisbon leaves at 07:40.",
    "session trip-1 carries 4 messages"
  ]);
});
