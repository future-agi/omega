// "Read the result": the fields of a RunOutput after the smallest example's two model calls, and the
// output script behind the page's output block.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./read-result-output.ts";
import { main } from "./read-result.ts";
import { SMALLEST_REPLIES } from "./replies.ts";

const PRINTED = [
  "content: Order A-1042 has shipped and should arrive on 2 October.",
  'tool lookup_order ok=true: {"orderId":"A-1042","status":"shipped","eta":"2 October"}',
  "messages: system, user, assistant, tool, assistant",
  'usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120}',
  "learningItems: Tool lookup_order succeeded for arguments linked to call call_01.",
  "agentId: order-support"
];

test("a RunOutput holds the answer, every tool result, the transcript, usage and ids", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: SMALLEST_REPLIES }, main);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), PRINTED);
  assert.equal(requests.length, 2);
  assert.match(result.id, /\S/, "every run has an id");
  assert.match(result.sessionId, /\S/, "a new session id when none is given");
  assert.match(result.traceId, /\S/);
  assert.deepEqual(result.learningItems.map((item) => item.status), ["candidate"]);
  assert.deepEqual(result.memoriesWritten, [], "no memory policy, so nothing is written");
  assert.equal(result.memoriesRecalled, undefined, "absent when nothing was recalled");
  assert.equal(result.handoff, undefined);
  assert.equal(result.contextRot, undefined);
  assert.equal(result.decline, undefined);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), PRINTED);
});
