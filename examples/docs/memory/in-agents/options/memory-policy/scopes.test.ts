// scopes decides what recall may search: the user-scoped fact reaches only the agent that lists
// "user", an empty list recalls nothing, and every automatic write is session-scoped regardless.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./scopes.ts";

test("only the listed scopes are recalled; writes stay in the session scope", async () => {
  const emptyRecall = "Answer in one sentence.\n\nMemory context:\nIf the question requires a remembered fact missing from the conversation, reply exactly: not in memory";
  const exchanges = [
    answer("01", "I have no seat preference noted.", { system: emptyRecall }),
    answer("02", "You like aisle seats."),
    answer("03", "I have no seat preference noted.", { system: "Answer in one sentence." })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.sessionOnly.memoriesRecalled, undefined);
  assert.deepEqual(result.withUser.memoriesRecalled?.map((r) => r.content), ["Ada prefers aisle seats."]);
  assert.match(requests[1]!.view.system, /\[user\] recorded-at=\S+ Ada prefers aisle seats\./);
  assert.equal(result.none.memoriesRecalled, undefined);
  for (const run of [result.sessionOnly, result.withUser, result.none]) {
    assert.deepEqual(run.memoriesWritten.map((r) => r.scope), ["session"]);
  }
});
