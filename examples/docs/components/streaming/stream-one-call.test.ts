// Pins the event summaries: started, two deltas, completed. The trace-safe JSON form keeps a text's
// length, not the text; the collected response joins the deltas.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./stream-one-call-output.ts";
import { main as streamOneCall } from "./stream-one-call.ts";

test("the summaries and the collected content", async () => {
  assert.deepEqual(await main(), [
    "streams natively: true",
    '{"kind":"model.stream.started"}',
    '{"kind":"model.stream.delta","content":{"type":"text","length":21}}',
    '{"kind":"model.stream.delta","content":{"type":"text","length":13}}',
    '{"kind":"model.stream.completed","response":{"content":{"type":"text","length":34},"hasToolCalls":false,"hasHandoff":false,"learningSignals":0,"hasRaw":true}}',
    "content: Lisbon is the capital of Portugal."
  ]);
});

test("the collected response carries the joined text and the usage", async () => {
  const reply = replyExchange(MODELS.openai, { text: "Lisbon is the capital of Portugal." });
  const { result, requests } = await withReplay({ exchanges: [reply] }, () => streamOneCall(() => {}));
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.deepEqual(result.usage, { inputTokens: 50, outputTokens: 10, totalTokens: 60 });
  assert.equal(requests[0]!.body.stream, true);
  assert.equal(requests[0]!.body.instructions, "Answer in one sentence.");
});
