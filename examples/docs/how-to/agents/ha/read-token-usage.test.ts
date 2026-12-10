// how-to/agents/read-token-usage: a run's usage sums its model calls; a spend budget adds costUsd at
// your prices; addUsage totals runs without inventing fields; Anthropic reports no total; and a
// ledger still counts the calls of a run that fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { RECORDED, main as check } from "./read-token-usage-check.ts";
import { BUDGET, addUsage, countWithALedger } from "./read-token-usage.ts";

test("check that it works: each run's usage, priced, and the total", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: total } = await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'Where is order A-1042? {"inputTokens":910,"outputTokens":44,"totalTokens":954,"costUsd":0.00543}',
    'How long do refunds take? {"inputTokens":390,"outputTokens":31,"totalTokens":421,"costUsd":0.00257}',
    'total: {"inputTokens":1300,"outputTokens":75,"totalTokens":1375,"costUsd":0.008}'
  ]);
  // 910 input tokens at $5 and 44 output tokens at $20 per million: $0.00543.
  assert.equal(910 * 5e-6 + 44 * 20e-6, 0.00543);
  assert.deepEqual(total, { inputTokens: 1300, outputTokens: 75, totalTokens: 1375, costUsd: 0.008 });
});

test("step 1: without a spend budget, usage has tokens but no costUsd", async () => {
  const { result } = await withReplay({ exchanges: RECORDED.slice(2) }, () =>
    runAgent({ name: "Support", instructions: "Answer.", model: MODELS.openai }, "How long do refunds take?")
  );
  assert.deepEqual(result.usage, { inputTokens: 390, outputTokens: 31, totalTokens: 421 });
});

test("step 1: a model missing from the price table is refused before the call", async () => {
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    runAgent({ name: "Support", instructions: "Answer.", model: MODELS.anthropic }, "Hello", { spendBudget: BUDGET }).then(
      () => null,
      (error: unknown) => error
    )
  );
  assert.equal((result as Error).name, "OmegaSpendBudgetExceededError");
  assert.equal(requests.length, 0);
});

test("step 3: addUsage keeps absent fields absent and skips a run with no usage", () => {
  assert.deepEqual(addUsage({}, undefined), {});
  const one = addUsage({}, { inputTokens: 10, outputTokens: 2 });
  assert.deepEqual(one, { inputTokens: 10, outputTokens: 2 });
  assert.deepEqual(addUsage(one, { inputTokens: 5, outputTokens: 1, reasoningTokens: 7, totalTokens: 13 }), {
    inputTokens: 15,
    outputTokens: 3,
    reasoningTokens: 7,
    totalTokens: 13
  });
});

test("Anthropic reports input and output tokens but no total, and the run adds one", async (t) => {
  process.env.ANTHROPIC_API_KEY = "placeholder-key";
  t.after(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });
  const exchanges = [replyExchange(MODELS.anthropic, { id: "01", text: "Refunds take 5 working days.", usage: { input: 390, output: 31 } })];
  const { result, requests } = await withReplay({ exchanges }, () =>
    runAgent({ name: "Support", instructions: "Answer.", model: MODELS.anthropic }, "How long do refunds take?")
  );
  assert.equal(requests[0]!.url, vendorEndpoint(MODELS.anthropic).url);
  // The run derives the total from the parts when the vendor sends none, so a token budget can charge it.
  assert.deepEqual(result.usage, { inputTokens: 390, outputTokens: 31, totalTokens: 421 });
});

test("variation: a ledger counts the calls of a run that fails, the failed call at its reservation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const failing = {
    request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
    response: { status: 500, json: { error: { message: "upstream timeout" } } }
  };
  const exchanges = [
    ...RECORDED.slice(0, 2), // run 1: two calls, answered
    replyExchange(MODELS.openai, {
      id: "04",
      toolCalls: [{ id: "call_04", name: "lookup_order", arguments: { orderId: "A-2077" } }],
      usage: { input: 405, output: 17 }
    }), // run 2: the first call is settled...
    failing // ...and the second fails
  ];
  const { result: spent } = await withReplay({ exchanges }, () =>
    countWithALedger(["Where is order A-1042?", "Where is order A-2077?"])
  );
  assert.equal(log.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0]!.arguments[0]), /^failed: Model provider openai:gpt-4o-mini failed: 500/);
  // The three settled calls count what the vendor reported: 412 + 498 + 405 input tokens and
  // 18 + 26 + 17 output tokens. The failed call is charged its whole reservation: its estimated input
  // and the full 1,024-token output reserve, since the vendor may have billed it.
  assert.equal(spent.outputTokens, 61 + 1024);
  const failedInputEstimate = spent.inputTokens - 1315;
  assert.ok(failedInputEstimate > 0, "the failed call's estimated input is charged");
  assert.equal(spent.totalTokens, spent.inputTokens + spent.outputTokens);
  assert.ok(Math.abs(spent.usd - (spent.inputTokens * 5e-6 + spent.outputTokens * 20e-6)) < 1e-12);
});
