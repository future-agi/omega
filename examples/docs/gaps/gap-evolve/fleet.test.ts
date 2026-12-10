// The fleet example, keyless and model-free: the real clients talk to the real request handlers
// through the in-process fetch adapters; nothing leaves the process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fleet.ts";

export const EXPECTED = [
  "anthropic:claude-sonnet-4-6    fitness 0.77, trials 3, odds 0.49",
  "openai:gpt-4o-mini             fitness 0.50, trials 0, odds 0.34",
  "groq:openai/gpt-oss-120b       fitness 0.21, trials 3, odds 0.17",
  "node-b picks: openai:gpt-4o-mini",
  "node-b recalls: json-repair",
  "node-a gets csv-parser v2, published by node-b",
  "ledger: tool, 1 change, net 0.4",
  "offline node: select() -> undefined, rankings -> 0"
];

test("what one node records, every node reads; an unreachable server degrades to empty answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { pool } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  const ewma = [1, 1, 0.8].reduce((fitness, score) => 0.7 * fitness + 0.3 * score, 0.5);
  assert.equal(pool.fitness("anthropic:claude-sonnet-4-6"), ewma, "learning rate 0.3 from a 0.5 start");
  const odds = Object.values(pool.selectionProbabilities());
  assert.ok(Math.abs(odds.reduce((a, b) => a + b, 0) - 1) < 1e-9, "the odds sum to 1");
  assert.ok(odds.every((p) => p >= 0.05), "the 0.15 exploration floor keeps every model at least 0.05");
});
