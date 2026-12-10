// Tests for the fallback how-to: each step on its own, then the router against recorded replies in
// the OpenAI Responses and Anthropic Messages wire formats.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent, type ModelProvider } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorReply, withReplay } from "@omega/core/testing";
import { ANSWER, backupAnswers, openaiFailure } from "./check.ts";
import { cheapestFirst, main, primaryOnly, report, selfHostedBackup, supportModel, supportRoutes } from "./fallback.ts";

const anthropicOverloaded: ReplayExchange = {
  request: { method: "POST", url: "https://api.anthropic.com/v1/messages" },
  response: { status: 529, json: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } }
};

/** OpenAI's reply when the account has no credit left: a 429 that the primary's check refuses to resend. */
const quotaSpent: ReplayExchange = {
  request: { method: "POST", url: "https://api.openai.com/v1/responses" },
  response: {
    status: 429,
    json: { error: { message: "You exceeded your current quota.", type: "insufficient_quota", code: "insufficient_quota" } }
  }
};

/** Run the support agent on `router`, and return what `report` printed. */
async function runOn(router: ModelProvider, lines: string[]) {
  const trace = new InMemoryTraceSink();
  const support = { name: "Support", instructions: "Answer in one sentence.", model: router.id };
  const result = await runAgent(support, "How do I reset my password?", { providers: [router], trace });
  const log = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    report(trace);
  } finally {
    console.log = log;
  }
  return result;
}

test("step 1: the routes keep their vendor ids, the primary first", () => {
  assert.deepEqual(supportRoutes().map((route) => route.id), [MODELS.openai, MODELS.anthropic]);
});

test("step 2: the router is one provider with its own id", () => {
  const router = supportModel();
  assert.equal(router.id, "support-model");
  assert.equal(typeof router.generate, "function");
});

test("check that it works: OpenAI fails with 503, Anthropic answers the same question", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [openaiFailure(503), backupAnswers] }, main);
  assert.equal(result.result.content, ANSWER);
  assert.deepEqual(requests.map((request) => request.view.wire), ["responses", "anthropic-messages"]);
  // The backup is shown the same question and instructions as the primary.
  assert.equal(requests[1]!.view.system, requests[0]!.view.system);
  assert.deepEqual(requests[1]!.view.messages, requests[0]!.view.messages);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `answer: ${ANSWER}`,
    "answered by: anthropic:claude-sonnet-4-6 (route 2 of 2)",
    'fell back from: openai:gpt-4o-mini: Model provider openai:gpt-4o-mini failed: 503 {"error":{"message":"Service unavailable."}}'
  ]);
});

test("the primary answers when it can: route 1, and Anthropic is never called", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const openaiAnswers = replyExchange(MODELS.openai, { text: ANSWER });
  const { requests } = await withReplay({ exchanges: [openaiAnswers] }, main);
  assert.equal(requests.length, 1);
  assert.equal(log.mock.calls[1]!.arguments[0], "answered by: openai:gpt-4o-mini (route 1 of 2)");
});

test("a 429 is retried on the primary before the router falls back", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = [openaiFailure(429), openaiFailure(429), openaiFailure(429), openaiFailure(429), backupAnswers];
  const { result, requests } = await withReplay({ exchanges }, main);
  assert.equal(result.result.content, ANSWER);
  assert.equal(requests.filter((request) => request.view.wire === "responses").length, 4, "maxRetries 3 by default");
});

test("a spent quota (429 insufficient_quota) is not retried: the router falls back after one OpenAI request", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [quotaSpent, backupAnswers] }, main);
  assert.equal(result.result.content, ANSWER);
  assert.deepEqual(requests.map((request) => request.view.wire), ["responses", "anthropic-messages"]);
});

test("when every route fails, the run throws and names each failure", async (t) => {
  t.mock.method(console, "log", () => {});
  await assert.rejects(
    withReplay({ exchanges: [openaiFailure(503), anthropicOverloaded] }, main),
    /^Error: Model router support-model exhausted 2 route\(s\): openai:gpt-4o-mini: Model provider openai:gpt-4o-mini failed: 503 .*; anthropic:claude-sonnet-4-6: Model provider anthropic:claude-sonnet-4-6 failed: 529 /
  );
});

test("variation: a self-hosted OpenAI-compatible backup answers after OpenAI fails", async () => {
  const selfHosted: ReplayExchange = {
    request: { method: "POST", url: "https://llm.internal.example/v1/chat/completions" },
    response: vendorReply(MODELS.groq, { text: ANSWER })
  };
  const { result, requests } = await withReplay({ exchanges: [openaiFailure(503), selfHosted] }, () => {
    const router = selfHostedBackup();
    const support = { name: "Support", instructions: "Answer in one sentence.", model: router.id };
    return runAgent(support, "How do I reset my password?", { providers: [router] });
  });
  assert.equal(result.content, ANSWER);
  assert.equal(requests[1]!.body.model, "qwen2.5-7b-instruct");
});

test("variation: with fallbackOnError false, the first failure ends the call and Anthropic is never called", async () => {
  // One exchange only: a request to Anthropic would fail the replay with a different error.
  const lines: string[] = [];
  await assert.rejects(withReplay({ exchanges: [openaiFailure(503)] }, () => runOn(primaryOnly(), lines)), {
    message:
      'Model router support-model failed through openai:gpt-4o-mini: Model provider openai:gpt-4o-mini failed: 503 {"error":{"message":"Service unavailable."}}.'
  });
  assert.deepEqual(lines, []);
});

test("variation: prefer-low-cost tries the route with the lower cost first, whatever the list order", async () => {
  const lines: string[] = [];
  const { result, requests } = await withReplay({ exchanges: [backupAnswers] }, () => runOn(cheapestFirst(), lines));
  assert.equal(result.content, ANSWER);
  assert.deepEqual(requests.map((request) => request.view.wire), ["anthropic-messages"]);
  assert.deepEqual(lines, ["answered by: anthropic:claude-sonnet-4-6 (route 1 of 2)"]);
});
