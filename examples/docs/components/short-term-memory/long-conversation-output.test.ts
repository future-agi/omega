// Pins the lines the "Long conversations" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./long-conversation-output.ts";

test("the output script prints each answer and the compaction", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "assistant: Noted: your flight to Lisbon leaves at 07:40.",
    "assistant: Noted: three nights at the Alfama hotel.",
    "compacted 4 messages (58 tokens) into 3",
    "assistant: Your flight leaves at 07:40, and you are staying at the Alfama hotel."
  ]);
});
