// The model calls search_memory; the tool returns only the signed-in user's record, never another
// user's; the agent has no memory policy, so nothing is recalled into the system prompt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { answer, MODEL } from "./replies.ts";
import { main } from "./search-tool.ts";

test("the search tool returns only the caller's memory", async () => {
  const call = { id: "call_01", name: "search_memory", arguments: { query: "seats prefers" } };
  const exchanges = [
    replyExchange(MODEL, { id: "01", toolCalls: [call] }, { tools: ["search_memory"] }),
    answer("02", "You prefer aisle seats.", { toolResultIncludes: ["Ada prefers aisle seats."] })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.toolResults.map((r) => r.content), [
    { ok: true, facts: ["Ada prefers aisle seats."] }
  ]);
  assert.doesNotMatch(JSON.stringify(result.toolResults), /Bob/);
  assert.doesNotMatch(requests[0]!.view.system, /Memory context/, "no automatic recall");
  assert.equal(result.memoriesRecalled?.length ?? 0, 0);
});
