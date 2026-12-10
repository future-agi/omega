// Options of the Terminal-Bench run plan: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tb-plan.ts";

export const EXPECTED = [
  "model only: id omega-tbench-invoice-task, name \"Omega Terminal Agent: invoice-task\", root invoice-task, timeout 60000 ms, 4 iterations",
  "all options: id desk-agent, name \"Desk agent\", root invoice-work, timeout 30000 ms, 2 iterations",
  "maxIterations 0: Expected positive integer for maxIterations",
];

test("defaults come from the task; maxIterations must be positive", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
