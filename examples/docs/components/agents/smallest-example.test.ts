// The agents page's smallest example, its output script and its "What the model sees" script, run
// against recorded OpenAI replies with no key and no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { installReplayFetch, withReplay } from "@omega/core/testing";
import { describeRequests, SMALLEST_REPLIES } from "./replies.ts";
import { main as modelView } from "./smallest-example-model-view.ts";
import { main as output } from "./smallest-example-output.ts";
import { main } from "./smallest-example.ts";

const ANSWER = "Order A-1042 has shipped and should arrive on 2 October.";
const SCHEMA = '{"type":"object","properties":{"orderId":{"type":"string"}},"required":["orderId"],"additionalProperties":false}';

test("the agent calls lookup_order, the tool runs, and the model answers from its result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: SMALLEST_REPLIES }, main);

  assert.equal(result.content, ANSWER);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[ANSWER]]);
  assert.equal(result.agentId, "order-support", "agent() derives the id from the name");
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [["lookup_order", true]]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses");
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120 });
});

test("the output script prints the example's answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[ANSWER]]);
});

test("the model sees the instructions, the expanded tool schema, the question, then the tool result", async () => {
  assert.deepEqual(await modelView(), [
    "request 1: gpt-4o-mini",
    "system: Answer questions about orders. Call lookup_order before you answer.",
    `tool lookup_order: Look up an order by its id. ${SCHEMA}`,
    "user: Where is order A-1042?",
    "",
    "request 2: gpt-4o-mini",
    "system: Answer questions about orders. Call lookup_order before you answer.",
    `tool lookup_order: Look up an order by its id. ${SCHEMA}`,
    "user: Where is order A-1042?",
    'tool result call_01: {"orderId":"A-1042","status":"shipped","eta":"2 October"}'
  ]);
  assert.equal(typeof describeRequests, "function");
});

test("a vendor error fails the run at once: the agent loop does not retry it", async () => {
  const replay = installReplayFetch({
    exchanges: [
      {
        request: { url: "https://api.openai.com/v1/responses" },
        response: { status: 500, json: { error: { message: "upstream failure", type: "server_error" } } }
      }
    ]
  });
  try {
    await assert.rejects(main(), /^Error: Model provider openai:gpt-4o-mini failed: 500 /);
    assert.equal(replay.requests.length, 1);
  } finally {
    replay.restore();
  }
});
