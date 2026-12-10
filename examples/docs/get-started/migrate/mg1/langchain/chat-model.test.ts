// A chat model called directly, ported: each run of an agent with no tools is one request that
// offers the model no tools, the batch keeps its input order, and usage is read from the result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./chat-model.ts";
import { main as output } from "./chat-model-output.ts";
import { AIRPLANES, CHAT, FEATHERS, PARROTS } from "./replies.ts";

test("each run is one request with the system prompt and no tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: CHAT }, main);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.view.system, "You are a helpful assistant.");
    assert.deepEqual(request.view.tools, []);
    assert.deepEqual(request.view.messages.filter((message) => message.role === "user").length, 1);
  }
});

test("the batch answers come back in the order of their inputs", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: CHAT }, main);
  assert.equal(result.single.content, PARROTS);
  assert.deepEqual(result.batch.map((run) => run.content), [FEATHERS, AIRPLANES]);
});

test("usage_metadata becomes result.usage", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: CHAT }, main);
  assert.equal(result.single.usage?.inputTokens, 24);
  assert.equal(result.single.usage?.outputTokens, 13);
  assert.equal(result.single.usage?.totalTokens, 37);
});

test("the output script prints the three answers and the usage", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [PARROTS],
    [FEATHERS],
    [AIRPLANES],
    ["usage: 24 in, 13 out, 37 total"]
  ]);
});
