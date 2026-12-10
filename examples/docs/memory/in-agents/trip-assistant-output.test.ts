// Pins what the output script prints: the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./trip-assistant-output.ts";

test("the output script prints both turns and what each run recalled and stored", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["user: My flight to Lisbon leaves at 07:40 from gate B12."],
    ["assistant: Noted: your flight to Lisbon leaves at 07:40 from gate B12."],
    ["  recalled 0, stored 2"],
    ["user: When does my flight leave?"],
    ["assistant: Your flight to Lisbon leaves at 07:40 from gate B12."],
    ["  recalled 2, stored 2"]
  ]);
});
