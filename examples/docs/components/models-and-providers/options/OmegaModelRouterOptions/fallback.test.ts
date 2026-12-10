// The error text for each ending, with OpenAI failing first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { failure } from "../../recorded-failures.ts";
import { main } from "./fallback.ts";

const anthropic500 = failure(500, "https://api.anthropic.com/v1/messages");

test("fallbackOnError: true answers from the second route", async () => {
  const answer = replyExchange(MODELS.anthropic, { text: "Lisbon." });
  const { result } = await withReplay({ exchanges: [failure(500), answer] }, () => main(true));
  assert.equal(result.content, "Lisbon.");
});

test("fallbackOnError: false stops at the first failure and names the route", async () => {
  await assert.rejects(withReplay({ exchanges: [failure(500)] }, () => main(false)), {
    message: 'Model router support-model failed through openai:gpt-4o-mini: Model provider openai:gpt-4o-mini failed: 500 {"error":{"message":"Server error"}}.'
  });
});

test("every route failing ends in one error that lists each failure", async () => {
  await assert.rejects(withReplay({ exchanges: [failure(500), anthropic500] }, () => main(true)), (error: Error) => {
    assert.match(error.message, /^Model router support-model exhausted 2 route\(s\): openai:gpt-4o-mini: .*failed: 500 .*; anthropic:claude-sonnet-4-6: .*failed: 500 /);
    return true;
  });
});
