// The chat-model chain: each call is one request with the system prompt and no tools, and the batch
// keeps the order of its inputs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./chain.ts";
import { AIRPLANES, CHAT, FEATHERS, PARROTS } from "./replies.ts";

test("each call is one request with the system prompt and no tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: CHAT }, main);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.view.system, "You are a helpful assistant.");
    assert.deepEqual(request.view.tools, []);
    assert.equal(request.view.messages.filter((message) => message.role === "user").length, 1);
  }
});

test("the parser returns text and the batch keeps the order of its inputs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: CHAT }, main);
  assert.equal(result.single, PARROTS);
  assert.deepEqual(result.batch, [FEATHERS, AIRPLANES]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[PARROTS], [FEATHERS], [AIRPLANES]]);
});
