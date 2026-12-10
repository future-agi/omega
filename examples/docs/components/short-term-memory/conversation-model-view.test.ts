// Pins the lines the page's "What the model sees" block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./conversation-model-view.ts";

test("the second request carries the first turn between the system prompt and the new question", async () => {
  assert.deepEqual(await main(), [
    "request 1: gpt-4o-mini",
    "system: Answer in one sentence.",
    "tools: (none)",
    "user: My flight to Lisbon leaves at 07:40.",
    "",
    "request 2: gpt-4o-mini",
    "system: Answer in one sentence.",
    "tools: (none)",
    "user: My flight to Lisbon leaves at 07:40.",
    "assistant: Noted: your flight to Lisbon leaves at 07:40.",
    "user: When does my flight leave?"
  ]);
});
