// Tests for the cap-spend how-to: what reaches OpenAI under each cap, what the run reports, and what
// is refused, against recorded OpenAI replies (50 input and 10 output tokens per reply).
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError, runAgent } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { ANSWER, orderTurns } from "./check.ts";
import { ask, main, tokenCapped, warnOnly } from "./cap-spend.ts";

test("step 2: under a cap the run answers, and usage carries the cost at your price", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: orderTurns() }, () => ask("Where is order A-1042?", 0.01));
  assert.equal(result.content, ANSWER);
  // Two calls of 50 input and 10 output tokens at $5 and $20 per million: 2 × (0.00025 + 0.0002).
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.0009 });
  // The budget also caps each answer: every request carries an output limit the rest of the cent can pay for.
  const caps = requests.map((request) => request.body.max_output_tokens as number);
  assert.equal(caps.length, 2);
  assert.ok(caps.every((cap) => Number.isInteger(cap) && cap > 0 && cap < 1024), `caps ${caps}`);
  assert.ok(caps[1]! < caps[0]!, "the second call has less money left");
});

test("step 2, annotation 1: with money to spare, each call is capped at reserveOutputTokens, 1,024 by default", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: orderTurns() }, () => ask("Where is order A-1042?", 1));
  assert.deepEqual(requests.map((request) => request.body.max_output_tokens), [1024, 1024]);
});

test("step 3: a cap the next call could pass refuses that call before it is sent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: orderTurns().slice(0, 1) }, () => main(0.003));
  assert.ok(result instanceof OmegaSpendBudgetExceededError);
  assert.equal(result.dimension, "usd");
  assert.equal(result.limit, 0.003);
  assert.ok(result.projected > 0.003, "projected is the spend so far plus the refused call's smallest worst case");
  assert.equal(requests.length, 1, "the tool turn went out; the answer turn never did");
  assert.match(String(log.mock.calls[0]!.arguments[0]), /^refused \(usd\): No output token fits the remaining USD budget \$0\.003000 /);
});

test("a cap below the first call's worst case refuses the run before any request", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, () => main(0.001));
  assert.ok(result instanceof OmegaSpendBudgetExceededError);
  assert.equal(requests.length, 0);
});

test("other errors are not swallowed: the catch rethrows anything but a budget refusal", async (t) => {
  t.mock.method(console, "log", () => {});
  const unauthorized = {
    request: { method: "POST", url: "https://api.openai.com/v1/responses" },
    response: { status: 500, json: { error: { message: "The server had an error." } } }
  };
  await assert.rejects(withReplay({ exchanges: [unauthorized] }, () => main(0.01)), /failed: 500 /);
});

test("with no price for the model, a USD cap refuses the first call and names the missing entry", async () => {
  const agentOptions = { name: "Helper", instructions: "Answer.", model: "openai:gpt-4o-mini" };
  const { result } = await withReplay({ exchanges: [] }, () =>
    runAgent(agentOptions, "Hi", { spendBudget: { maxRunUsd: 0.05, priceTable: {} } }).catch((error: unknown) => error));
  assert.ok(result instanceof OmegaSpendBudgetExceededError);
  assert.equal(result.dimension, "usd");
  assert.match(result.message, /^Paid model provider openai:gpt-4o-mini has no valid positive price-table entry/);
});

test("variation: a token cap works the same way, and runs without requiring a price table", async () => {
  const { result, requests } = await withReplay({ exchanges: orderTurns() }, () => tokenCapped(1500));
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 2);
  // 800 tokens pay for the tool turn but not for the answer turn, which is refused unsent.
  const { result: refused, requests: sent } = await withReplay({ exchanges: orderTurns().slice(0, 1) }, () =>
    tokenCapped(800).catch((error: unknown) => error));
  assert.ok(refused instanceof OmegaSpendBudgetExceededError);
  assert.equal(refused.dimension, "tokens");
  assert.equal(sent.length, 1);
  const agentOptions = { name: "Helper", instructions: "Answer.", model: "openai:gpt-4o-mini" };
  const { result: tokensOnly, requests: tokenRequests } = await withReplay(
    { exchanges: [replyExchange("openai:gpt-4o-mini", { text: "Hello." })] },
    () => runAgent(agentOptions, "Hi", { spendBudget: { maxRunTokens: 5000 } })
  );
  assert.equal(tokensOnly.content, "Hello.");
  assert.equal(tokenRequests.length, 1);
});

test("variation: in warn mode, a call over the cap is sent anyway and the trace records a warning", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  // The same 0.3-cent cap that refuses the answer turn in block mode.
  const { result, requests } = await withReplay({ exchanges: orderTurns() }, () => warnOnly(0.003));
  assert.equal(result.result.content, ANSWER);
  assert.equal(requests.length, 2, "both turns went out");
  assert.deepEqual(result.warned.map((event) => [event.data.turn, event.data.status, event.data.dimension, event.data.limit]), [
    [0, "warn", "usd", 0.003],
    [1, "warn", "usd", 0.003]
  ]);
  for (const event of result.warned) {
    assert.ok(Number(event.data.projected) > 0.003, "projected is over the cap");
    assert.match(String(event.data.reason), /^Projected run cost \$[\d.]+ would exceed budget \$0\.0030 /);
  }
  // A warning budget sets no output limit on the calls, and the run's usage carries no cost.
  assert.ok(requests.every((request) => !("max_output_tokens" in request.body)));
  assert.equal(result.result.usage?.costUsd, undefined);
  assert.equal(log.mock.calls[0]!.arguments[0], `answer: ${ANSWER} (2 warnings)`);
});
