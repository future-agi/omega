// Tests for the retry how-to: each step on its own, then the whole task against recorded OpenAI
// replies. The waits are the wrapper's real backoff (500 ms, then 1000 ms, then 2000 ms; the slower
// schedule's 1, 2 and 3 seconds).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ModelProviderHttpError, createProviderFromModel, createRetryingModelProvider, runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { ANSWER, rateLimited } from "./check.ts";
import { isRateLimited, main, retryingApp, withRetry, withSlowerRetry } from "./retry.ts";

const serverError = {
  request: { method: "POST", url: "https://api.openai.com/v1/responses" },
  response: { status: 500, json: { error: { message: "The server had an error." } } }
};

/** OpenAI's reply when the account has no credit left: also a 429, but waiting does not help. */
const quotaSpent = {
  request: { method: "POST", url: "https://api.openai.com/v1/responses" },
  response: {
    status: 429,
    json: {
      error: {
        message: "You exceeded your current quota, please check your plan and billing details.",
        type: "insufficient_quota",
        param: null,
        code: "insufficient_quota"
      }
    }
  }
};

const helper = { name: "Helper", instructions: "Answer in one sentence.", model: MODELS.openai };

/** What a built-in provider throws for an HTTP failure: the status in a field, and in the message with the body. */
const httpError = (status: number, body: string) => new ModelProviderHttpError(`Model provider openai:gpt-6-luna failed: ${status} ${body}`, status);

test("step 1: only an HTTP 429 from a provider counts as safe to send again, and not a spent quota", () => {
  assert.equal(isRateLimited(httpError(429, '{"error":{}}')), true);
  assert.equal(isRateLimited(httpError(500, '{"error":{}}')), false);
  assert.equal(isRateLimited(httpError(429, '{"error":{"code":"insufficient_quota"}}')), false);
  // The status is read from the error's fields: neither a message that names 429 nor a timeout of 429 ms is a 429.
  assert.equal(isRateLimited(new Error('Model provider openai:gpt-6-luna failed: 429 {"error":{}}')), false);
  const timeout = new DOMException("The operation was aborted due to timeout: the model call received nothing for 429 ms (timeoutMs, the idle limit).", "TimeoutError");
  assert.equal(isRateLimited(timeout), false);
  assert.equal(isRateLimited("not an error"), false);
});

test("step 1: a spent quota is thrown on the first request, with no retry", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [quotaSpent] }, () =>
    main().catch((error: unknown) => error)
  );
  assert.match(String(result), /^Error: Model provider openai:gpt-6-luna failed: 429 .*insufficient_quota/);
  assert.equal(requests.length, 1);
  assert.equal(log.mock.calls.length, 0, "no retry line");
});

test("step 2, annotation 2: without isAdditionalReplaySafe, a built-in provider's 429 is not retried", async () => {
  const bare = (model: string) => createRetryingModelProvider(createProviderFromModel(model), { maxRetries: 3 });
  const { result, requests } = await withReplay({ exchanges: [rateLimited()] }, () =>
    runAgent(helper, "What is the capital of Portugal?", { providerFromModel: bare }).catch((error: unknown) => error)
  );
  assert.match(String(result), /^Error: Model provider openai:gpt-6-luna failed: 429 /);
  assert.equal(requests.length, 1, "one request: the 429 is transient but not marked safe to send again");
});

test("step 2: the wrapper keeps the provider's id, so the agent's model string still names it", () => {
  assert.equal(withRetry(MODELS.openai).id, MODELS.openai);
  assert.equal(withRetry(MODELS.anthropic).id, MODELS.anthropic);
});

test("check that it works: 429, 429, then an answer; two retries with doubling waits", async (t) => {
  t.mock.method(Math, "random", () => 1);
  const log = t.mock.method(console, "log", () => {});
  const answer = replyExchange(MODELS.openai, { text: ANSWER }, { userIncludes: ["capital of Portugal"] });
  const { result, requests } = await withReplay({ exchanges: [rateLimited(), rateLimited(), answer] }, main);
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 3, "the first request and two retries");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["retry 1 in 500 ms", "retry 2 in 1000 ms", ANSWER]);
});

test("maxRetries: 3 sends at most four requests, then the last 429 is thrown", async (t) => {
  t.mock.method(Math, "random", () => 1);
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [rateLimited(), rateLimited(), rateLimited(), rateLimited()];
  await assert.rejects(withReplay({ exchanges }, main), /^Error: Model provider openai:gpt-6-luna failed: 429 /);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "retry 1 in 500 ms",
    "retry 2 in 1000 ms",
    "retry 3 in 2000 ms"
  ]);
});

test("a 500 is transient but not in the safe list, so it is thrown on the first request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await assert.rejects(withReplay({ exchanges: [serverError] }, main), /failed: 500 /);
  assert.equal(log.mock.calls.length, 0, "no retry");
});

test("variation: an app built with createOmega retries through the same wrapper", async (t) => {
  t.mock.method(console, "log", () => {});
  const answer = replyExchange(MODELS.openai, { text: ANSWER });
  const { result, requests } = await withReplay({ exchanges: [rateLimited(), answer] }, () =>
    retryingApp().run("What is the capital of Portugal?"));
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 2);
});

test("variation: baseDelayMs 1000 and maxDelayMs 3000 wait 1, 2, then 3 seconds, with no jitter", async (t) => {
  t.mock.method(Math, "random", () => 1);
  const log = t.mock.method(console, "log", () => {});
  const answer = replyExchange(MODELS.openai, { text: ANSWER });
  const started = Date.now();
  const { result, requests } = await withReplay(
    { exchanges: [rateLimited(), rateLimited(), rateLimited(), answer] },
    () => runAgent(helper, "What is the capital of Portugal?", { providerFromModel: withSlowerRetry })
  );
  const waited = Date.now() - started;
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 4);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "retry 1 in 1000 ms",
    "retry 1 sent",
    "retry 2 in 2000 ms",
    "retry 2 sent",
    "retry 3 in 3000 ms",
    "retry 3 sent"
  ]);
  assert.ok(waited >= 5_900 && waited < 20_000, `waited ${waited} ms for 1 + 2 + 3 seconds`);
});
