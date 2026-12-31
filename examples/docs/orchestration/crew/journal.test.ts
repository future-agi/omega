// Without executionId a journal app refuses the kickoff before any model call; the same executionId
// replays the refund tool's recorded result, so the tool runs once across two kickoffs; a new id runs it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./journal.ts";

test("executionId keys the crew's journal steps", async () => {
  const call = replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "refund", arguments: {} }] });
  const done = replyExchange(MODELS.openai, { text: "Order A-17 is refunded.", id: "02" });
  const { result, requests } = await withReplay({ exchanges: [call, done, call, done, call, done] }, main);
  assert.deepEqual(result, {
    missing: 'Crew task "refund" attempt 0: A journal-enabled app requires executionId on kickoff. Inside a tool, pass the context the tool received instead: kickoff(inputs, { within: context }).',
    first: "Order A-17 is refunded.",
    restart: "Order A-17 is refunded.",
    afterRestart: 1,
    refunds: 2
  });
  assert.equal(requests.length, 6);
  // The restart's model turn sees the recorded result of the first run; the new kickoff runs the tool.
  assert.deepEqual(requests[3]!.view.toolResults.map((r) => r.output), ['"refund 1"']);
  assert.deepEqual(requests[5]!.view.toolResults.map((r) => r.output), ['"refund 2"']);
});
