// Options of the tau-bench manifest and gate: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tau.ts";

export const EXPECTED = [
  "command: tau2 run --domain airline --agent llm_agent --agent-llm openai/gpt-4o-mini --user user_simulator --user-llm openai/gpt-4o-mini --num-trials 2 --task-split-name base --task-ids t-1 t-2 --max-concurrency 4 --seed 7 --save-to nightly_airline",
  "pass^k: 1,2",
  "minSuccessRate 0.8       fail: success rate 0.7500 is below required 0.8000",
  "minAverageReward 0.7     pass",
  "minTrials 20             fail: total simulations 12 is below required 20",
  "maxUnresolvedTrials 2    fail: unresolved trials 3 exceeds allowed 2",
  "requiredDomains airline  fail: required domain airline is missing",
  "consistent config        pass",
];

test("the planned command and each threshold's reason", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
