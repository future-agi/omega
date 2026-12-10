// A 429 is sent again; a 500 is not, so the router moves on to the next vendor with the same request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { CAPITAL, failure } from "./replies.ts";
import { main } from "./retry-and-fallback.ts";

test("429 is retried on OpenAI; the 500 that follows falls back to Anthropic", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const answer = replyExchange(MODELS.anthropic, { text: CAPITAL }, { system: "Answer in one sentence." });
  const { result, requests } = await withReplay({ exchanges: [failure(429), failure(500), answer] }, main);
  assert.equal(result.content, CAPITAL);
  assert.deepEqual(requests.map((request) => request.view.wire), ["responses", "responses", "anthropic-messages"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[CAPITAL]]);
});

test("a first answer from OpenAI needs neither the retry nor the fallback", async (t) => {
  t.mock.method(console, "log", () => {});
  const answer = replyExchange(MODELS.openai, { text: CAPITAL });
  const { requests } = await withReplay({ exchanges: [answer] }, main);
  assert.equal(requests.length, 1);
});
