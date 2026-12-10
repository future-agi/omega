// Pins the lines the "Check that it works" output block of "Wait for a reply" shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./wait-for-a-reply-check.ts";
import { QUESTION, RESOLUTION } from "./replies.ts";

test("the check prints the question, the resolution, the refused repeat and the store", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [`waiting: ask the customer "${QUESTION}"`],
    [`succeeded: ${RESOLUTION}`],
    ["second delivery: Workflow run <run id> is not waiting."],
    ["store: 1 run, continued by customer-email"]
  ]);
});
