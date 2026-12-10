// The smallest example: the second request carries the first turn only because the example passes
// it as `history`, and both runs carry the session's id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./conversation.ts";
import { CONVERSATION, FIRST_ANSWER, SECOND_ANSWER } from "./replies.ts";

test("history carries the first turn into the second request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: CONVERSATION }, main);

  assert.equal(result.sessionId, "trip-1");
  assert.deepEqual(
    requests[0]!.view.messages.map((m) => `${m.role}: ${m.text}`),
    ["user: My flight to Lisbon leaves at 07:40."]
  );
  assert.deepEqual(requests[1]!.view.messages.map((m) => `${m.role}: ${m.text}`), [
    "user: My flight to Lisbon leaves at 07:40.",
    `assistant: ${FIRST_ANSWER}`,
    "user: When does my flight leave?"
  ]);
  // The system message is filtered out of history, so the instructions are sent once, not twice.
  assert.equal(requests[1]!.view.system, "Answer in one sentence.");
  assert.equal(result.history.length, 4);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "user: My flight to Lisbon leaves at 07:40.",
    `assistant: ${FIRST_ANSWER}`,
    "user: When does my flight leave?",
    `assistant: ${SECOND_ANSWER}`,
    "session trip-1 carries 4 messages"
  ]);
});
