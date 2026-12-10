// The smallest example's effect: the second run of the session recalls the first turn into its
// system prompt, with no history passed, and every automatic write is a session-scoped record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { FIRST_ANSWER, INSTRUCTIONS, SECOND_ANSWER, TRIP } from "./replies.ts";
import { main } from "./trip-assistant.ts";

test("the second run of the session recalls the first turn from memory", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: TRIP }, main);
  const [first, second] = result.results;

  // No history: each request carries only its own input.
  assert.deepEqual(requests.map((r) => r.view.messages.map((m) => m.text)), [
    ["My flight to Lisbon leaves at 07:40 from gate B12."],
    ["When does my flight leave?"]
  ]);
  // The first request has no memory context; the second has both records of the first turn.
  assert.equal(requests[0]!.view.system, INSTRUCTIONS);
  assert.ok(requests[1]!.view.system.startsWith(`${INSTRUCTIONS}\n\nMemory context:\n`));
  assert.match(requests[1]!.view.system, /\[session\] t=\S+ said-at=\S+ My flight to Lisbon leaves at 07:40 from gate B12\./);
  assert.equal(first!.memoriesRecalled, undefined);
  assert.deepEqual(second!.memoriesRecalled?.map((r) => r.content).sort(), [
    "My flight to Lisbon leaves at 07:40 from gate B12.",
    FIRST_ANSWER
  ]);
  assert.equal(second!.content, SECOND_ANSWER);
  // Two runs, two writes each, all session-scoped, owned by the run's user and agent.
  assert.equal(result.stored.length, 4);
  for (const record of result.stored) {
    assert.equal(record.scope, "session");
    assert.equal(record.sessionId, "trip-1");
    assert.equal(record.ownerId, "ada");
    assert.equal(record.agentId, "trip-assistant");
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "user: My flight to Lisbon leaves at 07:40 from gate B12.",
    `assistant: ${FIRST_ANSWER}`,
    "  recalled 0, stored 2",
    "user: When does my flight leave?",
    `assistant: ${SECOND_ANSWER}`,
    "  recalled 2, stored 2"
  ]);
});
