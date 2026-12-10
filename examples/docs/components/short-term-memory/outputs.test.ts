// Pins the lines the Short-term memory page's new output blocks show, one test per script.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as sessionMemory } from "./session-memory-output.ts";
import { main as storedHistory } from "./stored-history-output.ts";
import { main as tooLong } from "./too-long-output.ts";

test("stored-history-output.ts", async () => {
  assert.deepEqual(await storedHistory(), [
    "first  (thread-9): TP123 leaves at 07:40.",
    "second (thread-9): You asked about TP123.",
    "stored: user, assistant(look_up_flight), tool, assistant, user, assistant"
  ]);
});

test("session-memory-output.ts", async () => {
  assert.deepEqual(await sessionMemory(), [
    "trip-3 run 1: Noted: your flight to Lisbon leaves at 07:40.",
    "trip-3 run 2: Your flight leaves at 07:40.",
    "  recalled: My flight to Lisbon leaves at 07:40.",
    "  recalled: Noted: your flight to Lisbon leaves at 07:40.",
    "new session: I have no flight noted.",
    "stored: 6 records, scope session"
  ]);
});

test("too-long-output.ts", async () => {
  const [sent, error] = await tooLong();
  assert.equal(sent, "requests: 1, messages in it: 2001");
  assert.match(error!, /^error: Model provider openai:gpt-4o-mini failed: 400 .*context_length_exceeded/);
});
