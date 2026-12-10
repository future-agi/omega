// LoCoMo's token-F1 (the official port) scores the wrong-currency near miss far above the correct
// paraphrase; neither is an exact match.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./grader-leniency.ts";

test("token-F1 prefers the lexically closer wrong answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { scores, normalized } = await main();
  assert.ok(scores.nearMiss!.f1 > 0.8);
  assert.equal(scores.correct!.f1, 0);
  assert.equal(scores.nearMiss!.exact, 0);
  assert.equal(normalized, "invoices above 50000 usd need second signature");
  assert.equal(log.mock.callCount(), 2);
});
