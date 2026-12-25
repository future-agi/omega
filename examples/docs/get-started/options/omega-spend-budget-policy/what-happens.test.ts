// Each spendBudget option's effect, asserted on what reached the vendor and on what the run threw:
// which call was refused and why, the output cap sent with each call, and the warnings of warn mode.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES, main, outcome } from "./what-happens.ts";

const budget = (label: string) => {
  const found = CASES.find(([name]) => name === label);
  assert.ok(found, label);
  return found[1];
};

test("maxRunUsd with a priceTable: every call is reserved and capped, and the run is priced", async () => {
  const roomy = await outcome(budget("maxRunUsd: 0.05, priceTable"));
  assert.equal(roomy.answered, true);
  assert.deepEqual(roomy.outputCaps, [1024, 1024], "reserveOutputTokens (1024) is sent as the output cap");
  assert.equal(roomy.costUsd, 0.0009);

  const tight = await outcome(budget("maxRunUsd: 0.01, priceTable"));
  assert.deepEqual(tight.outputCaps, [370, 280], "the cap shrinks to what the rest of the budget can pay for");

  const tooSmall = await outcome(budget("maxRunUsd: 0.004, priceTable"));
  assert.equal(tooSmall.calls, 1);
  assert.equal(tooSmall.refused?.dimension, "usd");
  assert.equal(tooSmall.refused?.limit, 0.004);
  assert.match(tooSmall.refused?.message ?? "", /^Cost limit reached \(\$0\.00045 of \$0\.004 used\)\. The next call to /);
});

test("built-in pricing covers openai:gpt-6-luna; an empty priceTable refuses USD caps, while a token-only cap runs", async () => {
  const builtIn = await outcome(budget("maxRunUsd: 0.05"));
  assert.equal(builtIn.answered, true);
  assert.equal(builtIn.calls, 2);
  assert.deepEqual(builtIn.outputCaps, [1024, 1024]);
  assert.equal(builtIn.costUsd?.toFixed(6), "0.000020");

  const unpriced = await outcome({ maxRunUsd: 0.05, priceTable: {} });
  assert.equal(unpriced.calls, 0);
  assert.equal(unpriced.refused?.dimension, "usd");
  assert.match(unpriced.refused?.message ?? "", /no price for openai:gpt-6-luna; add priceTable\["openai:gpt-6-luna"\]/);

  const tokensOnly = await outcome(budget("maxRunTokens: 5000"));
  assert.equal(tokensOnly.answered, true, "a token-only cap does not require a USD price table");
  assert.equal(tokensOnly.calls, 2);
  assert.deepEqual(tokensOnly.outputCaps, [1024, 1024]);
});

test("maxRunTokens counts input plus the reserved output before each call", async () => {
  const fits = await outcome(budget("maxRunTokens: 1300, priceTable"));
  assert.equal(fits.answered, true);
  assert.deepEqual(fits.outputCaps, [783, 453]);

  const refused = await outcome(budget("maxRunTokens: 800, priceTable"));
  assert.equal(refused.calls, 1);
  assert.equal(refused.refused?.dimension, "tokens");
  assert.equal(refused.refused?.limit, 800);
});

test("reserveOutputTokens sets the output cap each call is sent with", async () => {
  const result = await outcome(budget("maxRunUsd: 0.05, reserveOutputTokens: 256, priceTable"));
  assert.deepEqual(result.outputCaps, [256, 256]);
});

test('mode: "warn" never refuses: it sends no cap and records a warning instead', async () => {
  const result = await outcome(budget('maxRunTokens: 100, mode: "warn"'));
  assert.equal(result.answered, true);
  assert.deepEqual(result.outputCaps, [undefined, undefined]);
  assert.equal(result.warnings, 3);
});

test("main prints one line per case", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const results = await main();
  assert.equal(results.length, CASES.length);
  assert.equal(log.mock.calls.length, CASES.length * 2);
});
