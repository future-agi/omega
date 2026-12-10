// An over-long request: every history message is sent, the vendor answers 400, and the run rejects
// with the provider's error. Nothing is trimmed and nothing is retried.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./too-long.ts";

const REFUSAL = {
  error: {
    message: "This model's maximum context length is 128000 tokens.",
    type: "invalid_request_error",
    param: "input",
    code: "context_length_exceeded"
  }
};

test("the run rejects with the vendor's error, after one request that carried all history", async () => {
  const exchanges = [{
    request: { url: "https://api.openai.com/v1/responses" },
    response: { status: 400, json: REFUSAL }
  }];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(requests.length, 1, "one request, no retry");
  assert.equal(requests[0]!.view.messages.length, 2001, "all 2000 history messages, then the input");
  assert.equal(
    result,
    `Model provider openai:gpt-4o-mini failed: 400 ${JSON.stringify(REFUSAL)}`
  );
});
