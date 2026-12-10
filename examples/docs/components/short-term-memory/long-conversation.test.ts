// Compaction between runs: the third turn's request carries a summary of the first turn and the
// second turn verbatim, and the summary message is marked pinned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ORGANIZED_COMPACTION_SUMMARY_HEADER } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { compact, main } from "./long-conversation.ts";
import { FINAL_ANSWER, LONG_CONVERSATION, SUMMARY } from "./replies.ts";

test("older turns are folded into one summary once history passes the budget", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: LONG_CONVERSATION }, main);

  assert.equal(requests.length, 4, "two turns, the summarizer run, the third turn");
  assert.deepEqual(requests[1]!.view.messages.length, 3, "turn 2 still carries turn 1 verbatim");
  const third = requests[3]!.view.messages;
  assert.equal(third.length, 4);
  assert.equal(third[0]!.role, "user");
  assert.equal(third[0]!.text, `${ORGANIZED_COMPACTION_SUMMARY_HEADER}\n\n${SUMMARY}`);
  assert.deepEqual(third.slice(1).map((m) => m.text), [
    "I booked the Alfama hotel for three nights.",
    "Noted: three nights at the Alfama hotel.",
    "When does my flight leave, and where am I staying?"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "assistant: Noted: your flight to Lisbon leaves at 07:40.",
    "assistant: Noted: three nights at the Alfama hotel.",
    "compacted 4 messages (58 tokens) into 3",
    `assistant: ${FINAL_ANSWER}`
  ]);
  // The history the loop ends with starts with the pinned summary message.
  assert.equal(result[0]!.metadata?.omegaContextPinned, true);
});

test("under the budget, compact returns the history unchanged and calls no summarizer", async () => {
  const history = [{ role: "user" as const, content: "Hi." }];
  let calls = 0;
  const same = await compact(history, async () => {
    calls += 1;
    return "unused";
  });
  assert.equal(same, history);
  assert.equal(calls, 0);
});
