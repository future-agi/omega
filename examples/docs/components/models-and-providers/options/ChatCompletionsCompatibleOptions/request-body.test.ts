// Each option's effect on the request body.
import assert from "node:assert/strict";
import { test } from "node:test";
import { vendorReply, withReplay } from "@omega/core/testing";
import { modelRequest } from "../../model-request.ts";
import { gateway, main } from "./request-body.ts";

const URL = "https://llm.internal.example/v1/chat/completions";
const reply = vendorReply("groq:openai/gpt-oss-120b", { text: "Lisbon." });

test("streamOptions: null drops stream_options; reasoningEffort and extraBody are sent as given", async () => {
  const { requests } = await withReplay({
    exchanges: [
      { request: { url: URL, expect: { stream: true } }, response: reply },
      { request: { url: URL, expect: { body: { reasoning_effort: "medium", extra_body: { priority: "batch" } } } }, response: reply }
    ]
  }, main);
  assert.equal("stream_options" in requests[0]!.body, false);
  assert.deepEqual(requests[1]!.body.stream_options, { include_usage: true }, "the default asks for usage on streams");
});

test('a request with reasoningEffort: "" sends no reasoning_effort and merges requestThinkingDisableExtraBody', async () => {
  const exchange = { request: { url: URL }, response: vendorReply("groq:openai/gpt-oss-120b", { text: "Lisbon." }) };
  const { requests } = await withReplay({ exchanges: [exchange, exchange] }, async () => {
    const provider = gateway();
    await provider.generate(modelRequest("Capital of Portugal?", { reasoningEffort: "" }));
    await provider.generate(modelRequest("Capital of Portugal?", { reasoningEffort: "high" }));
  });
  assert.equal("reasoning_effort" in requests[0]!.body, false);
  assert.deepEqual(requests[0]!.body.extra_body, { priority: "batch", thinking: "off" });
  assert.equal(requests[1]!.body.reasoning_effort, "high", "a request's own effort beats the option");
  assert.deepEqual(requests[1]!.body.extra_body, { priority: "batch" });
});
