// maxRunUsd and maxRunTokens: what each limit refuses, which call it refuses, and that with both set
// the first limit crossed decides. Asserted on the requests that reached the vendor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { orderReplies } from "../../replies.ts";
import { main } from "./limits.ts";
import { PRICES, runUnder } from "./run-under.ts";

test("each limit refuses the call that would pass it, before it is sent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [
    ...orderReplies("1"), // maxRunUsd 0.01: both calls
    ...orderReplies("2").slice(0, 1), // maxRunUsd 0.0035: call 1 only
    ...orderReplies("3"), // maxRunTokens 2000: both calls
    ...orderReplies("4").slice(0, 1), // maxRunTokens 800: call 1 only
    ...orderReplies("5").slice(0, 1) // both limits: call 1 only
  ];
  const { requests } = await withReplay({ exchanges }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "maxRunUsd 0.01:    answered; caps 372, 283; cost $0.000900",
    "maxRunUsd 0.0035:  refused before call 2: usd, limit 0.0035, projected 0.004345",
    "maxRunTokens 2000: answered; caps 1024, 1024; cost $0.000900",
    "maxRunTokens 800:  refused before call 2: tokens, limit 800, projected 836",
    "both:              refused before call 2: tokens, limit 800, projected 836"
  ]);
  assert.deepEqual(requests.map((request) => request.body.max_output_tokens), [372, 283, 47, 1024, 1024, 288, 288]);
});

test("a USD limit with no matching price refuses the first call; a token-only limit runs without a price table", async () => {
  const { result: usd, requests } = await withReplay({ exchanges: [] }, () => runUnder({ maxRunUsd: 0.01, priceTable: {} }));
  assert.equal(usd, "refused before call 1: usd, limit 0.01, projected 0");
  assert.equal(requests.length, 0);
  const { result: tokens } = await withReplay({ exchanges: orderReplies() }, () => runUnder({ maxRunTokens: 5000 }));
  assert.match(tokens, /^answered; caps 1024, 1024/);
});

test("a priced token limit alone is enough to answer", async () => {
  const { result } = await withReplay({ exchanges: orderReplies() }, () =>
    runUnder({ maxRunTokens: 5000, priceTable: PRICES })
  );
  assert.match(result, /^answered; caps 1024, 1024/);
});
